// Blocking C endpoint for a Web Worker running the WASI reactor.
// js_dc_recv waits in the worker only. The main thread delivers RTC events.
#ifndef GRPCDC_WASM_TRANSPORT_H
#define GRPCDC_WASM_TRANSPORT_H
#include "grpcdc/grpcdc.h"
#include <limits.h>

#define GRPCDC_IMPORT(name) __attribute__((import_module("env"), import_name(name)))
GRPCDC_IMPORT("js_dc_send") void js_dc_send(const uint8_t *, size_t);
GRPCDC_IMPORT("js_dc_recv") int js_dc_recv(uint8_t *, size_t, int);
GRPCDC_IMPORT("js_sleep") void js_sleep(int);

static int browser_send(void *ctx, const uint8_t *bytes, size_t len) {
    (void)ctx;
    js_dc_send(bytes, len);
    return 0;
}

static int browser_recv_until(void *ctx, uint8_t **out, size_t *len, int64_t deadline) {
    (void)ctx;
    const size_t capacity = 256 * 1024;
    uint8_t *buffer = malloc(capacity);
    if (!buffer) return -1;
    for (;;) {
        int64_t left = deadline ? deadline - grpcdc_now_ms() : INT_MAX;
        if (left <= 0) {
            free(buffer);
            return -2;
        }
        int n = js_dc_recv(buffer, capacity, left > INT_MAX ? INT_MAX : (int)left);
        if (n == -1) continue;
        if (n < 0 || (size_t)n > capacity) {
            free(buffer);
            return -1;
        }
        *len = (size_t)n;
        *out = buffer;
        return 0;
    }
}

static int browser_recv(void *ctx, uint8_t **out, size_t *len) {
    return browser_recv_until(ctx, out, len, 0);
}

static inline grpcdc_transport grpcdc_wasm_transport(void) {
    return (grpcdc_transport){NULL, browser_send, browser_recv, browser_recv_until};
}
#endif
