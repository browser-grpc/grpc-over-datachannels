//! dc-connect mux parity for the Zig shim: the same
//! conversation as the Rust/Go/Python/Ruby/JS mux tests.
//! Standalone (needs the dc-connect C ABI on the search
//! path):
//!   zig build test-connectmux  (see build.zig)

const std = @import("std");
const connectmux = @import("grpcdc_connectmux");

pub fn main() !void {
    var gpa = std.heap.GeneralPurposeAllocator(.{}){};
    const alloc = gpa.allocator();

    var client = try connectmux.Mux.init(alloc, true);
    defer client.deinit();
    var server = try connectmux.Mux.init(alloc, false);
    defer server.deinit();

    const opened = try client.openStream(
        "{\"path\":\"/eliza.v1.ElizaService/Chat\",\"kind\":\"streaming\"}");
    defer alloc.free(opened.frame);
    try std.testing.expectEqual(@as(u32, 1), opened.stream);

    var ev = try server.onMessage(opened.frame);
    try std.testing.expectEqual(connectmux.EventKind.headers, ev.kind);
    try std.testing.expect(std.mem.indexOf(u8, ev.payload, "ElizaService/Chat") != null);
    alloc.free(ev.payload);

    const data = try client.data(1, "hello");
    defer alloc.free(data);
    ev = try server.onMessage(data);
    try std.testing.expectEqualStrings("hello", ev.payload);
    alloc.free(ev.payload);

    const hc = try client.halfClose(1);
    defer alloc.free(hc);
    ev = try server.onMessage(hc);
    try std.testing.expectEqual(connectmux.EventKind.end, ev.kind);

    const reply = try server.data(1, "reply");
    defer alloc.free(reply);
    ev = try client.onMessage(reply);
    try std.testing.expectEqualStrings("reply", ev.payload);
    alloc.free(ev.payload);

    const end = try server.end(1, "{}");
    defer alloc.free(end);
    ev = try client.onMessage(end);
    alloc.free(ev.payload);
    try std.testing.expectEqual(connectmux.EventKind.end, ev.kind);

    try std.testing.expectEqualStrings("invalid_argument", connectmux.codeString(3));
    try std.testing.expectEqual(@as(i32, 14), connectmux.codeFromString("unavailable"));
    try std.testing.expectEqual(@as(u16, 404), connectmux.codeHttpStatus(5));

    std.debug.print("TestConnectMux OK\n", .{});
}
