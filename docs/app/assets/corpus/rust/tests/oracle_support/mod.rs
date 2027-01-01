//! Common process ownership and readiness checks. The reference servers,
//! official clients and independent test expectations live outside this module.
use grpc_dc::{Channel, DcTransport, StreamDc};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use tokio::process::{ChildStdin, ChildStdout};

mod server;
use server::listening;
pub use server::{oracle_skip, KillOnDrop};

pub fn root() -> String {
    format!("{}/..", env!("CARGO_MANIFEST_DIR"))
}

pub fn example(name: &str) -> String {
    // The test executable and the example share the same Cargo profile.
    let exe = std::env::current_exe().unwrap();
    let profile = exe.parent().unwrap().parent().unwrap();
    profile
        .join("examples")
        .join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
        .to_string_lossy()
        .into_owned()
}

pub fn piped(mut command: Command) -> (KillOnDrop, Arc<dyn DcTransport>) {
    let mut child = KillOnDrop(
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn stdio peer"),
    );
    let input = child.0.stdin.take().unwrap();
    let output = child.0.stdout.take().unwrap();
    let rx = ChildStdout::from_std(output).expect("attach stdout to Tokio");
    let tx = ChildStdin::from_std(input).expect("attach stdin to Tokio");
    (child, Arc::new(StreamDc::new(rx, tx)))
}

fn bridge() -> Command {
    let mut cmd = Command::new("node");
    cmd.arg(format!("{}/oracle/bridge.mjs", root()));
    cmd
}

pub fn client_bridge(port: u16) -> (KillOnDrop, Channel) {
    let mut cmd = bridge();
    cmd.args(["dc-to-http2", "--grpc", &format!("127.0.0.1:{port}")]);
    let (bridge, transport) = piped(cmd);
    (bridge, Channel::new(transport))
}

pub fn server_bridge(name: &str) -> Option<(KillOnDrop, u16)> {
    let binary = example(name);
    if !Path::new(&binary).is_file() {
        oracle_skip(&format!("missing {binary}"));
        return None;
    }
    let mut cmd = bridge();
    cmd.args(["http2-to-dc", "--target-cmd", &binary]);
    Some(listening(cmd, Some("--port"), "http2-to-dc bridge"))
}

pub fn reference(lang: &str) -> Option<(KillOnDrop, u16)> {
    server::reference(&root(), lang)
}

pub fn java_classpath() -> Option<String> {
    let target = format!("{}/oracle/java/target", root());
    let cp_file = format!("{target}/cp.txt");
    if !Path::new(&cp_file).is_file() || !Path::new(&format!("{target}/classes")).is_dir() {
        oracle_skip("java oracle not built (cd oracle/java && mvn package)");
        return None;
    }
    Some(format!(
        "{target}/classes:{}",
        std::fs::read_to_string(cp_file).unwrap().trim()
    ))
}

pub fn echo_channel() -> Option<(KillOnDrop, KillOnDrop, Channel)> {
    let mut cmd = Command::new("java");
    cmd.args(["-cp", &java_classpath()?, "dc.oracle.OracleServer"]);
    let (java, port) = listening(cmd, None, "Java Echo server");
    let (bridge, channel) = client_bridge(port);
    Some((java, bridge, channel))
}

pub fn check_echo_server(name: &str) {
    let Some(cp) = java_classpath() else { return };
    let Some((_bridge, port)) = server_bridge(name) else {
        return;
    };
    let output = Command::new("java")
        .args([
            "-cp",
            &cp,
            "dc.oracle.OracleClient",
            &port.to_string(),
            &format!("{}/fixtures/oracle_scenarios.txt", root()),
        ])
        .output()
        .expect("run Java oracle client");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("ORACLE CLIENT: ALL OK"),
        "oracle client failed:\n{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
