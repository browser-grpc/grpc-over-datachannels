#lang racket

;;; metagen.rkt — the recursive metaprogram.
;;;
;;; Run:  racket racket/metagen.rkt
;;;
;;; Three levels of generation happen here:
;;;   1. Macros in spec.rkt recursively expand the wire tables into codec
;;;      constants and dispatch (macro recursion over table entries).
;;;   2. THIS program reads spec/pb/desc/template modules as *syntax*,
;;;      strips their module plumbing, and splices the bodies into three
;;;      standalone protoc plugins
;;;      (bin/protoc-gen-grpc-dc-{rust,js,go}). The plugins are programs
;;;      that generate programs.
;;;   3. This program also stamps the wire tables into Rust, JS and Go
;;;      (wire_gen.*), emits each language's runtime from
;;;      racket/runtime-<lang>.rkt (bodies + frame dispatch recursively
;;;      expanded from the spec tables), and emits golden frame fixtures
;;;      that all implementations test against. No language runtime uses
;;;      an external gRPC or protobuf library.
;;;
;;; The generated plugins recursively walk CodeGeneratorRequest descriptors
;;; (request -> file -> service -> method) to emit stubs — generation all
;;; the way down.

(require "spec.rkt" "pb.rkt" "desc.rkt" json racket/runtime-path "webrtc-gen.rkt"
         "oracle-spec.rkt" "oracle-gen.rkt" "bdd-gen.rkt" "connect-gen.rkt" "integration-gen.rkt" "webgen.rkt" "mux-gen.rkt" "kafka-streams-gen.rkt" "parity-gen.rkt"
         "interop-gen.rkt" "sctp-gen.rkt"
         "proxy-gen.rkt" "http2-gen.rkt" "eventbus-gen.rkt" "interop-service-gen.rkt"
         "test-registry.rkt" "webapp-assets.rkt"
         "runtime-go.rkt" "runtime-js.rkt" "runtime-rust.rkt" "runtime-python.rkt" "runtime-java.rkt" "runtime-csharp.rkt" "runtime-cpp.rkt" "runtime-swift.rkt" "runtime-kotlin.rkt" "runtime-dart.rkt" "runtime-zig.rkt" "runtime-c.rkt" "runtime-lua.rkt" "runtime-ruby.rkt" "runtime-php.rkt" "runtime-scala.rkt")

(define-runtime-path here ".")
(define root (build-path here ".."))

;; ---------------------------------------------------------------------------
;; Read a module file as syntax forms, minus #lang / require / provide.
;; (Splice at the syntax level, not the text level: forms are re-printed
;;  into the generated plugin, so multi-line provide/require forms and
;;  macro definitions survive intact.)
;; ---------------------------------------------------------------------------

(define (module-body-forms relpath)
  (define path (build-path here relpath))
  (call-with-input-file path
    (lambda (in)
      (read-line in) ; discard #lang line
      (port-count-lines! in)
      (let loop ([acc '()])
        (define stx (read-syntax path in))
        (if (eof-object? stx)
            (reverse acc)
            (let ([datum (syntax->datum stx)])
              (if (and (pair? datum) (memq (car datum) '(require provide)))
                  (loop acc)
                  (loop (cons stx acc)))))))))

(define (write-forms forms out)
  (for ([f (in-list forms)])
    (pretty-write (syntax->datum f) out)
    (newline out)))

;; ---------------------------------------------------------------------------
;; Plugin assembly
;; ---------------------------------------------------------------------------

(define plugin-main-template
  '(define (plugin-main)
     (define request-bytes (port->bytes (current-input-port)))
     (define-values (files parameter) (parse-request request-bytes))
     ;; Proto2 groups (TYPE_GROUP, 10) are not supported by any
     ;; generator: fail clearly here instead of a cryptic
     ;; contract violation deep in a segment program.
     (define (check-no-groups fields)
       (for ([f (in-list fields)])
         (when (= (hash-ref f 'type 0) 10)
           (error (format "unsupported field type 10 (proto2 group) for field ~a: groups are not supported"
                          (hash-ref f 'name))))))
     (define (walk-message msg)
       (check-no-groups (hash-ref msg 'fields))
       (for ([n (in-list (hash-ref msg 'nested))]) (walk-message n)))
     (for ([file (in-list files)])
       (for ([m (in-list (hash-ref file 'messages))]) (walk-message m)))
     (define params (parse-parameters parameter))
     ;; trace=off|hooks gates stub-level tracing wiring. The
     ;; generated runtimes always carry the (dormant) tracer API;
     ;; any other value is a usage error.
     (define trace-opt (hash-ref params 'trace #f))
     (when (and trace-opt (not (member trace-opt '("off" "hooks"))))
       (error (format "unknown trace option ~a (expected off or hooks)" trace-opt)))
     ;; trace_methods=';'-separated method paths (trailing '*'
     ;; is a prefix match) restricts which methods are traced;
     ;; only meaningful with trace=hooks.
     (define trace-methods (hash-ref params 'trace_methods #f))
     (when trace-methods
       (unless (equal? trace-opt "hooks")
         (error "trace_methods requires trace=hooks"))
       (for ([p (in-list (string-split trace-methods ";"))])
         (unless (string-prefix? p "/")
           (error (format "trace_methods pattern must start with /: ~a" p)))))
     ;; An emit function returns one (name . content) pair or a
     ;; list of them (stub + generated message classes).
     (define (as-file-list out)
       (if (and (pair? out) (string? (car out))) (list out) out))
     (write-bytes (encode-response
                   (append-map (lambda (f) (map stamp-generated-header (as-file-list (EMIT-FN f params)))) files))
                  (current-output-port))
     (flush-output)))

(define (plugin-source emit-fn)
  (define out (open-output-string))
  (fprintf out "#!/usr/bin/env racket\n#lang racket\n")
  (fprintf out ";; @generated by grpc-dc codegen — DO NOT EDIT.\n")
  (fprintf out "(require (for-syntax racket/syntax))\n\n")
  (for ([rel (in-list '("spec.rkt" "pb.rkt" "desc.rkt" "segments.rkt"))])
    (write-forms (module-body-forms rel) out))
  (write-forms (module-body-forms (case emit-fn
                                    [(emit-rust-file) "template-rust.rkt"]
                                    [(emit-go-file) "template-go.rkt"]
                                    [(emit-python-file) "template-python.rkt"]
                                    [(emit-java-file) "template-java.rkt"]
                                    [(emit-csharp-file) "template-csharp.rkt"]
                                    [(emit-cpp-file) "template-cpp.rkt"]
                                    [(emit-swift-file) "template-swift.rkt"]
                                    [(emit-kotlin-file) "template-kotlin.rkt"]
                                    [(emit-dart-file) "template-dart.rkt"]
                                    [(emit-zig-file) "template-zig.rkt"]
                                    [(emit-c-file) "template-c.rkt"]
                                    [(emit-lua-file) "template-lua.rkt"]
                                    [(emit-ruby-file) "template-ruby.rkt"]
                                    [(emit-php-file) "template-php.rkt"]
                                    [(emit-scala-file) "template-scala.rkt"]
                                    [(emit-wasm-scala-file) "template-wasm-scala.rkt"]
                                    [(emit-wasm-go-file) "template-wasm-go.rkt"]
                                    [(emit-wasm-zig-file) "template-wasm-zig.rkt"]
                                    [(emit-wasm-cpp-file) "template-wasm-cpp.rkt"]
                                    [(emit-wasm-swift-file) "template-wasm-swift.rkt"]
                                    [(emit-wasm-kotlin-file) "template-wasm-kotlin.rkt"]
                                    [(emit-wasm-kotlin-native-file) "template-kotlin.rkt"]
                                    [else "template-js.rkt"]))
               out)
  ;; Splice the emit function name into the main form at the datum level.
  (pretty-write (let loop ([d plugin-main-template])
                  (cond [(eq? d 'EMIT-FN) emit-fn]
                        [(pair? d) (cons (loop (car d)) (loop (cdr d)))]
                        [else d]))
                out)
  (pretty-write '(with-handlers ([exn:fail? (lambda (e)
                                              (write-bytes (encode-error-response (exn-message e))
                                                           (current-output-port))
                                              (flush-output))])
                   (plugin-main))
                out)
  (get-output-string out))

(define (write-plugin filename emit-fn)
  (define path (build-path root "bin" filename))
  (call-with-output-file path #:exists 'replace
    (lambda (out) (display (plugin-source emit-fn) out)))
  (file-or-directory-permissions
   path (bitwise-ior (file-or-directory-permissions path 'bits) #o111))
  (printf "generated ~a\n" (path->string path)))

;; ---------------------------------------------------------------------------
;; wire_gen.rs / wire_gen.js — recursive stamping of the spec tables
;; ---------------------------------------------------------------------------

(define (const-name sym) ; HALF-CLOSE -> HALF_CLOSE
  (string-replace (symbol->string sym) "-" "_"))

(define (pascal-name sym) ; INVALID-ARGUMENT -> InvalidArgument
  (apply string-append
         (for/list ([part (in-list (string-split (symbol->string sym) "-"))])
           (string-append (string (char-upcase (string-ref part 0)))
                          (string-downcase (substring part 1))))))

(define (emit-rust-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n//! @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "/// Frame type bytes (SPEC.md). First byte of every DataChannel message.\n"
   "pub mod frame_type {\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    /// ~a\n    pub const ~a: u8 = ~a;\n"
                    (third e) (const-name (first e)) (second e))))
   "}\n\n"
   "/// gRPC status codes.\n"
   "#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]\n#[repr(u32)]\n"
   "pub enum Code {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    ~a = ~a,\n" (pascal-name (first e)) (second e))))
   "}\n\n"
   "impl Code {\n"
   "    pub fn from_u32(v: u32) -> Option<Self> {\n        Some(match v {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "            ~a => Self::~a,\n" (second e) (pascal-name (first e)))))
   "            _ => return None,\n        })\n    }\n"
   "    pub fn name(self) -> &'static str {\n        match self {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "            Self::~a => ~s,\n" (pascal-name (first e)) (symbol->string (first e)))))
   "        }\n    }\n}\n"))

(define (pascal-go sym) ; INVALID-ARGUMENT -> InvalidArgument (Code suffix shape)
  (pascal-name sym))

(define (emit-go-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "package grpcdc\n\n"
   "import \"strconv\"\n\n"
   "// Frame type bytes (SPEC.md). First byte of every DataChannel message.\n"
   "type FrameType byte\n\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "// Frame~a: ~a\nconst Frame~a FrameType = ~a\n\n"
                    (pascal-go (first e)) (third e) (pascal-go (first e)) (second e))))
   "// Valid reports whether f is a known frame type.\n"
   "func (f FrameType) Valid() bool {\n\tswitch f {\n\tcase "
   (string-join
    (for/list ([e (in-list frame-table)]) (format "Frame~a" (pascal-go (first e))))
    ", ")
   ":\n\t\treturn true\n\t}\n\treturn false\n}\n\n"
   "// Code is a gRPC status code.\n"
   "type Code int32\n\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "const Code~a Code = ~a\n\n" (pascal-go (first e)) (second e))))
   "// Name returns the canonical status name (CODE_N for unknown codes).\n"
   "func (c Code) Name() string {\n\tswitch c {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "\tcase Code~a:\n\t\treturn ~s\n" (pascal-go (first e)) (symbol->string (first e)))))
   "\t}\n\treturn \"CODE_\" + strconv.Itoa(int(c))\n}\n"))

(define (emit-js-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "export const FrameType = {\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "  ~a: ~a, // ~a\n" (const-name (first e)) (second e) (third e))))
   "};\n\n"
   "export const StatusCode = {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "  ~a: ~a,\n" (const-name (first e)) (second e))))
   "};\n\n"
   "export const StatusName = {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "  ~a: ~s,\n" (second e) (symbol->string (first e)))))
   "};\n"))

;; screaming-name shared with runtime-python (HALF-CLOSE -> HALF_CLOSE).

(define (emit-java-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "package grpcdc;\n\n"
   "/** Frame type bytes and gRPC status codes (SPEC.md). */\n"
   "public final class Wire {\n"
   "    private Wire() {}\n\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    /** ~a */\n    public static final int FRAME_~a = ~a;\n"
                    (third e) (screaming-name-p (first e)) (second e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    public static final int CODE_~a = ~a;\n"
                    (screaming-name-p (first e)) (second e))))
   "\n    /** True when value is a known frame type. */\n"
   "    public static boolean isFrameType(int value) {\n"
   "        return switch (value) {\n"
   (format "            case ~a -> true;\n"
           (string-join (for/list ([e (in-list frame-table)])
                          (format "FRAME_~a" (screaming-name-p (first e)))) ", "))
   "            default -> false;\n"
   "        };\n"
   "    }\n\n"
   "    /** Canonical status name (CODE_N for unknown codes). */\n"
   "    public static String statusName(int code) {\n"
   "        return switch (code) {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "            case CODE_~a -> ~s;\n" (screaming-name-p (first e)) (symbol->string (first e)))))
   "            default -> \"CODE_\" + code;\n"
   "        };\n"
   "    }\n"
   "}\n"))

;; C# wire tables (PascalCase constant names).
(define (pascal-wire sym) ; HALF-CLOSE -> HalfClose ; INVALID-ARGUMENT -> InvalidArgument
  (apply string-append
         (for/list ([part (in-list (string-split (symbol->string sym) "-"))])
           (string-append (string (char-upcase (string-ref part 0)))
                          (string-downcase (substring part 1))))))

(define (emit-csharp-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "namespace Grpcdc;\n\n"
   "/// <summary>Frame type bytes and gRPC status codes (SPEC.md).</summary>\n"
   "public static class Wire\n{\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    /// <summary>~a</summary>\n    public const int Frame~a = ~a;\n"
                    (third e) (pascal-wire (first e)) (second e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    public const int Code~a = ~a;\n" (pascal-wire (first e)) (second e))))
   "\n    /// <summary>True when value is a known frame type.</summary>\n"
   "    public static bool IsFrameType(int value) => value switch\n    {\n"
   (format "        ~a => true,\n"
           (string-join (for/list ([e (in-list frame-table)])
                          (format "Frame~a" (pascal-wire (first e)))) " or "))
   "        _ => false,\n    };\n\n"
   "    /// <summary>Canonical status name (CODE_N for unknown codes).</summary>\n"
   "    public static string StatusName(int code) => code switch\n    {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "        Code~a => ~s,\n" (pascal-wire (first e)) (symbol->string (first e)))))
   "        _ => \"CODE_\" + code,\n    };\n}\n"))

;; C# test fixtures (same values as the Java Fixtures).
(define (emit-csharp-fixtures)
  (define rows
    (list (list "headers" frame:HEADERS 1 #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
          (list "data" frame:DATA 3 (hex->bytes echo-request-protobuf-hex))
          (list "trailers" frame:TRAILERS 1 #"{\"code\":0,\"message\":\"\"}")))
  (string-append
   "namespace Tests;\n\n"
   "/// <summary>Golden vectors generated by grpc-dc codegen (same values as\n"
   "/// fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex.</summary>\n"
   "public static class Fixtures\n{\n"
   "    public static readonly object[][] Frames =\n    {\n"
   (apply string-append
          (for/list ([r (in-list rows)])
            (format "        new object[] {~s, ~a, ~aL, ~s, ~s},\n"
                    (first r) (second r) (third r)
                    (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                    (bytes->hex (fourth r)))))
   "    };\n\n"
   (format "    /// <summary>EchoRequest{message:\"hi\", count:2} protobuf bytes.</summary>\n    public const string ProtoHex = ~s;\n"
           echo-request-protobuf-hex)
   "}\n"))

;; C++ wire tables (kFrame/kCode constant names in namespace wire).
(define (cpp-wire-name sym) ; HALF-CLOSE -> HalfClose
  (apply string-append
         (for/list ([part (in-list (string-split (symbol->string sym) "-"))])
           (string-append (string (char-upcase (string-ref part 0)))
                          (string-downcase (substring part 1))))))

(define (emit-cpp-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n"
   "#pragma once\n\n"
   "#include <string>\n\n"
   "namespace grpcdc {\n\n"
   "/// Frame type bytes and gRPC status codes (SPEC.md).\n"
   "namespace wire {\n\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "/// ~a\nconstexpr int kFrame~a = ~a;\n"
                    (third e) (cpp-wire-name (first e)) (second e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "constexpr int kCode~a = ~a;\n"
                    (cpp-wire-name (first e)) (second e))))
   "\n/// True when value is a known frame type.\n"
   "inline bool IsFrameType(int value) {\n"
   (format "  return ~a;\n"
           (string-join (for/list ([e (in-list frame-table)])
                          (format "value == kFrame~a" (cpp-wire-name (first e)))) " ||\n         "))
   "}\n\n"
   "/// Canonical status name (CODE_N for unknown codes).\n"
   "inline std::string StatusName(int code) {\n"
   "  switch (code) {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    case kCode~a: return ~s;\n"
                    (cpp-wire-name (first e)) (symbol->string (first e)))))
   "    default: return \"CODE_\" + std::to_string(code);\n"
   "  }\n"
   "}\n\n"
   "}  // namespace wire\n"
   "}  // namespace grpcdc\n"))

;; C++ test fixtures (same values as the C# Fixtures).
(define (emit-cpp-fixtures)
  (define rows
    (list (list "headers" frame:HEADERS 1 #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
          (list "data" frame:DATA 3 (hex->bytes echo-request-protobuf-hex))
          (list "trailers" frame:TRAILERS 1 #"{\"code\":0,\"message\":\"\"}")))
  (string-append
   "#pragma once\n\n"
   "#include <cstdint>\n"
   "#include <string>\n"
   "#include <vector>\n\n"
   "namespace tests {\n\n"
   "/// Golden vectors generated by grpc-dc codegen (same values as\n"
   "/// fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex.\n"
   "struct FrameVector {\n"
   "  const char* name;\n"
   "  int type;\n"
   "  std::uint32_t stream_id;\n"
   "  const char* frame_hex;\n"
   "  const char* payload_hex;\n"
   "};\n\n"
   "inline const std::vector<FrameVector>& FrameVectors() {\n"
   "  static const std::vector<FrameVector> rows = {\n"
   (apply string-append
          (for/list ([r (in-list rows)])
            (format "      {~s, ~a, ~a, ~s, ~s},\n"
                    (first r) (second r) (third r)
                    (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                    (bytes->hex (fourth r)))))
   "  };\n"
   "  return rows;\n"
   "}\n\n"
   (format "/// EchoRequest{message:\"hi\", count:2} protobuf bytes.\ninline const char* ProtoHex() { return ~s; }\n"
           echo-request-protobuf-hex)
   "\n}  // namespace tests\n"))

;; Swift wire tables (Frame/Code constant names in enum Wire).
(define (emit-swift-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "/// Frame type bytes and gRPC status codes (SPEC.md).\n"
   "enum Wire {\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    /// ~a\n    static let Frame~a = ~a\n"
                    (third e) (pascal-swift-wire (first e)) (second e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    static let Code~a = ~a\n"
                    (pascal-swift-wire (first e)) (second e))))
   "\n    /// True when value is a known frame type.\n"
   "    static func IsFrameType(_ value: Int) -> Bool {\n"
   (format "        return ~a\n"
           (string-join (for/list ([e (in-list frame-table)])
                          (format "value == Frame~a" (pascal-swift-wire (first e)))) " || "))
   "    }\n\n"
   "    /// Canonical status name (CODE_N for unknown codes).\n"
   "    static func StatusName(_ code: Int) -> String {\n"
   "        switch code {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "        case Code~a: return ~s\n"
                    (pascal-swift-wire (first e)) (symbol->string (first e)))))
   "        default: return \"CODE_\\(code)\"\n"
   "        }\n"
   "    }\n"
   "}\n"))

(define (pascal-swift-wire sym) ; HALF-CLOSE -> HalfClose
  (apply string-append
         (for/list ([part (in-list (string-split (symbol->string sym) "-"))])
           (string-append (string (char-upcase (string-ref part 0)))
                          (string-downcase (substring part 1))))))

;; Swift test fixtures (same values as the C# Fixtures).
(define (emit-swift-fixtures)
  (define rows
    (list (list "headers" frame:HEADERS 1 #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
          (list "data" frame:DATA 3 (hex->bytes echo-request-protobuf-hex))
          (list "trailers" frame:TRAILERS 1 #"{\"code\":0,\"message\":\"\"}")))
  (string-append
   "/// Golden vectors generated by grpc-dc codegen (same values as\n"
   "/// fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex.\n"
   "enum Fixtures {\n"
   "    struct FrameVector {\n"
   "        let name: String\n"
   "        let type: Int\n"
   "        let streamId: UInt32\n"
   "        let frameHex: String\n"
   "        let payloadHex: String\n"
   "    }\n\n"
   "    static let Frames: [FrameVector] = [\n"
   (apply string-append
          (for/list ([r (in-list rows)])
            (format "        FrameVector(name: ~s, type: ~a, streamId: ~a, frameHex: ~s, payloadHex: ~s),\n"
                    (first r) (second r) (third r)
                    (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                    (bytes->hex (fourth r)))))
   "    ]\n\n"
   (format "    /// EchoRequest{message:\"hi\", count:2} protobuf bytes.\n    static let ProtoHex = ~s\n"
           echo-request-protobuf-hex)
   "}\n"))

;; Kotlin wire tables (FRAME_/CODE_ constant names in object Wire).
(define (emit-kotlin-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n"
   "package grpcdc\n\n"
   "/** Frame type bytes and gRPC status codes (SPEC.md). */\n"
   "object Wire {\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    /** ~a */\n    const val FRAME_~a = ~a\n"
                    (third e) (screaming-kotlin (first e)) (second e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    const val CODE_~a = ~a\n"
                    (screaming-kotlin (first e)) (second e))))
   "\n    /** True when value is a known frame type. */\n"
   "    fun isFrameType(value: Int): Boolean {\n"
   (format "        return ~a\n"
           (string-join (for/list ([e (in-list frame-table)])
                          (format "value == FRAME_~a" (screaming-kotlin (first e)))) " || "))
   "    }\n\n"
   "    /** Canonical status name (CODE_N for unknown codes). */\n"
   "    fun statusName(code: Int): String {\n"
   "        return when (code) {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "            CODE_~a -> ~s\n"
                    (screaming-kotlin (first e)) (symbol->string (first e)))))
   "            else -> \"CODE_$code\"\n"
   "        }\n"
   "    }\n"
   "}\n"))

(define (screaming-kotlin sym)
  (string-replace (symbol->string sym) "-" "_"))

;; Kotlin test fixtures (same values as the C# Fixtures).
(define (emit-scala-fixtures)
  (define rows
    (list (list "headers" frame:HEADERS 1 #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
          (list "data" frame:DATA 3 (hex->bytes echo-request-protobuf-hex))
          (list "trailers" frame:TRAILERS 1 #"{\"code\":0,\"message\":\"\"}")))
  (string-append
   "package tests\n\n"
   "/** Golden vectors generated by grpc-dc codegen (same values as\n"
   " * fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex. */\n"
   "object Fixtures {\n"
   "    class FrameVector(\n"
   "        val name: String,\n"
   "        val frameType: Int,\n"
   "        val streamId: Long,\n"
   "        val frameHex: String,\n"
   "        val payloadHex: String\n"
   "    )\n\n"
   "    val Frames: List[FrameVector] = List(\n"
   (let ([rs (apply string-append
                    (for/list ([r (in-list rows)])
                      (format "        FrameVector(~s, ~a, ~aL, ~s, ~s),\n"
                              (first r) (second r) (third r)
                              (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                              (bytes->hex (fourth r)))))])
     (if (string-suffix? rs ",\n")
         (string-append (substring rs 0 (- (string-length rs) 2)) "\n")
         rs))
   "    )\n\n"
   "    val ProtoHex: String = \"0a0268691002\"\n"
   "}\n"))

(define (emit-kotlin-fixtures)
  (define rows
    (list (list "headers" frame:HEADERS 1 #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
          (list "data" frame:DATA 3 (hex->bytes echo-request-protobuf-hex))
          (list "trailers" frame:TRAILERS 1 #"{\"code\":0,\"message\":\"\"}")))
  (string-append
   "package tests\n\n"
   "/** Golden vectors generated by grpc-dc codegen (same values as\n"
   " * fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex. */\n"
   "object Fixtures {\n"
   "    class FrameVector(\n"
   "        val name: String,\n"
   "        val type: Int,\n"
   "        val streamId: Long,\n"
   "        val frameHex: String,\n"
   "        val payloadHex: String\n"
   "    )\n\n"
   "    val Frames: List<FrameVector> = listOf(\n"
   (let ([rs (apply string-append
                    (for/list ([r (in-list rows)])
                      (format "        FrameVector(~s, ~a, ~a, ~s, ~s),\n"
                              (first r) (second r) (third r)
                              (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                              (bytes->hex (fourth r)))))])
     (if (string-suffix? rs ",\n")
         (string-append (substring rs 0 (- (string-length rs) 2)) "\n")
         rs))
   "    )\n\n"
   (format "    /** EchoRequest{message:\"hi\", count:2} protobuf bytes. */\n    const val ProtoHex = ~s\n"
           echo-request-protobuf-hex)
   "}\n"))

;; Dart wire tables (frame/code constant names in class Wire).
(define (camel-dart sym) ; INVALID-ARGUMENT -> invalidArgument
  (define parts (string-split (symbol->string sym) "-"))
  (apply string-append
         (first parts)
         (for/list ([part (in-list (rest parts))])
           (string-append (string (char-upcase (string-ref part 0)))
                          (substring part 1)))))

(define (emit-dart-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "/// Frame type bytes and gRPC status codes (SPEC.md).\n"
   "class Wire {\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "  /// ~a\n  static const int frame~a = ~a;\n"
                    (third e) (pascal-dart-wire (first e)) (second e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "  static const int code~a = ~a;\n"
                    (pascal-dart-wire (first e)) (second e))))
   "\n  /// True when value is a known frame type.\n"
   "  static bool isFrameType(int value) {\n"
   (format "    return ~a;\n"
           (string-join (for/list ([e (in-list frame-table)])
                          (format "value == frame~a" (pascal-dart-wire (first e)))) " || "))
   "  }\n\n"
   "  /// Canonical status name (CODE_N for unknown codes).\n"
   "  static String statusName(int code) {\n"
   "    switch (code) {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "      case code~a:\n        return '~a';\n"
                    (pascal-dart-wire (first e)) (symbol->string (first e)))))
   "      default:\n"
   "        return 'CODE_$code';\n"
   "    }\n"
   "  }\n"
   "}\n"))

(define (pascal-dart-wire sym) ; HALF-CLOSE -> HalfClose
  (apply string-append
         (for/list ([part (in-list (string-split (symbol->string sym) "-"))])
           (string-append (string (char-upcase (string-ref part 0)))
                          (string-downcase (substring part 1))))))

;; Dart test fixtures (same values as the C# Fixtures).
(define (emit-dart-fixtures)
  (define rows
    (list (list "headers" frame:HEADERS 1 #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
          (list "data" frame:DATA 3 (hex->bytes echo-request-protobuf-hex))
          (list "trailers" frame:TRAILERS 1 #"{\"code\":0,\"message\":\"\"}")))
  (string-append
   "/// Golden vectors generated by grpc-dc codegen (same values as\n"
   "/// fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex.\n"
   "class FrameVector {\n"
   "  final String name;\n"
   "  final int type;\n"
   "  final int streamId;\n"
   "  final String frameHex;\n"
   "  final String payloadHex;\n\n"
   "  const FrameVector(\n"
   "      this.name, this.type, this.streamId, this.frameHex, this.payloadHex);\n"
   "}\n\n"
   "const frames = <FrameVector>[\n"
   (apply string-append
          (for/list ([r (in-list rows)])
            (format "  FrameVector(~s, ~a, ~a,\n      ~s,\n      ~s),\n"
                    (first r) (second r) (third r)
                    (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                    (bytes->hex (fourth r)))))
   "];\n\n"
   (format "/// EchoRequest{message:\"hi\", count:2} protobuf bytes.\nconst protoHex = ~s;\n"
           echo-request-protobuf-hex)))

;; Zig wire tables (frame/code constant names in wire.zig).
(define (pascal-zig-wire sym) ; HALF-CLOSE -> HalfClose
  (apply string-append
         (for/list ([part (in-list (string-split (symbol->string sym) "-"))])
           (string-append (string (char-upcase (string-ref part 0)))
                          (string-downcase (substring part 1))))))

(define (emit-zig-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "const std = @import(\"std\");\n\n"
   "/// Frame type bytes and gRPC status codes (SPEC.md).\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "pub const frame~a: u8 = ~a;\n"
                    (pascal-zig-wire (first e)) (second e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "pub const code~a: i32 = ~a;\n"
                    (pascal-zig-wire (first e)) (second e))))
   "\n/// True when value is a known frame type.\n"
   "pub fn isFrameType(value: u8) bool {\n"
   (format "    return ~a;\n"
           (string-join (for/list ([e (in-list frame-table)])
                          (format "value == frame~a" (pascal-zig-wire (first e)))) " or "))
   "}\n\n"
   "/// Canonical status name (CODE_N for unknown codes). Known names are\n"
   "/// string literals; the CODE_N fallback is allocated with alloc.\n"
   "pub fn statusName(alloc: std.mem.Allocator, code: i32) []const u8 {\n"
   "    return switch (code) {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "        code~a => ~s,\n"
                    (pascal-zig-wire (first e)) (symbol->string (first e)))))
   "        else => std.fmt.allocPrint(alloc, \"CODE_{d}\", .{code}) catch \"CODE_?\",\n"
   "    };\n"
   "}\n"))

;; Zig test fixtures (same values as the Dart Fixtures).
(define (emit-zig-fixtures)
  (define rows
    (list (list "headers" frame:HEADERS 1 #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
          (list "data" frame:DATA 3 (hex->bytes echo-request-protobuf-hex))
          (list "trailers" frame:TRAILERS 1 #"{\"code\":0,\"message\":\"\"}")))
  (string-append
   "/// Golden vectors generated by grpc-dc codegen (same values as\n"
   "/// fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex.\n"
   "pub const FrameVector = struct {\n"
   "    name: []const u8,\n"
   "    frame_type: u8,\n"
   "    stream_id: u32,\n"
   "    frame_hex: []const u8,\n"
   "    payload_hex: []const u8,\n"
   "};\n\n"
   "pub const frames = [_]FrameVector{\n"
   (apply string-append
          (for/list ([r (in-list rows)])
            (format "    .{ .name = ~s, .frame_type = ~a, .stream_id = ~a, .frame_hex = ~s, .payload_hex = ~s },\n"
                    (first r) (second r) (third r)
                    (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                    (bytes->hex (fourth r)))))
   "};\n\n"
   (format "/// EchoRequest{message:\"hi\", count:2} protobuf bytes.\npub const proto_hex = ~s;\n"
           echo-request-protobuf-hex)))

;; Lua wire tables (FRAME_/CODE_ constant names in wire.lua).
(define (screaming-lua-wire sym) ; HALF-CLOSE -> HALF_CLOSE
  (string-replace (symbol->string sym) "-" "_"))

(define (emit-lua-wire)
  (string-append
   "-- SPDX-License-Identifier: Apache-2.0\n-- @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "-- Frame type bytes and gRPC status codes (SPEC.md).\n"
   "local M = {}\n\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "M.FRAME_~a = ~a -- ~a\n"
                    (screaming-lua-wire (first e)) (second e) (third e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "M.CODE_~a = ~a\n"
                    (screaming-lua-wire (first e)) (second e))))
   "\n--- True when value is a known frame type.\n"
   "function M.isFrameType(value)\n"
   (format "  return ~a\n"
           (string-join (for/list ([e (in-list frame-table)])
                          (format "value == M.FRAME_~a" (screaming-lua-wire (first e)))) " or "))
   "end\n\n"
   "local NAMES = {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "  [~a] = ~s,\n" (second e) (symbol->string (first e)))))
   "}\n\n"
   "--- Canonical status name (CODE_N for unknown codes).\n"
   "function M.statusName(code)\n"
   "  return NAMES[code] or (\"CODE_\" .. tostring(code))\n"
   "end\n\n"
   "return M\n"))

;; Lua test fixtures (same values as the Zig Fixtures).
(define (emit-lua-fixtures)
  (define rows
    (list (list "headers" frame:HEADERS 1 #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
          (list "data" frame:DATA 3 (hex->bytes echo-request-protobuf-hex))
          (list "trailers" frame:TRAILERS 1 #"{\"code\":0,\"message\":\"\"}")))
  (string-append
   "--- Golden vectors generated by grpc-dc codegen (same values as\n"
   "--- fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex.\n"
   "local frames = {\n"
   (apply string-append
          (for/list ([r (in-list rows)])
            (format "  { name = ~s, frameType = ~a, streamId = ~a, frameHex = ~s, payloadHex = ~s },\n"
                    (first r) (second r) (third r)
                    (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                    (bytes->hex (fourth r)))))
   "}\n\n"
   (format "--- EchoRequest{message:\"hi\", count:2} protobuf bytes.\nlocal protoHex = ~s\n\n"
           echo-request-protobuf-hex)
   "return { frames = frames, protoHex = protoHex }\n"))

;; Golden fixtures for Java tests (no JSON library in the JDK, so the
;; vectors are stamped as data like the oracle scenarios).
(define (emit-java-fixtures)
  (define headers-payload #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
  (define trailers-payload #"{\"code\":0,\"message\":\"\"}")
  (define data-payload (hex->bytes echo-request-protobuf-hex))
  (define rows
    (list (list "headers" frame:HEADERS 1 headers-payload)
          (list "data" frame:DATA 3 data-payload)
          (list "trailers" frame:TRAILERS 1 trailers-payload)))
  (string-append
   "package tests;\n\n"
   "/** Golden vectors generated by grpc-dc codegen (same values as\n"
   " * fixtures/vectors.json). Rows: name, type, streamId, frameHex, payloadHex. */\n"
   "public final class Fixtures {\n"
   "    private Fixtures() {}\n\n"
   "    public static final Object[][] FRAMES = {\n"
   (apply string-append
          (for/list ([r (in-list rows)])
            (format "        {~s, ~a, ~aL, ~s, ~s},\n"
                    (first r) (second r) (third r)
                    (bytes->hex (encode-frame (second r) (third r) (fourth r)))
                    (bytes->hex (fourth r)))))
   "    };\n\n"
   (format "    /** EchoRequest{message:\"hi\", count:2} protobuf bytes. */\n    public static final String PROTO_HEX = ~s;\n"
           echo-request-protobuf-hex)
   "}\n"))

(define (emit-python-wire)
  (string-append
   "# SPDX-License-Identifier: Apache-2.0\n# @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "\"\"\"Frame type bytes and gRPC status codes (SPEC.md).\"\"\"\n\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "FRAME_~a = ~a  # ~a\n" (screaming-name-p (first e)) (second e) (third e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "CODE_~a = ~a\n" (screaming-name-p (first e)) (second e))))
   "\nFRAME_NAMES = {\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    ~s: ~a,\n" (symbol->string (first e)) (second e))))
   "}\n\nSTATUS_NAMES = {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    ~a: ~s,\n" (second e) (symbol->string (first e)))))
   "}\n"))

(define (screaming-name-p sym)
  (string-replace (symbol->string sym) "-" "_"))

(define (emit-ruby-wire)
  (string-append
   "# SPDX-License-Identifier: Apache-2.0\n# @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "# Frame type bytes and gRPC status codes (SPEC.md).\n\n"
   "module Grpcdc\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "  FRAME_~a = ~a  # ~a\n" (screaming-name-p (first e)) (second e) (third e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "  CODE_~a = ~a\n" (screaming-name-p (first e)) (second e))))
   "\n  FRAME_NAMES = {\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    ~s => ~a,\n" (symbol->string (first e)) (second e))))
   "  }.freeze\n\n  STATUS_NAMES = {\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    ~a => ~s,\n" (second e) (symbol->string (first e)))))
   "  }.freeze\nend\n"))


(define (emit-php-wire)
  (string-append
   "<?php\n// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "// Frame type bytes and gRPC status codes (SPEC.md).\n\n"
   "namespace Grpcdc;\n\nfinal class Wire\n{\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    public const FRAME_~a = ~a; // ~a\n" (screaming-name-p (first e)) (second e) (third e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    public const CODE_~a = ~a;\n" (screaming-name-p (first e)) (second e))))
   "\n    public const FRAME_NAMES = [\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "        ~s => ~a,\n" (symbol->string (first e)) (second e))))
   "    ];\n\n    public const STATUS_NAMES = [\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "        ~a => ~s,\n" (second e) (symbol->string (first e)))))
   "    ];\n}\n"))

(define (emit-scala-wire)
  (string-append
   "// SPDX-License-Identifier: Apache-2.0\n// @generated by grpc-dc codegen. DO NOT EDIT.\n\n"
   "// Frame type bytes and gRPC status codes (SPEC.md).\n\n"
   "package grpcdc\n\nobject Wire:\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "  val FRAME_~a: Int = ~a // ~a\n" (screaming-name-p (first e)) (second e) (third e))))
   "\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "  val CODE_~a: Int = ~a\n" (screaming-name-p (first e)) (second e))))
   "\n  val FRAME_NAMES: Map[String, Int] = Map(\n"
   (apply string-append
          (for/list ([e (in-list frame-table)])
            (format "    ~s -> ~a,\n" (symbol->string (first e)) (second e))))
   "  )\n\n  val STATUS_NAMES: Map[Int, String] = Map(\n"
   (apply string-append
          (for/list ([e (in-list status-table)])
            (format "    ~a -> ~s,\n" (second e) (symbol->string (first e)))))
   "  )\n\n"
   "  /** True when value is a known frame type. */\n"
   "  def isFrameType(value: Int): Boolean =\n"
   "    value == FRAME_HEADERS || value == FRAME_DATA || value == FRAME_TRAILERS || value == FRAME_HALF_CLOSE || value == FRAME_RST\n\n"
   "  /** Canonical status name (CODE_N for unknown codes). */\n"
   "  def statusName(code: Int): String =\n"
   "    STATUS_NAMES.getOrElse(code, s\"CODE_$code\")\n"))

;; ---------------------------------------------------------------------------
;; Golden fixtures — computed by the Racket codec, with the protobuf bytes
;; written as a hand-authored literal so Rust and JS encoders are checked
;; against an independent byte string.
;; ---------------------------------------------------------------------------

(define echo-request-protobuf-hex "0a0268691002") ; {message:"hi", count:2}

(define (emit-fixtures)
  (define headers-payload #"{\"path\":\"/echo.Echo/Unary\",\"metadata\":{}}")
  (define trailers-payload #"{\"code\":0,\"message\":\"\"}")
  (define data-payload (hex->bytes echo-request-protobuf-hex))
  (define vectors
    (hasheq 'frames
            (list (hasheq 'name "headers" 'type frame:HEADERS 'stream 1
                          'payload_utf8 (bytes->string/utf-8 headers-payload)
                          'hex (bytes->hex (encode-frame frame:HEADERS 1 headers-payload)))
                  (hasheq 'name "data" 'type frame:DATA 'stream 3
                          'payload_hex echo-request-protobuf-hex
                          'hex (bytes->hex (encode-frame frame:DATA 3 data-payload)))
                  (hasheq 'name "trailers" 'type frame:TRAILERS 'stream 1
                          'payload_utf8 (bytes->string/utf-8 trailers-payload)
                          'hex (bytes->hex (encode-frame frame:TRAILERS 1 trailers-payload))))
            'protobuf
            (hasheq 'echo_request
                    (hasheq 'message "hi" 'count 2 'delay_ms 0
                            'hex echo-request-protobuf-hex))))
  ;; The data-frame hex is also asserted against a fully literal expectation:
  ;; type=0x02 | stream=00000003 | len=00000006 | 0a0268691002.
  (unless (equal? (bytes->hex (encode-frame frame:DATA 3 data-payload))
                  "0200000003000000060a0268691002")
    (error 'metagen "data frame fixture mismatch"))
  (call-with-output-file (build-path root "fixtures" "vectors.json") #:exists 'replace
    (lambda (out) (write-json vectors out) (newline out)))
  (printf "generated fixtures/vectors.json\n"))

;; ---------------------------------------------------------------------------

;; ---------------------------------------------------------------------------
;; Runtime emission: each language's runtime files are generated from
;; the racket/runtime-<lang>.rkt template modules.
;; ---------------------------------------------------------------------------

(define (write-runtime-files subdir template-name files)
  (for ([f (in-list files)])
    (define path (build-path root subdir (car f)))
    (make-directory* (path-only path))
    (call-with-output-file path #:exists 'replace
      (lambda (out)
        (define comment
          (cond [(string-suffix? (car f) ".py") "#"]
                [(string-suffix? (car f) ".rb") "#"]
                [(string-suffix? (car f) ".lua") "--"]
                [else "//"]))
        (when (string-suffix? (car f) ".php") (fprintf out "<?php\n"))
        (fprintf out "~a @generated by grpc-dc codegen. DO NOT EDIT.\n"
                 comment)
        (fprintf out "~a SPDX-License-Identifier: Apache-2.0\n" comment)
        (display (apply-tracing-beta (cdr f)) out)
        (unless (string-suffix? (cdr f) "\n") (newline out))))
    (printf "generated ~a\n" (path->string path))))

;; ---------------------------------------------------------------------------
;; Oracle scenarios: one table, recursively stamped into a line-based
;; file that the official-grpc oracle drivers in every language consume
;; verbatim (fixtures/oracle_scenarios.txt). Grammar, one case per line:
;;   UNARY <msg> [EXPECT_STATUS <code>]      ("-" encodes empty message)
;;   SERVER_STREAM <msg> <count>
;;   CLIENT_STREAM <msg>...
;;   BIDI <msg>...
;; Expectation rules are the shared Echo semantics (see the drivers):
;; unary echoes "echo: <msg>", fail -> INVALID_ARGUMENT, streams echo
;; in order, client-stream joins with "+".
;; ---------------------------------------------------------------------------

(define (emit-oracle-scenarios)
  (define text
    (string-append
     "# @generated by grpc-dc codegen — oracle scenarios, DO NOT EDIT.\n"
     (apply string-append
            (for/list ([s (in-list oracle-scenario-table)])
              (string-append
               (string-join (map (lambda (x) (format "~a" x)) s) " ")
               "\n")))))
  (call-with-output-file (build-path root "fixtures" "oracle_scenarios.txt") #:exists 'replace
    (lambda (out) (display text out)))
  (printf "generated fixtures/oracle_scenarios.txt\n"))

(define (emit-sctp-vectors)
  (call-with-output-file (build-path root "fixtures" "sctp_vectors.json") #:exists 'replace
    (lambda (out) (display (emit-sctp-vectors-json) out) (newline out)))
  (printf "generated fixtures/sctp_vectors.json\n"))

(define (write-bdd-docs)
  (define docs (emit-bdd-docs))
  (call-with-output-file (build-path root (car docs)) #:exists 'replace
    (lambda (out) (display (cdr docs) out)))
  (printf "generated ~a\n" (car docs)))

;; One-command browser<->Node Echo starter (examples/starter/):
;; a WebSocket-signaled pair a newcomer runs as-is. The signaling
;; socket carries only SDP text; the gRPC DataChannel is opened
;; by the page and answered by the generated server over the
;; in-repo Node WebRTC stack. Kept dependency-free (Node >= 18).
(define starter-server-js
#<<STARTER_SERVER_EOF
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "./signal.mjs";
import { Peer } from "../../webrtc/js/peer.js";
import { Server, StatusCode, StatusError } from "../../js/index.js";
import { EchoResponse } from "../../js/examples/echo_pb.js";
import { createEchoService } from "../../js/examples/echo_grpc_dc.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HERE = fileURLToPath(new URL(".", import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript" };

const handlers = {
  async unary(req, ctx) {
    if (req.message === "fail") throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail");
    if (req.delayMs > 0) await new Promise((r) => setTimeout(r, req.delayMs));
    const md = ctx?.metadata;
    const mv = typeof md?.get === "function" ? md.get("x-echo") : md?.["x-echo"];
    return new EchoResponse({ message: `echo: ${req.message}${mv ? ` [${mv}]` : ""}`, index: 0 });
  },
  async *serverStream(req) {
    if (req.message === "fail") throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail");
    for (let i = 0; i < Math.max(0, req.count); i++) yield new EchoResponse({ message: req.message, index: i });
  },
  async clientStream(requests) {
    const parts = [];
    for await (const req of requests) parts.push(req.message);
    return new EchoResponse({ message: parts.join("+"), index: parts.length });
  },
  async *bidi(requests) {
    let index = 0;
    for await (const req of requests) {
      if (req.message === "fail") throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail");
      yield new EchoResponse({ message: req.message, index: index++ });
    }
  },
};

const http = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    let rel = url.pathname === "/" ? "client.html" : decodeURIComponent(url.pathname.slice(1));
    // The page imports the repo runtime by absolute path
    // (/js/...); map those onto the repo root, everything else
    // is starter-local.
    const base = rel.startsWith("js/") || rel.startsWith("webrtc/") ? ROOT : HERE;
    if (base === ROOT) { /* rel already repo-relative */ } else { /* starter-local */ }
    const path = normalize(join(base, rel));
    if (!path.startsWith(base)) throw new Error("outside served dir");
    const body = await readFile(path);
    res.writeHead(200, { "content-type": MIME[extname(path)] ?? "application/octet-stream" });
    res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});

const peers = new Map();
const wss = new WebSocketServer({ server: http });
wss.on("connection", (ws) => {
  const id = Math.random().toString(36).slice(2, 8);
  peers.set(id, ws);
  ws.on("message", async (data) => {
    const msg = JSON.parse(String(data));
    if (msg.kind === "offer") {
      const answerer = await Peer.create();
      const grpcServer = new Server();
      grpcServer.addService(createEchoService(handlers));
      const answer = answerer.handleOffer(msg.sdp);
      ws.send(JSON.stringify({ kind: "answer", sdp: answer }));
      const endpoint = await answerer.connect();
      endpoint.onchannel = (channel) => grpcServer.serve(channel);
      ws.on("close", () => answerer.close());
    }
  });
  ws.on("close", () => peers.delete(id));
});

http.listen(PORT, () => {
  console.log(`starter: open http://localhost:${PORT}/ in your browser`);
  console.log("starter: signaling is WebSocket on the same port; gRPC runs over the DataChannel");
});
STARTER_SERVER_EOF
)

(define starter-signal-mjs
#<<STARTER_SIGNAL_EOF
// Minimal WebSocket framing (RFC 6455 server subset): enough for
// SDP text exchange, no dependencies. Not a general WebSocket lib.
import { createHash } from "node:crypto";

export class WebSocketServer {
  constructor({ server }) {
    this.clients = new Set();
    server.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      if (!key) { socket.destroy(); return; }
      const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
      const client = new Client(socket, this);
      this.clients.add(client);
      this.emit("connection", client);
    });
    this.handlers = {};
  }
  on(event, fn) { this.handlers[event] = fn; }
  emit(event, client) { this.handlers[event]?.(client); }
}

class Client {
  constructor(socket, server) {
    this.socket = socket; this.server = server; this.buf = Buffer.alloc(0); this.handlers = {};
    socket.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const frame = this.readFrame();
        if (!frame) break;
        if (frame.opcode === 8) { this.socket.end(); this.emit("close"); }
        else if (frame.opcode === 1) this.emit("message", frame.payload);
      }
    });
    socket.on("close", () => { this.server.clients.delete(this); this.emit("close"); });
    socket.on("error", () => {});
  }
  on(event, fn) { this.handlers[event] = fn; }
  emit(event, arg) { this.handlers[event]?.(arg); }
  readFrame() {
    const b = this.buf;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0, opcode = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return null; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return null; len = Number(b.readBigUInt64BE(2)); off = 10; }
    const maskOff = off; if (masked) off += 4;
    if (b.length < off + len) return null;
    let payload = b.subarray(off, off + len);
    if (masked) { const m = b.subarray(maskOff, maskOff + 4); payload = Buffer.from(payload.map((x, i) => x ^ m[i % 4])); }
    this.buf = b.subarray(off + len);
    if (!fin) throw new Error("fragmented frames not supported");
    return { opcode, payload };
  }
  send(text) {
    const payload = Buffer.from(text);
    const header = payload.length < 126 ? Buffer.from([0x81, payload.length])
      : payload.length < 65536 ? Buffer.concat([Buffer.from([0x81, 126]), (() => { const n = Buffer.alloc(2); n.writeUInt16BE(payload.length); return n; })()])
      : (() => { const n = Buffer.alloc(9); n[0] = 0x81; n[1] = 127; n.writeBigUInt64BE(BigInt(payload.length), 1); return n; })();
    this.socket.write(Buffer.concat([header, payload]));
  }
}
STARTER_SIGNAL_EOF
)

(define starter-client-html
#<<STARTER_CLIENT_EOF
<!doctype html>
<meta charset="utf-8">
<title>grpc-dc starter — browser client</title>
<h1>grpc-dc starter</h1>
<p>Browser gRPC client over a real <code>RTCDataChannel</code>. Signaling: WebSocket (SDP text only).</p>
<button id="run">Run Echo calls</button>
<pre id="out">press Run…</pre>
<script type="module">
import { Channel } from "/js/index.js";
import { EchoRequest } from "/js/examples/echo_pb.js";
import { EchoClient } from "/js/examples/echo_grpc_dc.js";
const out = document.getElementById("out");
const log = (line) => { out.textContent += line + "\n"; };
document.getElementById("run").onclick = async () => {
  out.textContent = "";
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/`);
  const pc = new RTCPeerConnection();
  const dc = pc.createDataChannel("grpc");
  const client = new EchoClient(new Channel(dc));
  const req = (message, count = 0) => new EchoRequest({ message, count });
  await new Promise((resolve) => { ws.onopen = resolve; });
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") resolve();
    else pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") resolve(); });
  });
  ws.send(JSON.stringify({ kind: "offer", sdp: pc.localDescription.sdp }));
  const answer = await new Promise((resolve) => {
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.kind === "answer") resolve(m.sdp); };
  });
  await pc.setRemoteDescription({ type: "answer", sdp: answer });
  if (dc.readyState !== "open") await new Promise((r) => dc.addEventListener("open", r, { once: true }));
  log(`unary: ${(await client.unary(req("hello"))).message}`);
  const ticks = [];
  for await (const resp of await client.serverStream(req("tick", 3))) ticks.push(resp.index);
  log(`server-stream ticks: ${ticks.join(",")}`);
  async function* fromList(items) { yield* items; }
  const echoed = [];
  for await (const resp of await client.bidi(fromList([req("x"), req("y")]))) echoed.push(resp.message);
  log(`bidi echoed: ${echoed.join(",")}`);
  log("done — now edit client.html / server.mjs and reload");
};
</script>
STARTER_CLIENT_EOF
)

(define starter-readme
#<<STARTER_README_EOF
# Starter: browser client <-> Node server in one command

Run it:

    node examples/starter/server.mjs
    # open http://localhost:8080/ and press "Run Echo calls"

No `npm install`: the runtime, WebRTC stack, and the minimal
WebSocket signaling shim are all in this repository and use only
Node builtins (Node >= 18). The page and the server exchange SDP
as text over WebSocket; the actual gRPC calls run peer-to-peer
over the `grpc` RTCDataChannel.

Files:

- `server.mjs` — HTTP page server + WebSocket signaling + the
  generated Echo service on the in-repo Node WebRTC stack.
- `signal.mjs` — tiny RFC 6455 server subset (SDP text only).
- `client.html` — browser client; edit, reload, re-run.

Next steps: replace the Echo handlers in `server.mjs` with your
service (regenerate stubs with `bin/protoc-gen-grpc-dc-js`), or
swap WebSocket signaling for fetch/QR/manual paste — SDP is
just text. For a native-to-native pair, see `js/examples/`.
STARTER_README_EOF
)

(define browser-example-langs
  '(("Go" "wasm_page.html" "__runWasm")
    ("Zig" "wasm_zig_page.html" "__runWasm")
    ("C++" "wasm_facade_page.html?wasm=/browser-test/echo_cpp.wasm" "__runWasm")
    ("Swift" "wasm_facade_page.html?wasm=/browser-test/echo_swift.wasm" "__runWasm")
    ("Kotlin" "wasm_kotlin_page.html" "__runWasm")
    ("Lua" "wasm_lua_page.html" "__runWasm")
    ("Dart" "dart_wasm_page.html" "__runDart")
    ("Rust" "wasm_rust_page.html" "__runWasm")
    ("Scala.js" "wasm_scalajs_page.html" "__runWasm")))

(define browser-examples-readme
#<<BROWSER_EXAMPLES_EOF
# Browser examples: Echo in every Wasm language

Each language below runs its generated gRPC client in your
browser (Wasm facade over the JS wire runtime) against the
generated Echo server on the Node WebRTC stack.

Run them all with Docker (signaling included):

    docker compose --profile browser-examples up
    # open http://localhost:8080/ and pick a language

Or locally without Docker (first build the Wasm client
bundles once — they are build outputs, not source):

    make artifacts   # private tree; in the public tree the
                     # bundles ship prebuilt under browser-test/
    node examples/browser/server.mjs
    # open http://localhost:8080/

On a phone or second machine, use the tunnel profile:

    docker compose --profile tunnel-browser up
    # open the printed https://*.trycloudflare.com URL

The pages are the same harnesses the Playwright BDD suites
drive; the server exchanges SDP over WebSocket, then the gRPC
calls run peer-to-peer over the `grpc` DataChannel.
BROWSER_EXAMPLES_EOF
)

(define browser-examples-index
#<<BROWSER_INDEX_EOF
<!doctype html>
<meta charset="utf-8">
<title>grpc-dc browser examples</title>
<h1>Echo in every browser language</h1>
<p>Each client is generated code running in your browser; the server is the generated Echo service on the Node WebRTC stack. Signaling is WebSocket; gRPC runs over the <code>grpc</code> DataChannel.</p>
<ul id="langs"></ul>
<pre id="out">pick a language…</pre>
<script type="module">
const LANGS = __LANGS__;
const out = document.getElementById("out");
const list = document.getElementById("langs");
for (const [name, page, run] of LANGS) {
  const li = document.createElement("li");
  const a = document.createElement("a");
  a.href = "#"; a.textContent = name;
  a.onclick = async (ev) => {
    ev.preventDefault();
    out.textContent = `running ${name}…`;
    const frame = document.createElement("iframe");
    frame.style.display = "none";
    frame.src = "/browser-test/" + page;
    document.body.appendChild(frame);
    const win = frame.contentWindow;
    await new Promise((r) => { const t = setInterval(() => { if (win.__offer) { clearInterval(t); r(); } }, 100); });
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/`);
    await new Promise((r) => { ws.onopen = r; });
    ws.send(JSON.stringify({ kind: "offer", sdp: win.__offer }));
    const answer = await new Promise((r) => { ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.kind === "answer") r(m.sdp); }; });
    await win.__acceptAnswer(answer);
    const result = await win[run]();
    out.textContent = `${name}: ` + JSON.stringify(result);
    frame.remove(); ws.close();
  };
  li.appendChild(a); list.appendChild(li);
}
</script>
BROWSER_INDEX_EOF
)

(define browser-examples-server
#<<BROWSER_SERVER_EOF
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "../starter/signal.mjs";
import { Peer } from "../../webrtc/js/peer.js";
import { Server, StatusCode, StatusError } from "../../js/index.js";
import { EchoResponse } from "../../js/examples/echo_pb.js";
import { createEchoService } from "../../js/examples/echo_grpc_dc.js";
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HERE = fileURLToPath(new URL(".", import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm" };
const handlers = {
  async unary(req, ctx) {
    if (req.message === "fail") throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail");
    if (req.delayMs > 0) await new Promise((r) => setTimeout(r, req.delayMs));
    const md = ctx?.metadata;
    const mv = typeof md?.get === "function" ? md.get("x-echo") : md?.["x-echo"];
    return new EchoResponse({ message: `echo: ${req.message}${mv ? ` [${mv}]` : ""}`, index: 0 });
  },
  async *serverStream(req) {
    if (req.message === "fail") throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail");
    for (let i = 0; i < Math.max(0, req.count); i++) yield new EchoResponse({ message: req.message, index: i });
  },
  async clientStream(requests) { const p = []; for await (const r of requests) p.push(r.message); return new EchoResponse({ message: p.join("+"), index: p.length }); },
  async *bidi(requests) { let i = 0; for await (const r of requests) { if (r.message === "fail") throw new StatusError(StatusCode.INVALID_ARGUMENT, "asked to fail"); yield new EchoResponse({ message: r.message, index: i++ }); } },
};
const http = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    const base = (rel.startsWith("js/") || rel.startsWith("webrtc/") || rel.startsWith("browser-test/")) ? ROOT : HERE;
    const path = normalize(join(base, rel));
    if (!path.startsWith(base)) throw new Error("outside served dir");
    const body = await readFile(path);
    res.writeHead(200, {
      "content-type": MIME[extname(path)] ?? "application/octet-stream",
      // Lua/Rust native Wasm clients use a SharedArrayBuffer
      // worker mailbox; that needs cross-origin isolation.
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
    });
    res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});
const wss = new WebSocketServer({ server: http });
wss.on("connection", (ws) => {
  ws.on("message", async (data) => {
    const msg = JSON.parse(String(data));
    if (msg.kind === "offer") {
      const answerer = await Peer.create();
      const grpcServer = new Server();
      grpcServer.addService(createEchoService(handlers));
      ws.send(JSON.stringify({ kind: "answer", sdp: answerer.handleOffer(msg.sdp) }));
      const endpoint = await answerer.connect();
      endpoint.onchannel = (channel) => grpcServer.serve(channel);
      ws.on("close", () => answerer.close());
    }
  });
});
http.listen(PORT, () => console.log(`browser examples: open http://localhost:${PORT}/`));
// NOTE: Lua's native Wasm client blocks its worker on a
// SharedArrayBuffer mailbox while waiting for replies; under
// sustained load it can miss frames the JS runtime delivers
// during its startup window. It is listed in the index with
// that caveat until its startup race is fixed upstream.
BROWSER_SERVER_EOF
)

(define (write-starter)
  (define files
    (list (cons "examples/starter/server.mjs" starter-server-js)
          (cons "examples/starter/signal.mjs" starter-signal-mjs)
          (cons "examples/starter/client.html" starter-client-html)
          (cons "examples/starter/README.md" starter-readme)))
  (for ([f (in-list files)])
    (define path (build-path root (car f)))
    (make-directory* (path-only path))
    (call-with-output-file path #:exists 'replace
      (lambda (out) (display (cdr f) out)))
    (printf "generated ~a\n" (car f)))
  (define langs-json
    (string-append "["
                   (string-join
                    (for/list ([l (in-list browser-example-langs)])
                      (format "[~s, ~s, ~s]" (first l) (second l) (third l)))
                    ", ")
                   "]"))
  ;; All nine Wasm languages are listed. Lua's native client
  ;; runs the deep BDD scenario set (failure/metadata/cancel/
  ;; deadline), so the example servers must implement the
  ;; canonical Echo semantics — see the handlers above.
  (define browser-files
    (list (cons "examples/browser/index.html"
                (string-replace browser-examples-index "__LANGS__" langs-json))
          (cons "examples/browser/server.mjs" browser-examples-server)
          (cons "examples/browser/README.md" browser-examples-readme)))
  (for ([f (in-list browser-files)])
    (define path (build-path root (car f)))
    (make-directory* (path-only path))
    (call-with-output-file path #:exists 'replace
      (lambda (out) (display (cdr f) out)))
    (printf "generated ~a\n" (car f))))

;; Browser generators for the web app (see webgen.rkt): the same
;; stub generation the protoc plugins do, stamped as an ES module
;; the page runs client-side over protocompile's descriptor set.
(define (write-web-generators)
  (write-runtime-files "webapp/gen" "webgen.rkt" (list (emit-web-generators))))

;; ---------------------------------------------------------------------------
;; Corpus manifest for the web app's Browse mode: which example and
;; test files exist per language, discovered from the tree so the
;; browser index can never drift from the repository. The Makefile
;; copies exactly these paths into webapp/assets/corpus/.
;; ---------------------------------------------------------------------------

(define corpus-skip-dirs
  '("build" "bin" "obj" "__pycache__" "target" ".zig-cache"
    "node_modules" "dist" ".git" ".gradle" "out"))

(define corpus-skip-suffixes
  '(".pyc" ".class" ".jar" ".o" ".a" ".so" ".dll" ".exe" ".wasm"
    ".lock" ".jar" ".idx" ".pack"))

(define (corpus-file-ok? name)
  (and (not (string-prefix? name "."))
       (not (for/or ([s (in-list corpus-skip-suffixes)])
              (string-suffix? name s)))))

;; Sorted relative paths of source files under dir (recursive).
(define (corpus-list dir #:filter [keep #f])
  (define base (build-path root dir))
  (if (not (directory-exists? base))
      '()
      (let walk ([rel ""])
        (apply
         append
         (for/list ([entry (in-list (directory-list
                                     (if (equal? rel "") base (build-path base rel))))]
                    #:when (corpus-file-ok? (path->string entry)))
           (define name (path->string entry))
           (define child (if (equal? rel "") name (string-append rel "/" name)))
           (cond
             [(member name corpus-skip-dirs) '()]
             [(directory-exists? (build-path base child)) (walk child)]
             [(and keep (not (keep name))) '()]
             [else (list child)]))))))

(define (json-escape s)
  (string-join
   (for/list ([c (in-string s)])
     (case c
       [(#\") "\\\""]
       [(#\\) "\\\\"]
       [(#\newline) "\\n"]
       [(#\tab) "\\t"]
       [else (string c)]))
   ""))

(define (json-str-list xs)
  (string-append "["
                 (string-join (map (lambda (x) (format "\"~a\"" (json-escape x))) xs) ",")
                 "]"))

;; lang -> (examples-dir tests-dir tests-filter-name)
(define corpus-langs
  '(("js" "js/examples" "js/test" #f)
    ("python" "python/examples" "python/tests" #f)
    ("go" "go/examples" "go" go-tests)
    ("rust" "rust/examples" "rust/tests" #f)
    ("java" "java/examples" "java/tests" #f)
    ("csharp" "csharp/examples" "csharp/tests" #f)
    ("cpp" "cpp/examples" "cpp/tests" #f)
    ("swift" "swift/examples" "swift/tests" #f)
    ("kotlin" "kotlin/examples" "kotlin/tests" #f)
    ("dart" "dart/examples" "dart/tests" #f)
    ("zig" "zig/examples" "zig/tests" #f)
    ("c" "c/examples" "c/tests" #f)
    ("lua" "lua/examples" "lua/tests" #f)
    ("ruby" "ruby/examples" "ruby/tests" #f)
    ("php" "php/examples" "php/tests" #f)
    ("scala" "scala/examples" "scala/tests" #f)))

(define (write-corpus-manifest)
  (define (go-test-file? name)
    (string-suffix? name "_test.go"))
  (define testdata
    (sort (for/list ([e (in-list (directory-list (build-path root "webapp/testdata")))]
                     #:when (string-suffix? (path->string e) ".proto"))
            (path->string e))
          string<?))
  (define lang-json
    (for/list ([spec (in-list corpus-langs)])
      (define-values (lang ex-dir test-dir filter-name) (apply values spec))
      (define examples (corpus-list ex-dir))
      (define tests
        (corpus-list test-dir
                     #:filter (and (eq? filter-name 'go-tests) go-test-file?)))
      (format "    \"~a\": {\"examplesDir\": \"~a\", \"testsDir\": \"~a\", \"examples\": ~a, \"tests\": ~a}"
              lang ex-dir test-dir (json-str-list examples) (json-str-list tests))))
  (define text
    (string-append
     "{\n"
     "  \"generatedBy\": \"grpc-dc codegen (write-corpus-manifest)\",\n"
     "  \"schemas\": [\n"
     "    {\"id\": \"echo\", \"label\": \"Echo (proto/echo.proto)\", \"dir\": \"\", \"files\": [\"echo.proto\"]},\n"
     (format "    {\"id\": \"testdata\", \"label\": \"Testdata (webapp/testdata)\", \"dir\": \"testdata\", \"files\": ~a}\n"
             (json-str-list testdata))
     "  ],\n"
     "  \"languages\": {\n"
     (string-join lang-json ",\n")
     "\n  }\n}\n"))
  (call-with-output-file (build-path root "webapp/gen" "corpus-manifest.json")
    #:exists 'replace
    (lambda (out) (display text out)))
  (printf "generated webapp/gen/corpus-manifest.json\n"))

(module+ main
  (write-bdd-docs)
  (write-starter)
  (write-web-generators)
  (write-corpus-manifest)
  (write-plugin "protoc-gen-grpc-dc-rust" 'emit-rust-file)
  (write-plugin "protoc-gen-grpc-dc-js" 'emit-js-file)
  (write-plugin "protoc-gen-grpc-dc-go" 'emit-go-file)
  (write-plugin "protoc-gen-grpc-dc-wasm-go" 'emit-wasm-go-file)
  (write-plugin "protoc-gen-grpc-dc-wasm-zig" 'emit-wasm-zig-file)
  (write-plugin "protoc-gen-grpc-dc-wasm-cpp" 'emit-wasm-cpp-file)
  (write-plugin "protoc-gen-grpc-dc-wasm-swift" 'emit-wasm-swift-file)
  (write-plugin "protoc-gen-grpc-dc-wasm-kotlin" 'emit-wasm-kotlin-file)
  (write-plugin "protoc-gen-grpc-dc-kotlin-native" 'emit-wasm-kotlin-native-file)
  (write-plugin "protoc-gen-grpc-dc-python" 'emit-python-file)
  (write-plugin "protoc-gen-grpc-dc-java" 'emit-java-file)
  (write-plugin "protoc-gen-grpc-dc-csharp" 'emit-csharp-file)
  (write-plugin "protoc-gen-grpc-dc-cpp" 'emit-cpp-file)
  (write-plugin "protoc-gen-grpc-dc-swift" 'emit-swift-file)
  (write-plugin "protoc-gen-grpc-dc-kotlin" 'emit-kotlin-file)
  (write-plugin "protoc-gen-grpc-dc-dart" 'emit-dart-file)
  (write-plugin "protoc-gen-grpc-dc-zig" 'emit-zig-file)
  (write-plugin "protoc-gen-grpc-dc-c" 'emit-c-file)
  (write-plugin "protoc-gen-grpc-dc-lua" 'emit-lua-file)
  (write-plugin "protoc-gen-grpc-dc-ruby" 'emit-ruby-file)
  (write-plugin "protoc-gen-grpc-dc-php" 'emit-php-file)
  (write-plugin "protoc-gen-grpc-dc-scala" 'emit-scala-file)
  (write-plugin "protoc-gen-grpc-dc-wasm-scala" 'emit-wasm-scala-file)
  (call-with-output-file (build-path root "rust" "src" "wire_gen.rs") #:exists 'replace
    (lambda (out) (display (emit-rust-wire) out)))
  (printf "generated rust/src/wire_gen.rs\n")
  (call-with-output-file (build-path root "js" "wire_gen.js") #:exists 'replace
    (lambda (out) (display (emit-js-wire) out)))
  (printf "generated js/wire_gen.js\n")
  (call-with-output-file (build-path root "go" "wire_gen.go") #:exists 'replace
    (lambda (out) (display (emit-go-wire) out)))
  (printf "generated go/wire_gen.go\n")
  (write-runtime-files "go" "runtime-go.rkt" (emit-go-runtime-files))
  (write-runtime-files "js/src" "runtime-js.rkt" (emit-js-runtime-files))
  (write-runtime-files "js/src" "http2-gen.rkt" (list (emit-js-http2)))
  (write-runtime-files "python/grpcdc" "http2-gen.rkt" (list (emit-python-http2)))
  (write-runtime-files "go" "http2-gen.rkt" (list (emit-go-http2)))
  (write-runtime-files "java/grpcdc" "http2-gen.rkt" (list (emit-java-http2)))
  (write-runtime-files "csharp/grpcdc" "http2-gen.rkt" (list (emit-csharp-http2)))
  (write-runtime-files "kotlin/grpcdc" "http2-gen.rkt" (list (emit-kotlin-http2)))
  (write-runtime-files "scala/grpcdc" "http2-gen.rkt" (list (emit-scala-http2)))
  (write-runtime-files "dart/grpcdc" "http2-gen.rkt" (list (emit-dart-http2)))
  (write-runtime-files "swift/grpcdc" "http2-gen.rkt" (list (emit-swift-http2)))
  (write-runtime-files "zig/grpcdc" "http2-gen.rkt" (list (emit-zig-http2)))
  (write-runtime-files "rust/src" "runtime-rust.rkt" (emit-rust-runtime-files))
  (emit-fixtures)
  (emit-oracle-scenarios)
  (emit-sctp-vectors)
  (write-runtime-files "js/test" "oracle-gen.rkt" (list (emit-js-oracle-driver)))
  (write-runtime-files "js/test" "interop-service-gen.rkt" (list (emit-js-interop-service)))
  (write-runtime-files "js/test" "bdd-gen.rkt" (list (emit-js-bdd) (emit-bdd-schemas 'js)))
  (write-runtime-files "js/test" "kafka-streams-gen.rkt" (list (emit-js-kafka-streams)))
  (write-runtime-files "go" "kafka-streams-gen.rkt" (list (emit-go-kafka-streams)))
  (write-runtime-files "go/kafka" "runtime-go.rkt" (list (emit-go-kafka-native)))
  (write-runtime-files "crates/dc-connect/tests" "connect-gen.rkt" (list (emit-connect-parity-rust)))
  (write-runtime-files "go/connect" "connect-gen.rkt" (list (emit-connect-parity-go)))
  (write-runtime-files "python/tests" "connect-gen.rkt" (list (emit-connect-parity-python)))
  (write-runtime-files "zig/tests" "parity-gen.rkt" (list (emit-parity-struct-zig) (emit-parity-interceptors-zig)))
  (write-runtime-files "c/tests" "parity-gen.rkt" (list (emit-parity-struct-c) (emit-parity-interceptors-c)))
  (write-runtime-files "cpp/tests" "parity-gen.rkt" (list (emit-parity-struct-cpp) (emit-parity-interceptors-cpp)))
  (write-runtime-files "java/tests" "parity-gen.rkt" (list (emit-parity-struct-java) (emit-parity-interceptors-java)))
  (write-runtime-files "kotlin/tests" "parity-gen.rkt" (list (emit-parity-struct-kotlin) (emit-parity-interceptors-kotlin)))
  (write-runtime-files "scala/tests" "parity-gen.rkt" (list (emit-parity-struct-scala) (emit-parity-interceptors-scala)))
  (write-runtime-files "csharp/tests" "parity-gen.rkt" (list (emit-parity-struct-csharp) (emit-parity-interceptors-csharp)))
  (write-runtime-files "dart/tests" "parity-gen.rkt" (list (emit-parity-struct-dart) (emit-parity-interceptors-dart)))
  (write-runtime-files "swift/tests" "parity-gen.rkt" (list (emit-parity-struct-swift) (emit-parity-interceptors-swift)))
  (write-runtime-files "lua/tests" "parity-gen.rkt" (list (emit-parity-struct-lua) (emit-parity-interceptors-lua)))
  (write-runtime-files "ruby/tests" "parity-gen.rkt" (list (emit-parity-struct-ruby) (emit-parity-interceptors-ruby)))
  (write-runtime-files "php/tests" "parity-gen.rkt" (list (emit-parity-struct-php) (emit-parity-interceptors-php)))
  (write-runtime-files "python/tests" "parity-gen.rkt" (list (emit-parity-struct-python) (emit-parity-interceptors-python)))
  (write-runtime-files "rust/tests" "parity-gen.rkt" (list (emit-parity-struct-rust) (emit-parity-interceptors-rust)))
  (write-runtime-files "python/tests" "integration-gen.rkt" (list (emit-connect-server-python)))
  (write-runtime-files "ruby/tests" "integration-gen.rkt" (list (emit-connect-server-ruby)))
  (write-runtime-files "php/tests" "integration-gen.rkt" (list (emit-connect-server-php)))
  (write-runtime-files "dart/tests" "integration-gen.rkt" (list (emit-connect-server-dart)))
  (write-runtime-files "lua/tests" "integration-gen.rkt" (list (emit-connect-server-lua)))
  (write-runtime-files "java/tests" "integration-gen.rkt" (list (emit-connect-server-java)))
  (write-runtime-files "kotlin/tests" "integration-gen.rkt" (list (emit-connect-server-kotlin)))
  (write-runtime-files "scala/tests" "integration-gen.rkt" (list (emit-connect-server-scala)))
  (write-runtime-files "csharp/tests" "integration-gen.rkt" (list (emit-connect-server-csharp)))
  (write-runtime-files "zig/tests" "integration-gen.rkt" (list (emit-connect-server-zig)))
  (write-runtime-files "swift/tests" "integration-gen.rkt" (list (emit-connect-server-swift)))
  (write-runtime-files "c/tests" "integration-gen.rkt" (list (emit-connect-server-c)))
  (write-runtime-files "rust/tests" "integration-gen.rkt" (list (emit-connect-server-rust)))
  (write-runtime-files "cpp/tests" "integration-gen.rkt" (list (emit-connect-server-cpp)))
  (write-runtime-files "js/test" "connect-gen.rkt" (list (emit-connect-parity-js) (emit-connect-parity-wasm)))
  (write-runtime-files "ruby/tests" "connect-gen.rkt" (list (emit-connect-parity-ruby)))
  (write-runtime-files "c/tests" "connect-gen.rkt" (list (emit-connect-parity-c)))
  (write-runtime-files "cpp/tests" "connect-gen.rkt" (list (emit-connect-parity-cpp)))
  (write-runtime-files "swift/tests" "connect-gen.rkt" (list (emit-connect-parity-swift)))
  (write-runtime-files "java/tests" "connect-gen.rkt" (list (emit-connect-parity-java)))
  (write-runtime-files "php/tests" "connect-gen.rkt" (list (emit-connect-parity-php)))
  (write-runtime-files "zig/tests" "connect-gen.rkt" (list (emit-connect-parity-zig)))
  (write-runtime-files "dart/tests" "connect-gen.rkt" (list (emit-connect-parity-dart)))
  (write-runtime-files "csharp/tests" "connect-gen.rkt" (list (emit-connect-parity-csharp)))
  (write-runtime-files "kotlin/tests" "connect-gen.rkt" (list (emit-connect-parity-kotlin)))
  (write-runtime-files "scala/tests" "connect-gen.rkt" (list (emit-connect-parity-scala)))
  (write-runtime-files "lua/tests" "connect-gen.rkt" (list (emit-connect-parity-lua)))
  (write-runtime-files "go/connect" "runtime-go.rkt" (list (emit-go-connect)))
  (write-runtime-files "java/jni" "runtime-java.rkt" (list (emit-java-jni-shim) (emit-java-connect-jni-shim)))
  (write-runtime-files "lua/native" "runtime-lua.rkt" (list (emit-lua-kafka-bridge) (emit-lua-connect-bridge)))
  (write-runtime-files "java/tests" "kafka-streams-gen.rkt" (list (emit-java-kafka-streams)))
  (write-runtime-files "browser-test" "bdd-gen.rkt" (list (emit-browser-bdd-scenarios) (emit-browser-bdd-manifest)))
  (write-runtime-files "go" "oracle-gen.rkt" (list (emit-go-oracle-driver)))
  (write-runtime-files "go" "bdd-gen.rkt" (list (emit-go-bdd) (emit-bdd-schemas 'go)))
  (make-directory* (build-path root "python" "grpcdc"))
  (call-with-output-file (build-path root "python" "grpcdc" "wire_gen.py") #:exists 'replace
    (lambda (out) (display (emit-python-wire) out)))
  (printf "generated python/grpcdc/wire_gen.py\n")
  (write-runtime-files "python" "runtime-python.rkt" (emit-python-runtime-files))
  (write-runtime-files "python/tests" "oracle-gen.rkt" (list (emit-python-oracle-driver)))
  (write-runtime-files "python/tests" "interop-service-gen.rkt" (list (emit-py-interop-service)))
  (write-runtime-files "python/tests" "bdd-gen.rkt" (list (emit-python-bdd) (emit-bdd-schemas 'python)))
  (write-runtime-files "python/tests" "kafka-streams-gen.rkt" (list (emit-python-kafka-streams)))
  (make-directory* (build-path root "java" "grpcdc"))
  (call-with-output-file (build-path root "java" "grpcdc" "Wire.java") #:exists 'replace
    (lambda (out) (display (emit-java-wire) out)))
  (printf "generated java/grpcdc/Wire.java\n")
  (write-runtime-files "java" "runtime-java.rkt" (emit-java-runtime-files))
  (make-directory* (build-path root "java" "tests"))
  (call-with-output-file (build-path root "java" "tests" "Fixtures.java") #:exists 'replace
    (lambda (out) (display (emit-java-fixtures) out)))
  (printf "generated java/tests/Fixtures.java\n")
  (write-runtime-files "java/tests" "oracle-gen.rkt" (list (emit-java-oracle-driver)))
  (write-runtime-files "java/tests" "interop-gen.rkt" (list (emit-java-interop-cases)))
  (write-runtime-files "csharp/tests" "interop-gen.rkt" (list (emit-csharp-interop-cases)))
  (write-runtime-files "kotlin/tests" "interop-gen.rkt" (list (emit-kotlin-interop-cases)))
  (write-runtime-files "scala/tests" "interop-gen.rkt" (list (emit-scala-interop-cases)))
  (write-runtime-files "java/tests" "bdd-gen.rkt" (list (emit-java-bdd) (emit-bdd-schemas 'java)))
  (make-directory* (build-path root "csharp" "grpcdc"))
  (call-with-output-file (build-path root "csharp" "grpcdc" "Wire.cs") #:exists 'replace
    (lambda (out) (display (emit-csharp-wire) out)))
  (printf "generated csharp/grpcdc/Wire.cs\n")
  (write-runtime-files "csharp" "runtime-csharp.rkt" (emit-csharp-runtime-files))
  (make-directory* (build-path root "csharp" "tests"))
  (call-with-output-file (build-path root "csharp" "tests" "Fixtures.cs") #:exists 'replace
    (lambda (out) (display (emit-csharp-fixtures) out)))
  (printf "generated csharp/tests/Fixtures.cs\n")
  (write-runtime-files "csharp/tests" "oracle-gen.rkt" (list (emit-csharp-oracle-driver)))
  (write-runtime-files "csharp/tests" "bdd-gen.rkt" (list (emit-csharp-bdd) (emit-bdd-schemas 'csharp)))
  (make-directory* (build-path root "cpp" "grpcdc"))
  (call-with-output-file (build-path root "cpp" "grpcdc" "wire.hpp") #:exists 'replace
    (lambda (out) (display (emit-cpp-wire) out)))
  (printf "generated cpp/grpcdc/wire.hpp\n")
  (write-runtime-files "cpp" "runtime-cpp.rkt" (emit-cpp-runtime-files))
  (make-directory* (build-path root "cpp" "tests"))
  (call-with-output-file (build-path root "cpp" "tests" "fixtures.hpp") #:exists 'replace
    (lambda (out) (display (emit-cpp-fixtures) out)))
  (printf "generated cpp/tests/fixtures.hpp\n")
  (write-runtime-files "cpp/tests" "oracle-gen.rkt" (list (emit-cpp-oracle-driver)))
  (write-runtime-files "cpp/tests" "bdd-gen.rkt" (list (emit-cpp-bdd) (emit-bdd-schemas 'cpp)))
  (write-runtime-files "cpp/tests" "interop-gen.rkt" (list (emit-cpp-interop-cases)))
  (write-runtime-files "cpp/examples" "interop-service-gen.rkt" (list (emit-cpp-interop-service)))
  (make-directory* (build-path root "swift" "grpcdc"))
  (call-with-output-file (build-path root "swift" "grpcdc" "Wire.swift") #:exists 'replace
    (lambda (out) (display (publicize-swift (emit-swift-wire)) out)))
  (printf "generated swift/grpcdc/Wire.swift\n")
  (write-runtime-files "swift" "runtime-swift.rkt" (emit-swift-runtime-files))
  (make-directory* (build-path root "swift" "tests"))
  (call-with-output-file (build-path root "swift" "tests" "Fixtures.swift") #:exists 'replace
    (lambda (out) (display (emit-swift-fixtures) out)))
  (printf "generated swift/tests/Fixtures.swift\n")
  (write-runtime-files "swift/tests" "oracle-gen.rkt" (list (emit-swift-oracle-driver)))
  (write-runtime-files "swift/tests" "bdd-gen.rkt" (list (emit-swift-bdd) (emit-bdd-schemas 'swift)))
  (write-runtime-files "swift/tests" "interop-gen.rkt" (list (emit-swift-interop-cases)))
  (make-directory* (build-path root "kotlin" "grpcdc"))
  (call-with-output-file (build-path root "kotlin" "grpcdc" "Wire.kt") #:exists 'replace
    (lambda (out) (display (emit-kotlin-wire) out)))
  (printf "generated kotlin/grpcdc/Wire.kt\n")
  (write-runtime-files "kotlin" "runtime-kotlin.rkt" (emit-kotlin-runtime-files))
  (make-directory* (build-path root "wasm" "kotlin" "grpcdc"))
  (call-with-output-file (build-path root "wasm" "kotlin" "grpcdc" "Wire.kt") #:exists 'replace
    (lambda (out) (display (emit-kotlin-wire) out)))
  (printf "generated wasm/kotlin/grpcdc/Wire.kt\n")
  (write-runtime-files "wasm/kotlin" "runtime-kotlin.rkt" (emit-kotlin-wasm-runtime-files))
  (make-directory* (build-path root "kotlin" "tests"))
  (call-with-output-file (build-path root "kotlin" "tests" "Fixtures.kt") #:exists 'replace
    (lambda (out) (display (emit-kotlin-fixtures) out)))
  (printf "generated kotlin/tests/Fixtures.kt\n")
  (write-runtime-files "kotlin/tests" "oracle-gen.rkt" (list (emit-kotlin-oracle-driver)))
  (write-runtime-files "kotlin/tests" "bdd-gen.rkt" (list (emit-kotlin-bdd) (emit-bdd-schemas 'kotlin)))
  (make-directory* (build-path root "scala" "tests"))
  (call-with-output-file (build-path root "scala" "tests" "Fixtures.scala") #:exists 'replace
    (lambda (out) (display (emit-scala-fixtures) out)))
  (printf "generated scala/tests/Fixtures.scala\n")
  (write-runtime-files "scala/tests" "oracle-gen.rkt" (list (emit-scala-oracle-driver)))
  (write-runtime-files "scala/tests" "bdd-gen.rkt" (list (emit-scala-bdd) (emit-bdd-schemas 'scala)))
  (make-directory* (build-path root "dart" "grpcdc"))
  (call-with-output-file (build-path root "dart" "grpcdc" "wire.dart") #:exists 'replace
    (lambda (out) (display (emit-dart-wire) out)))
  (printf "generated dart/grpcdc/wire.dart\n")
  (write-runtime-files "dart" "runtime-dart.rkt" (emit-dart-runtime-files))
  (make-directory* (build-path root "dart" "tests"))
  (call-with-output-file (build-path root "dart" "tests" "fixtures.dart") #:exists 'replace
    (lambda (out) (display (emit-dart-fixtures) out)))
  (printf "generated dart/tests/fixtures.dart\n")
  (write-runtime-files "dart/tests" "oracle-gen.rkt" (list (emit-dart-oracle-driver)))
  (write-runtime-files "dart/tests" "bdd-gen.rkt" (list (emit-dart-bdd) (emit-bdd-schemas 'dart)))
  (write-runtime-files "dart/tests" "interop-gen.rkt" (list (emit-dart-interop-cases)))
  (write-runtime-files "dart/examples" "interop-service-gen.rkt" (list (emit-dart-interop-service)))
  (make-directory* (build-path root "zig" "grpcdc"))
  (call-with-output-file (build-path root "zig" "grpcdc" "wire.zig") #:exists 'replace
    (lambda (out) (display (emit-zig-wire) out)))
  (printf "generated zig/grpcdc/wire.zig\n")
  (write-runtime-files "zig" "runtime-zig.rkt" (emit-zig-runtime-files))
  (write-runtime-files "c" "runtime-c.rkt" (emit-c-runtime-files))
  (write-runtime-files "c/tests" "bdd-gen.rkt" (list (emit-c-bdd) (emit-bdd-schemas 'c)))
  (write-runtime-files "c/tests" "interop-gen.rkt" (list (emit-c-interop-cases)))
  (write-runtime-files "c/examples/interop" "interop-service-gen.rkt" (list (emit-c-interop-service)))
  (write-runtime-files "c/tests" "oracle-gen.rkt" (list (emit-c-oracle-driver)))
  (make-directory* (build-path root "zig" "tests"))
  (call-with-output-file (build-path root "zig" "tests" "fixtures.zig") #:exists 'replace
    (lambda (out) (display (emit-zig-fixtures) out)))
  (printf "generated zig/tests/fixtures.zig\n")
  (write-runtime-files "zig/tests" "oracle-gen.rkt" (list (emit-zig-oracle-driver)))
  (write-runtime-files "zig/tests" "bdd-gen.rkt" (list (emit-zig-bdd) (emit-bdd-schemas 'zig)))
  (write-runtime-files "zig/tests" "interop-gen.rkt" (list (emit-zig-interop-cases)))
  (write-runtime-files "zig/examples" "interop-service-gen.rkt" (list (emit-zig-interop-service)))
  (make-directory* (build-path root "lua" "grpcdc"))
  (call-with-output-file (build-path root "lua" "grpcdc" "wire.lua") #:exists 'replace
    (lambda (out) (display (emit-lua-wire) out)))
  (printf "generated lua/grpcdc/wire.lua\n")
  (write-runtime-files "lua" "runtime-lua.rkt" (emit-lua-runtime-files))
  (make-directory* (build-path root "lua" "tests"))
  (call-with-output-file (build-path root "lua" "tests" "fixtures.lua") #:exists 'replace
    (lambda (out) (display (emit-lua-fixtures) out)))
  (printf "generated lua/tests/fixtures.lua\n")
  (write-runtime-files "lua/tests" "oracle-gen.rkt" (list (emit-lua-oracle-driver)))
  (write-runtime-files "lua/tests" "bdd-gen.rkt" (list (emit-lua-bdd) (emit-bdd-schemas 'lua)))
  (write-runtime-files "lua/tests" "interop-gen.rkt" (list (emit-lua-interop-cases)))
  (write-runtime-files "lua/examples" "interop-service-gen.rkt" (list (emit-lua-interop-service)))
  (make-directory* (build-path root "ruby" "grpcdc"))
  (call-with-output-file (build-path root "ruby" "grpcdc" "wire_gen.rb") #:exists 'replace
    (lambda (out) (display (emit-ruby-wire) out)))
  (printf "generated ruby/grpcdc/wire_gen.rb\n")
  (write-runtime-files "ruby" "runtime-ruby.rkt" (emit-ruby-runtime-files))
  (write-runtime-files "ruby/tests" "oracle-gen.rkt" (list (emit-ruby-oracle-driver)))
  (write-runtime-files "ruby/tests" "bdd-gen.rkt" (list (emit-ruby-bdd) (emit-bdd-schemas 'ruby)))
  (write-runtime-files "ruby/tests" "interop-gen.rkt" (list (emit-ruby-interop-cases)))
  (write-runtime-files "ruby/examples" "interop-service-gen.rkt" (list (emit-ruby-interop-service)))
  (make-directory* (build-path root "php" "grpcdc"))
  (call-with-output-file (build-path root "php" "grpcdc" "wire_gen.php") #:exists 'replace
    (lambda (out) (display (emit-php-wire) out)))
  (printf "generated php/grpcdc/wire_gen.php\n")
  (write-runtime-files "php" "runtime-php.rkt" (emit-php-runtime-files))
  (write-runtime-files "php/tests" "oracle-gen.rkt" (list (emit-php-oracle-driver)))
  (write-runtime-files "php/tests" "bdd-gen.rkt" (list (emit-php-bdd) (emit-bdd-schemas 'php)))
  (write-runtime-files "php/tests" "interop-gen.rkt" (list (emit-php-interop-cases)))
  (write-runtime-files "php/examples" "interop-service-gen.rkt" (list (emit-php-interop-service)))
  (make-directory* (build-path root "scala" "grpcdc"))
  (call-with-output-file (build-path root "scala" "grpcdc" "WireGen.scala") #:exists 'replace
    (lambda (out) (display (emit-scala-wire) out)))
  (printf "generated scala/grpcdc/WireGen.scala\n")
  (write-runtime-files "scala" "runtime-scala.rkt" (emit-scala-runtime-files))
  (write-runtime-files "rust/tests" "oracle-gen.rkt" (list (emit-rust-oracle-driver)))
  (write-runtime-files "rust/tests" "bdd-gen.rkt" (list (emit-rust-bdd) (emit-bdd-schemas 'rust)))
  (generate-webrtc)
  (generate-mux-tests)
  (generate-eventbus)
(generate-test-registry)
  (generate-webapp-assets root)
  (generate-proxy))
