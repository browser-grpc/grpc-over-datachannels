/* Reversed differential (C): a mux client talks to a
 * GENERATED grpc-dc Echo server served by
 * grpcdc_connect_server_serve. The same grpcdc_server
 * also serves gRPC-DC on a second transport (dual
 * registration). Client frames come straight through
 * dc_connect.h. Prints TestConnectServer OK.
 *
 * Build & run (dev tree):
 *   cc -I crates/dc-connect-ffi/include -I c \
 *     c/tests/test_connectserver.c c/grpcdc/grpcdc.c \
 *     c/grpcdc/connect_server.c c/grpcdc/memory_transport.c \
 *     -L crates/dc-connect-ffi/target/debug -ldc_connect \
 *     -L rust/target/release -lgrpc_dc -lpthread \
 *     -o /tmp/test_connectserver && /tmp/test_connectserver
 */
#include "dc_connect.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../examples/echo_grpc_dc.h"
#include "../examples/echo_service_impl.h"
#include "grpcdc/connect_server.h"
#include "grpcdc/memory_transport.h"

static int failures = 0;
#define CHECK(cond) \
    do { \
        if (!(cond)) { \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
            failures++; \
        } \
    } while (0)

typedef struct {
    grpcdc_transport *transport;
    grpcdc_server *server;
} grpc_job;

static void *grpc_main(void *arg) {
    grpc_job *job = (grpc_job *)arg;
    grpcdc_server_serve(job->server, job->transport);
    return NULL;
}

typedef struct {
    grpcdc_connect_server *cs;
} connect_job;

static void *connect_main(void *arg) {
    connect_job *job = (connect_job *)arg;
    grpcdc_connect_server_serve(job->cs);
    return NULL;
}

static uint8_t *write_call_mux(dc_connect_mux_t *m, const char *what,
                               int64_t (*call)(void *ctx, uint8_t *buf, size_t cap),
                               void *ctx, size_t *out_len) {
    size_t size = 64 * 1024;
    for (int attempt = 0; attempt < 2; attempt++) {
        uint8_t *buf = (uint8_t *)malloc(size);
        int64_t rc = call(ctx, buf, size);
        if (rc == -2) {
            free(buf);
            size = 16 * 1024 * 1024;
            continue;
        }
        if (rc < 0) {
            fprintf(stderr, "FAIL mux %s: %lld\n", what, (long long)rc);
            exit(1);
        }
        *out_len = (size_t)rc;
        return buf;
    }
    fprintf(stderr, "FAIL mux %s: frame too large\n", what);
    exit(1);
}

typedef struct {
    dc_connect_mux_t *mux;
    uint32_t stream;
    const uint8_t *payload;
    size_t payload_len;
    const char *headers;
} call_ctx;

static int64_t c_open(void *v, uint8_t *buf, size_t cap) {
    call_ctx *c = (call_ctx *)v;
    return dc_connect_mux_open_stream(c->mux, c->headers, &c->stream, buf, cap);
}
static int64_t c_data(void *v, uint8_t *buf, size_t cap) {
    call_ctx *c = (call_ctx *)v;
    return dc_connect_mux_data(c->mux, c->stream, c->payload, c->payload_len, buf, cap);
}
static int64_t c_half(void *v, uint8_t *buf, size_t cap) {
    call_ctx *c = (call_ctx *)v;
    return dc_connect_mux_half_close(c->mux, c->stream, buf, cap);
}

static void send_frame(grpcdc_transport *t, const uint8_t *frame, size_t len) {
    if (t->send(t->ctx, frame, len) != 0) {
        fprintf(stderr, "FAIL transport send\n");
        exit(1);
    }
}

typedef struct {
    EchoResponse out[16];
    int out_count;
    char end[1024];
} collected;

static collected collect(dc_connect_mux_t *client, grpcdc_transport *t,
                         const char *path, EchoRequest *reqs, int req_count) {
    collected result;
    memset(&result, 0, sizeof(result));
    char headers[512];
    snprintf(headers, sizeof(headers), "{\"path\":\"%s\",\"kind\":\"streaming\"}", path);
    call_ctx ctx = {client, 0, NULL, 0, headers};
    size_t frame_len = 0;
    uint8_t *frame = write_call_mux(client, "open_stream", c_open, &ctx, &frame_len);
    uint32_t stream = ctx.stream;
    send_frame(t, frame, frame_len);
    free(frame);
    for (int i = 0; i < req_count; i++) {
        EchoPbBytes payload = EchoRequest_marshal(&reqs[i]);
        call_ctx dctx = {client, stream, payload.data, payload.len, NULL};
        frame = write_call_mux(client, "data", c_data, &dctx, &frame_len);
        send_frame(t, frame, frame_len);
        free(frame);
        free(payload.data);
    }
    call_ctx hctx = {client, stream, NULL, 0, NULL};
    frame = write_call_mux(client, "half_close", c_half, &hctx, &frame_len);
    send_frame(t, frame, frame_len);
    free(frame);

    uint8_t outbuf[64 * 1024];
    while (1) {
        uint8_t *raw = NULL;
        size_t raw_len = 0;
        if (t->recv(t->ctx, &raw, &raw_len) != 0) {
            fprintf(stderr, "FAIL transport closed collecting %s\n", path);
            exit(1);
        }
        uint32_t ev_stream = 0;
        uint8_t kind = 0;
        int64_t n = dc_connect_mux_on_message(client, raw, raw_len, &ev_stream,
                                              &kind, outbuf, sizeof(outbuf));
        free(raw);
        if (n < 0 || ev_stream != stream) continue;
        if (kind == 2) {
            EchoResponse resp;
            EchoResponse_init(&resp);
            EchoResponse_unmarshal(&resp, outbuf, (size_t)n);
            result.out[result.out_count++] = resp;
        } else if (kind == 3) {
            size_t copy = (size_t)n < sizeof(result.end) - 1 ? (size_t)n : sizeof(result.end) - 1;
            memcpy(result.end, outbuf, copy);
            result.end[copy] = '\0';
            return result;
        } else if (kind == 4) {
            fprintf(stderr, "FAIL stream reset collecting %s\n", path);
            exit(1);
        }
    }
}

static EchoRequest mkreq(const char *message, int32_t count) {
    EchoRequest req;
    EchoRequest_init(&req);
    req.message = (char *)message;
    req.count = count;
    return req;
}

int main(void) {
    grpcdc_server *server = grpcdc_server_new();
    EchoServer_register(server, &echo_server_impl);

    /* Dual registration: gRPC-DC on its own pair/thread. */
    grpcdc_memory_pair *gpair = grpcdc_memory_pair_new();
    grpcdc_transport ga, gb;
    grpcdc_memory_pair_transports(gpair, &ga, &gb);
    grpc_job gjob = {&gb, server};
    pthread_t gthread;
    if (pthread_create(&gthread, NULL, grpc_main, &gjob) != 0) return 1;
    pthread_detach(gthread);
    grpcdc_channel channel;
    grpcdc_channel_init(&channel, &ga);
    EchoClient grpc_client = {&channel};
    EchoRequest hello = mkreq("hello", 0);
    EchoResponse gresp;
    grpcdc_status gst = EchoClient_unary(&grpc_client, &hello, &gresp, NULL, 0, 0);
    CHECK(grpcdc_status_is_ok(gst));
    CHECK(strcmp(gresp.message, "echo: hello") == 0);

    grpcdc_memory_pair *pair = grpcdc_memory_pair_new();
    grpcdc_transport a, b;
    grpcdc_memory_pair_transports(pair, &a, &b);
    grpcdc_connect_server *cs = grpcdc_connect_server_new(server, &b);
    connect_job cjob = {cs};
    pthread_t cthread;
    if (pthread_create(&cthread, NULL, connect_main, &cjob) != 0) return 1;
    pthread_detach(cthread);

    dc_connect_mux_t *client = dc_connect_mux_new(1);

    EchoRequest one[1] = {mkreq("hello", 0)};
    collected c = collect(client, &a, "/echo.Echo/Unary", one, 1);
    CHECK(c.out_count == 1 && strcmp(c.out[0].message, "echo: hello") == 0);
    CHECK(strcmp(c.end, "{}") == 0);

    EchoRequest fail[1] = {mkreq("fail", 0)};
    c = collect(client, &a, "/echo.Echo/Unary", fail, 1);
    CHECK(c.out_count == 0);
    CHECK(strstr(c.end, "\"code\":\"invalid_argument\"") != NULL);
    CHECK(strstr(c.end, "asked to fail") != NULL);

    EchoRequest tick[1] = {mkreq("tick", 3)};
    c = collect(client, &a, "/echo.Echo/ServerStream", tick, 1);
    CHECK(c.out_count == 3 && c.out[0].index == 0 && c.out[2].index == 2);

    EchoRequest abc[3] = {mkreq("a", 0), mkreq("b", 0), mkreq("c", 0)};
    c = collect(client, &a, "/echo.Echo/ClientStream", abc, 3);
    CHECK(c.out_count == 1 && strcmp(c.out[0].message, "a+b+c") == 0 && c.out[0].index == 3);

    EchoRequest xy[2] = {mkreq("x", 0), mkreq("y", 0)};
    c = collect(client, &a, "/echo.Echo/Bidi", xy, 2);
    CHECK(c.out_count == 2 && strcmp(c.out[1].message, "y") == 0);

    c = collect(client, &a, "/echo.Echo/Nope", NULL, 0);
    CHECK(strstr(c.end, "\"code\":\"unimplemented\"") != NULL);

    dc_connect_mux_free(client);
    if (failures) {
        fprintf(stderr, "test_connectserver: %d failures\n", failures);
        return 1;
    }
    printf("TestConnectServer OK\n");
    return 0;
}
