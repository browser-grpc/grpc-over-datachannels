//! Reversed differential (Zig): a mux client talks to a
//! GENERATED grpc-dc Echo server served by
//! ConnectMuxServer. The same Server also serves gRPC-DC
//! on a second transport (dual registration). Client
//! frames come from the Rust-core ConnectMux shim.
//! Standalone build (see test_connectmux.zig header for
//! the module flags). Prints TestConnectServer OK.

const std = @import("std");
const grpcdc = @import("grpcdc");
const connectmux = grpcdc.connectmux;
const examples = @import("examples");

const Server = grpcdc.server.Server;
const Channel = grpcdc.channel.Channel;
const stubs = examples.echo_grpc_dc;
const EchoRequest = examples.echo_messages.EchoRequest;
const EchoResponse = examples.echo_messages.EchoResponse;

fn check(ok: bool, what: []const u8) void {
    if (!ok) {
        std.debug.print("FAIL {s}\n", .{what});
        std.process.exit(1);
    }
}

const Collected = struct {
    out: []EchoResponse,
    end: []u8,
};

const ClientState = struct {
    alloc: std.mem.Allocator,
    transport: grpcdc.transport.Transport,
    mux: *connectmux.Mux,
    events: std.ArrayList(connectmux.Event) = .empty,
    mutex: std.Thread.Mutex = .{},
    cond: std.Thread.Condition = .{},
    closed: bool = false,

    fn readerRun(self: *ClientState) void {
        while (true) {
            const frame = self.transport.recv(self.alloc) catch break;
            const owned = frame orelse break;
            defer self.alloc.free(owned);
            const ev = self.mux.onMessage(owned) catch break;
            self.mutex.lock();
            self.events.append(self.alloc, ev) catch {};
            self.cond.broadcast();
            self.mutex.unlock();
        }
        self.mutex.lock();
        self.closed = true;
        self.cond.broadcast();
        self.mutex.unlock();
    }
};

pub fn main() !void {
    var gpa: std.heap.GeneralPurposeAllocator(.{}) = .init;
    const alloc = gpa.allocator();

    var server = Server.init(alloc);
    defer server.deinit();
    stubs.EchoGrpcDc.registerEchoServer(&server, &examples.echo_service_impl.echo_server_impl);

    // Dual registration: gRPC-DC endpoint on its own pair.
    const gpair = grpcdc.memory_transport.memoryTransportPair(alloc);
    _ = server.serveTransport(grpcdc.memory_transport.transportOf(gpair.end_b));
    var grpc_channel = Channel.init(alloc, grpcdc.memory_transport.transportOf(gpair.end_a));
    var grpc_client = stubs.EchoClient.init(&grpc_channel);
    const grpc_result = grpc_client.unary(&.{ .message = "hello", .count = 0 }, null, null);
    const grpc_resp = switch (grpc_result) {
        .ok => |r| r,
        .status => |st| {
            std.debug.print("FAIL grpc side unary status {d} {s}\n", .{ st.code, st.message });
            std.process.exit(1);
        },
    };
    check(std.mem.eql(u8, grpc_resp.message, "echo: hello"), "grpc side unary");

    const pair = grpcdc.memory_transport.memoryTransportPair(alloc);
    var mux_server = try connectmux.ConnectMuxServer.init(
        alloc, &server, grpcdc.memory_transport.transportOf(pair.end_b));
    const server_thread = try std.Thread.spawn(.{}, connectmux.ConnectMuxServer.serve, .{&mux_server});
    _ = server_thread;

    var client_mux = try connectmux.Mux.init(alloc, true);
    defer client_mux.deinit();
    var state = ClientState{
        .alloc = alloc,
        .transport = grpcdc.memory_transport.transportOf(pair.end_a),
        .mux = &client_mux,
    };
    const reader_thread = try std.Thread.spawn(.{}, ClientState.readerRun, .{&state});
    _ = reader_thread;

    const collect = struct {
        fn call(
            st: *ClientState,
            cm: *connectmux.Mux,
            path: []const u8,
            requests: []const EchoRequest,
        ) Collected {
            const alloc2 = st.alloc;
            const headers_json = std.fmt.allocPrintSentinel(
                alloc2, "{{\"path\":\"{s}\",\"kind\":\"streaming\"}}", .{path}, 0) catch @panic("oom");
            defer alloc2.free(headers_json);
            const opened = cm.openStream(headers_json) catch @panic("openStream failed");
            defer alloc2.free(opened.frame);
            st.transport.send(opened.frame) catch @panic("send headers failed");
            for (requests) |*req| {
                var mutable = req.*;
                const payload = mutable.marshalDc(alloc2);
                defer alloc2.free(payload);
                const frame = cm.data(opened.stream, payload) catch @panic("data failed");
                defer alloc2.free(frame);
                st.transport.send(frame) catch @panic("send data failed");
            }
            const hc = cm.halfClose(opened.stream) catch @panic("halfClose failed");
            defer alloc2.free(hc);
            st.transport.send(hc) catch @panic("send halfClose failed");

            var out: std.ArrayList(EchoResponse) = .empty;
            var cursor: usize = 0;
            var waited_ms: u32 = 0;
            while (true) {
                st.mutex.lock();
                while (cursor < st.events.items.len) {
                    const ev = st.events.items[cursor];
                    cursor += 1;
                    if (ev.stream != opened.stream) continue;
                    switch (ev.kind) {
                        .data => {
                            var resp = EchoResponse{};
                            resp.unmarshalDc(alloc2, ev.payload);
                            out.append(alloc2, resp) catch @panic("oom");
                        },
                        .end => {
                            const end_payload = ev.payload;
                            st.mutex.unlock();
                            return .{ .out = out.toOwnedSlice(alloc2) catch @panic("oom"), .end = end_payload };
                        },
                        .reset => {
                            std.debug.print("FAIL stream reset: {s}\n", .{ev.payload});
                            std.process.exit(1);
                        },
                        else => {},
                    }
                }
                if (st.closed) {
                    std.debug.print("FAIL transport closed collecting {s}\n", .{path});
                    std.process.exit(1);
                }
                st.mutex.unlock();
                waited_ms += 1;
                if (waited_ms > 15000) {
                    std.debug.print("FAIL timed out collecting {s}\n", .{path});
                    std.process.exit(1);
                }
                std.Thread.sleep(1 * std.time.ns_per_ms);
            }
        }
    }.call;

    var c = collect(&state, &client_mux, "/echo.Echo/Unary", &.{.{ .message = "hello", .count = 0 }});
    check(c.out.len == 1 and std.mem.eql(u8, c.out[0].message, "echo: hello"), "connect unary");
    check(std.mem.eql(u8, c.end, "{}"), "connect unary end");

    c = collect(&state, &client_mux, "/echo.Echo/Unary", &.{.{ .message = "fail", .count = 0 }});
    check(c.out.len == 0, "connect error no data");
    check(std.mem.indexOf(u8, c.end, "\"code\":\"invalid_argument\"") != null, "connect error code");
    check(std.mem.indexOf(u8, c.end, "asked to fail") != null, "connect error message");

    c = collect(&state, &client_mux, "/echo.Echo/ServerStream", &.{.{ .message = "tick", .count = 3 }});
    check(c.out.len == 3 and c.out[0].index == 0 and c.out[2].index == 2, "connect server-stream");

    c = collect(&state, &client_mux, "/echo.Echo/ClientStream", &.{
        .{ .message = "a", .count = 0 }, .{ .message = "b", .count = 0 }, .{ .message = "c", .count = 0 },
    });
    check(c.out.len == 1 and std.mem.eql(u8, c.out[0].message, "a+b+c") and c.out[0].index == 3, "connect client-stream");

    c = collect(&state, &client_mux, "/echo.Echo/Bidi", &.{
        .{ .message = "x", .count = 0 }, .{ .message = "y", .count = 0 },
    });
    check(c.out.len == 2 and std.mem.eql(u8, c.out[1].message, "y"), "connect bidi");

    c = collect(&state, &client_mux, "/echo.Echo/Nope", &.{});
    check(std.mem.indexOf(u8, c.end, "\"code\":\"unimplemented\"") != null, "unknown method");

    std.debug.print("TestConnectServer OK\n", .{});
}
