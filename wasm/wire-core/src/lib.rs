// SPDX-License-Identifier: Apache-2.0
//! Link the native ABI surfaces into a single Wasm archive. Enabling
//! Connect on grpc-dc gives both surfaces the same protobuf implementation
//! and one activity counter in instrumented builds. There is no extra shim.
pub use ::dc_connect::*;
pub use ::grpc_dc::structdc_ffi::*;
