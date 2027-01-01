//! Own the reference server before probing readiness, even on test failure.
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

// Serialise the interval between choosing a port and observing a listener.
static BIND: Mutex<()> = Mutex::new(());

#[track_caller]
pub fn oracle_skip(reason: &str) {
    if std::env::var_os("GRPC_DC_REQUIRE_ORACLE").is_some() {
        panic!("oracle required but unavailable: {reason}");
    }
    eprintln!("skip: {reason}");
}

pub struct KillOnDrop(pub(super) Child);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        if let Ok(Some(_)) = self.0.try_wait() {
            return;
        }
        // The Node bridge handles TERM by closing its spawned target too.
        #[cfg(unix)]
        {
            let _ = Command::new("kill")
                .args(["-TERM", &self.0.id().to_string()])
                .status();
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = self.0.try_wait() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub(super) fn listening(mut cmd: Command, flag: Option<&str>, what: &str) -> (KillOnDrop, u16) {
    let _bind = BIND.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    if let Some(flag) = flag {
        cmd.arg(flag);
    }
    // Own the process before checking readiness so failures also reap it.
    let mut server = KillOnDrop(
        cmd.arg(port.to_string())
            .stdin(Stdio::null())
            .spawn()
            .unwrap_or_else(|e| panic!("spawn {what}: {e}")),
    );
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Some(status) = server.0.try_wait().unwrap() {
            panic!("{what} exited before listening: {status}");
        }
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return (server, port);
        }
        assert!(Instant::now() < deadline, "{what} did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub fn reference(root: &str, lang: &str) -> Option<(KillOnDrop, u16)> {
    reference_with_args(root, lang, &[])
}

pub fn reference_with_args(root: &str, lang: &str, args: &[&str]) -> Option<(KillOnDrop, u16)> {
    let binary = format!("{root}/oracle/{lang}-interop/interop-server");
    if !Path::new(&binary).is_file() {
        oracle_skip(&format!("missing {binary}"));
        return None;
    }
    let mut cmd = Command::new(&binary);
    cmd.args(args).stdout(Stdio::null());
    let flag = if lang == "dart" { "--port" } else { "-port" };
    Some(listening(cmd, Some(flag), &binary))
}
