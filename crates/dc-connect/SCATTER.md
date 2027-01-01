# Scatter and gather unary calls

Use one planner per logical call. It chooses which targets to call, when to
stop and which responses to keep. The host owns the clients, payloads,
credentials, codecs, timers and actual cancellation handles. No options or
frames change on the wire. A target can be a gRPC, grpc-dc or Connect client.

For example, a read can ask the least loaded replica first, start a second
read after 20 ms and stop the slower read as soon as a replica succeeds.

```rust
use dc_connect::scatter::{Config, Mode, Reply, Scatter};

let mut config = Config::new(Mode::FirstSuccess, 2, 250);
config.idempotent = true;
config.hedge_ms = Some(20);
let mut call = Scatter::new(config)?;
let first = call.poll(0)?;
assert_eq!(first.start[0].target, 0);
assert_eq!(first.wake_ms, Some(20));
let hedge = call.poll(20)?;
let end = call.complete(25, hedge.start[0].id, Reply::default())?;
assert_eq!(end.cancel, [first.start[0].id]);
assert_eq!(end.done.unwrap().code, 0);
# Ok::<(), &'static str>(())
```

## Host contract

Use a single event loop or serialize access. Time starts at zero and
advances in monotonic elapsed milliseconds. Each operation returns a batch.

1. Apply `cancel` first. Abort the identified transport calls and discard
   any later callbacks for those attempt IDs.
2. For each entry in `start`, call client `target` with the remaining
   `timeout_ms`. Keep the real request and response in the application.
   Attempt IDs start at 1 and targets at 0. A retry gets a new ID.
3. On completion pass the attempt ID, numeric gRPC status and optional
   accounting fields back to the planner. Also arm a timer for `wake_ms`,
   an **absolute elapsed time**. Replace the timer after each transition.
   Pass cancellation from the parent to the planner. Apply the returned
   cancellations even when `done` is present.
4. When `done` is non-null, collect responses by the attempt IDs in
   `winners` in the supplied order. Release all other buffers. A failure
   has no winners. A repeated terminal call emits no new actions.

Every operation needs a mode, a target count from 1 to 64 and an overall
timeout from 1 to 86,400,000 ms. Validate and authorize the target list
before calling the planner. The host controls whether a method is safe to
repeat. Canceling a call cannot undo a side effect.

| Mode | Behavior |
| --- | --- |
| `broadcast` | Send the same request to every target. Gather successes in target order. |
| `partition` | Set `items` to a positive 32-bit count. Send each target its half-open `range` of input items. Earlier targets get at most one extra item. Empty partitions never launch. |
| `first_success` | Stop at the first OK. Racing multiple replicas requires `idempotent: true`. Set `hedge_ms` for staggered launches. A failure with no calls left in flight allows immediate failover. |
| `quorum` | Set `quorum` to the number of distinct successful targets required. With `agree: true`, supply equal integer `value` identifiers for equivalent responses. The host decides equivalence. Impossible quorums end with ABORTED. |
| `reduce` | Choose `reduce` from `sum`, `min`, `max`, `count`. Supply an exact integer `value` on success except for count. The result is `done.reduced`. |

Values use the inclusive range ±9,007,199,254,740,991. Sum uses a wider
accumulator and returns OUT_OF_RANGE if the final result exceeds this range.

## Options and diagnostics

- `max_in_flight` defaults to 8 and has a maximum of 64.
  `attempt_timeout_ms` may shorten a single attempt. The overall deadline
  wins a tie with a completion and returns DEADLINE_EXCEEDED.
- `max_attempts` defaults to 1 per target. With `idempotent: true`, up to
  4 attempts may run on UNAVAILABLE or DEADLINE_EXCEEDED. The wait before
  retry is `retry_ms` (default 10). Untried ready targets go first.
- `allow_partial` defaults to false. Enabling it for broadcast, partition
  or reduce permits success after all targets settle if at least one
  succeeded. Parent cancellation and overall timeout still fail.
- `orca` is an optional array in target order. Supply null for unknown
  loads or a decoded ORCA sample with `age_ms` and at least one of
  `cpu_utilization`, `application_utilization` or `mem_utilization`.
  Use nonnegative, finite numbers and memory utilization at most 1.
  Fresh samples sort by the larger of memory and application utilization,
  falling back to CPU when application load is absent. Unknown or stale
  samples come last. `orca_max_age_ms` defaults to 10,000. Ordering never
  changes partition assignment. The host obtains reports from per-RPC
  trailers or the out-of-band service.
- `trace: true` emits per-attempt start, finish and cancel events, suitable
  for child spans under the caller's existing trace. They contain IDs,
  times and status codes. The host propagates trace context to each call.
- `done.outcomes` retains final target statuses and attempt counts. A null
  ID marks an unstarted target or one waiting to retry. `done.stats`
  records launches, retries, hedges, maximum concurrency, successful and
  failed attempts, cancellations and host-reported completed byte counts.
  An attempt timeout counts as a failure and also requests transport abort.

## Native and browser handles

Rust also offers `scatter::Session::step_json`. Native bindings wrap
`dc_scatter_new`, `dc_scatter_step` and `dc_scatter_free`. Wasm exports
`new Scatter()`, `.step(json)` and `.free()`. Feed one JSON object per
step (up to 65,536 UTF-8 bytes). For example, send these three commands
in order on one handle.

```jsonl
{"op":"start","config":{"mode":"first_success","targets":2,"idempotent":true,"timeout_ms":250,"hedge_ms":20}}
{"op":"poll","now_ms":20}
{"op":"complete","now_ms":25,"id":2,"code":0,"sent_bytes":48,"received_bytes":90}
```

Use `{"op":"cancel","now_ms":15}` to stop an in-progress operation.
Invalid commands return an `error` string without changing the session.
The C ABI returns NULL on invalid pointers, oversized input or internal
failure. Copy its borrowed response before advancing or releasing the handle.
Keep transport failure details in the host. Always release the handle.
