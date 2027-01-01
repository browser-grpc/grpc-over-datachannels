// Select the optional common runtime for the same client and server sources.
pub const grpcdc_rust_core = true;
comptime {
    _ = @import("program");
}
