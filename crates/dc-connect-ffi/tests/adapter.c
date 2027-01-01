#include "dc_connect.h"
#include "dc_session.h"
#include <assert.h>
#include <string.h>

static const uint8_t msg[] = {2,0,0,0,1,0,0,0,2,0,42};
static const uint8_t mux[] = {0,0,0,1,0,0,0,0,2,0,42};

static void test_server_mux(void) {
    dc_connect_mux_t *client = dc_connect_mux_new(1);
    dc_connect_mux_t *server = dc_connect_mux_new(0);
    uint8_t wire[256], decoded[256];
    uint32_t stream = 0;
    assert(client && server);
    int64_t n = dc_connect_mux_open_stream(client, "{\"path\":\"/example.Echo/Call\"}",
                                          &stream, wire, sizeof(wire));
    assert(n > 0 && stream == 1);
    assert(dc_connect_mux_server_frame(NULL, 0, wire, n, decoded, sizeof(decoded)) == -1);
    assert(dc_connect_mux_server_frame(server, 3, wire, n, decoded, sizeof(decoded)) == -1);
    assert(dc_connect_mux_server_frame(client, 0, wire, n, decoded, sizeof(decoded)) == -3);
    /* Neither a short buffer nor a malformed input may open a stream. */
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_DECODE, wire, n, decoded, 1) == -2);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_DECODE, wire, n - 1, decoded, sizeof(decoded)) == -3);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_REJECT, wire, n - 1, decoded, 1) == -2);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_REJECT, wire, n - 1, decoded, sizeof(decoded)) > 9);
    assert(decoded[3] == stream && decoded[4] == 7);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_DECODE, wire, n, decoded, sizeof(decoded)) > 9);
    assert(decoded[0] == 1 && decoded[4] == stream);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_DECODE, wire, n, decoded, sizeof(decoded)) == -3);

    const uint8_t headers[] = {1,0,0,0,1,0,0,0,2,'{','}'};
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_ENCODE, headers, sizeof(headers), wire, sizeof(wire)) == 0);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_DECODE, mux, sizeof(mux), decoded, sizeof(decoded)) == sizeof(msg));
    assert(memcmp(decoded, msg, sizeof(msg)) == 0);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_ENCODE, msg, sizeof(msg), wire, sizeof(wire)) == sizeof(mux));
    assert(memcmp(wire, mux, sizeof(mux)) == 0);

    /* Retry early trailers, then consume exactly one crossing request end. */
    const uint8_t status[] = {3,0,0,0,1,0,0,0,10,'{','"','c','o','d','e','"',':','0','}'};
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_ENCODE, status, sizeof(status), wire, 1) == -2);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_ENCODE, status, sizeof(status), wire, sizeof(wire)) == 11);
    assert(wire[3] == stream && wire[4] == 2 && memcmp(wire + 9, "{}", 2) == 0);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_ENCODE, status, sizeof(status), wire, sizeof(wire)) == -3);
    n = dc_connect_mux_half_close(client, stream, wire, sizeof(wire));
    assert(n > 0);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_DECODE, wire, n, decoded, sizeof(decoded)) == 0);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_DECODE, wire, n, decoded, sizeof(decoded)) == -3);
    assert(dc_connect_mux_server_frame(server, DC_CONNECT_SERVER_REJECT, wire, n, decoded, sizeof(decoded)) == 0);
    dc_connect_mux_free(server);
    dc_connect_mux_free(client);
}

static void test_control(void) {
    static const uint8_t ns[] = "99999999n";
    static const uint8_t tp[] = "01-0123456789abcdef0123456789abcdef-23456789abcdef01-03-extra";
    uint32_t nanos = 42;
    uint8_t buf[11] = {42};
    assert(dc_control_timeout_ms(ns, 9) == 100);
    assert(dc_control_timeout_ms(NULL, 1) == -1);
    assert(dc_control_timeout_ms(ns, SIZE_MAX) == -1);
    assert(dc_control_timeout_parts(ns, 9, NULL) == -1);
    assert(dc_control_timeout_parts(ns, 8, &nanos) == -1 && nanos == 42);
    assert(dc_control_timeout_parts(ns, 9, &nanos) == 0 && nanos == 99999999);
    assert(dc_control_timeout_parts((const uint8_t *)"99999999H", 9, &nanos) == 359999996400LL && nanos == 0);
    assert(dc_control_timeout_encode(UINT64_MAX, NULL, 10) == 0);
    assert(dc_control_timeout_encode(UINT64_MAX, buf, 9) == 0 && buf[0] == 42);
    buf[10] = 99;
    assert(dc_control_timeout_encode(UINT64_MAX, buf, 10) == 9 && buf[10] == 99);
    assert(!strcmp((char *)buf, "99999999H"));
    assert(dc_control_timeout_encode(100000001, buf, 10) == 7 && !strcmp((char *)buf, "100001S"));
    assert(dc_control_traceparent(tp, sizeof(tp) - 1) == 1);
    assert(dc_control_traceparent(tp, 54) == -1);
    assert(dc_control_traceparent(NULL, 55) == -1);
    assert(dc_control_traceparent(tp, SIZE_MAX) == -1);
    const uint8_t data[] = {2, 0x87, 0x65, 0x43, 0x21, 1, 0, 0, 0};
    memset(buf, 42, sizeof(buf));
    assert(dc_control_frame_write(1, 1, 0, NULL, 9) == -1);
    assert(dc_control_frame_write(1, 1, 0, buf, 8) == -1);
    assert(dc_control_frame_write(2, 1, 16777217, buf, 9) == -3);
    assert(dc_control_frame_write(257, 1, 0, buf, 9) == -4);
    assert(dc_control_frame_write(1, UINT64_MAX, 0, buf, 9) == -5);
    assert(dc_control_frame_write(1, 0, UINT64_MAX, buf, 9) == -5);
    for (size_t i = 0; i < sizeof(buf); i++) assert(buf[i] == 42);
    assert(dc_control_frame_write(2, 0x87654321, 16777216, buf, 9) == 9);
    assert(!memcmp(data, buf, 9) && buf[9] == 42);
    assert(dc_control_frame_read(NULL, 9, 9) == -1);
    assert(dc_control_frame_read(buf, 8, 9) == -1);
    assert(dc_control_frame_read(buf, 9, UINT64_MAX) == -2);
    assert(dc_control_frame_read(buf, 9, 16777225) == 0x287654321LL);
    buf[8]++;
    assert(dc_control_frame_read(buf, 9, 16777225) == -2);
    assert(dc_control_frame_read(buf, 9, 16777226) == -3);
    buf[0] = 255;
    assert(dc_control_frame_read(buf, 9, 16777226) == 0xff87654321LL);
    assert(dc_control_traceparent((const uint8_t *)"00-0123456789abcdef0123456789abcdef-23456789abcdef01-fe", 55) == 0);
}

static void test_json(void) {
    uint8_t raw[64] = {42}, wire[64];
    const uint8_t data[] = "{\"code\":8,\"message\":\"a\\u0000b\",\"metadata\":{\"x\":\"y\"}}";
    const uint8_t expected[] = {8,3,0,0,0,'a',0,'b',1,0,0,0,'x',1,0,0,0,'y'};
    const size_t n = sizeof expected, len = sizeof data - 1;
    assert(dc_json_append(NULL, 0, 1, NULL, 3) == 8);
    assert(dc_json_append(NULL, 0, SIZE_MAX, NULL, 0) == 0);
    assert(dc_json_append(NULL, 0, 1, NULL, SIZE_MAX) == 0);
    assert(dc_json_append(raw, 7, 1, data, 3) == 0);
    assert(dc_json_append(raw, sizeof raw, 1, NULL, 3) == 0);
    assert(dc_json_append(raw, sizeof raw, 1, (const uint8_t *)"a\0b", 3) == 8);
    assert(memcmp(raw + 1, expected + 1, 7) == 0);
    assert(dc_json_next(raw, 8, 1) == 8 && dc_json_next(raw, 7, 1) == 0);
    assert(dc_json_next(raw, 1, SIZE_MAX) == 0 && dc_json_next(raw, 4, 1) == 0);
    assert(dc_json_next((const uint8_t *)"x\xff\xff\xff\xff", 5, 1) == 0);
    assert(dc_control_json(3, data, len, NULL, 0) == (int64_t)n);
    assert(dc_control_json(3, data, len, raw, n - 1) == (int64_t)n && raw[0] == 42);
    assert(dc_control_json(3, data, len, raw, n) == (int64_t)n && !memcmp(raw, expected, n));
    assert(dc_control_json(-3, raw, n, wire, len) == (int64_t)len && !memcmp(data, wire, len));
    assert(dc_control_json(3, NULL, len, raw, n) < 0);
    assert(dc_control_json(3, data, SIZE_MAX, raw, n) < 0);
    assert(dc_control_json(-1, expected, n, raw, n) < 0);
    assert(dc_control_json(-3, expected, n-1, raw, n) < 0);
    assert(!memcmp(raw, expected, n));
}

static void test_protobuf(void) {
    const uint8_t length[] = { 0x12, 0x80, 0x80, 1 }; /* 16 KiB */
    uint8_t bytes[21] = {0xff}, result[17] = {0}, want[16] = {0x12, 0, 0, 0, 4};
    memset(result, 42, sizeof result);
    assert(dc_control_pb_write(0, NULL, 1) == 0);
    assert(dc_control_pb_write(UINT64_MAX, result, 9) == 0);
    assert(dc_control_pb_scan(NULL, 0, 0, -1, result, 16) == -7);
    assert(dc_control_pb_scan(length, 4, 16388, -1, NULL, 16) == -7);
    assert(dc_control_pb_scan(length, 4, 16388, -1, result, 15) == -7);
    assert(dc_control_pb_scan(length, 3, 16388, -1, result, 16) == -1);
    assert(dc_control_pb_scan(length, 4, 16387, -1, result, 16) == -5);
    assert(dc_control_pb_scan(length, 4, 3, -1, result, 16) == -1);
    assert(dc_control_pb_scan(length, 4, 4, 8, result, 16) == -6);
    for (unsigned i = 0; i < sizeof result; ++i) assert(result[i] == 42);
    assert(dc_control_pb_scan(length, 4, 16388, -1, result, 16) == 16388);
    assert(!memcmp(result, want, 16) && result[16] == 42);
    /* Two maximal-width varints. Overlong but legal field tag. */
    memset(bytes, 0x80, 9);
    bytes[0] = 0x88;
    bytes[9] = 0;
    bytes[20] = 123;
    assert(dc_control_pb_write(UINT64_MAX, bytes + 10, 10) == 10);
    assert(bytes[20] == 123);
    assert(dc_control_pb_scan(bytes, 20, 20, -1, result, 16) == 20);
    assert(result[0] == 8 && result[4] == 10);
    for (unsigned i = 8; i < 16; ++i) assert(result[i] == 0xff);
    assert(dc_control_pb_scan(bytes + 10, 10, 10, 0, result, 16) == 10);
    assert(result[0] == 0 && result[4] == 0);
    bytes[19] = 2;
    assert(dc_control_pb_scan(bytes, 20, 20, -1, result, 16) == -2);
    bytes[0] = 0;
    assert(dc_control_pb_scan(bytes, 20, 20, -1, result, 16) == -3);
}

static void test_session(void) {
    assert(!dc_session_new(2, 1) && !dc_session_new(0, 0) && !dc_session_new(1, 257));
    assert(dc_session_step(NULL, DC_SESSION_OPEN, 0, 0, NULL, 0) == -2);
    dc_session_t *s = dc_session_new(0, 2);
    assert(s);
    assert(dc_session_step(s, DC_SESSION_OPEN, 0, 0, NULL, 0) == 1);
    assert(dc_session_step(s, DC_SESSION_PUSH, 0, 0, msg, sizeof(msg)) == 0);
    assert(dc_session_step(s, DC_SESSION_TAKE, 1, 0, NULL, 1) == -2);
    assert(dc_session_step(s, DC_SESSION_TAKE, 1, 0, NULL, 0) == 1);
    assert(dc_session_size(s) == sizeof(msg));
    assert(!memcmp(msg, dc_session_data(s), sizeof(msg)));
    assert(dc_session_step(s, UINT32_MAX, 0, 0, NULL, 0) == -2);
    assert(dc_session_size(s) == 0);
    assert(dc_session_step(s, DC_SESSION_FRAME, 1, 2, msg + 9, 2) == 1);
    assert(dc_session_size(s) == sizeof(msg));
    assert(!memcmp(msg, dc_session_data(s), sizeof(msg)));
    assert(dc_session_step(s, DC_SESSION_PUSH, 0, 0, msg, SIZE_MAX) == -2);
    assert(dc_session_size(s) == 0);
    dc_session_free(s);
    dc_session_free(NULL);
}

int main(void) {
    test_control();
    test_protobuf();
    test_json();
    test_session();
    test_server_mux();
    const uint8_t schema[] = "{\"version\":1,\"transport\":\"connect\",\"methods\":["
        "{\"path\":\"/example.Echo/Call\",\"kind\":\"unary\"}]}";
    uint8_t wire[64], decoded[64];
    dc_connect_adapter_t *client = dc_connect_adapter_new(schema, sizeof(schema)-1, 1);
    dc_connect_adapter_t *server = dc_connect_adapter_new(schema, sizeof(schema)-1, 0);
    assert(client && server);
    assert(!dc_connect_adapter_new(schema, 4, 0));
    assert(dc_connect_adapter_frame(client, 1, msg, 6, wire, sizeof(wire)) == -3);
    assert(dc_connect_adapter_frame(client, 1, msg, sizeof(msg), wire, 1) == -2);
    assert(dc_connect_adapter_frame(client, 1, msg, sizeof(msg), wire, sizeof(wire)) == sizeof(mux));
    assert(memcmp(wire, mux, sizeof(mux)) == 0);
    assert(dc_connect_adapter_frame(server, 0, wire, sizeof(mux), decoded, sizeof(decoded)) == sizeof(msg));
    assert(memcmp(decoded, msg, sizeof(msg)) == 0);
    dc_connect_adapter_free(client);
    dc_connect_adapter_free(server);
    return 0;
}
