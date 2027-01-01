//! Re-export the generated protobuf modules used by the interop service stubs.

#[path = "../../gen/empty_pb.rs"]
mod empty_pb;
#[path = "../../gen/messages_pb.rs"]
mod messages_pb;
#[path = "../../gen/orca_load_report_pb.rs"]
mod orca_load_report_pb;
#[path = "../../gen/orca_pb.rs"]
mod orca_pb;

pub use empty_pb::*;
pub use messages_pb::*;
pub use orca_load_report_pb::*;
pub use orca_pb::*;
