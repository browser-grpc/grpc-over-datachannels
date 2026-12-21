/* dc_connect.h — C ABI over the dc-connect core.
 *
 * The mux is a sans-io state machine: the host moves
 * DataChannel messages in (dc_connect_mux_on_message)
 * and sends the frames the builders return. Headers JSON
 * for open_stream: {"path":"/pkg.Svc/Method",
 * "kind":"unary"|"streaming","metadata":{"k":["v"]}}.
 *
 * Buffer-writing calls return: >=0 bytes written,
 * -1 null argument, -2 buffer too small (nothing
 * written), -100 internal panic (contained).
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
