// Pure struct-codec ABI (grpcdc_struct_*) for Wasm struct calls.
const _structdc_abi = @import("structdc_wasm");
comptime {
    _ = @import("program");
    _ = _structdc_abi.grpcdc_struct_encode;
    _ = _structdc_abi.grpcdc_struct_decode;
    _ = _structdc_abi.grpcdc_struct_free;
    _ = _structdc_abi.grpcdc_struct_error_free;
}
