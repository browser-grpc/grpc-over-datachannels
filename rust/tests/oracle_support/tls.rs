//! Ephemeral localhost certificate for native TLS integration tests.
use std::{fs, path::PathBuf, process::Command};

pub struct Identity {
    dir: PathBuf,
    pub cert: PathBuf,
    pub key: PathBuf,
}

impl Identity {
    pub fn new() -> Self {
        let out = Command::new("mktemp")
            .args(["-d", "-t", "grpc-dc-h2.XXXXXXXX"])
            .output()
            .expect("create private TLS test directory");
        assert!(out.status.success());
        let dir = PathBuf::from(std::str::from_utf8(&out.stdout).unwrap().trim_end());
        let id = Self {
            cert: dir.join("cert.pem"),
            key: dir.join("key.pem"),
            dir,
        };
        let out = Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=localhost",
                "-addext",
                "basicConstraints=critical,CA:FALSE",
                "-addext",
                "subjectAltName=DNS:localhost",
                "-keyout",
            ])
            .arg(&id.key)
            .arg("-out")
            .arg(&id.cert)
            .output()
            .expect("openssl for HTTP/2 TLS tests");
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        id
    }
}

impl Drop for Identity {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}
