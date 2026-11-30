/* dc-connect mux parity for the C ABI: the same
 * conversation as the Rust/Go/Python/Ruby/JS mux tests,
 * driven straight through dc_connect.h.
 *
 * Build & run (dev tree):
 *   cc -I crates/dc-connect-ffi/include \
 *     c/tests/test_connectmux.c \
 *     -L crates/dc-connect-ffi/target/debug -ldc_connect \
 *     -Wl,-rpath,crates/dc-connect-ffi/target/debug \
 *     -o /tmp/test_connectmux && /tmp/test_connectmux
 */
#include "dc_connect.h"

#include <stdio.h>
#include <string.h>

static int failures = 0;
#define CHECK(cond) \
    do { \
        if (!(cond)) { \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
            failures++; \
        } \
    } while (0)

static int64_t on_msg(dc_connect_mux_t *m, const uint8_t *frame, size_t len,
                      uint32_t *stream, uint8_t *kind, uint8_t *out, size_t cap) {
    return dc_connect_mux_on_message(m, frame, len, stream, kind, out, cap);
}

int main(void) {
    dc_connect_mux_t *client = dc_connect_mux_new(1);
    dc_connect_mux_t *server = dc_connect_mux_new(0);
    uint8_t buf[8192], out[8192];
    uint32_t stream = 0;
    uint8_t kind = 0;

    const char *headers =
        "{\"path\":\"/eliza.v1.ElizaService/Chat\",\"kind\":\"streaming\"}";
    int64_t n = dc_connect_mux_open_stream(client, headers, &stream, buf, sizeof(buf));
    CHECK(n > 0);
    CHECK(stream == 1);
    int64_t m = on_msg(server, buf, (size_t)n, &stream, &kind, out, sizeof(out));
    CHECK(m >= 0 && kind == 1 && stream == 1);
    CHECK(strstr((const char *)out, "ElizaService/Chat") != NULL);

    n = dc_connect_mux_data(client, 1, (const uint8_t *)"hello", 5, buf, sizeof(buf));
    CHECK(n > 0);
    m = on_msg(server, buf, (size_t)n, &stream, &kind, out, sizeof(out));
    CHECK(kind == 2 && m == 5 && memcmp(out, "hello", 5) == 0);

    n = dc_connect_mux_half_close(client, 1, buf, sizeof(buf));
    CHECK(n > 0);
    m = on_msg(server, buf, (size_t)n, &stream, &kind, out, sizeof(out));
    CHECK(kind == 3);

    n = dc_connect_mux_data(server, 1, (const uint8_t *)"reply", 5, buf, sizeof(buf));
    m = on_msg(client, buf, (size_t)n, &stream, &kind, out, sizeof(out));
    CHECK(kind == 2 && m == 5 && memcmp(out, "reply", 5) == 0);

    n = dc_connect_mux_end(server, 1, "{}", buf, sizeof(buf));
    m = on_msg(client, buf, (size_t)n, &stream, &kind, out, sizeof(out));
    CHECK(kind == 3);

    CHECK(strcmp(dc_connect_code_string(3), "invalid_argument") == 0);
    CHECK(dc_connect_code_from_string("unavailable") == 14);
    CHECK(dc_connect_code_http_status(5) == 404);

    dc_connect_mux_free(client);
    dc_connect_mux_free(server);
    if (failures) {
        fprintf(stderr, "test_connectmux: %d failures\n", failures);
        return 1;
    }
    printf("test_connectmux OK\n");
    return 0;
}
