//! One bounded command language shared by the C ABI and Wasm.
use super::{Batch, Config, Reply, Scatter};
use serde::Deserialize;

pub const MAX_REQUEST_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Start {
        config: Config,
    },
    Poll {
        now_ms: u32,
    },
    Cancel {
        now_ms: u32,
    },
    Complete {
        now_ms: u32,
        id: u32,
        code: u8,
        value: Option<i64>,
        #[serde(default)]
        sent_bytes: u32,
        #[serde(default)]
        received_bytes: u32,
    },
}

/// One operation per session. Parse and validate before advancing. Errors
/// are static messages and never include input supplied by the host.
#[derive(Default)]
pub struct Session(Option<Scatter>);

impl Session {
    fn step(&mut self, input: &[u8]) -> Result<Batch, &'static str> {
        if input.len() > MAX_REQUEST_BYTES {
            return Err("command too large");
        }
        let command = serde_json::from_slice(input).map_err(|_| "invalid command")?;
        match (&mut self.0, command) {
            (slot @ None, Command::Start { config }) => {
                let mut planner = Scatter::new(config)?;
                let result = planner.poll(0)?;
                *slot = Some(planner);
                Ok(result)
            }
            (None, _) => Err("start required"),
            (Some(_), Command::Start { .. }) => Err("already started"),
            (Some(p), Command::Poll { now_ms }) => p.poll(now_ms),
            (Some(p), Command::Cancel { now_ms }) => p.cancel(now_ms),
            (
                Some(p),
                Command::Complete {
                    now_ms,
                    id,
                    code,
                    value,
                    sent_bytes,
                    received_bytes,
                },
            ) => p.complete(
                now_ms,
                id,
                Reply {
                    code,
                    value,
                    sent_bytes,
                    received_bytes,
                },
            ),
        }
    }

    pub fn step_json(&mut self, input: &[u8]) -> String {
        match self.step(input) {
            Ok(batch) => serde_json::to_string(&batch).expect("serializable scatter batch"),
            Err(reason) => serde_json::json!({"error":reason}).to_string(),
        }
    }
}
