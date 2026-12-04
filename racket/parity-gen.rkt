#lang racket

;;; parity-gen.rkt — generates the feature-parity suites
;;; (TestStructCodec, TestClientInterceptors) for every
;;; file-based language from ONE scenario spec, replacing
;;; the hand-written near-identical copies that drifted.
;;; Each emitter renders the spec against that language's
;;; generated Echo stub API and test-util conventions;
;;; registration/dispatch comes from test-registry.rkt.
;;; The JS/Go suites stay hand-written (native test
;;; frameworks; also the differential-anchor languages).
;;;
;;; Scenario (struct codec): struct client+server unary,
;;; server-stream, client-stream, bidi; DCS1 magic +
;;; roundtrip; struct client vs plain server ->
;;; UNIMPLEMENTED; plain client vs struct server works.
;;; Scenario (interceptors): two interceptors record
;;; install order; second mutates metadata (x-token) and
;;; rejects x-block=yes with UNAUTHENTICATED before any
;;; frame; streaming calls pass through the same hook.

(provide (all-defined-out))

(require racket/string)

(define parity-spec
  '((unary-message . "hello")
    (unary-echo . "echo: hello")
    (stream-message . "tick")
    (struct-stream-count . "3")
    (interceptor-stream-count . "2")
    (part-a . "a")
    (part-b . "b")
    (joined . "a+b")
    (bidi-a . "x")
    (bidi-b . "y")
    (magic . "DCS1")
    (block-key . "x-block")
    (block-value . "yes")
    (token-key . "x-token")
    (token-value . "from-interceptor")
    (reject-message . "blocked by client interceptor")
    (unary-path . "/echo.Echo/Unary")
    (stream-path . "/echo.Echo/ServerStream")))

(define (parity-subst body)
  (for/fold ([b body])
            ([kv (in-list parity-spec)])
    (string-replace b
                    (format "@@~a@@" (car kv))
                    (cdr kv))))

(define (parity-file name body)
  (cons name (parity-subst body)))

;; ---------------------------------------------------------------------------
;; Zig
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-zig)
  (parity-file "test_struct_codec.zig"
#<<PARITY_EOF
const std = @import("std");
const grpcdc = @import("grpcdc");
const examples = @import("examples");
const util = @import("test_util.zig");

const Channel = grpcdc.channel.Channel;
const Server = grpcdc.server.Server;
const EchoRequest = examples.echo_messages.EchoRequest;

fn sreq(message: []const u8, count: i32) EchoRequest {
    return .{ .message = message, .count = count };
}

const Setup = struct {
    pair: grpcdc.memory_transport.MemoryPair,
    server: Server,
    channel: Channel,

    fn init(self: *Setup, alloc: std.mem.Allocator, client_struct: bool, server_struct: bool) void {
        self.pair = grpcdc.memory_transport.memoryTransportPair(alloc);
        self.server = Server.init(alloc);
        self.server.setStructCodec(server_struct);
        examples.echo_grpc_dc.EchoGrpcDc.registerEchoServer(&self.server, &examples.echo_service_impl.echo_server_impl);
        _ = self.server.serveTransport(grpcdc.memory_transport.transportOf(self.pair.end_b));
        self.channel = Channel.init(alloc, grpcdc.memory_transport.transportOf(self.pair.end_a));
        self.channel.setStructCodec(client_struct);
    }
};

/// Struct-codec negotiation: struct<->struct roundtrip, mismatch rejected, plain still works.
pub fn testStructCodec(alloc: std.mem.Allocator) void {
    var env: Setup = undefined;
    env.init(alloc, true, true);
    var client = examples.echo_grpc_dc.EchoClient.init(&env.channel);

    const unary = switch (client.unary(&sreq("@@unary-message@@", 0), null, null)) {
        .ok => |r| r,
        .status => |st| {
            util.checkFmt(false, "struct unary status {d} {s}", .{ st.code, st.message });
            unreachable;
        },
    };
    util.check(std.mem.eql(u8, unary.message, "@@unary-echo@@"), "struct unary");

    var stream = switch (client.serverStream(&sreq("@@stream-message@@", @@struct-stream-count@@), null, null)) {
        .ok => |s| s,
        .status => |st| {
            util.checkFmt(false, "struct serverStream status {d}", .{st.code});
            unreachable;
        },
    };
    defer stream.deinit();
    var n: usize = 0;
    while (true) {
        switch (stream.recv()) {
            .message => n += 1,
            .end => break,
            .status => |st| {
                util.checkFmt(false, "struct stream status {d}", .{st.code});
                unreachable;
            },
        }
    }
    util.check(n == @@struct-stream-count@@, "struct server-stream count");

    const joined = switch (client.clientStream(&.{ sreq("@@part-a@@", 0), sreq("@@part-b@@", 0) }, null, null)) {
        .ok => |r| r,
        .status => |st| {
            util.checkFmt(false, "struct clientStream status {d}", .{st.code});
            unreachable;
        },
    };
    util.check(std.mem.eql(u8, joined.message, "@@joined@@"), "struct client-stream");

    var bidi = switch (client.bidi(&.{ sreq("@@bidi-a@@", 0), sreq("@@bidi-b@@", 0) }, null, null)) {
        .ok => |s| s,
        .status => |st| {
            util.checkFmt(false, "struct bidi status {d}", .{st.code});
            unreachable;
        },
    };
    defer bidi.deinit();
    n = 0;
    while (true) {
        switch (bidi.recv()) {
            .message => n += 1,
            .end => break,
            .status => |st| {
                util.checkFmt(false, "struct bidi recv status {d}", .{st.code});
                unreachable;
            },
        }
    }
    util.check(n == 2, "struct bidi count");

    const struct_bytes = sreq("@@unary-message@@", 0).marshalStruct(alloc);
    defer alloc.free(struct_bytes);
    util.check(struct_bytes.len > 4 and struct_bytes[0] == 'D' and struct_bytes[1] == 'C' and
        struct_bytes[2] == 'S' and struct_bytes[3] == '1', "struct magic");
    var back = EchoRequest{};
    back.unmarshalStruct(alloc, struct_bytes);
    util.check(std.mem.eql(u8, back.message, "@@unary-message@@"), "struct roundtrip");

    var mismatch_env: Setup = undefined;
    mismatch_env.init(alloc, true, false);
    var mismatch = examples.echo_grpc_dc.EchoClient.init(&mismatch_env.channel);
    switch (mismatch.unary(&sreq("@@unary-message@@", 0), null, null)) {
        .ok => util.check(false, "struct client vs plain server should fail"),
        .status => |st| util.check(st.code == grpcdc.wire.codeUnimplemented, "mismatch status"),
    }

    var plain_env: Setup = undefined;
    plain_env.init(alloc, false, true);
    var plain = examples.echo_grpc_dc.EchoClient.init(&plain_env.channel);
    const plain_resp = switch (plain.unary(&sreq("@@unary-message@@", 0), null, null)) {
        .ok => |r| r,
        .status => |st| {
            util.checkFmt(false, "plain unary status {d}", .{st.code});
            unreachable;
        },
    };
    util.check(std.mem.eql(u8, plain_resp.message, "@@unary-echo@@"), "plain vs struct server");

    std.debug.print("TestStructCodec OK\n", .{});
}
PARITY_EOF
))

(define (emit-parity-interceptors-zig)
  (parity-file "test_client_interceptors.zig"
#<<PARITY_EOF
const std = @import("std");
const grpcdc = @import("grpcdc");
const examples = @import("examples");
const util = @import("test_util.zig");

const Channel = grpcdc.channel.Channel;
const Server = grpcdc.server.Server;
const Metadata = grpcdc.channel.Metadata;
const Status = grpcdc.status.Status;
const EchoRequest = examples.echo_messages.EchoRequest;

fn sreq(message: []const u8, count: i32) EchoRequest {
    return .{ .message = message, .count = count };
}

const Recorder = struct {
    alloc: std.mem.Allocator,
    entries: std.ArrayList([]const u8) = .empty,

    fn record(self: *Recorder, text: []const u8) void {
        self.entries.append(self.alloc, text) catch {};
    }
};

fn firstInterceptor(ctx: ?*anyopaque, path: []const u8, metadata: *Metadata) Status {
    _ = metadata;
    const rec: *Recorder = @ptrCast(@alignCast(ctx.?));
    const text = std.fmt.allocPrint(rec.alloc, "first:{s}", .{path}) catch "first";
    rec.record(text);
    return Status.ok();
}

fn secondInterceptor(ctx: ?*anyopaque, path: []const u8, metadata: *Metadata) Status {
    _ = path;
    const rec: *Recorder = @ptrCast(@alignCast(ctx.?));
    rec.record("second");
    if (metadata.get("@@block-key@@")) |v| {
        if (std.mem.eql(u8, v, "@@block-value@@")) {
            return Status.init(grpcdc.wire.codeUnauthenticated, "@@reject-message@@");
        }
    }
    metadata.put("@@token-key@@", "@@token-value@@") catch {};
    return Status.ok();
}

/// Client interceptors (Zig): install order, metadata
/// mutation, rejection before frames. Mirrors the other
/// languages' client interceptor tests.
pub fn testClientInterceptors(alloc: std.mem.Allocator) void {
    const pair = grpcdc.memory_transport.memoryTransportPair(alloc);
    var server = Server.init(alloc);
    examples.echo_grpc_dc.EchoGrpcDc.registerEchoServer(&server, &examples.echo_service_impl.echo_server_impl);
    _ = server.serveTransport(grpcdc.memory_transport.transportOf(pair.end_b));
    var channel = Channel.init(alloc, grpcdc.memory_transport.transportOf(pair.end_a));
    var client = examples.echo_grpc_dc.EchoClient.init(&channel);

    var recorder = Recorder{ .alloc = alloc };
    channel.addInterceptor(&recorder, firstInterceptor);
    channel.addInterceptor(&recorder, secondInterceptor);

    const unary = switch (client.unary(&sreq("@@unary-message@@", 0), null, null)) {
        .ok => |r| r,
        .status => |st| {
            util.checkFmt(false, "unary status {d} {s}", .{ st.code, st.message });
            unreachable;
        },
    };
    util.check(std.mem.eql(u8, unary.message, "@@unary-echo@@"), "unary body");
    util.check(recorder.entries.items.len == 2, "order len");
    util.check(std.mem.eql(u8, recorder.entries.items[0], "first:@@unary-path@@"), "order first");
    util.check(std.mem.eql(u8, recorder.entries.items[1], "second"), "order second");

    var md = Metadata.init(alloc);
    defer md.deinit();
    md.put("@@block-key@@", "@@block-value@@") catch {};
    switch (client.unary(&sreq("@@unary-message@@", 0), &md, null)) {
        .ok => util.check(false, "expected client interceptor rejection"),
        .status => |st| {
            util.check(st.code == grpcdc.wire.codeUnauthenticated, "rejection code");
            util.check(std.mem.eql(u8, st.message, "@@reject-message@@"), "rejection message");
        },
    }

    recorder.entries.clearRetainingCapacity();
    var stream = switch (client.serverStream(&sreq("@@stream-message@@", @@interceptor-stream-count@@), null, null)) {
        .ok => |s| s,
        .status => |st| {
            util.checkFmt(false, "serverStream status {d}", .{st.code});
            unreachable;
        },
    };
    defer stream.deinit();
    var n: usize = 0;
    while (true) {
        switch (stream.recv()) {
            .message => n += 1,
            .end => break,
            .status => |st| {
                util.checkFmt(false, "stream status {d}", .{st.code});
                unreachable;
            },
        }
    }
    util.check(n == @@interceptor-stream-count@@, "server-stream count");
    util.check(recorder.entries.items.len == 2, "stream order len");
    util.check(std.mem.eql(u8, recorder.entries.items[0], "first:@@stream-path@@"), "stream order first");
    util.check(std.mem.eql(u8, recorder.entries.items[1], "second"), "stream order second");

    std.debug.print("TestClientInterceptors OK\n", .{});
}
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; C (headers included by the generated main.c dispatch)
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-c)
  (parity-file "test_struct_codec.h"
#<<PARITY_EOF
/* Struct-codec negotiation e2e: struct<->struct roundtrip,
   mismatch rejected UNIMPLEMENTED, plain client still works. */
#ifndef GRPCDC_TEST_STRUCT_CODEC_H
#define GRPCDC_TEST_STRUCT_CODEC_H

#ifdef GRPCDC_NO_STRUCT_CODEC
/* Cross builds (test-c-cross) have no Rust cdylib for the target:
   satisfy the struct FFI references in the generated headers with
   weak stubs and compile the negotiation test out. */
__attribute__((weak)) int grpcdc_struct_encode(const uint8_t *desc, size_t desc_len, const uint8_t *type_name, size_t type_len, const uint8_t *input, size_t input_len, uint8_t **out, size_t *out_len, char **err_out) {
    (void)desc; (void)desc_len; (void)type_name; (void)type_len; (void)input; (void)input_len; (void)out; (void)out_len; (void)err_out;
    return -1;
}
__attribute__((weak)) int grpcdc_struct_decode(const uint8_t *desc, size_t desc_len, const uint8_t *type_name, size_t type_len, const uint8_t *input, size_t input_len, uint8_t **out, size_t *out_len, char **err_out) {
    (void)desc; (void)desc_len; (void)type_name; (void)type_len; (void)input; (void)input_len; (void)out; (void)out_len; (void)err_out;
    return -1;
}
__attribute__((weak)) void grpcdc_struct_free(uint8_t *ptr, size_t len) { (void)ptr; (void)len; }
__attribute__((weak)) void grpcdc_struct_error_free(char *ptr) { (void)ptr; }
static void test_struct_codec(void) { printf("TestStructCodec SKIP (no struct codec for this target)\n"); }
#else

typedef struct {
    grpcdc_transport *transport;
    int struct_codec;
} struct_server_job;

static void *struct_server_main(void *arg) {
    struct_server_job *job = (struct_server_job *)arg;
    grpcdc_server *server = grpcdc_server_new();
    grpcdc_server_set_struct_codec(server, job->struct_codec != 0);
    EchoServer_register(server, &echo_server_impl);
    grpcdc_server_serve(server, job->transport);
    grpcdc_server_free(server);
    return NULL;
}

static EchoClient struct_setup(grpcdc_memory_pair *pair, grpcdc_channel *channel,
                               int client_struct, int server_struct) {
    grpcdc_transport a, b;
    grpcdc_memory_pair_transports(pair, &a, &b);
    struct_server_job *job = (struct_server_job *)malloc(sizeof(struct_server_job));
    job->transport = (grpcdc_transport *)malloc(sizeof(grpcdc_transport));
    *job->transport = b;
    job->struct_codec = server_struct;
    pthread_t thread;
    check(pthread_create(&thread, NULL, struct_server_main, job) == 0,
          "struct server thread");
    grpcdc_transport *ta = (grpcdc_transport *)malloc(sizeof(grpcdc_transport));
    *ta = a;
    grpcdc_channel_init(channel, ta);
    grpcdc_channel_set_struct_codec(channel, client_struct != 0);
    EchoClient client;
    client.channel = channel;
    return client;
}

static void test_struct_codec(void) {
    /* Struct client against struct server: all four shapes. */
    {
        grpcdc_memory_pair *pair = grpcdc_memory_pair_new();
        grpcdc_channel channel;
        EchoClient client = struct_setup(pair, &channel, 1, 1);

        EchoRequest req;
        EchoRequest_init(&req);
        req.message = "@@unary-message@@";
        EchoResponse resp;
        grpcdc_status st = EchoClient_unary(&client, &req, &resp, NULL, 0, 0);
        check(grpcdc_status_is_ok(st), "struct unary status");
        check(strcmp(resp.message, "@@unary-echo@@") == 0, "struct unary body");

        req.message = "@@stream-message@@";
        req.count = @@struct-stream-count@@;
        EchoServerStreamClient stream;
        st = EchoClient_server_stream(&client, &req, &stream, NULL, 0, 0);
        check(grpcdc_status_is_ok(st), "struct server stream open");
        int n = 0;
        for (;;) {
            EchoResponse tick;
            grpcdc_status rst;
            int r = EchoServerStreamClient_recv(&stream, &tick, &rst);
            if (r == 0) break;
            check(r == 1, "struct server stream recv");
            n++;
        }
        check(n == @@struct-stream-count@@, "struct server stream count");
        EchoServerStreamClient_close(&stream);

        EchoRequest parts[2];
        EchoRequest_init(&parts[0]);
        parts[0].message = "@@part-a@@";
        EchoRequest_init(&parts[1]);
        parts[1].message = "@@part-b@@";
        EchoResponse joined;
        st = EchoClient_client_stream(&client, parts, 2, &joined, NULL, 0, 0);
        check(grpcdc_status_is_ok(st), "struct client stream status");
        check(strcmp(joined.message, "@@joined@@") == 0, "struct client stream body");

        EchoBidiClient bidi;
        st = EchoClient_bidi(&client, parts, 2, &bidi, NULL, 0, 0);
        check(grpcdc_status_is_ok(st), "struct bidi open");
        n = 0;
        for (;;) {
            EchoResponse out;
            grpcdc_status rst;
            int r = EchoBidiClient_recv(&bidi, &out, &rst);
            if (r == 0) break;
            check(r == 1, "struct bidi recv");
            n++;
        }
        check(n == 2, "struct bidi count");
        EchoBidiClient_close(&bidi);

        /* Struct wire bytes carry the DCS1 magic. */
        EchoPbBytes sb = EchoRequest_struct_marshal(&req);
        check(sb.len > 4 && sb.data[0] == 'D' && sb.data[1] == 'C' &&
                  sb.data[2] == 'S' && sb.data[3] == '1',
              "struct magic");
        free(sb.data);
    }

    /* Struct client against a protobuf-only server: UNIMPLEMENTED. */
    {
        grpcdc_memory_pair *pair = grpcdc_memory_pair_new();
        grpcdc_channel channel;
        EchoClient client = struct_setup(pair, &channel, 1, 0);
        EchoRequest req;
        EchoRequest_init(&req);
        req.message = "@@unary-message@@";
        EchoResponse resp;
        grpcdc_status st = EchoClient_unary(&client, &req, &resp, NULL, 0, 0);
        check(st.code == GRPCDC_UNIMPLEMENTED, "struct mismatch status");
    }

    /* Plain client against a struct-enabled server: protobuf works. */
    {
        grpcdc_memory_pair *pair = grpcdc_memory_pair_new();
        grpcdc_channel channel;
        EchoClient client = struct_setup(pair, &channel, 0, 1);
        EchoRequest req;
        EchoRequest_init(&req);
        req.message = "@@unary-message@@";
        EchoResponse resp;
        grpcdc_status st = EchoClient_unary(&client, &req, &resp, NULL, 0, 0);
        check(grpcdc_status_is_ok(st), "plain vs struct server status");
        check(strcmp(resp.message, "@@unary-echo@@") == 0, "plain vs struct body");
    }

    printf("TestStructCodec OK\n");
}
#endif /* GRPCDC_NO_STRUCT_CODEC */

#endif
PARITY_EOF
))

(define (emit-parity-interceptors-c)
  (parity-file "test_client_interceptors.h"
#<<PARITY_EOF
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
        if (md[i].key && strcmp(md[i].key, "@@block-key@@") == 0) block = md[i].value;
    }
    if (block && strcmp(block, "@@block-value@@") == 0) {
        return grpcdc_status_make(GRPCDC_UNAUTHENTICATED,
                                  "@@reject-message@@");
    }
    md[*md_count].key = "@@token-key@@";
    md[*md_count].value = "@@token-value@@";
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
    req.message = "@@unary-message@@";
    EchoResponse resp;
    grpcdc_status st = EchoClient_unary(&client, &req, &resp, NULL, 0, 0);
    check(grpcdc_status_is_ok(st), "unary status");
    check(strcmp(resp.message, "@@unary-echo@@") == 0, "unary body");
    check(rec.count == 2, "order len");
    check(strcmp(rec.entries[0], "first:@@unary-path@@") == 0, "order first");
    check(strcmp(rec.entries[1], "second") == 0, "order second");

    grpcdc_kv block_md[1];
    block_md[0].key = "@@block-key@@";
    block_md[0].value = "@@block-value@@";
    EchoResponse blocked_resp;
    st = EchoClient_unary(&client, &req, &blocked_resp, block_md, 1, 0);
    check(st.code == GRPCDC_UNAUTHENTICATED, "rejection code");
    check(strcmp(st.message, "@@reject-message@@") == 0,
          "rejection message");

    rec.count = 0;
    req.message = "@@stream-message@@";
    req.count = @@interceptor-stream-count@@;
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
    check(n == @@interceptor-stream-count@@, "server stream count");
    EchoServerStreamClient_close(&stream);
    check(rec.count == 2, "stream order len");
    check(strcmp(rec.entries[0], "first:@@stream-path@@") == 0,
          "stream order first");
    check(strcmp(rec.entries[1], "second") == 0, "stream order second");

    printf("TestClientInterceptors OK\n");
}

#endif
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; C++
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-cpp)
  (parity-file "test_struct_codec.cpp"
#<<PARITY_EOF
#include <memory>
#include <string>
#include <vector>

#include "examples/echo_grpc_dc.hpp"
#include "examples/echo_messages.hpp"
#include "examples/echo_struct.hpp"
#include "examples/echo_service_impl.hpp"
#include "grpcdc/channel.hpp"
#include "grpcdc/memory_transport.hpp"
#include "grpcdc/server.hpp"
#include "tests/test_util.hpp"

namespace tests {
namespace {

std::shared_ptr<echo::EchoGrpcDc::EchoClient> SetupStruct(bool client_struct,
                                                          bool server_struct) {
  auto pair = grpcdc::MemoryTransportPair();
  auto server = std::make_shared<grpcdc::Server>();
  server->SetStructCodec(server_struct);
  static echo::EchoServiceImpl impl;
  echo::EchoGrpcDc::RegisterEchoServer(*server, impl);
  server->ServeTransport(pair.second);
  auto channel = std::make_shared<grpcdc::Channel>(pair.first);
  channel->SetStructCodec(client_struct);
  return std::make_shared<echo::EchoGrpcDc::EchoClient>(channel);
}

echo::EchoRequest SReq(const std::string& message, std::int32_t count) {
  echo::EchoRequest r;
  r.message = message;
  r.count = count;
  return r;
}

}  // namespace

/// Struct-codec negotiation: struct<->struct roundtrip, mismatch rejected, plain still works.
void TestStructCodec() {
  auto client = SetupStruct(true, true);

  auto unary = client->Unary(SReq("@@unary-message@@", 0));
  Check(unary.message == "@@unary-echo@@", "struct unary");

  auto stream = client->ServerStream(SReq("@@stream-message@@", @@struct-stream-count@@));
  int n = 0;
  while (true) {
    try {
      stream.Recv();
    } catch (const grpcdc::EndOfStream&) {
      break;
    }
    n++;
  }
  Check(n == @@struct-stream-count@@, "struct server-stream count");

  auto joined = client->ClientStream({SReq("@@part-a@@", 0), SReq("@@part-b@@", 0)});
  Check(joined.message == "@@joined@@", "struct client-stream");

  auto bidi = client->Bidi({SReq("@@bidi-a@@", 0), SReq("@@bidi-b@@", 0)});
  std::vector<std::string> echoed;
  while (true) {
    try {
      echoed.push_back(bidi.Recv().message);
    } catch (const grpcdc::EndOfStream&) {
      break;
    }
  }
  Check(echoed == std::vector<std::string>({"@@bidi-a@@", "@@bidi-b@@"}), "struct bidi");

  auto struct_bytes = SReq("@@unary-message@@", 0).MarshalStruct();
  Check(struct_bytes.size() > 4 && struct_bytes[0] == 'D' &&
            struct_bytes[1] == 'C' && struct_bytes[2] == 'S' &&
            struct_bytes[3] == '1',
        "struct magic");
  echo::EchoRequest back;
  back.UnmarshalStruct(struct_bytes);
  Check(back.message == "@@unary-message@@", "struct roundtrip");

  auto mismatch = SetupStruct(true, false);
  try {
    mismatch->Unary(SReq("@@unary-message@@", 0));
    Check(false, "struct client vs plain server should fail");
  } catch (const grpcdc::StatusException& e) {
    Check(e.code() == grpcdc::wire::kCodeUnimplemented, "mismatch status");
  }

  auto plain = SetupStruct(false, true);
  auto plain_resp = plain->Unary(SReq("@@unary-message@@", 0));
  Check(plain_resp.message == "@@unary-echo@@", "plain vs struct server");

  std::printf("TestStructCodec OK\n");
}

}  // namespace tests
PARITY_EOF
))

(define (emit-parity-interceptors-cpp)
  (parity-file "test_client_interceptors.cpp"
#<<PARITY_EOF
#include <memory>
#include <string>
#include <vector>

#include "examples/echo_grpc_dc.hpp"
#include "examples/echo_messages.hpp"
#include "examples/echo_service_impl.hpp"
#include "grpcdc/channel.hpp"
#include "grpcdc/memory_transport.hpp"
#include "grpcdc/server.hpp"
#include "tests/test_util.hpp"

namespace tests {
namespace {

echo::EchoRequest SReq(const std::string& message, std::int32_t count) {
  echo::EchoRequest r;
  r.message = message;
  r.count = count;
  return r;
}

}  // namespace

/// Client interceptors (C++): install order, metadata
/// mutation, rejection before frames. Mirrors the other
/// languages' client interceptor tests.
void TestClientInterceptors() {
  auto pair = grpcdc::MemoryTransportPair();
  auto server = std::make_shared<grpcdc::Server>();
  static echo::EchoServiceImpl impl;
  echo::EchoGrpcDc::RegisterEchoServer(*server, impl);
  server->ServeTransport(pair.second);
  auto channel = std::make_shared<grpcdc::Channel>(pair.first);
  echo::EchoGrpcDc::EchoClient client(channel);

  std::vector<std::string> order;
  channel->AddInterceptor([&order](const std::string& path, grpcdc::Metadata&) {
    order.push_back("first:" + path);
  });
  channel->AddInterceptor([&order](const std::string&, grpcdc::Metadata& md) {
    order.push_back("second");
    auto it = md.find("@@block-key@@");
    if (it != md.end() && it->second == "@@block-value@@") {
      throw grpcdc::StatusException(grpcdc::wire::kCodeUnauthenticated,
                                    "@@reject-message@@");
    }
    md["@@token-key@@"] = "@@token-value@@";
  });

  auto unary = client.Unary(SReq("@@unary-message@@", 0));
  Check(unary.message == "@@unary-echo@@", "unary");
  Check(order == std::vector<std::string>({"first:@@unary-path@@", "second"}),
        "order");

  grpcdc::Metadata block_md;
  block_md["@@block-key@@"] = "@@block-value@@";
  try {
    client.Unary(SReq("@@unary-message@@", 0), &block_md);
    Check(false, "expected client interceptor rejection");
  } catch (const grpcdc::StatusException& e) {
    Check(e.code() == grpcdc::wire::kCodeUnauthenticated, "rejection code");
    Check(e.message() == "@@reject-message@@", "rejection message");
  }

  order.clear();
  auto stream = client.ServerStream(SReq("@@stream-message@@", @@interceptor-stream-count@@));
  int n = 0;
  while (true) {
    try {
      stream.Recv();
    } catch (const grpcdc::EndOfStream&) {
      break;
    }
    n++;
  }
  Check(n == @@interceptor-stream-count@@, "server-stream count");
  Check(order == std::vector<std::string>({"first:@@stream-path@@", "second"}),
        "stream order");

  std::printf("TestClientInterceptors OK\n");
}

}  // namespace tests
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Java
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-java)
  (parity-file "TestStructCodec.java"
#<<PARITY_EOF
package tests;

import echo.EchoGrpcDc;
import echo.EchoRequest;
import echo.EchoResponse;
import echo.EchoServiceImpl;
import grpcdc.Channel;
import grpcdc.MemoryTransport;
import grpcdc.Server;
import grpcdc.StatusException;
import grpcdc.Transport;
import grpcdc.Wire;
import java.io.EOFException;
import java.util.ArrayList;
import java.util.List;

/** Struct-codec negotiation: struct<->struct roundtrip, mismatch rejected, plain still works. */
public final class TestStructCodec {
    private TestStructCodec() {}

    private static EchoGrpcDc.EchoClient setup(boolean clientStruct, boolean serverStruct) {
        Transport[] pair = MemoryTransport.pair();
        Server server = new Server();
        server.setStructCodec(serverStruct);
        EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl());
        server.serveTransport(pair[1]);
        Channel channel = new Channel(pair[0]);
        channel.setStructCodec(clientStruct);
        return new EchoGrpcDc.EchoClient(channel);
    }

    private static EchoRequest req(String message, int count) {
        return new EchoRequest(message, count, 0);
    }

    static void check(boolean condition, String what) {
        if (!condition) {
            throw new AssertionError(what);
        }
    }

    public static void main(String[] args) throws Exception {
        // Struct client against struct server: all four shapes.
        EchoGrpcDc.EchoClient client = setup(true, true);

        EchoResponse unary = client.Unary(req("@@unary-message@@", 0));
        check(unary.message.equals("@@unary-echo@@"), "struct unary: " + unary);

        EchoGrpcDc.EchoServerStreamStream stream = client.ServerStream(req("@@stream-message@@", @@struct-stream-count@@));
        int n = 0;
        while (true) {
            try {
                stream.recv();
            } catch (EOFException eof) {
                break;
            }
            n++;
        }
        check(n == @@struct-stream-count@@, "struct server-stream count: " + n);

        EchoResponse joined = client.ClientStream(List.of(req("@@part-a@@", 0), req("@@part-b@@", 0)));
        check(joined.message.equals("@@joined@@"), "struct client-stream: " + joined);

        EchoGrpcDc.EchoBidiStream bidi = client.Bidi(List.of(req("@@bidi-a@@", 0), req("@@bidi-b@@", 0)));
        List<String> echoed = new ArrayList<>();
        while (true) {
            EchoResponse resp;
            try {
                resp = bidi.recv();
            } catch (EOFException eof) {
                break;
            }
            echoed.add(resp.message);
        }
        check(echoed.equals(List.of("@@bidi-a@@", "@@bidi-b@@")), "struct bidi: " + echoed);

        // Struct wire bytes actually differ from protobuf and carry the magic.
        byte[] structBytes = req("@@unary-message@@", 0).marshalStruct();
        check(structBytes.length > 4
                && structBytes[0] == 'D' && structBytes[1] == 'C'
                && structBytes[2] == 'S' && structBytes[3] == '1',
                "struct magic missing");
        EchoRequest back = new EchoRequest();
        back.unmarshalStruct(structBytes);
        check(back.message.equals("@@unary-message@@"), "struct roundtrip: " + back.message);

        // Struct client against a protobuf-only server: UNIMPLEMENTED.
        EchoGrpcDc.EchoClient mismatch = setup(true, false);
        try {
            mismatch.Unary(req("@@unary-message@@", 0));
            check(false, "struct client vs plain server should fail");
        } catch (StatusException e) {
            check(e.code == Wire.CODE_UNIMPLEMENTED, "mismatch status: " + e);
        }

        // Plain client against a struct-enabled server: protobuf default still works.
        EchoGrpcDc.EchoClient plain = setup(false, true);
        EchoResponse plainResp = plain.Unary(req("@@unary-message@@", 0));
        check(plainResp.message.equals("@@unary-echo@@"), "plain vs struct server: " + plainResp);

        System.out.println("TestStructCodec OK");
    }
}
PARITY_EOF
))

(define (emit-parity-interceptors-java)
  (parity-file "TestClientInterceptors.java"
#<<PARITY_EOF
// Client interceptors (Java): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.
// Prints TestClientInterceptors OK.
package tests;

import echo.EchoGrpcDc;
import echo.EchoRequest;
import echo.EchoResponse;
import echo.EchoServiceImpl;
import grpcdc.Channel;
import grpcdc.MemoryTransport;
import grpcdc.Server;
import grpcdc.StatusException;
import grpcdc.Transport;
import grpcdc.Wire;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public final class TestClientInterceptors {
    private TestClientInterceptors() {}

    private static void check(boolean ok, String what) {
        if (!ok) throw new AssertionError(what);
    }

    public static void main(String[] args) throws Exception {
        Server server = new Server();
        EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl());

        Transport[] pair = MemoryTransport.pair();
        server.serveTransport(pair[1]);
        Channel channel = new Channel(pair[0]);
        EchoGrpcDc.EchoClient client = new EchoGrpcDc.EchoClient(channel);

        List<String> order = new ArrayList<>();
        channel.addInterceptor((path, md) -> {
            order.add("first:" + path);
            return null;
        });
        channel.addInterceptor((path, md) -> {
            order.add("second");
            if ("@@block-value@@".equals(md.get("@@block-key@@"))) {
                throw new StatusException(Wire.CODE_UNAUTHENTICATED, "@@reject-message@@");
            }
            md.put("@@token-key@@", "@@token-value@@");
            return null;
        });

        EchoResponse resp = client.Unary(new EchoRequest("@@unary-message@@", 0, 0));
        check(resp.message.equals("@@unary-echo@@"), "unary: " + resp.message);
        check(order.equals(List.of("first:@@unary-path@@", "second")), "order: " + order);

        Map<String, String> md = new HashMap<>();
        md.put("@@block-key@@", "@@block-value@@");
        try {
            client.Unary(new EchoRequest("@@unary-message@@", 0, 0), md);
            throw new AssertionError("expected client interceptor rejection");
        } catch (StatusException e) {
            check(e.code == Wire.CODE_UNAUTHENTICATED, "rejection code: " + e.code);
        }

        order.clear();
        EchoGrpcDc.EchoServerStreamStream stream =
                client.ServerStream(new EchoRequest("@@stream-message@@", @@interceptor-stream-count@@, 0));
        List<Integer> got = new ArrayList<>();
        try {
            while (true) {
                got.add(stream.recv().index);
            }
        } catch (java.io.EOFException e) {
            // end of stream
        }
        check(got.equals(List.of(0, 1)), "server-stream: " + got);
        check(order.equals(List.of("first:@@stream-path@@", "second")), "stream order: " + order);

        System.out.println("TestClientInterceptors OK");
    }
}
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Kotlin
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-kotlin)
  (parity-file "TestStructCodec.kt"
#<<PARITY_EOF
package tests

import echo.EchoGrpcDc
import echo.EchoRequest
import echo.EchoServiceImpl
import grpcdc.Channel
import grpcdc.MemoryTransport
import grpcdc.Server
import grpcdc.StatusException
import grpcdc.Wire
import java.io.EOFException
import java.util.ArrayList

private fun setupStruct(clientStruct: Boolean, serverStruct: Boolean): EchoGrpcDc.EchoClient {
    val (a, b) = MemoryTransport.pair()
    val server = Server()
    server.setStructCodec(serverStruct)
    EchoGrpcDc.registerEchoServer(server, EchoServiceImpl())
    server.serveTransport(b)
    val channel = Channel(a)
    channel.setStructCodec(clientStruct)
    return EchoGrpcDc.EchoClient(channel)
}

/** Struct-codec negotiation: struct<->struct roundtrip, mismatch rejected, plain still works. */
fun testStructCodec() {
    val client = setupStruct(true, true)

    val unary = client.Unary(EchoRequest("@@unary-message@@", 0))
    check(unary.message == "@@unary-echo@@", "struct unary: $unary")

    val stream = client.ServerStream(EchoRequest("@@stream-message@@", @@struct-stream-count@@))
    var n = 0
    while (true) {
        try {
            stream.recv()
        } catch (e: EOFException) {
            break
        }
        n++
    }
    check(n == @@struct-stream-count@@, "struct server-stream count: $n")

    val joined = client.ClientStream(listOf(EchoRequest("@@part-a@@", 0), EchoRequest("@@part-b@@", 0)))
    check(joined.message == "@@joined@@", "struct client-stream: $joined")

    val bidi = client.Bidi(listOf(EchoRequest("@@bidi-a@@", 0), EchoRequest("@@bidi-b@@", 0)))
    val echoed = ArrayList<String>()
    while (true) {
        try {
            echoed.add(bidi.recv().message)
        } catch (e: EOFException) {
            break
        }
    }
    check(echoed == listOf("@@bidi-a@@", "@@bidi-b@@"), "struct bidi: $echoed")

    val structBytes = EchoRequest("@@unary-message@@", 0).marshalStruct()
    check(structBytes.size > 4
            && structBytes[0] == 'D'.code.toByte() && structBytes[1] == 'C'.code.toByte()
            && structBytes[2] == 'S'.code.toByte() && structBytes[3] == '1'.code.toByte(),
        "struct magic missing")
    val back = EchoRequest()
    back.unmarshalStruct(structBytes)
    check(back.message == "@@unary-message@@", "struct roundtrip: ${back.message}")

    val mismatch = setupStruct(true, false)
    try {
        mismatch.Unary(EchoRequest("@@unary-message@@", 0))
        check(false, "struct client vs plain server should fail")
    } catch (e: StatusException) {
        check(e.code == Wire.CODE_UNIMPLEMENTED, "mismatch status: $e")
    }

    val plain = setupStruct(false, true)
    val plainResp = plain.Unary(EchoRequest("@@unary-message@@", 0))
    check(plainResp.message == "@@unary-echo@@", "plain vs struct server: $plainResp")

    println("TestStructCodec OK")
}
PARITY_EOF
))

(define (emit-parity-interceptors-kotlin)
  (parity-file "TestClientInterceptors.kt"
#<<PARITY_EOF
package tests

import echo.EchoGrpcDc
import echo.EchoRequest
import echo.EchoServiceImpl
import grpcdc.Channel
import grpcdc.MemoryTransport
import grpcdc.Server
import grpcdc.StatusException
import grpcdc.Wire

// Client interceptors (Kotlin): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.

fun testClientInterceptors() {
    val server = Server()
    EchoGrpcDc.registerEchoServer(server, EchoServiceImpl())

    val (a, b) = MemoryTransport.pair()
    server.serveTransport(b)
    val channel = Channel(a)
    val client = EchoGrpcDc.EchoClient(channel)

    val order = mutableListOf<String>()
    channel.addInterceptor { path, _ ->
        order.add("first:$path")
        null
    }
    channel.addInterceptor { _, md ->
        order.add("second")
        if (md["@@block-key@@"] == "@@block-value@@") {
            throw StatusException(Wire.CODE_UNAUTHENTICATED, "@@reject-message@@")
        }
        md["@@token-key@@"] = "@@token-value@@"
        null
    }

    val resp = client.Unary(EchoRequest("@@unary-message@@", 0, 0))
    check(resp.message == "@@unary-echo@@") { "unary: ${resp.message}" }
    check(order == listOf("first:@@unary-path@@", "second")) { "order: $order" }

    try {
        client.Unary(EchoRequest("@@unary-message@@", 0, 0), mapOf("@@block-key@@" to "@@block-value@@"))
        throw AssertionError("expected client interceptor rejection")
    } catch (e: StatusException) {
        check(e.code == Wire.CODE_UNAUTHENTICATED) { "rejection code: ${e.code}" }
    }

    order.clear()
    val stream = client.ServerStream(EchoRequest("@@stream-message@@", @@interceptor-stream-count@@, 0))
    val got = mutableListOf<Int>()
    while (true) {
        try {
            got.add(stream.recv().index)
        } catch (e: java.io.EOFException) {
            break
        }
    }
    check(got == listOf(0, 1)) { "server-stream: $got" }
    check(order == listOf("first:@@stream-path@@", "second")) { "stream order: $order" }

    println("TestClientInterceptors OK")
}
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Scala
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-scala)
  (parity-file "TestStructCodec.scala"
#<<PARITY_EOF
package tests

import echo.{EchoGrpcDc, EchoRequest, EchoServiceImpl}
import grpcdc.{Channel, MemoryTransport, Server, StatusException, Wire}
import java.io.EOFException
import scala.collection.mutable.ListBuffer

private def setupStruct(clientStruct: Boolean, serverStruct: Boolean): EchoGrpcDc.EchoClient = {
  val (a, b) = MemoryTransport.pair()
  val server = new Server()
  server.setStructCodec(serverStruct)
  EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl())
  server.serveTransport(b)
  val channel = new Channel(a)
  channel.setStructCodec(clientStruct)
  new EchoGrpcDc.EchoClient(channel)
}

/** Struct-codec negotiation: struct<->struct roundtrip, mismatch rejected, plain still works. */
def testStructCodec(): Unit = {
  val client = setupStruct(true, true)

  val unary = client.Unary(EchoRequest("@@unary-message@@", 0))
  check(unary.message == "@@unary-echo@@", s"struct unary: $unary")

  val stream = client.ServerStream(EchoRequest("@@stream-message@@", @@struct-stream-count@@))
  var n = 0
  var done = false
  while (!done) {
    try {
      stream.recv()
      n += 1
    } catch {
      case e: EOFException => done = true
    }
  }
  check(n == @@struct-stream-count@@, s"struct server-stream count: $n")

  val joined = client.ClientStream(List(EchoRequest("@@part-a@@", 0), EchoRequest("@@part-b@@", 0)))
  check(joined.message == "@@joined@@", s"struct client-stream: $joined")

  val bidi = client.Bidi(List(EchoRequest("@@bidi-a@@", 0), EchoRequest("@@bidi-b@@", 0)))
  val echoed = ListBuffer[String]()
  done = false
  while (!done) {
    try {
      echoed += bidi.recv().message
    } catch {
      case e: EOFException => done = true
    }
  }
  check(echoed.toList == List("@@bidi-a@@", "@@bidi-b@@"), s"struct bidi: $echoed")

  val structBytes = EchoRequest("@@unary-message@@", 0).marshalStruct()
  check(structBytes.length > 4
      && structBytes(0) == 'D'.toByte && structBytes(1) == 'C'.toByte
      && structBytes(2) == 'S'.toByte && structBytes(3) == '1'.toByte,
    "struct magic missing")
  val back = new EchoRequest()
  back.unmarshalStruct(structBytes)
  check(back.message == "@@unary-message@@", s"struct roundtrip: ${back.message}")

  val mismatch = setupStruct(true, false)
  try {
    mismatch.Unary(EchoRequest("@@unary-message@@", 0))
    check(false, "struct client vs plain server should fail")
  } catch {
    case e: StatusException =>
      check(e.code == Wire.CODE_UNIMPLEMENTED, s"mismatch status: $e")
  }

  val plain = setupStruct(false, true)
  val plainResp = plain.Unary(EchoRequest("@@unary-message@@", 0))
  check(plainResp.message == "@@unary-echo@@", s"plain vs struct server: $plainResp")

  println("TestStructCodec OK")
}
PARITY_EOF
))

(define (emit-parity-interceptors-scala)
  (parity-file "TestClientInterceptors.scala"
#<<PARITY_EOF
package tests

import echo.{EchoGrpcDc, EchoRequest, EchoServiceImpl}
import grpcdc.{Channel, MemoryTransport, Server, StatusException, Wire}

// Client interceptors (Scala): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.

object TestClientInterceptors {
  private def check(ok: Boolean, what: String): Unit =
    if (!ok) throw new AssertionError(what)

  def run(): Unit = {
    val server = new Server()
    EchoGrpcDc.registerEchoServer(server, new EchoServiceImpl())

    val (a, b) = MemoryTransport.pair()
    server.serveTransport(b)
    val channel = new Channel(a)
    val client = new EchoGrpcDc.EchoClient(channel)

    val order = scala.collection.mutable.ListBuffer.empty[String]
    channel.addInterceptor { (path, _) =>
      order += s"first:$path"
      null
    }
    channel.addInterceptor { (_, md) =>
      order += "second"
      if (md.getOrElse("@@block-key@@", "") == "@@block-value@@") {
        throw StatusException(Wire.CODE_UNAUTHENTICATED, "@@reject-message@@")
      }
      md("@@token-key@@") = "@@token-value@@"
      null
    }

    val resp = client.Unary(new EchoRequest("@@unary-message@@", 0, 0))
    check(resp.message == "@@unary-echo@@", s"unary: ${resp.message}")
    check(order.toList == List("first:@@unary-path@@", "second"), s"order: $order")

    try {
      client.Unary(new EchoRequest("@@unary-message@@", 0, 0), Map("@@block-key@@" -> "@@block-value@@"))
      throw new AssertionError("expected client interceptor rejection")
    } catch {
      case e: StatusException =>
        check(e.code == Wire.CODE_UNAUTHENTICATED, s"rejection code: ${e.code}")
    }

    order.clear()
    val stream = client.ServerStream(new EchoRequest("@@stream-message@@", @@interceptor-stream-count@@, 0))
    val got = scala.collection.mutable.ListBuffer.empty[Int]
    var done = false
    while (!done) {
      try {
        got += stream.recv().index
      } catch {
        case _: java.io.EOFException => done = true
      }
    }
    check(got.toList == List(0, 1), s"server-stream: $got")
    check(order.toList == List("first:@@stream-path@@", "second"), s"stream order: $order")

    println("TestClientInterceptors OK")
  }
}
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; C#
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-csharp)
  (parity-file "TestStructCodec.cs"
#<<PARITY_EOF
using Echo;
using Grpcdc;

namespace Tests;

/// <summary>Struct-codec negotiation: struct&lt;-&gt;struct roundtrip, mismatch rejected, plain still works.</summary>
public static class TestStructCodec
{
    private static EchoGrpcDc.EchoClient Setup(bool clientStruct, bool serverStruct)
    {
        (ITransport a, ITransport b) = MemoryTransport.Pair();
        var server = new Server();
        server.SetStructCodec(serverStruct);
        EchoGrpcDc.RegisterEchoServer(server, new EchoServiceImpl());
        server.ServeTransport(b);
        var channel = new Channel(a);
        channel.SetStructCodec(clientStruct);
        return new EchoGrpcDc.EchoClient(channel);
    }

    private static EchoRequest Req(string message, int count) => new(message, count, 0);

    public static void Run()
    {
        EchoGrpcDc.EchoClient client = Setup(true, true);

        EchoResponse unary = client.Unary(Req("@@unary-message@@", 0));
        Program.Check(unary.Message == "@@unary-echo@@", $"struct unary: {unary}");

        var stream = client.ServerStream(Req("@@stream-message@@", @@struct-stream-count@@));
        int n = 0;
        while (true)
        {
            try
            {
                stream.Recv();
            }
            catch (EndOfStreamException)
            {
                break;
            }
            n++;
        }
        Program.Check(n == @@struct-stream-count@@, $"struct server-stream count: {n}");

        EchoResponse joined = client.ClientStream(new[] { Req("@@part-a@@", 0), Req("@@part-b@@", 0) });
        Program.Check(joined.Message == "@@joined@@", $"struct client-stream: {joined}");

        var bidi = client.Bidi(new[] { Req("@@bidi-a@@", 0), Req("@@bidi-b@@", 0) });
        var echoed = new List<string>();
        while (true)
        {
            EchoResponse resp;
            try
            {
                resp = bidi.Recv();
            }
            catch (EndOfStreamException)
            {
                break;
            }
            echoed.Add(resp.Message);
        }
        Program.Check(echoed.SequenceEqual(new[] { "@@bidi-a@@", "@@bidi-b@@" }), $"struct bidi: {string.Join(",", echoed)}");

        byte[] structBytes = Req("@@unary-message@@", 0).MarshalStruct();
        Program.Check(structBytes.Length > 4
            && structBytes[0] == (byte)'D' && structBytes[1] == (byte)'C'
            && structBytes[2] == (byte)'S' && structBytes[3] == (byte)'1',
            "struct magic missing");
        var back = new EchoRequest();
        back.UnmarshalStruct(structBytes);
        Program.Check(back.Message == "@@unary-message@@", $"struct roundtrip: {back.Message}");

        EchoGrpcDc.EchoClient mismatch = Setup(true, false);
        try
        {
            mismatch.Unary(Req("@@unary-message@@", 0));
            Program.Check(false, "struct client vs plain server should fail");
        }
        catch (StatusException e)
        {
            Program.Check(e.Code == Wire.CodeUnimplemented, $"mismatch status: {e}");
        }

        EchoGrpcDc.EchoClient plain = Setup(false, true);
        EchoResponse plainResp = plain.Unary(Req("@@unary-message@@", 0));
        Program.Check(plainResp.Message == "@@unary-echo@@", $"plain vs struct server: {plainResp}");

        Console.WriteLine("TestStructCodec OK");
    }
}
PARITY_EOF
))

(define (emit-parity-interceptors-csharp)
  (parity-file "TestClientInterceptors.cs"
#<<PARITY_EOF
using Echo;
using Grpcdc;

// Client interceptors (C#): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.
public static class TestClientInterceptors
{
    private static void Check(bool ok, string what)
    {
        if (!ok) throw new Exception("check failed: " + what);
    }

    public static void Run()
    {
        var server = new Server();
        EchoGrpcDc.RegisterEchoServer(server, new EchoServiceImpl());

        var (a, b) = MemoryTransport.Pair();
        server.ServeTransport(b);
        var channel = new Channel(a);
        var client = new EchoGrpcDc.EchoClient(channel);

        var order = new List<string>();
        channel.AddInterceptor((path, md) =>
        {
            order.Add("first:" + path);
            return null;
        });
        channel.AddInterceptor((path, md) =>
        {
            order.Add("second");
            if (md.TryGetValue("@@block-key@@", out var v) && v == "@@block-value@@")
            {
                throw new StatusException(Wire.CodeUnauthenticated, "@@reject-message@@");
            }
            md["@@token-key@@"] = "@@token-value@@";
            return null;
        });

        var resp = client.Unary(new EchoRequest { Message = "@@unary-message@@" });
        Check(resp.Message == "@@unary-echo@@", "unary");
        Check(order.SequenceEqual(new[] { "first:@@unary-path@@", "second" }), "order");

        try
        {
            client.Unary(new EchoRequest { Message = "@@unary-message@@" },
                new Dictionary<string, string> { ["@@block-key@@"] = "@@block-value@@" });
            throw new Exception("expected client interceptor rejection");
        }
        catch (StatusException e)
        {
            Check(e.Code == Wire.CodeUnauthenticated, "rejection code");
        }

        order.Clear();
        var stream = client.ServerStream(new EchoRequest { Message = "@@stream-message@@", Count = @@interceptor-stream-count@@ });
        var got = new List<int>();
        while (true)
        {
            try
            {
                got.Add(stream.Recv().Index);
            }
            catch (EndOfStreamException)
            {
                break;
            }
        }
        Check(got.SequenceEqual(new[] { 0, 1 }), "server-stream");
        Check(order.SequenceEqual(new[] { "first:@@stream-path@@", "second" }), "stream order");

        Console.WriteLine("TestClientInterceptors OK");
    }
}
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Dart
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-dart)
  (parity-file "test_struct_codec.dart"
#<<PARITY_EOF
import '../examples/echo_grpc_dc.dart';
import '../examples/echo_messages.dart';
import '../examples/echo_service_impl.dart';
import '../grpcdc/channel.dart';
import '../grpcdc/memory_transport.dart';
import '../grpcdc/server.dart';
import '../grpcdc/status.dart';
import '../grpcdc/wire.dart';
import 'test_util.dart';

EchoClient setupStruct(bool clientStruct, bool serverStruct) {
  final (a, b) = memoryTransportPair();
  final server = Server();
  server.setStructCodec(serverStruct);
  EchoGrpcDc.registerEchoServer(server, EchoServiceImpl());
  server.serveTransport(b);
  final channel = Channel(a);
  channel.setStructCodec(clientStruct);
  return EchoClient(channel);
}

/// Struct-codec negotiation: struct<->struct roundtrip, mismatch rejected, plain still works.
Future<void> testStructCodec() async {
  final client = setupStruct(true, true);

  final unary = await client.unary(EchoRequest('@@unary-message@@', 0));
  check(unary.message == '@@unary-echo@@', 'struct unary: $unary');

  final stream = await client.serverStream(EchoRequest('@@stream-message@@', @@struct-stream-count@@));
  var n = 0;
  await for (final _ in stream.responses) {
    n++;
  }
  check(n == @@struct-stream-count@@, 'struct server-stream count: $n');

  final joined =
      await client.clientStream([EchoRequest('@@part-a@@', 0), EchoRequest('@@part-b@@', 0)]);
  check(joined.message == '@@joined@@', 'struct client-stream: $joined');

  final bidi = await client.bidi([EchoRequest('@@bidi-a@@', 0), EchoRequest('@@bidi-b@@', 0)]);
  final echoed = <String>[];
  await for (final resp in bidi.responses) {
    echoed.add(resp.message);
  }
  check(echoed.toString() == ['@@bidi-a@@', '@@bidi-b@@'].toString(), 'struct bidi: $echoed');

  final structBytes = EchoRequest('@@unary-message@@', 0).marshalStruct();
  check(
      structBytes.length > 4 &&
          structBytes[0] == 0x44 &&
          structBytes[1] == 0x43 &&
          structBytes[2] == 0x53 &&
          structBytes[3] == 0x31,
      'struct magic missing');
  final back = EchoRequest();
  back.unmarshalStruct(structBytes);
  check(back.message == '@@unary-message@@', 'struct roundtrip: ${back.message}');

  final mismatch = setupStruct(true, false);
  try {
    await mismatch.unary(EchoRequest('@@unary-message@@', 0));
    check(false, 'struct client vs plain server should fail');
  } on StatusException catch (e) {
    check(e.code == Wire.codeUnimplemented, 'mismatch status: $e');
  }

  final plain = setupStruct(false, true);
  final plainResp = await plain.unary(EchoRequest('@@unary-message@@', 0));
  check(plainResp.message == '@@unary-echo@@', 'plain vs struct server: $plainResp');

  print('TestStructCodec OK');
}
PARITY_EOF
))

(define (emit-parity-interceptors-dart)
  (parity-file "test_client_interceptors.dart"
#<<PARITY_EOF
// Client interceptors (Dart): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the JS/Go/Python/Ruby client interceptor tests.

import 'dart:io';

import '../examples/echo_grpc_dc.dart';
import '../examples/echo_messages.dart';
import '../examples/echo_service_impl.dart';
import '../grpcdc/channel.dart';
import '../grpcdc/memory_transport.dart';
import '../grpcdc/server.dart';
import '../grpcdc/status.dart';
import '../grpcdc/wire.dart';

void check(bool ok, String what) {
  if (!ok) {
    stderr.writeln('FAIL $what');
    exit(1);
  }
}

Future<void> testClientInterceptors() async {
  final (a, b) = memoryTransportPair();
  final server = Server();
  EchoGrpcDc.registerEchoServer(server, EchoServiceImpl());
  server.serveTransport(b);
  final channel = Channel(a);
  final client = EchoClient(channel);

  final order = <String>[];
  channel.addInterceptor((path, metadata) {
    order.add('first:$path');
    return null;
  });
  channel.addInterceptor((path, metadata) {
    order.add('second');
    if (metadata['@@block-key@@'] == '@@block-value@@') {
      throw StatusException(Wire.codeUnauthenticated, '@@reject-message@@');
    }
    metadata['@@token-key@@'] = '@@token-value@@';
    return null;
  });

  final resp = await client.unary(EchoRequest('@@unary-message@@', 0));
  check(resp.message == '@@unary-echo@@', 'unary: $resp');
  check(order.join(',') == 'first:@@unary-path@@,second', 'order: $order');

  var rejected = false;
  try {
    await client.unary(EchoRequest('@@unary-message@@', 0), metadata: {'@@block-key@@': '@@block-value@@'});
  } on StatusException catch (e) {
    rejected = e.code == Wire.codeUnauthenticated;
  }
  check(rejected, 'rejection code');

  order.clear();
  final got = <int>[];
  final stream = await client.serverStream(EchoRequest('@@stream-message@@', @@interceptor-stream-count@@));
  await for (final r in stream.responses) {
    got.add(r.index);
  }
  check(got.join(',') == '0,1', 'server-stream: $got');
  check(order.join(',') == 'first:@@stream-path@@,second',
      'stream order: $order');

  print('TestClientInterceptors OK');
}

Future<void> main() => testClientInterceptors();
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Swift
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-swift)
  (parity-file "TestStructCodec.swift"
#<<PARITY_EOF
import Foundation

private func SetupStruct(_ clientStruct: Bool, _ serverStruct: Bool) -> EchoGrpcDc.EchoClient {
    let (a, b) = MemoryTransport.Pair()
    let server = Server()
    server.SetStructCodec(serverStruct)
    EchoGrpcDc.RegisterEchoServer(server, EchoServiceImpl())
    server.ServeTransport(b)
    let channel = Channel(a)
    channel.SetStructCodec(clientStruct)
    return EchoGrpcDc.EchoClient(channel)
}

/// Struct-codec negotiation: struct<->struct roundtrip, mismatch rejected, plain still works.
func TestStructCodec() throws {
    let client = SetupStruct(true, true)

    let unary = try client.Unary(EchoRequest("@@unary-message@@", 0))
    try Check(unary.message == "@@unary-echo@@", "struct unary: \(unary)")

    let stream = try client.ServerStream(EchoRequest("@@stream-message@@", @@struct-stream-count@@))
    var n = 0
    while true {
        do {
            _ = try stream.Recv()
            n += 1
        } catch is EndOfStreamError {
            break
        }
    }
    try Check(n == @@struct-stream-count@@, "struct server-stream count: \(n)")

    let joined = try client.ClientStream([EchoRequest("@@part-a@@", 0), EchoRequest("@@part-b@@", 0)])
    try Check(joined.message == "@@joined@@", "struct client-stream: \(joined)")

    let bidi = try client.Bidi([EchoRequest("@@bidi-a@@", 0), EchoRequest("@@bidi-b@@", 0)])
    var echoed: [String] = []
    while true {
        do {
            echoed.append(try bidi.Recv().message)
        } catch is EndOfStreamError {
            break
        }
    }
    try Check(echoed == ["@@bidi-a@@", "@@bidi-b@@"], "struct bidi: \(echoed)")

    let structBytes = try EchoRequest("@@unary-message@@", 0).MarshalStruct()
    try Check(structBytes.count > 4
        && structBytes[0] == 0x44 && structBytes[1] == 0x43
        && structBytes[2] == 0x53 && structBytes[3] == 0x31,
        "struct magic missing")
    let back = EchoRequest()
    try back.UnmarshalStruct(structBytes)
    try Check(back.message == "@@unary-message@@", "struct roundtrip: \(back.message)")

    let mismatch = SetupStruct(true, false)
    do {
        _ = try mismatch.Unary(EchoRequest("@@unary-message@@", 0))
        try Check(false, "struct client vs plain server should fail")
    } catch let e as StatusException {
        try Check(e.code == Wire.CodeUnimplemented, "mismatch status: \(e)")
    }

    let plain = SetupStruct(false, true)
    let plainResp = try plain.Unary(EchoRequest("@@unary-message@@", 0))
    try Check(plainResp.message == "@@unary-echo@@", "plain vs struct server: \(plainResp)")

    print("TestStructCodec OK")
}
PARITY_EOF
))

(define (emit-parity-interceptors-swift)
  (parity-file "TestClientInterceptors.swift"
#<<PARITY_EOF
import Foundation

/// Client interceptors (Swift): install order, metadata
/// mutation, rejection before frames. Mirrors the other
/// languages' client interceptor tests.
func TestClientInterceptors() throws {
    let (a, b) = MemoryTransport.Pair()
    let server = Server()
    EchoGrpcDc.RegisterEchoServer(server, EchoServiceImpl())
    server.ServeTransport(b)
    let channel = Channel(a)
    let client = EchoGrpcDc.EchoClient(channel)

    var order: [String] = []
    channel.AddInterceptor { path, _ in
        order.append("first:\(path)")
    }
    channel.AddInterceptor { _, metadata in
        order.append("second")
        if metadata["@@block-key@@"] == "@@block-value@@" {
            throw StatusException(Wire.CodeUnauthenticated, "@@reject-message@@")
        }
        metadata["@@token-key@@"] = "@@token-value@@"
    }

    let unary = try client.Unary(EchoRequest("@@unary-message@@", 0))
    try Check(unary.message == "@@unary-echo@@", "unary: \(unary)")
    try Check(order == ["first:@@unary-path@@", "second"], "order: \(order)")

    do {
        _ = try client.Unary(EchoRequest("@@unary-message@@", 0), ["@@block-key@@": "@@block-value@@"])
        try Check(false, "expected client interceptor rejection")
    } catch let e as StatusException {
        try Check(e.code == Wire.CodeUnauthenticated, "rejection code: \(e)")
        try Check(e.message == "@@reject-message@@", "rejection message: \(e)")
    }

    order = []
    let stream = try client.ServerStream(EchoRequest("@@stream-message@@", @@interceptor-stream-count@@))
    var n = 0
    while true {
        do {
            _ = try stream.Recv()
            n += 1
        } catch is EndOfStreamError {
            break
        }
    }
    try Check(n == @@interceptor-stream-count@@, "server-stream count: \(n)")
    try Check(order == ["first:@@stream-path@@", "second"], "stream order: \(order)")

    print("TestClientInterceptors OK")
}
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Lua
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-lua)
  (parity-file "test_struct_codec.lua"
#<<PARITY_EOF
local channelModule = require("grpcdc.channel")
local serverModule = require("grpcdc.server")
local statusModule = require("grpcdc.status")
local wire = require("grpcdc.wire")
local memoryModule = require("grpcdc.memory_transport")
local stubs = require("examples.echo_grpc_dc")
local impl = require("examples.echo_service_impl")
local messages = require("examples.echo_messages")
local util = require("test_util")

local EchoRequest = messages.EchoRequest
local EndOfStream = statusModule.EndOfStream

local function req(message, count)
  return EchoRequest.new(message, count)
end

local function setup(clientStruct, serverStruct)
  local a, b = memoryModule.memoryTransportPair()
  local server = serverModule.Server.new()
  server:setStructCodec(serverStruct)
  stubs.registerEchoServer(server, impl)
  server:serveTransport(b)
  local channel = channelModule.Channel.new(a)
  channel:setStructCodec(clientStruct)
  return stubs.EchoClient.new(channel)
end

--- Struct-codec negotiation: struct<->struct roundtrip, mismatch
--- rejected UNIMPLEMENTED, plain client still works.
local function testStructCodec()
  local client = setup(true, true)

  local unary = client:unary(req("@@unary-message@@", 0))
  util.check(unary.message == "@@unary-echo@@", "struct unary: " .. unary.message)

  local stream = client:serverStream(req("@@stream-message@@", @@struct-stream-count@@))
  local n = 0
  while true do
    local ok, resp = pcall(function() return stream:recv() end)
    if not ok then
      if resp == EndOfStream then break end
      error(resp, 0)
    end
    n = n + 1
  end
  util.check(n == @@struct-stream-count@@, "struct server-stream count: " .. n)

  local joined = client:clientStream({ req("@@part-a@@", 0), req("@@part-b@@", 0) })
  util.check(joined.message == "@@joined@@", "struct client-stream: " .. joined.message)

  local bidi = client:bidi({ req("@@bidi-a@@", 0), req("@@bidi-b@@", 0) })
  local echoed = {}
  while true do
    local ok, resp = pcall(function() return bidi:recv() end)
    if not ok then
      if resp == EndOfStream then break end
      error(resp, 0)
    end
    echoed[#echoed + 1] = resp.message
  end
  util.check(#echoed == 2 and echoed[1] == "@@bidi-a@@" and echoed[2] == "@@bidi-b@@",
    "struct bidi: " .. table.concat(echoed, ","))

  local structBytes = req("@@unary-message@@", 0):marshalStruct()
  util.check(structBytes:sub(1, 4) == "DCS1", "struct magic")
  local back = EchoRequest.new()
  back:unmarshalStruct(structBytes)
  util.check(back.message == "@@unary-message@@", "struct roundtrip: " .. back.message)

  local mismatch = setup(true, false)
  local ok, err = pcall(function() return mismatch:unary(req("@@unary-message@@", 0)) end)
  util.check(not ok, "struct client vs plain server should fail")
  util.check(type(err) == "table" and err.code == wire.CODE_UNIMPLEMENTED,
    "mismatch status: " .. tostring(err))

  local plain = setup(false, true)
  local plainResp = plain:unary(req("@@unary-message@@", 0))
  util.check(plainResp.message == "@@unary-echo@@",
    "plain vs struct server: " .. plainResp.message)

  print("TestStructCodec OK")
end

return testStructCodec
PARITY_EOF
))

(define (emit-parity-interceptors-lua)
  (parity-file "test_client_interceptors.lua"
#<<PARITY_EOF
-- Client interceptors (Lua): install order, metadata
-- mutation reaching the server, rejection before frames.
-- Mirrors the other languages' client interceptor tests.

return function()
package.path = "lua/?.lua;lua/?/init.lua;" .. package.path
local channelModule = require("grpcdc.channel")
local serverModule = require("grpcdc.server")
local statusModule = require("grpcdc.status")
local wire = require("grpcdc.wire")
local memoryModule = require("grpcdc.memory_transport")
local stubs = require("examples.echo_grpc_dc")
local impl = require("examples.echo_service_impl")
local messages = require("examples.echo_messages")

local EchoRequest = messages.EchoRequest

local function check(ok, what)
    if not ok then error("check failed: " .. what) end
end

local a, b = memoryModule.memoryTransportPair()
local server = serverModule.Server.new()
stubs.registerEchoServer(server, impl)
server:serveTransport(b)
local channel = channelModule.Channel.new(a)
local client = stubs.EchoClient.new(channel)

local order = {}
channel:add_interceptor(function(path, _metadata)
    order[#order + 1] = "first:" .. path
end)
channel:add_interceptor(function(_path, metadata)
    order[#order + 1] = "second"
    if metadata["@@block-key@@"] == "@@block-value@@" then
        statusModule.raise(statusModule.Status.new(wire.CODE_UNAUTHENTICATED, "@@reject-message@@"))
    end
    metadata["@@token-key@@"] = "@@token-value@@"
end)

local resp = client:unary(EchoRequest.new("@@unary-message@@", 0))
check(resp.message == "@@unary-echo@@", "unary: " .. resp.message)
check(#order == 2 and order[1] == "first:@@unary-path@@" and order[2] == "second",
    "order: " .. table.concat(order, ","))

local ok, err = pcall(function()
    client:unary(EchoRequest.new("@@unary-message@@", 0), { ["@@block-key@@"] = "@@block-value@@" })
end)
check(not ok, "expected client interceptor rejection")
check(tostring(err):find("@@reject-message@@", 1, true) ~= nil,
    "rejection message: " .. tostring(err))

order = {}
local got = {}
local stream = client:serverStream(EchoRequest.new("@@stream-message@@", @@interceptor-stream-count@@))
while true do
    local ok, resp = pcall(function() return stream:recv() end)
    if not ok then break end
    got[#got + 1] = resp.index
end
check(#got == @@interceptor-stream-count@@ and got[1] == 0 and got[2] == 1, "server-stream")
check(#order == 2 and order[1] == "first:@@stream-path@@" and order[2] == "second",
    "stream order: " .. table.concat(order, ","))

print("TestClientInterceptors OK")
end
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Ruby
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-ruby)
  (parity-file "test_struct_codec.rb"
#<<PARITY_EOF
# Struct-codec negotiation: struct<->struct roundtrip all four
# shapes, struct client to protobuf server fails UNIMPLEMENTED,
# plain client to struct server succeeds.

require "grpcdc"
require_relative "test_util"

module TestStructCodec
  def self.req(message, count = 0)
    EchoPb::EchoRequest.new(message: message, count: count)
  end

  def self.setup(client_struct, server_struct)
    a, b = Grpcdc.memory_transport_pair
    server = Grpcdc::Server.new
    server.set_struct_codec(server_struct)
    EchoGrpcDc.register_echo_server(server, EchoService.new)
    server.serve_transport(b)
    channel = Grpcdc::Channel.new(a)
    channel.set_struct_codec(client_struct)
    EchoGrpcDc::EchoClient.new(channel)
  end

  def self.run
    require "echo_grpc_dc"
    require "echo_pb"
    require "echo_service"

    client = setup(true, true)

    resp = client.Unary(req("@@unary-message@@"))
    TestUtil.assert_eq(resp.message, "@@unary-echo@@", "struct unary")

    responses = client.ServerStream(req("@@stream-message@@", @@struct-stream-count@@)).to_a
    TestUtil.assert_eq(responses.map(&:index), [0, 1, 2], "struct server-stream")

    resp = client.ClientStream([req("@@part-a@@"), req("@@part-b@@")])
    TestUtil.assert_eq(resp.message, "@@joined@@", "struct client-stream")

    responses = client.Bidi([req("@@bidi-a@@"), req("@@bidi-b@@")]).to_a
    TestUtil.assert_eq(responses.map(&:message), %w[@@bidi-a@@ @@bidi-b@@], "struct bidi")

    bytes = req("@@unary-message@@").marshal_struct
    TestUtil.check(bytes.start_with?("DCS1"), "struct magic")
    back = EchoPb::EchoRequest.new.unmarshal_struct(bytes)
    TestUtil.assert_eq(back.message, "@@unary-message@@", "struct roundtrip")

    mismatch = setup(true, false)
    begin
      mismatch.Unary(req("@@unary-message@@"))
      raise "expected StatusError"
    rescue Grpcdc::StatusError => e
      TestUtil.assert_eq(e.code, Grpcdc::CODE_UNIMPLEMENTED, "mismatch status")
    end

    plain = setup(false, true)
    resp = plain.Unary(req("@@unary-message@@"))
    TestUtil.assert_eq(resp.message, "@@unary-echo@@", "plain vs struct server")

    puts "TestStructCodec OK"
  end
end
PARITY_EOF
))

(define (emit-parity-interceptors-ruby)
  (parity-file "test_client_interceptors.rb"
#<<PARITY_EOF
# Client interceptors (Ruby): install order, metadata
# mutation reaching the server, rejection before frames.
# Mirrors the JS/Go/Python client interceptor tests.

require_relative "test_util"

module TestClientInterceptors
  def self.run
    require "grpcdc"
    require "echo_grpc_dc"
    require "echo_service"

    a, b = Grpcdc.memory_transport_pair
    server = Grpcdc::Server.new
    EchoGrpcDc.register_echo_server(server, EchoService.new)
    server.serve_transport(b)
    channel = Grpcdc::Channel.new(a)
    client = EchoGrpcDc::EchoClient.new(channel)

    order = []
    channel.add_interceptor do |path, _metadata|
      order << "first:#{path}"
      nil
    end
    channel.add_interceptor do |_path, metadata|
      order << "second"
      if metadata["@@block-key@@"] == "@@block-value@@"
        raise Grpcdc::StatusError.new(Grpcdc::CODE_UNAUTHENTICATED, "@@reject-message@@")
      end
      metadata["@@token-key@@"] = "@@token-value@@"
      nil
    end

    resp = client.Unary(EchoPb::EchoRequest.new(message: "hi"))
    TestUtil.assert_eq(resp.message, "echo: hi", "unary")
    TestUtil.assert_eq(order, ["first:@@unary-path@@", "second"], "order")

    begin
      client.Unary(EchoPb::EchoRequest.new(message: "hi"), { "@@block-key@@" => "@@block-value@@" })
      raise "expected client interceptor rejection"
    rescue Grpcdc::StatusError => e
      TestUtil.assert_eq(e.code, Grpcdc::CODE_UNAUTHENTICATED, "rejection code")
    end

    order.clear
    got = client.ServerStream(EchoPb::EchoRequest.new(message: "@@stream-message@@", count: @@interceptor-stream-count@@)).map(&:index)
    TestUtil.assert_eq(got, [0, 1], "server-stream")
    TestUtil.assert_eq(order, ["first:@@stream-path@@", "second"], "stream order")

    puts "TestClientInterceptors OK"
  end
end
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; PHP (write-runtime-files adds the <?php opener)
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-php)
  (parity-file "test_struct_codec.php"
#<<PARITY_EOF
// Struct-codec negotiation: struct<->struct roundtrip all four
// shapes, struct client to protobuf server fails UNIMPLEMENTED,
// plain client to struct server succeeds.

require_once __DIR__ . "/../grpcdc.php";
require_once __DIR__ . "/../examples/echo_grpc_dc.php";
require_once __DIR__ . "/../examples/echo_pb.php";
require_once __DIR__ . "/../examples/echo_service.php";
require_once __DIR__ . "/test_util.php";

final class TestStructCodec
{
    private static function req(string $message, int $count = 0): \EchoPb\EchoRequest
    {
        return new \EchoPb\EchoRequest($message, $count);
    }

    private static function setup(bool $clientStruct, bool $serverStruct): \EchoGrpcDc\EchoClient
    {
        [$a, $b] = \Grpcdc\memoryTransportPair();
        $server = new \Grpcdc\Server();
        $server->setStructCodec($serverStruct);
        \EchoGrpcDc\registerEchoServer($server, new EchoService());
        $serverEp = $server->serveTransport($b);
        $channel = new \Grpcdc\Channel($a);
        $channel->setStructCodec($clientStruct);
        T::wirePeerPumps($channel->endpoint, $serverEp);
        return new \EchoGrpcDc\EchoClient($channel);
    }

    public static function run(): void
    {
        $client = self::setup(true, true);

        $resp = $client->Unary(self::req("@@unary-message@@"));
        T::assertEq($resp->message, "@@unary-echo@@", "struct unary");

        $responses = iterator_to_array($client->ServerStream(self::req("@@stream-message@@", @@struct-stream-count@@))->iterate(), false);
        T::assertEq(array_map(fn($r) => $r->index, $responses), [0, 1, 2], "struct server-stream");

        $resp = $client->ClientStream([self::req("@@part-a@@"), self::req("@@part-b@@")]);
        T::assertEq($resp->message, "@@joined@@", "struct client-stream");

        $responses = iterator_to_array($client->Bidi([self::req("@@bidi-a@@"), self::req("@@bidi-b@@")])->iterate(), false);
        T::assertEq(array_map(fn($r) => $r->message, $responses), ["@@bidi-a@@", "@@bidi-b@@"], "struct bidi");

        $bytes = self::req("@@unary-message@@")->marshalStruct();
        T::check(str_starts_with($bytes, "DCS1"), "struct magic");
        $back = (new \EchoPb\EchoRequest())->unmarshalStruct($bytes);
        T::assertEq($back->message, "@@unary-message@@", "struct roundtrip");

        $mismatch = self::setup(true, false);
        try {
            $mismatch->Unary(self::req("@@unary-message@@"));
            throw new \Exception("expected StatusError");
        } catch (\Grpcdc\StatusError $e) {
            T::assertEq($e->statusCode, \Grpcdc\Wire::CODE_UNIMPLEMENTED, "mismatch status");
        }

        $plain = self::setup(false, true);
        $resp = $plain->Unary(self::req("@@unary-message@@"));
        T::assertEq($resp->message, "@@unary-echo@@", "plain vs struct server");

        echo "TestStructCodec OK\n";
    }
}
PARITY_EOF
))

(define (emit-parity-interceptors-php)
  (parity-file "test_client_interceptors.php"
#<<PARITY_EOF
// Client interceptors (PHP): install order, metadata
// mutation reaching the server, rejection before frames.
// Mirrors the other languages' client interceptor tests.

require_once __DIR__ . "/../grpcdc.php";
require_once __DIR__ . "/../examples/echo_grpc_dc.php";
require_once __DIR__ . "/../examples/echo_pb.php";
require_once __DIR__ . "/../examples/echo_service.php";
require_once __DIR__ . "/test_util.php";

use Grpcdc\Channel;
use Grpcdc\Server;
use Grpcdc\StatusError;
use Grpcdc\Wire;

$server = new Server();
\EchoGrpcDc\registerEchoServer($server, new EchoService());
[$a, $b] = \Grpcdc\memoryTransportPair();
$serverEp = $server->serveTransport($b);
$channel = new Channel($a);
T::wirePeerPumps($channel->endpoint, $serverEp);
$client = new \EchoGrpcDc\EchoClient($channel);

$order = [];
$channel->addInterceptor(function (string $path, array $metadata) use (&$order) {
    $order[] = "first:$path";
    return null;
});
$channel->addInterceptor(function (string $path, array $metadata) use (&$order) {
    $order[] = "second";
    if (($metadata["@@block-key@@"] ?? null) === "@@block-value@@") {
        throw new StatusError(Wire::CODE_UNAUTHENTICATED, "@@reject-message@@");
    }
    $metadata["@@token-key@@"] = "@@token-value@@";
    return $metadata;
});

$resp = $client->Unary(new \EchoPb\EchoRequest("@@unary-message@@", 0));
T::check($resp->message === "@@unary-echo@@", "unary");
T::check($order === ["first:@@unary-path@@", "second"], "order: " . json_encode($order));

try {
    $client->Unary(new \EchoPb\EchoRequest("@@unary-message@@", 0), ["@@block-key@@" => "@@block-value@@"]);
    T::check(false, "expected client interceptor rejection");
} catch (StatusError $e) {
    T::check($e->statusCode === Wire::CODE_UNAUTHENTICATED, "rejection code");
}

$order = [];
$got = [];
foreach ($client->ServerStream(new \EchoPb\EchoRequest("@@stream-message@@", @@interceptor-stream-count@@))->iterate() as $r) {
    $got[] = $r->index;
}
T::check($got === [0, 1], "server-stream");
T::check($order === ["first:@@stream-path@@", "second"], "stream order");

echo "TestClientInterceptors OK\n";
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Python
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-python)
  (parity-file "test_struct_codec.py"
#<<PARITY_EOF
"""Struct-codec negotiation: struct<->struct roundtrip, mismatch rejected, plain still works."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))

import grpcdc
import echo_grpc_dc
from echo_pb import EchoRequest, EchoResponse
from echo_service import EchoService


def req(message, count=0):
    return EchoRequest(message=message, count=count)


def setup(client_struct, server_struct):
    a, b = grpcdc.memory_transport_pair()
    server = grpcdc.Server()
    server.set_struct_codec(server_struct)
    echo_grpc_dc.register_echo_server(server, EchoService())
    server.serve_transport(b)
    channel = grpcdc.Channel(a)
    channel.set_struct_codec(client_struct)
    return echo_grpc_dc.EchoClient(channel)


class TestStructCodec(unittest.TestCase):
    def test_struct_all_shapes(self):
        client = setup(True, True)
        resp = client.Unary(req("@@unary-message@@"))
        self.assertEqual(resp.message, "@@unary-echo@@")

        responses = list(client.ServerStream(req("@@stream-message@@", @@struct-stream-count@@)))
        self.assertEqual([r.index for r in responses], [0, 1, 2])

        joined = client.ClientStream([req("@@part-a@@"), req("@@part-b@@")])
        self.assertEqual(joined.message, "@@joined@@")

        echoed = list(client.Bidi([req("@@bidi-a@@"), req("@@bidi-b@@")]))
        self.assertEqual([r.message for r in echoed], ["@@bidi-a@@", "@@bidi-b@@"])

    def test_struct_magic_and_roundtrip(self):
        data = req("@@unary-message@@").marshal_struct()
        self.assertEqual(data[0:4], b"DCS1")
        back = EchoRequest()
        back.unmarshal_struct(data)
        self.assertEqual(back.message, "@@unary-message@@")

    def test_struct_client_vs_plain_server_unimplemented(self):
        client = setup(True, False)
        with self.assertRaises(grpcdc.StatusError) as cm:
            client.Unary(req("@@unary-message@@"))
        self.assertEqual(cm.exception.code, 12)  # UNIMPLEMENTED

    def test_plain_client_vs_struct_server(self):
        client = setup(False, True)
        resp = client.Unary(req("@@unary-message@@"))
        self.assertEqual(resp.message, "@@unary-echo@@")


if __name__ == "__main__":
    unittest.main()
PARITY_EOF
))

(define (emit-parity-interceptors-python)
  (parity-file "test_client_interceptors.py"
#<<PARITY_EOF
"""Client interceptors (Python): install order, metadata
mutation reaching the server, rejection before frames.
Mirrors the JS/Go client interceptor tests."""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples"))

import grpcdc
from grpcdc import wire_gen
import echo_grpc_dc
from echo_pb import EchoRequest
from echo_service import EchoService


class TestClientInterceptors(unittest.TestCase):
    def setUp(self):
        a, b = grpcdc.memory_transport_pair()
        self.server = grpcdc.Server()
        echo_grpc_dc.register_echo_server(self.server, EchoService())
        self.server.serve_transport(b)
        self.channel = grpcdc.Channel(a)
        self.client = echo_grpc_dc.EchoClient(self.channel)

    def test_order_mutation_rejection(self):
        order = []

        def first(path, metadata):
            order.append(f"first:{path}")

        def second(path, metadata):
            order.append("second")
            if metadata.get("@@block-key@@") == "@@block-value@@":
                raise grpcdc.StatusError(
                    wire_gen.CODE_UNAUTHENTICATED, "@@reject-message@@")
            metadata["@@token-key@@"] = "@@token-value@@"

        self.channel.add_interceptor(first)
        self.channel.add_interceptor(second)

        resp = self.client.Unary(EchoRequest(message="hi"))
        self.assertEqual(resp.message, "echo: hi")
        self.assertEqual(order, ["first:@@unary-path@@", "second"])

        with self.assertRaises(grpcdc.StatusError) as cm:
            self.client.Unary(EchoRequest(message="hi"),
                              metadata={"@@block-key@@": "@@block-value@@"})
        self.assertEqual(cm.exception.code, wire_gen.CODE_UNAUTHENTICATED)

        # Streaming calls go through the same hook.
        order.clear()
        got = [r.index for r in self.client.ServerStream(
            EchoRequest(message="@@stream-message@@", count=@@interceptor-stream-count@@))]
        self.assertEqual(got, [0, 1])
        self.assertEqual(order, ["first:@@stream-path@@", "second"])


if __name__ == "__main__":
    unittest.main()
PARITY_EOF
))

;; ---------------------------------------------------------------------------
;; Rust (struct corpus + interceptors against the native runtime;
;; the corpus scenario is Rust-specific: byte-stable transcode on
;; the generated interop messages, corrupt-input safety)
;; ---------------------------------------------------------------------------

(define (emit-parity-struct-rust)
  (parity-file "struct_codec.rs"
#<<PARITY_EOF
//! Struct codec corpus: roundtrip and protobuf<->struct
//! transcode stability on the generated interop messages, plus
//! corrupt-input safety. The layout is byte-identical to the Go
//! struct codec (template-go.rkt / template-rust.rkt v1).

#[path = "../gen/messages_pb.rs"]
mod messages_pb;

use messages_pb::{Payload, PayloadType, SimpleRequest};

fn sample() -> SimpleRequest {
    SimpleRequest {
        response_type: PayloadType::Compressable,
        response_size: 1024,
        payload: Some(Box::new(Payload {
            r#type: PayloadType::Compressable,
            body: vec![0xAB; 4096],
            unknown_fields: Vec::new(),
        })),
        fill_username: true,
        fill_server_id: true,
        ..Default::default()
    }
}

#[test]
fn struct_roundtrip_and_transcode() {
    let req = sample();
    let bytes = req.marshal_struct();
    assert_eq!(&bytes[0..4], b"DCS1");
    let back = SimpleRequest::unmarshal_struct(&bytes).unwrap();
    assert_eq!(back.response_size, 1024);
    assert_eq!(back.payload.as_ref().unwrap().body.len(), 4096);
    // struct -> protobuf -> struct must be byte-stable.
    let from_pb = SimpleRequest::decode(&back.encode()).unwrap();
    assert_eq!(bytes, from_pb.marshal_struct());
    // Truncated input errors instead of panicking.
    assert!(SimpleRequest::unmarshal_struct(&bytes[..5]).is_err());
    // Wrong schema fingerprint errors.
    let mut bad = bytes.clone();
    bad[8] ^= 0xFF;
    assert!(SimpleRequest::unmarshal_struct(&bad).is_err());
}
PARITY_EOF
))

(define (emit-parity-interceptors-rust)
  (parity-file "client_interceptors.rs"
#<<PARITY_EOF
//! Client interceptors (Rust): install order, metadata
//! mutation reaching the server, rejection before
//! frames. Mirrors the other languages' client
//! interceptor tests.

#[path = "../gen/echo_pb.rs"]
mod pb;

#[path = "../examples/echo_demo/pb_message_impl.rs"]
mod pb_message_impl;

#[path = "../gen/echo_grpc_dc.rs"]
mod stub;

use futures_util::StreamExt;
use grpc_dc::{
    loopback_pair, CallCtx, CallOptions, Channel, Code, DcTransport, RequestStream,
    ResponseStream, Server, Status,
};
use std::sync::{Arc, Mutex};
use stub::{echo_service, Echo, EchoClient};

struct EchoService;

#[grpc_dc::async_trait]
impl Echo for EchoService {
    async fn unary(&self, req: pb::EchoRequest, _ctx: CallCtx) -> Result<pb::EchoResponse, Status> {
        if req.message == "fail" {
            return Err(Status::invalid_argument("asked to fail"));
        }
        Ok(pb::EchoResponse { message: format!("echo: {}", req.message), index: 0, ..Default::default() })
    }

    async fn server_stream(
        &self,
        req: pb::EchoRequest,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::EchoResponse>, Status> {
        let responses = (0..req.count.max(0)).map(move |i| {
            Ok(pb::EchoResponse { message: req.message.clone(), index: i, ..Default::default() })
        });
        Ok(Box::pin(futures_util::stream::iter(responses)))
    }

    async fn client_stream(
        &self,
        reqs: RequestStream<pb::EchoRequest>,
        _ctx: CallCtx,
    ) -> Result<pb::EchoResponse, Status> {
        use futures_util::TryStreamExt;
        let parts: Vec<String> = reqs.map_ok(|r| r.message).try_collect().await?;
        Ok(pb::EchoResponse { message: parts.join("+"), index: parts.len() as i32, ..Default::default() })
    }

    async fn bidi(
        &self,
        reqs: RequestStream<pb::EchoRequest>,
        _ctx: CallCtx,
    ) -> Result<ResponseStream<pb::EchoResponse>, Status> {
        let stream = futures_util::stream::unfold((reqs, 0i32), |(mut reqs, mut index)| async move {
            match reqs.next().await {
                Some(Ok(req)) => {
                    let resp = pb::EchoResponse { message: req.message, index, ..Default::default() };
                    index += 1;
                    Some((Ok(resp), (reqs, index)))
                }
                Some(Err(e)) => Some((Err(e), (reqs, index))),
                None => None,
            }
        });
        Ok(Box::pin(stream))
    }
}

fn req(message: &str, count: i32) -> pb::EchoRequest {
    pb::EchoRequest { message: message.into(), count, delay_ms: 0, ..Default::default() }
}

#[tokio::test]
async fn client_interceptors() {
    let (a, b) = loopback_pair();
    tokio::spawn(Server::serve(
        Arc::new(b) as Arc<dyn DcTransport>,
        vec![echo_service(Arc::new(EchoService))],
    ));
    let channel = Channel::new(Arc::new(a) as Arc<dyn DcTransport>);
    let order: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    {
        let order = order.clone();
        channel.add_client_interceptor(Arc::new(move |path, _md| {
            order.lock().unwrap().push(format!("first:{path}"));
            Ok(())
        }));
    }
    channel.add_client_interceptor(Arc::new(|_path, md| {
        // second in install order
        if md.get("@@block-key@@").map(String::as_str) == Some("@@block-value@@") {
            return Err(Status::new(Code::Unauthenticated, "@@reject-message@@"));
        }
        md.insert("@@token-key@@".to_string(), "@@token-value@@".to_string());
        Ok(())
    }));
    let client = EchoClient::new(channel.clone());
    assert_eq!(order.lock().unwrap().len(), 0);

    let resp = client.unary(req("@@unary-message@@", 0)).await.expect("unary");
    assert_eq!(resp.message, "@@unary-echo@@");

    let mut md = std::collections::HashMap::new();
    md.insert("@@block-key@@".to_string(), "@@block-value@@".to_string());
    let err = client
        .unary_with_options(req("@@unary-message@@", 0), CallOptions { metadata: md, ..Default::default() })
        .await
        .expect_err("expected client interceptor rejection");
    assert_eq!(err.code, Code::Unauthenticated, "rejection: {err}");

    // Streaming calls go through the same hook: block a
    // server-stream call and observe the same code.
    let mut md2 = std::collections::HashMap::new();
    md2.insert("@@block-key@@".to_string(), "@@block-value@@".to_string());
    let blocked = client
        .server_stream_with_options(req("@@stream-message@@", 1), CallOptions { metadata: md2, ..Default::default() })
        .await;
    assert!(
        matches!(&blocked, Err(e) if e.code == Code::Unauthenticated),
        "streaming rejection did not fail as UNAUTHENTICATED"
    );
}
PARITY_EOF
))





