/* Client interceptors (C): install order, metadata mutation,
   rejection before frames. Mirrors the other languages'
   client interceptor tests. */
#ifndef GRPCDC_TEST_CLIENT_INTERCEPTORS_H
#define GRPCDC_TEST_CLIENT_INTERCEPTORS_H

typedef struct {
    char entries[8][96];
    size_t count;
} interceptor_recorder;

static void interceptor_record(interceptor_recorder *rec, const char *text) {
    if (rec->count < 8) {
        snprintf(rec->entries[rec->count], sizeof(rec->entries[0]), "%s", text);
        rec->count++;
    }
}

static grpcdc_status first_interceptor(void *ctx, const char *path,
                                       grpcdc_kv *md, size_t *md_count) {
    (void)md;
    (void)md_count;
    interceptor_recorder *rec = (interceptor_recorder *)ctx;
    char buf[96];
    snprintf(buf, sizeof(buf), "first:%s", path);
    interceptor_record(rec, buf);
    return grpcdc_ok();
}

static grpcdc_status second_interceptor(void *ctx, const char *path,
                                        grpcdc_kv *md, size_t *md_count) {
    (void)path;
    interceptor_recorder *rec = (interceptor_recorder *)ctx;
    interceptor_record(rec, "second");
    const char *block = NULL;
    for (size_t i = 0; i < *md_count; i++) {
        if (md[i].key && strcmp(md[i].key, "x-block") == 0) block = md[i].value;
    }
    if (block && strcmp(block, "yes") == 0) {
        return grpcdc_status_make(GRPCDC_UNAUTHENTICATED,
                                  "blocked by client interceptor");
    }
    md[*md_count].key = "x-token";
    md[*md_count].value = "from-interceptor";
    (*md_count)++;
    return grpcdc_ok();
}

typedef struct {
    grpcdc_transport *transport;
} interceptor_server_job;

static void *interceptor_server_main(void *arg) {
    interceptor_server_job *job = (interceptor_server_job *)arg;
    grpcdc_server *server = grpcdc_server_new();
    EchoServer_register(server, &echo_server_impl);
    grpcdc_server_serve(server, job->transport);
    grpcdc_server_free(server);
    return NULL;
}

static void test_client_interceptors(void) {
    grpcdc_memory_pair *pair = grpcdc_memory_pair_new();
    grpcdc_transport a, b;
    grpcdc_memory_pair_transports(pair, &a, &b);
    interceptor_server_job job = {&b};
    pthread_t thread;
    check(pthread_create(&thread, NULL, interceptor_server_main, &job) == 0,
          "server thread");

    grpcdc_channel channel;
    grpcdc_channel_init(&channel, &a);
    interceptor_recorder rec;
    memset(&rec, 0, sizeof(rec));
    grpcdc_channel_add_interceptor(&channel, first_interceptor, &rec);
    grpcdc_channel_add_interceptor(&channel, second_interceptor, &rec);
    EchoClient client;
    client.channel = &channel;

    EchoRequest req;
    EchoRequest_init(&req);
    req.message = "hello";
    EchoResponse resp;
    grpcdc_status st = EchoClient_unary(&client, &req, &resp, NULL, 0, 0);
    check(grpcdc_status_is_ok(st), "unary status");
    check(strcmp(resp.message, "echo: hello") == 0, "unary body");
    check(rec.count == 2, "order len");
    check(strcmp(rec.entries[0], "first:/echo.Echo/Unary") == 0, "order first");
    check(strcmp(rec.entries[1], "second") == 0, "order second");

    grpcdc_kv block_md[1];
    block_md[0].key = "x-block";
    block_md[0].value = "yes";
    EchoResponse blocked_resp;
    st = EchoClient_unary(&client, &req, &blocked_resp, block_md, 1, 0);
    check(st.code == GRPCDC_UNAUTHENTICATED, "rejection code");
    check(strcmp(st.message, "blocked by client interceptor") == 0,
          "rejection message");

    rec.count = 0;
    req.message = "tick";
    req.count = 2;
    EchoServerStreamClient stream;
    st = EchoClient_server_stream(&client, &req, &stream, NULL, 0, 0);
    check(grpcdc_status_is_ok(st), "server stream open");
    int n = 0;
    for (;;) {
        EchoResponse tick;
        grpcdc_status rst;
        int r = EchoServerStreamClient_recv(&stream, &tick, &rst);
        if (r == 0) break;
        check(r == 1, "server stream recv");
        n++;
    }
    check(n == 2, "server stream count");
    EchoServerStreamClient_close(&stream);
    check(rec.count == 2, "stream order len");
    check(strcmp(rec.entries[0], "first:/echo.Echo/ServerStream") == 0,
          "stream order first");
    check(strcmp(rec.entries[1], "second") == 0, "stream order second");

    printf("TestClientInterceptors OK\n");
}

#endif
