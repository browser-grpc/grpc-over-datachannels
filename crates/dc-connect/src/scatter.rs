//! Bounded, transport-independent fan-out of unary calls. Hosts own messages,
//! authentication and cancellation handles. Times are monotonic milliseconds
//! elapsed since the operation began. Each attempt has a distinct local ID.

use crate::status::code;
use serde::{Deserialize, Serialize};

pub const MAX_TARGETS: usize = 64;
mod json;
pub use json::{Session, MAX_REQUEST_BYTES};
const MAX_MS: u32 = 86_400_000;
const SAFE_INT: i64 = (1 << 53) - 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Broadcast,
    Partition,
    FirstSuccess,
    Quorum,
    Reduce,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reduction {
    Count,
    Min,
    Max,
    Sum,
}

/// A host-decoded ORCA report. Absent or stale reports sort last. Among
/// fresh reports, prefer the lower maximum of application (CPU fallback)
/// and memory utilization. Equal scores retain input order.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Orca {
    pub cpu_utilization: Option<f64>,
    pub mem_utilization: Option<f64>,
    pub application_utilization: Option<f64>,
    pub age_ms: u32,
}

impl Orca {
    fn score(&self) -> f64 {
        self.application_utilization
            .or(self.cpu_utilization)
            .unwrap_or_default()
            .max(self.mem_utilization.unwrap_or_default())
    }

    fn valid(&self) -> bool {
        let values = [
            self.cpu_utilization,
            self.mem_utilization,
            self.application_utilization,
        ];
        values.iter().any(Option::is_some)
            && values
                .into_iter()
                .flatten()
                .all(|v| v.is_finite() && v >= 0.0)
            && self.mem_utilization.unwrap_or_default() <= 1.0
    }
}

const fn default_parallelism() -> u16 {
    8
}
const fn default_attempts() -> u8 {
    1
}
const fn default_retry() -> u32 {
    10
}
const fn default_freshness() -> u32 {
    10_000
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub mode: Mode,
    pub targets: u16,
    pub timeout_ms: u32,
    #[serde(default = "default_parallelism")]
    pub max_in_flight: u16,
    #[serde(default = "default_attempts")]
    pub max_attempts: u8,
    #[serde(default)]
    pub idempotent: bool,
    #[serde(default)]
    pub attempt_timeout_ms: Option<u32>,
    #[serde(default)]
    pub hedge_ms: Option<u32>,
    #[serde(default = "default_retry")]
    pub retry_ms: u32,
    #[serde(default)]
    pub allow_partial: bool,
    #[serde(default)]
    pub items: u32,
    #[serde(default)]
    pub quorum: u16,
    #[serde(default)]
    pub agree: bool,
    #[serde(default)]
    pub reduce: Option<Reduction>,
    #[serde(default)]
    pub orca: Vec<Option<Orca>>,
    #[serde(default = "default_freshness")]
    pub orca_max_age_ms: u32,
    #[serde(default)]
    pub trace: bool,
}

impl Config {
    pub fn new(mode: Mode, targets: u16, timeout_ms: u32) -> Self {
        Self {
            mode,
            targets,
            timeout_ms,
            max_in_flight: default_parallelism(),
            max_attempts: default_attempts(),
            retry_ms: default_retry(),
            idempotent: false,
            attempt_timeout_ms: None,
            hedge_ms: None,
            allow_partial: false,
            items: 0,
            quorum: 0,
            agree: false,
            reduce: None,
            orca: Vec::new(),
            orca_max_age_ms: default_freshness(),
            trace: false,
        }
    }

    fn check(&self) -> Result<(), &'static str> {
        if !(1..=MAX_TARGETS).contains(&usize::from(self.targets))
            || !(1..=MAX_TARGETS).contains(&usize::from(self.max_in_flight))
            || !(1..=4).contains(&self.max_attempts)
        {
            return Err("invalid targets, max_in_flight or max_attempts");
        }
        if !(1..=MAX_MS).contains(&self.timeout_ms)
            || self
                .attempt_timeout_ms
                .is_some_and(|ms| ms == 0 || ms > self.timeout_ms)
            || self.retry_ms > MAX_MS
        {
            return Err("invalid timeout or retry delay");
        }
        if (self.max_attempts > 1 || (self.mode == Mode::FirstSuccess && self.targets > 1))
            && !self.idempotent
        {
            return Err("retries and racing require idempotent calls");
        }
        if let Some(delay) = self.hedge_ms {
            if self.mode != Mode::FirstSuccess
                || !self.idempotent
                || delay == 0
                || delay >= self.timeout_ms
                || self.max_in_flight < 2
                || self.targets < 2
            {
                return Err("invalid hedge");
            }
        }
        if self.mode == Mode::Quorum {
            if !(1..=self.targets).contains(&self.quorum) {
                return Err("invalid quorum");
            }
        } else if self.quorum != 0 || self.agree {
            return Err("quorum options require quorum mode");
        }
        if (self.mode == Mode::Partition) != (self.items > 0)
            || (self.mode == Mode::Reduce) != self.reduce.is_some()
            || (self.allow_partial && matches!(self.mode, Mode::FirstSuccess | Mode::Quorum))
        {
            return Err("options do not match mode");
        }
        if (!self.orca.is_empty() && self.orca.len() != self.targets as usize)
            || self.orca.iter().flatten().any(|report| !report.valid())
        {
            return Err("invalid ORCA reports");
        }
        Ok(())
    }

    fn needs_value(&self) -> bool {
        self.agree
            || matches!(
                self.reduce,
                Some(Reduction::Max | Reduction::Min | Reduction::Sum)
            )
    }
}

/// The host keeps the typed response indexed by attempt ID. Value is an
/// optional exact integer for a reduction, or a host-defined agreement class.
#[derive(Default, Clone, Copy, Debug)]
pub struct Reply {
    pub code: u8,
    pub value: Option<i64>,
    pub sent_bytes: u32,
    pub received_bytes: u32,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Start {
    pub id: u32,
    pub target: u16,
    pub attempt: u8,
    pub timeout_ms: u32,
    /// Half-open input interval. Independent of launch order and retries.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<[u32; 2]>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Stats {
    pub launched: u32,
    pub succeeded: u32,
    pub failed: u32,
    pub canceled: u32,
    pub retries: u32,
    pub hedges: u32,
    pub peak_active: u16,
    pub sent_bytes: u64,
    pub received_bytes: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Outcome {
    pub target: u16,
    pub id: Option<u32>,
    pub attempts: u8,
    pub code: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Summary {
    pub code: u8,
    pub elapsed_ms: u32,
    pub partial: bool,
    pub outcomes: Vec<Outcome>,
    /// IDs of successful attempts selected for the result in input order.
    pub winners: Vec<u32>,
    pub reduced: Option<i64>,
    pub stats: Stats,
}

/// Events contain no endpoint names, headers, payloads or vote values.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Trace {
    pub event: &'static str,
    pub now_ms: u32,
    pub target: u16,
    pub id: u32,
    pub attempt: u8,
    pub code: Option<u8>,
}

#[derive(Default, Debug, Serialize)]
pub struct Batch {
    pub start: Vec<Start>,
    /// Stop these calls before launching the new ones.
    pub cancel: Vec<u32>,
    /// Next absolute elapsed time to poll if no call completes earlier.
    pub wake_ms: Option<u32>,
    pub done: Option<Summary>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub trace: Vec<Trace>,
}

#[derive(Clone, Copy, Debug)]
enum State {
    Ready(u32),
    Active(u32),
    Finished(u8),
}

struct Slot {
    id: u32,
    attempts: u8,
    state: State,
    value: Option<i64>,
}

pub struct Scatter {
    config: Config,
    slots: Vec<Slot>,
    now: u32,
    active: u16,
    next_hedge: u32,
    stats: Stats,
    done: Option<Summary>,
}

enum Input {
    Poll,
    Cancel,
    Complete(u32, Reply),
}

impl Scatter {
    pub fn new(config: Config) -> Result<Self, &'static str> {
        config.check()?;
        let n = match config.mode {
            Mode::Partition => config.items.min(config.targets as u32),
            _ => config.targets as u32,
        };
        let slots = (0..n)
            .map(|_| Slot {
                id: 0,
                attempts: 0,
                state: State::Ready(0),
                value: None,
            })
            .collect();
        Ok(Self {
            config,
            slots,
            now: 0,
            next_hedge: 0,
            active: 0,
            stats: Stats::default(),
            done: None,
        })
    }

    pub fn poll(&mut self, now_ms: u32) -> Result<Batch, &'static str> {
        self.advance(now_ms, Input::Poll)
    }

    pub fn complete(&mut self, now_ms: u32, id: u32, reply: Reply) -> Result<Batch, &'static str> {
        self.advance(now_ms, Input::Complete(id, reply))
    }

    pub fn cancel(&mut self, now_ms: u32) -> Result<Batch, &'static str> {
        self.advance(now_ms, Input::Cancel)
    }

    fn trace(&self, out: &mut Batch, i: usize, event: &'static str, code: Option<u8>) {
        if self.config.trace {
            let slot = &self.slots[i];
            out.trace.push(Trace {
                event,
                now_ms: self.now,
                target: i as u16,
                id: slot.id,
                attempt: slot.attempts,
                code,
            });
        }
    }

    fn advance(&mut self, now: u32, input: Input) -> Result<Batch, &'static str> {
        let mut out = Batch::default();
        if self.done.is_some() {
            out.done = self.done.clone();
            return Ok(out);
        }
        if now < self.now {
            return Err("elapsed time moved backwards");
        }
        if let Input::Complete(id, reply) = input {
            if id == 0 || id > self.stats.launched {
                return Err("unknown attempt");
            }
            let live = now < self.config.timeout_ms
                && self
                    .slots
                    .iter()
                    .any(|s| s.id == id && matches!(s.state, State::Active(until) if now < until));
            if live
                && (reply.code > code::UNAUTHENTICATED
                    || reply
                        .value
                        .is_some_and(|v| !(-SAFE_INT..=SAFE_INT).contains(&v))
                    || (reply.code == code::OK
                        && self.config.needs_value()
                        && reply.value.is_none()))
            {
                return Err("invalid status or result value");
            }
        }
        self.now = now;
        // The absolute deadline wins ties, including a completion at that instant.
        if now >= self.config.timeout_ms {
            self.stop(&mut out, code::DEADLINE_EXCEEDED, None);
        } else if matches!(input, Input::Cancel) {
            self.stop(&mut out, code::CANCELED, None);
        } else {
            for i in 0..self.slots.len() {
                if let State::Active(until) = self.slots[i].state {
                    let id = self.slots[i].id;
                    if now >= until {
                        out.cancel.push(id);
                        self.finish(
                            &mut out,
                            i,
                            Reply {
                                code: code::DEADLINE_EXCEEDED,
                                ..Reply::default()
                            },
                        );
                    } else if let Input::Complete(last, reply) = input {
                        if id == last {
                            self.finish(&mut out, i, reply);
                        }
                    }
                }
            }
            if let Some((status, vote)) = self.decision() {
                self.stop(&mut out, status, vote);
            } else {
                self.schedule(&mut out);
            }
        }
        Ok(out)
    }

    fn finish(&mut self, out: &mut Batch, i: usize, reply: Reply) {
        self.trace(out, i, "finish", Some(reply.code));
        self.active -= 1;
        self.stats.sent_bytes += u64::from(reply.sent_bytes);
        self.stats.received_bytes += u64::from(reply.received_bytes);
        let slot = &mut self.slots[i];
        if reply.code == code::OK {
            self.stats.succeeded += 1;
            slot.value = reply.value;
        } else {
            self.stats.failed += 1;
            if matches!(reply.code, code::UNAVAILABLE | code::DEADLINE_EXCEEDED)
                && slot.attempts < self.config.max_attempts
            {
                slot.state = State::Ready(self.now + self.config.retry_ms);
                return;
            }
        }
        slot.state = State::Finished(reply.code);
    }

    // A quorum counts distinct targets, never attempts. Optional agreement
    // classes avoid retaining or serializing the actual application payloads.
    fn decision(&self) -> Option<(u8, Option<i64>)> {
        let successes = self.stats.succeeded as usize;
        let mut left = 0;
        let mut failure = None;
        for slot in &self.slots {
            match slot.state {
                State::Finished(code::OK) => {}
                State::Finished(status) => {
                    failure.get_or_insert(status);
                }
                _ => left += 1,
            }
        }
        match self.config.mode {
            Mode::FirstSuccess if successes > 0 => return Some((code::OK, None)),
            Mode::Quorum => {
                let need = self.config.quorum as usize;
                let (best, vote) = if self.config.agree {
                    let mut counts = std::collections::BTreeMap::new();
                    for value in self.slots.iter().filter_map(|s| s.value) {
                        *counts.entry(value).or_insert(0usize) += 1;
                    }
                    counts
                        .into_iter()
                        .map(|(v, n)| (n, Some(v)))
                        .max()
                        .unwrap_or_default()
                } else {
                    (successes, None)
                };
                if best >= need {
                    return Some((code::OK, vote));
                }
                if best + left < need {
                    return Some((code::ABORTED, None));
                }
            }
            _ => {}
        }
        if left > 0 {
            return None;
        }
        let code = if self.config.allow_partial && successes > 0 {
            code::OK
        } else {
            failure.unwrap_or(code::OK)
        };
        Some((code, None))
    }

    fn score(&self, i: usize) -> f64 {
        self.config
            .orca
            .get(i)
            .copied()
            .flatten()
            .filter(|r| {
                u64::from(r.age_ms) + u64::from(self.now) <= u64::from(self.config.orca_max_age_ms)
            })
            .map(|r| r.score())
            .unwrap_or(f64::INFINITY)
    }

    fn schedule(&mut self, out: &mut Batch) {
        let mut wake = self.config.timeout_ms;
        for slot in &self.slots {
            if let State::Active(until) = slot.state {
                wake = wake.min(until);
            }
        }
        while self.active < self.config.max_in_flight {
            let mut next = None;
            let mut ready = self.config.timeout_ms;
            for (i, slot) in self.slots.iter().enumerate() {
                let State::Ready(at) = slot.state else {
                    continue;
                };
                if at > self.now {
                    ready = ready.min(at);
                    continue;
                }
                // Prefer targets not yet tried. Ties preserve target order.
                let key = (slot.attempts, self.score(i));
                if next.is_none_or(|(_, old)| key < old) {
                    next = Some((i, key));
                }
            }
            let gate = if self.active == 0 {
                self.now
            } else {
                self.next_hedge
            };
            if gate > self.now || next.is_none() {
                wake = wake.min(if next.is_some() {
                    gate
                } else {
                    ready.max(gate)
                });
                break;
            }
            let i = next.unwrap().0;
            let timeout = self
                .config
                .attempt_timeout_ms
                .unwrap_or(self.config.timeout_ms)
                .min(self.config.timeout_ms - self.now);
            let until = self.now + timeout;
            wake = wake.min(until);
            if let Some(delay) = self.config.hedge_ms {
                if self.active > 0 {
                    self.stats.hedges += 1;
                }
                self.next_hedge = self.now + delay;
            }
            let n = self.slots.len() as u32;
            let slot = &mut self.slots[i];
            self.stats.launched += 1;
            self.active += 1;
            self.stats.peak_active = self.stats.peak_active.max(self.active);
            if slot.attempts > 0 {
                self.stats.retries += 1;
            }
            slot.id = self.stats.launched;
            slot.attempts += 1;
            slot.state = State::Active(until);
            let range = (self.config.mode == Mode::Partition).then(|| {
                let width = self.config.items / n;
                let extra = self.config.items % n;
                let boundary = |index: u32| index * width + index.min(extra);
                [boundary(i as u32), boundary(i as u32 + 1)]
            });
            out.start.push(Start {
                id: slot.id,
                target: i as u16,
                attempt: slot.attempts,
                timeout_ms: timeout,
                range,
            });
            self.trace(out, i, "start", None);
        }
        out.wake_ms = Some(wake);
    }

    fn stop(&mut self, out: &mut Batch, mut status: u8, vote: Option<i64>) {
        let mut winners = Vec::new();
        let mut outcomes = Vec::with_capacity(self.slots.len());
        for (i, slot) in self.slots.iter().enumerate() {
            let reason = if status == code::DEADLINE_EXCEEDED {
                status
            } else {
                code::CANCELED
            };
            let (id, code) = match slot.state {
                State::Finished(result) => {
                    if result == code::OK && (vote.is_none() || slot.value == vote) {
                        winners.push(slot.id);
                    }
                    (Some(slot.id), result)
                }
                State::Active(_) => {
                    out.cancel.push(slot.id);
                    self.stats.canceled += 1;
                    self.trace(out, i, "cancel", Some(reason));
                    (Some(slot.id), reason)
                }
                State::Ready(_) => (None, reason),
            };
            outcomes.push(Outcome {
                target: i as u16,
                id,
                attempts: slot.attempts,
                code,
            });
        }
        let partial = self.stats.succeeded > 0
            && (self.stats.succeeded as usize) < self.slots.len()
            && !matches!(self.config.mode, Mode::FirstSuccess | Mode::Quorum);
        let mut reduced = None;
        if status == code::OK {
            let values = self.slots.iter().filter_map(|slot| slot.value);
            reduced = match self.config.reduce {
                Some(Reduction::Min) => values.min(),
                Some(Reduction::Max) => values.max(),
                Some(Reduction::Count) => Some(i64::from(self.stats.succeeded)),
                Some(Reduction::Sum) => {
                    // At most 64 exact 53-bit integers fit in i64 even if
                    // intermediate sums exceed the JSON safe-integer range.
                    let sum = values.sum::<i64>();
                    if (-SAFE_INT..=SAFE_INT).contains(&sum) {
                        Some(sum)
                    } else {
                        status = code::OUT_OF_RANGE;
                        None
                    }
                }
                None => None,
            };
        }
        if status != code::OK {
            // Successful subcalls remain visible in outcomes, but no
            // application result is selected on conflict or failure.
            winners.clear();
        }
        self.active = 0;
        let result = Summary {
            code: status,
            elapsed_ms: self.now,
            outcomes,
            winners,
            partial,
            reduced,
            stats: self.stats,
        };
        self.done = Some(result.clone());
        out.done = Some(result);
    }
}
