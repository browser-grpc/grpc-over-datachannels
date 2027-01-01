const std = @import("std");
const dc = @import("grpc_dc_struct.zig");

extern fn struct_outstanding() c_int;

test "owned DCS1 results are released on copy and decode failures" {
    try std.testing.expectError(error.OutOfMemory, dc.transcode("", true, "Test", "", std.testing.failing_allocator));
    try std.testing.expectEqual(@as(c_int, 0), struct_outstanding());
    try std.testing.expectError(error.StructCodec, dc.transcode("", false, "Test", "", std.testing.allocator));
    try std.testing.expectEqual(@as(c_int, 0), struct_outstanding());
}
