//! Interop oracle: the generated Rust TestService client and
//! server graded against the reference implementations through
//! the bridge, mirroring the JS/Go/Python interop suites.
//!
//! Client direction: Rust client -> bridge (dc-to-http2) ->
//! reference grpc-go TestService server (with ORCA service):
//! empty/large unary, orca_per_rpc, orca_oob; and the same
//! empty/large unary cases against the reference grpc-dart
//! (package:grpc) TestService server, which registers no ORCA
//! service.
//! Server direction: official grpc-java client (and the
//! grpc-go client for ORCA, which the Java client cannot
//! grade, and the grpc-dart client over the shared cases)
//! -> bridge (http2-to-dc) -> Rust interop server:
//! the four compressed cases plus sanity cases.
//!
//! Skips when the oracle binaries are not built (Dockerfile.ci
//! builds them).

#[path = "../examples/interop_server_stdio/pb_glue.rs"]
mod pb;

#[path = "oracle_support/interop.rs"]
mod interop;

use std::process::Command;

pub mod oracle_support;

use oracle_support::{client_bridge, java_classpath, oracle_skip, reference, root, KillOnDrop};

fn server_channel(lang: &str) -> Option<(KillOnDrop, KillOnDrop, grpc_dc::Channel)> {
    let (server, port) = reference(lang)?;
    let (bridge, channel) = client_bridge(port);
    Some((server, bridge, channel))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rust_client_calls_go_reference_server() {
    let Some((_server, _bridge, channel)) = server_channel("go") else {
        return;
    };
    interop::check_unary(&channel).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rust_client_calls_dart_reference_server() {
    let Some((_server, _bridge, channel)) = server_channel("dart") else {
        return;
    };
    interop::check_unary(&channel).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rust_client_orca_against_go_reference_server() {
    let Some((_server, _bridge, channel)) = server_channel("go") else {
        return;
    };
    interop::check_orca(&channel).await;
}

fn run_case(client_cmd: &[&str], case: &str) {
    let mut cmd = Command::new(client_cmd[0]);
    cmd.args(&client_cmd[1..]);
    // The Java client spells it --test_case=, the Go and Dart
    // clients -test_case <case>.
    if client_cmd[0] == "java" {
        cmd.arg(format!("--test_case={case}"));
    } else {
        cmd.arg("-test_case").arg(case);
        if case.starts_with("orca") {
            // Upstream runs the ORCA cases through the test LB
            // policy that surfaces per-RPC load reports.
            cmd.arg("-service_config_json")
                .arg("{ \"loadBalancingConfig\": [{ \"test_backend_metrics_load_balancer\": {} }]}");
        }
    }
    let output = cmd
        .output()
        .unwrap_or_else(|e| panic!("spawn client for {case}: {e}"));
    assert!(
        output.status.success(),
        "case {case} failed: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    if client_cmd[0].contains("dart-interop") {
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("Test completed."),
            "dart case {case}: unexpected output: {stdout}\n{}",
            String::from_utf8_lossy(&output.stderr),
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn official_clients_call_rust_server() {
    let root = root();
    let Some((_bridge, port)) = oracle_support::server_bridge("interop_server_stdio") else { return };

    if let Some(cp) = java_classpath() {
        let port_arg = format!("--server_port={port}");
        let java: Vec<&str> = vec![
            "java",
            "-cp",
            &cp,
            "io.grpc.testing.integration.TestServiceClient",
            "--server_host=127.0.0.1",
            &port_arg,
            "--use_tls=false",
        ];
        let java_refs = java;
        for case in [
            "empty_unary",
            "large_unary",
            "ping_pong",
            "client_compressed_unary",
            "client_compressed_streaming",
            "server_compressed_unary",
            "server_compressed_streaming",
        ] {
            run_case(&java_refs, case);
        }
    }

    // ORCA server direction is graded with the grpc-go client
    // (the Java client's ORCA report capture does not work
    // against any server; see oracle/interop/README.md).
    let go_client = format!("{root}/oracle/go-interop/interop-client");
    if std::path::Path::new(&go_client).exists() {
        let port_arg = format!("-server_port={port}");
        let go: Vec<&str> = vec![go_client.as_str(), "-server_host=127.0.0.1", &port_arg];
        let go_refs = go;
        for case in ["orca_per_rpc", "orca_oob"] {
            run_case(&go_refs, case);
        }
    }

    let dart_client = format!("{root}/oracle/dart-interop/interop-client");
    if !std::path::Path::new(&dart_client).exists() {
        oracle_skip("dart interop client not built (oracle/dart-interop)");
    } else {
        let port_arg = port.to_string();
        let dart: Vec<&str> = vec![
            dart_client.as_str(),
            "-server_host",
            "127.0.0.1",
            "-server_port",
            &port_arg,
        ];
        let dart_refs = dart;
        for case in [
            "empty_unary",
            "large_unary",
            "client_streaming",
            "server_streaming",
            "ping_pong",
            "empty_stream",
            "custom_metadata",
            "status_code_and_message",
            "special_status_message",
            "unimplemented_method",
            "unimplemented_service",
            "cancel_after_begin",
            "cancel_after_first_response",
            "timeout_on_sleeping_server",
        ] {
            run_case(&dart_refs, case);
        }
    }
}
