/* dc_connect.h — C ABI over the dc-connect core.
 *
 * The mux is a sans-io state machine: the host moves
 * DataChannel messages in (dc_connect_mux_on_message)
 * and sends the frames the builders return. Headers JSON
 * for open_stream: {"path":"/pkg.Svc/Method",
 * "kind":"unary"|"streaming","metadata":{"k":["v"]}}.
 *
 * Buffer-writing calls return: >=0 bytes written,
 * -1 invalid argument, -2 buffer too small (nothing
 * written), -3 adapter rejection, -100 invalid transition or internal failure.
 * On -2, retry the same call on the same mux with a larger
 * buffer. Stream state, ids and output parameters are unchanged.
 *
 * on_message event kinds: 1=headers 2=data 3=end
 * 4=reset 5=unknown-stream. For kinds 1/3/4 the output
 * payload is JSON (headers object / EndStreamResponse /
 * {"code","message"}); for kind 2 it is message bytes.
 */
#ifndef DC_CONNECT_H
#define DC_CONNECT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Optional unary scatter/gather planner, one operation per handle.
 * Use one thread at a time. The input is UTF-8 JSON (up to 65536 bytes).
 * NULL means invalid pointers, size or internal failure. A non-NULL result
 * is JSON, either an action batch or {"error":"..."}. It belongs to the
 * handle until the next call or free. Copy it before advancing. Input must
 * not alias that storage. Dispatch the cancel list before starting calls.
 * See crates/dc-connect/SCATTER.md for command and result fields. */
typedef struct dc_scatter dc_scatter_t;
dc_scatter_t *dc_scatter_new(void);
const char *dc_scatter_step(dc_scatter_t *handle, const uint8_t *json, size_t len);
void dc_scatter_free(dc_scatter_t *handle);

/* Immutable typed transport adapter, constructed from *.connect.json.
 * client=1 for a client, 0 for a server. Returns NULL for invalid bindings.
 * Encode outgoing grpc-dc frames (encode=1), decode incoming Connect mux
 * frames (encode=0). One message per call. Non-overlapping buffers.
 * -3 indicates invalid framing, unsupported features or unbound methods.
 * A -2 result can be retried with a larger buffer. */
typedef struct dc_connect_adapter dc_connect_adapter_t;
dc_connect_adapter_t *dc_connect_adapter_new(const uint8_t *json, size_t len, uint8_t client);
void dc_connect_adapter_free(dc_connect_adapter_t *handle);
int64_t dc_connect_adapter_frame(const dc_connect_adapter_t *handle, uint8_t encode,
                                 const uint8_t *frame, size_t len, uint8_t *out, size_t cap);

/* Optional blocking native dispatch. Each successful read transfers one
 * owned buffer to the core. read returns -2 for timeout, -1 on disconnect.
 * For gRPC-DC only, -3 transfers an owned four-byte big-endian stream ID
 * after a complete, verified oversized DATA frame has been discarded.
 * timeout_ms is relative, negative for no deadline. Host must allow one
 * reader and one sender at once. Its allocator pair works on any thread.
 * Configure handlers before serving. The context must be safe for parallel
 * callbacks and live until serve returns or the client is freed. */
typedef struct dc_dispatch dc_dispatch_t;
typedef struct {
    void *ctx;
    int (*send)(void *, const uint8_t *, size_t);
    int (*read)(void *, int64_t timeout_ms, uint8_t **, size_t *);
    uint8_t *(*alloc)(size_t);
    void (*release)(uint8_t *);
} dc_dispatch_host;
typedef void (*dc_dispatch_handler)(void *, const dc_dispatch_t *, uint32_t);
int64_t dc_dispatch_serve(const dc_dispatch_host *, size_t max_calls,
                          uint8_t connect, void *ctx, dc_dispatch_handler);
dc_dispatch_t *dc_dispatch_client(const dc_dispatch_host *, size_t max_calls,
                                  const uint8_t *binding, size_t binding_len);
void dc_dispatch_free(dc_dispatch_t *client);
/* Open returns the positive stream id, -1 for a full/invalid dispatcher,
 * or -2 if this connection has already closed. Release after the last IO. */
int64_t dc_dispatch_open(const dc_dispatch_t *client);
void dc_dispatch_release(const dc_dispatch_t *client, uint32_t id);
int64_t dc_dispatch_send(const dc_dispatch_t *, uint32_t id, const uint8_t *, size_t);
/* Borrowed DATA path. The synchronous callback receives the original host
 * context and writes (prefix, payload) as one message, returning zero on
 * success. A NULL payload is valid only at length zero. Do not reenter
 * the same writer. The existing host layout and send function are unchanged. */
typedef int (*dc_dispatch_write_parts)(void *, const uint8_t *, size_t, const uint8_t *, size_t);
int64_t dc_dispatch_send_data(const dc_dispatch_t *, uint32_t id,
                              const uint8_t *, size_t, dc_dispatch_write_parts);
int64_t dc_dispatch_recv(const dc_dispatch_t *, uint32_t id, int64_t timeout_ms,
                         uint8_t **out, size_t *len);

typedef struct dc_connect_mux dc_connect_mux_t;

dc_connect_mux_t *dc_connect_mux_new(uint8_t client_side);
void dc_connect_mux_free(dc_connect_mux_t *h);

/* Returns the headers frame; *out_stream gets the id. */
int64_t dc_connect_mux_open_stream(dc_connect_mux_t *h,
                                   const char *headers_json,
                                   uint32_t *out_stream,
                                   uint8_t *out, size_t cap);
int64_t dc_connect_mux_data(dc_connect_mux_t *h, uint32_t stream,
                              const uint8_t *payload, size_t len,
                              uint8_t *out, size_t cap);
/* The first request half-close may cross an early response end.
 * It does not reopen the call. Duplicate half-closes and requests
 * closed by reset or transport shutdown are rejected. */
int64_t dc_connect_mux_half_close(dc_connect_mux_t *h, uint32_t stream,
                                  uint8_t *out, size_t cap);
/* Terminal end-stream (responding side). end_json is an
 * EndStreamResponse JSON object ("{}" for clean end). */
int64_t dc_connect_mux_end(dc_connect_mux_t *h, uint32_t stream,
                           const char *end_json,
                           uint8_t *out, size_t cap);
int64_t dc_connect_mux_reset(dc_connect_mux_t *h, uint32_t stream,
                             uint8_t code, const char *message,
                             uint8_t *out, size_t cap);

enum {
    DC_CONNECT_SERVER_DECODE = 0,
    DC_CONNECT_SERVER_ENCODE = 1,
    DC_CONNECT_SERVER_REJECT = 2
};
/* Use with a server mux and an endpoint that owns its service table.
 * DECODE a request or ENCODE a reply. A -2 retry never advances the mux.
 * On DECODE failure (-3), REJECT the same input to get a Connect reset
 * to DECODE locally and send to the peer. REJECT does not mutate state.
 * A return of 0 in any mode means there is nothing to forward. */
int64_t dc_connect_mux_server_frame(dc_connect_mux_t *h, uint8_t mode,
                                   const uint8_t *frame, size_t len,
                                   uint8_t *out, size_t cap);

/* Consume one peer message. On success returns the
 * event payload length written to out, sets *out_stream
 * and *out_kind. */
int64_t dc_connect_mux_on_message(dc_connect_mux_t *h,
                                  const uint8_t *bytes, size_t len,
                                  uint32_t *out_stream, uint8_t *out_kind,
                                  uint8_t *out, size_t cap);

/* Close the mux: writes the still-live stream ids (u32
 * each) to out; returns the stream count, or -2 if cap
 * (in streams) is too small. */
int64_t dc_connect_mux_on_close(dc_connect_mux_t *h,
                                uint32_t *out_ids, size_t cap_ids);

/* Standalone envelope helpers. */
int64_t dc_connect_envelope_encode(uint8_t flags,
                                   const uint8_t *payload, size_t len,
                                   uint8_t *out, size_t cap);
int64_t dc_connect_end_stream_json(uint8_t code, const char *message,
                                   uint8_t *out, size_t cap);

/* Connect code helpers: returns static string or NULL. */
const char *dc_connect_code_string(uint8_t code);
int32_t dc_connect_code_from_string(const char *s);
uint16_t dc_connect_code_http_status(uint8_t code);

#ifdef __cplusplus
}
#endif

#endif
