const std = @import("std");
const grpcdc = @import("grpcdc");
const examples = @import("examples");
const util = @import("test_util.zig");

const Channel = grpcdc.channel.Channel;
const Server = grpcdc.server.Server;
const Metadata = grpcdc.channel.Metadata;
const Status = grpcdc.status.Status;
const EchoRequest = examples.echo_messages.EchoRequest;

fn sreq(message: []const u8, count: i32) EchoRequest {
    return .{ .message = message, .count = count };
}

const Recorder = struct {
    alloc: std.mem.Allocator,
    entries: std.ArrayList([]const u8) = .empty,

    fn record(self: *Recorder, text: []const u8) void {
        self.entries.append(self.alloc, text) catch {};
    }
};

fn firstInterceptor(ctx: ?*anyopaque, path: []const u8, metadata: *Metadata) Status {
    _ = metadata;
    const rec: *Recorder = @ptrCast(@alignCast(ctx.?));
    const text = std.fmt.allocPrint(rec.alloc, "first:{s}", .{path}) catch "first";
    rec.record(text);
    return Status.ok();
}

fn secondInterceptor(ctx: ?*anyopaque, path: []const u8, metadata: *Metadata) Status {
    _ = path;
    const rec: *Recorder = @ptrCast(@alignCast(ctx.?));
    rec.record("second");
    if (metadata.get("x-block")) |v| {
        if (std.mem.eql(u8, v, "yes")) {
            return Status.init(grpcdc.wire.codeUnauthenticated, "blocked by client interceptor");
        }
    }
    metadata.put("x-token", "from-interceptor") catch {};
    return Status.ok();
}

/// Client interceptors (Zig): install order, metadata
/// mutation, rejection before frames. Mirrors the other
/// languages' client interceptor tests.
pub fn testClientInterceptors(alloc: std.mem.Allocator) void {
    const pair = grpcdc.memory_transport.memoryTransportPair(alloc);
    var server = Server.init(alloc);
    examples.echo_grpc_dc.EchoGrpcDc.registerEchoServer(&server, &examples.echo_service_impl.echo_server_impl);
    _ = server.serveTransport(grpcdc.memory_transport.transportOf(pair.end_b));
    var channel = Channel.init(alloc, grpcdc.memory_transport.transportOf(pair.end_a));
    var client = examples.echo_grpc_dc.EchoClient.init(&channel);

    var recorder = Recorder{ .alloc = alloc };
    channel.addInterceptor(&recorder, firstInterceptor);
    channel.addInterceptor(&recorder, secondInterceptor);

    const unary = switch (client.unary(&sreq("hello", 0), null, null)) {
        .ok => |r| r,
        .status => |st| {
            util.checkFmt(false, "unary status {d} {s}", .{ st.code, st.message });
            unreachable;
        },
    };
    util.check(std.mem.eql(u8, unary.message, "echo: hello"), "unary body");
    util.check(recorder.entries.items.len == 2, "order len");
    util.check(std.mem.eql(u8, recorder.entries.items[0], "first:/echo.Echo/Unary"), "order first");
    util.check(std.mem.eql(u8, recorder.entries.items[1], "second"), "order second");

    var md = Metadata.init(alloc);
    defer md.deinit();
    md.put("x-block", "yes") catch {};
    switch (client.unary(&sreq("hello", 0), &md, null)) {
        .ok => util.check(false, "expected client interceptor rejection"),
        .status => |st| {
            util.check(st.code == grpcdc.wire.codeUnauthenticated, "rejection code");
            util.check(std.mem.eql(u8, st.message, "blocked by client interceptor"), "rejection message");
        },
    }

    recorder.entries.clearRetainingCapacity();
    var stream = switch (client.serverStream(&sreq("tick", 2), null, null)) {
        .ok => |s| s,
        .status => |st| {
            util.checkFmt(false, "serverStream status {d}", .{st.code});
            unreachable;
        },
    };
    defer stream.deinit();
    var n: usize = 0;
    while (true) {
        switch (stream.recv()) {
            .message => n += 1,
            .end => break,
            .status => |st| {
                util.checkFmt(false, "stream status {d}", .{st.code});
                unreachable;
            },
        }
    }
    util.check(n == 2, "server-stream count");
    util.check(recorder.entries.items.len == 2, "stream order len");
    util.check(std.mem.eql(u8, recorder.entries.items[0], "first:/echo.Echo/ServerStream"), "stream order first");
    util.check(std.mem.eql(u8, recorder.entries.items[1], "second"), "stream order second");

    std.debug.print("TestClientInterceptors OK\n", .{});
}
