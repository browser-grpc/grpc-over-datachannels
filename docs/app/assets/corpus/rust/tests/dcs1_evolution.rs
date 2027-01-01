//! Evolution checks use descriptors and message bytes emitted by protoc.
//! No generated grpc-dc layout or codec participates in the oracle.
use grpc_dc::{dcs1::Dcs1Schema, Code};
use std::{
    fs,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
};

const METHOD: &str = "/evo.Store/Put";
const IMPORT: &str = r#"
syntax = "proto3";
package shared;
enum State { UNKNOWN = 0; DONE = 1; }
message Leaf { State state = 1; string text = 2; }
enum Unused { NOTHING = 0; }
"#;
const MAIN: &str = r#"
syntax = "proto3";
package evo;
import "shared.proto";
message Entry {
  enum Level { LOW = 0; HIGH = 1; }
  optional uint32 id = 1;
  Entry next = 2;
  map<string, shared.Leaf> leaves = 3;
  repeated sint64 nums = 4;
  oneof content { string note = 5; bytes data = 6; }
  oneof selection { bool flag = 7; Level level = 8; }
}
message Ack { string id = 1; }
service Store { rpc Put(Entry) returns (Ack); }
"#;
const LEGACY: &str = r#"
syntax = "proto2";
package evo;
message Entry {
  required string id = 1;
  optional int32 weight = 2 [default = 5];
}
service Store { rpc Put(Entry) returns (Entry); }
"#;

struct Protoc(PathBuf);
impl Protoc {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "dc-evolution-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    fn run(&self, args: &[&str], input: &[u8]) -> Vec<u8> {
        let mut child = Command::new(std::env::var_os("PROTOC").unwrap_or_else(|| "protoc".into()))
            .current_dir(&self.0)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }
    fn descriptor(&self, src: &str, import: &str) -> Vec<u8> {
        fs::write(self.0.join("test.proto"), src).unwrap();
        fs::write(self.0.join("shared.proto"), import).unwrap();
        self.run(
            &[
                "-I.",
                "--include_imports",
                "--include_source_info",
                "--descriptor_set_out=schema.bin",
                "test.proto",
            ],
            &[],
        );
        fs::read(self.0.join("schema.bin")).unwrap()
    }
    fn schema(&self, src: &str, import: &str) -> Dcs1Schema {
        Dcs1Schema::new(&self.descriptor(src, import)).unwrap()
    }
    fn encode(&self, value: &str) -> Vec<u8> {
        self.run(
            &["--descriptor_set_in=schema.bin", "--encode=evo.Entry"],
            value.as_bytes(),
        )
    }
    fn decode(&self, bytes: &[u8]) -> Vec<u8> {
        self.run(
            &["--descriptor_set_in=schema.bin", "--decode=evo.Entry"],
            bytes,
        )
    }
}
impl Drop for Protoc {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn canonical_order_is_independent_of_descriptors_and_unreachable_definitions() {
    let oracle = Protoc::new();
    let base = oracle.schema(MAIN, IMPORT);
    let marker = base.marker(METHOD).unwrap();
    let reordered = MAIN.replace(
        "optional uint32 id = 1;\n  Entry next = 2;",
        "Entry next = 2;\n  optional uint32 id = 1;").replace(
        "oneof content { string note = 5; bytes data = 6; }\n  oneof selection { bool flag = 7; Level level = 8; }",
        "oneof selection { Level level = 8; bool flag = 7; }\n  oneof content { bytes data = 6; string note = 5; }");
    assert_ne!(MAIN, reordered);
    let imported = IMPORT
        .replace("NOTHING = 0;", "NEW = 0;")
        .replace("string text = 2;", "string text = 2 [json_name='value'];");
    let other = oracle.schema(&reordered, &imported);
    other.check_marker(METHOD, &marker).unwrap();
    let msg = oracle.encode(
        r#"id: 0 next { note: "" flag: false }
      leaves { key: "a" value { state: DONE text: "payload" } }
      nums: [-100,0,1099511627776] data: "\001\000" level: HIGH"#,
    );
    let wire = base.to_struct(METHOD, true, &msg).unwrap();
    let pb = other.to_protobuf(METHOD, true, &wire).unwrap();
    assert_eq!(oracle.decode(&msg), oracle.decode(&pb));
    assert_eq!(wire, other.to_struct(METHOD, true, &pb).unwrap());
    assert_eq!(
        base.to_struct(METHOD, true, b"\x2a\0\x32\0")
            .unwrap_err()
            .code,
        Code::InvalidArgument
    );
}

#[test]
fn both_directions_and_reachable_types_participate_in_negotiation() {
    let oracle = Protoc::new();
    let base = oracle.schema(MAIN, IMPORT);
    let marker = base.marker(METHOD).unwrap();
    for (from, to) in [
        ("optional uint32 id", "uint32 id"),
        ("Entry next = 2;", "Entry next = 12;"),
        ("Entry next = 2;", ""),
        ("Entry next = 2;", "Entry next = 2; string extra = 9;"),
        ("map<string,", "map<int32,"),
        ("HIGH = 1;", "HIGH = 42;"),
        ("Level level = 8; }", "} Level level = 8;"),
        ("string id = 1;", "bytes id = 1;"),
        ("returns (Ack)", "returns (stream Ack)"),
    ] {
        let changed = oracle.schema(&MAIN.replace(from, to), IMPORT);
        assert_eq!(
            changed.check_marker(METHOD, &marker).unwrap_err().code,
            Code::FailedPrecondition,
            "{from} => {to}"
        );
    }
    for (from, to) in [("DONE = 1;", "DONE = -1;"), ("string text", "bytes text")] {
        let changed = oracle.schema(MAIN, &IMPORT.replace(from, to));
        assert_eq!(
            changed.check_marker(METHOD, &marker).unwrap_err().code,
            Code::FailedPrecondition,
            "{from} => {to}"
        );
    }
}

#[test]
fn proto2_defaults_and_required_zero_values_survive() {
    let oracle = Protoc::new();
    let schema = oracle.schema(LEGACY, "");
    assert_eq!(
        schema.to_struct(METHOD, true, &[]).unwrap_err().code,
        Code::InvalidArgument
    );
    for text in [r#"id: """#, r#"id: "" weight: 0"#, r#"id: "" weight: 5"#] {
        let pb = oracle.encode(text);
        let wire = schema.to_struct(METHOD, true, &pb).unwrap();
        assert_eq!(schema.to_protobuf(METHOD, false, &wire).unwrap(), pb);
    }
    let changed = oracle.schema(&LEGACY.replace("default = 5", "default = 6"), "");
    assert_eq!(
        changed
            .check_marker(METHOD, &schema.marker(METHOD).unwrap())
            .unwrap_err()
            .code,
        Code::FailedPrecondition
    );
}

#[test]
fn offsets_cross_bitmap_words_and_nested_records_use_local_offsets() {
    let oracle = Protoc::new();
    let fields = (1..=65)
        .map(|n| format!("optional fixed32 f{n}={n};\n"))
        .collect::<String>();
    let proto = format!(
        r#"syntax = "proto3";
      package evo;
      message Entry {{ {fields} repeated Entry items = 66; map<string, Entry> named = 67; }}
      service Store {{ rpc Put(Entry) returns (Entry); }}"#
    );
    let schema = oracle.schema(&proto, "");
    let bytes = oracle.encode(
        "f1:0 f8:7 f32:5 f33:6 f64:4 f65:1 items{f33:0} items{f1:1 f32:32}
        named{key:'a' value{items{f8:8}}}",
    );
    let wire = schema.to_struct(METHOD, true, &bytes).unwrap();
    assert_eq!(
        &wire[12..24],
        &[0x81, 0, 0, 0x80, 1, 0, 0, 0x80, 7, 0, 0, 0]
    );
    assert_eq!(bytes, schema.to_protobuf(METHOD, false, &wire).unwrap());
}
