#lang racket

;;; test-registry.rkt — the single source for per-language
;;; test suites: which tests exist, in which order they run,
;;; and which subset the generated-repo CI runs. From this
;;; one table the generator emits each language's test-main
;;; dispatch, the tests.mk variables the Makefile legs
;;; consume, and the compile/exclusion lists Dockerfile.ci
;;; bakes. releasegen.rkt requires the same table for its
;;; docker specs, so the four hand-synced copies that kept
;;; drifting (missing legs, stale compile lists) are gone.
;;;
;;; Entry conventions are derived from the test name
;;; (TestFooBar -> test_foo_bar file, testFooBar entry);
;;; per-language overrides cover the exceptions.

(provide (all-defined-out))

;; (lang run-order-names ci-subset-names)
(define test-registry
  (list
   (list 'zig
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestHttp2Oracle TestOracle TestDynamic TestBdd TestDeadline TestTracing TestPbMessages TestBddSchemas TestSidecar TestKafkaE2E TestEventBus)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestBddSchemas TestPbMessages))
   (list 'swift
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestHttp2Oracle TestOracle TestDynamic TestBdd TestDeadline TestTracing TestEventBus TestInlinePump TestPbMessages TestBddSchemas TestSidecar TestKafkaE2E)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestDeadline TestBddSchemas TestPbMessages))
   (list 'cpp
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestOracle TestDynamic TestBdd TestDeadline TestTracing TestEventBus TestInlinePump TestPbMessages TestBddSchemas TestSidecar TestBddSidecar TestKafkaE2E)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestDeadline TestBddSchemas TestPbMessages))
   (list 'c
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestPbMessages TestBdd TestBddSchemas TestOracle TestInteropOracle TestInteropServerOracle TestDynamic TestTracing TestSidecar TestKafkaE2E TestEventBus)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestBddSchemas TestPbMessages))
   (list 'java
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestOracle TestHttp2Oracle TestDynamic TestBdd TestDeadline TestTracing TestSidecar TestKafkaE2E TestEventBus TestPbMessages TestBddSchemas)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestBddSchemas TestPbMessages))
   (list 'kotlin
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestHttp2Oracle TestOracle TestDynamic TestBdd TestDeadline TestTracing TestSidecar TestKafkaE2E TestBddSchemas TestEventBus TestInlinePump TestPbMessages)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestDeadline TestBddSchemas TestPbMessages))
   (list 'scala
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestHttp2Oracle TestOracle TestDynamic TestBdd TestDeadline TestTracing TestSidecar TestKafkaE2E TestPbMessages TestBddSchemas)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestBddSchemas TestPbMessages))
   (list 'csharp
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestEventBus TestInterop TestInteropOracle TestInteropServerOracle TestHttp2Oracle TestOracle TestDynamic TestBdd TestDeadline TestTracing TestPbMessages TestBddSchemas TestSidecar TestKafkaE2E)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestBddSchemas TestPbMessages))
   (list 'ruby
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestEventBus TestOracle TestDynamic TestBdd TestFiber TestDeadline TestTracing TestSidecar TestKafkaE2E TestPbMessages TestBddSchemas)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestFiber TestBddSchemas TestPbMessages))
   (list 'php
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestEventBus TestOracle TestDynamic TestBdd TestFiber TestDeadline TestTracing TestSidecar TestKafkaE2E TestPbMessages TestBddSchemas)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestFiber TestBddSchemas TestPbMessages))
   (list 'lua
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestEventBus TestOracle TestDynamic TestBdd TestCoro TestDeadline TestTracing TestPbMessages TestSidecar TestKafkaE2E TestBddSchemas)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestCoro TestBddSchemas TestPbMessages))
   (list 'dart
         '(TestStructCodec TestClientInterceptors TestCodec TestEcho TestInterop TestInteropOracle TestInteropServerOracle TestDartOracle TestHttp2Oracle TestOracle TestDynamic TestBdd TestDeadline TestTracing TestEventBus TestSidecar TestKafkaE2E TestPbMessages TestBddSchemas)
         '(TestCodec TestClientInterceptors TestEcho TestBdd TestBddSchemas TestPbMessages))))

(define (registry-names lang)
  (second (assoc lang test-registry)))

(define (registry-ci-names lang)
  (third (assoc lang test-registry)))

;; Extra dispatched names (kafka/connect suites invoked by
;; scripts/kafka-e2e.sh and scripts/test-connect.sh, not by
;; the per-language make legs).
(define test-extra-dispatch
  (list
   (list 'zig '(TestKafkaNative))
   (list 'kotlin '(TestKafkaNative TestConnectMux TestConnectServerGenerated TestConnectMuxParity))
   (list 'scala '(TestKafkaNative TestConnectMux TestConnectServerGenerated TestConnectMuxParity))
   (list 'csharp '(TestKafkaShareE2E TestConnectServerGenerated TestKafkaNative TestConnectMux TestConnectMuxParity TestKafkaDifferential))
   (list 'ruby '(TestKafkaNative TestConnectMux TestConnectServerGenerated TestConnectMuxParity))
   (list 'php '(TestKafkaNative))
   (list 'lua '(TestKafkaNative TestConnectMux TestConnectServerGenerated TestConnectMuxParity))
   (list 'dart '(TestKafkaNative TestConnectMux TestConnectMuxParity TestKafkaDifferential TestKafkaShareE2E))))

(define (registry-dispatch lang)
  (append (registry-names lang)
          (second (or (assoc lang test-extra-dispatch) '(x ())))))

;; Swift standalone suites built as separate binaries, kept
;; out of the main test binary (and out of generated CI).
(define swift-excluded-files
  '("TestKafkaNative.swift" "TestConnectMux.swift" "TestConnectMuxParity.swift" "TestConnectServerGenerated.swift"))

;; C++ test translation units for the baked builds, in
;; compile order (main first).
(define cpp-compile-files
  '("main.cpp" "test_codec.cpp" "test_echo.cpp" "test_interop.cpp" "test_interop_oracle.cpp" "test_interop_server_oracle.cpp" "test_oracle.cpp" "test_dynamic.cpp" "test_bdd.cpp" "test_deadline.cpp" "test_tracing.cpp" "test_inline_pump.cpp" "test_pb_messages.cpp" "test_bdd_schemas.cpp" "test_sidecar.cpp" "test_bdd_sidecar.cpp" "test_eventbus.cpp" "test_kafka_e2e.cpp" "test_struct_codec.cpp" "test_client_interceptors.cpp"))

;; File stems are historical hand choices with fused
;; acronyms (eventbus, connectmux, kafka_e2e); no casing
;; rule derives them, so the table is explicit. Shared by
;; every file-based language (zig/dart/cpp/c/ruby/php/lua).
(define test-stems
  '((TestStructCodec . "struct_codec")
    (TestClientInterceptors . "client_interceptors")
    (TestCodec . "codec")
    (TestEcho . "echo")
    (TestPbMessages . "pb_messages")
    (TestBdd . "bdd")
    (TestBddSchemas . "bdd_schemas")
    (TestOracle . "oracle")
    (TestInterop . "interop")
    (TestInteropOracle . "interop_oracle")
    (TestInteropServerOracle . "interop_server_oracle")
    (TestDynamic . "dynamic")
    (TestTracing . "tracing")
    (TestSidecar . "sidecar")
    (TestKafkaE2E . "kafka_e2e")
    (TestEventBus . "eventbus")
    (TestHttp2Oracle . "http2_oracle")
    (TestDeadline . "deadline")
    (TestInlinePump . "inline_pump")
    (TestBddSidecar . "bdd_sidecar")
    (TestKafkaNative . "kafka_native")
    (TestConnectMux . "connectmux")
    (TestConnectServerGenerated . "connectserver_generated")
    (TestConnectMuxParity . "connectmux_parity")
    (TestKafkaShareE2E . "kafka_share_e2e")
    (TestKafkaDifferential . "kafka_differential")
    (TestFiber . "fiber")
    (TestCoro . "coro")
    (TestDartOracle . "dart_oracle")))

;; Per-language stem overrides: Ruby's kafka-native suite
;; predates the shared naming (test_kafka_native_e2e.rb).
(define test-stem-overrides
  '(((ruby TestKafkaNative) . "kafka_native_e2e")))

(define (test-stem name [lang #f])
  (define override
    (and lang (assoc (list lang name) test-stem-overrides)))
  (cond [override (cdr override)]
        [else
         (define hit (assoc name test-stems))
         (unless hit (error 'test-stem "no file stem registered for ~a" name))
         (cdr hit)]))

;; TestFooBar -> test_foo_bar / TestFooBar conventions.
(define (pascal->snake name)
  (define s (symbol->string name))
  (define base (if (string-prefix? s "Test") (substring s 4) s))
  (define out (open-output-string))
  (for ([c (in-string base)] [i (in-naturals)])
    (when (and (char-upper-case? c) (> i 0)) (display "_" out))
    (display (char-downcase c) out))
  (get-output-string out))

(define (snake->camel name)
  ;; TestFooBar -> testFooBar (entry-point convention)
  (define s (symbol->string name))
  (string-append "test" (substring s 4)))

;; C dispatch entries guarded by GRPCDC_POSIX in main.c.
(define c-posix-only
  '(TestDynamic TestSidecar TestKafkaE2E TestInteropOracle TestOracle TestInteropServerOracle))

(define (usage-names lang)
  (string-join (map symbol->string (registry-dispatch lang)) "|"))

(define (write-out path text)
  (call-with-output-file path #:exists 'replace
    (lambda (out) (display text out)))
  (printf "generated ~a\n" path))

(define (names-var lang)
  (format "TEST_~a_NAMES" (string-upcase (symbol->string lang))))

;; tests.mk: the variables the Makefile legs consume.
(define (emit-tests-mk root)
  (define lines
    (list "# @generated by grpc-dc codegen (test-registry). DO NOT EDIT."
          "# Test lists for the Makefile legs; regenerate with"
          "# racket racket/metagen.rkt (see racket/test-registry.rkt)."
          ""))
  (for ([lang (in-list '(zig swift cpp c java kotlin scala csharp ruby php lua dart))])
    (set! lines
          (append lines
                  (list (format "~a := ~a"
                                (names-var lang)
                                (string-join (map symbol->string (registry-names lang)) " "))))))
  (set! lines
        (append lines
                (list (format "CPP_TEST_FILES := ~a" (string-join cpp-compile-files " "))
                      (format "SWIFT_TEST_EXCLUDES := ~a" (string-join swift-excluded-files " ")))))
  (write-out (build-path root "tests.mk")
             (string-append (string-join lines "\n") "\n")))

(define (emit-list-files root)
  (write-out (build-path root "cpp/tests/compile-files.txt")
             (string-append "# @generated by grpc-dc codegen (test-registry). DO NOT EDIT.\n"
                            (string-join cpp-compile-files "\n") "\n"))
  (write-out (build-path root "swift/tests/exclude.txt")
             (string-append "# @generated by grpc-dc codegen (test-registry). DO NOT EDIT.\n"
                            (string-join swift-excluded-files "\n") "\n")))

(define (emit-zig-main root)
  (define names (registry-dispatch 'zig))
  (define lines
    (append
     (list "// @generated by grpc-dc codegen. DO NOT EDIT."
           "const std = @import(\"std\");")
     (for/list ([n (in-list names)])
       (format "const test_~a = @import(\"test_~a.zig\");"
               (test-stem n) (test-stem n)))
     (list ""
           (format "// Test runner: ./tests <~a>" (usage-names 'zig))
           "pub fn main() !void {"
           "    var dba: std.heap.DebugAllocator(.{}) = .init;"
           "    const alloc = dba.allocator();"
           "    const args = try std.process.argsAlloc(alloc);"
           "    if (args.len < 2) {"
           (format "        std.debug.print(\"usage: tests <~a>\\n\", .{});" (usage-names 'zig))
           "        std.process.exit(2);"
           "    }"
           "    const name = args[1];")
     (for/list ([n (in-list names)] [i (in-naturals)])
       (format "    ~a if (std.mem.eql(u8, name, \"~a\")) {\n        test_~a.~a(alloc);"
               (if (= i 0) "" "} else")
               n (test-stem n) (snake->camel n)))
     (list "    } else {"
           "        std.debug.print(\"unknown test: {s}\\n\", .{name});"
           "        std.process.exit(2);"
           "    }"
           "}")))
  (write-out (build-path root "zig/tests/main.zig")
             (string-append (string-join lines "\n") "\n")))

(define (emit-swift-main root)
  (define names (registry-dispatch 'swift))
  (define lines
    (append
     (list "// @generated by grpc-dc codegen. DO NOT EDIT."
           "import Foundation"
           ""
           (format "// Test runner: ./tests <~a>" (usage-names 'swift))
           "let args = CommandLine.arguments"
           "if args.count < 2 {"
           (format "    FileHandle.standardError.write(\"usage: tests <~a>\\n\".data(using: .utf8)!)" (usage-names 'swift))
           "    exit(2)"
           "}"
           "do {"
           "    switch args[1] {")
     (for/list ([n (in-list names)])
       (format "    case \"~a\": try ~a()" n n))
     (list "    default:"
           "        FileHandle.standardError.write(\"unknown test: \\(args[1])\\n\".data(using: .utf8)!)"
           "        exit(2)"
           "    }"
           "} catch {"
           "    FileHandle.standardError.write(\"\\(error)\\n\".data(using: .utf8)!)"
           "    exit(1)"
           "}")))
  (write-out (build-path root "swift/tests/main.swift")
             (string-append (string-join lines "\n") "\n")))

(define (emit-cpp-main root)
  (define names (registry-dispatch 'cpp))
  (define lines
    (append
     (list "// @generated by grpc-dc codegen. DO NOT EDIT."
           (format "// Test runner: ./tests <~a>" (usage-names 'cpp))
           "#include <cstdio>"
           "#include <cstring>"
           "#include <exception>"
           "#include <string>"
           ""
           "namespace tests {")
     (for/list ([n (in-list names)])
       (format "void ~a();" n))
     (list "}  // namespace tests"
           ""
           "int main(int argc, char** argv) {"
           "  if (argc < 2) {"
           "    std::fprintf(stderr,"
           (format "                 \"usage: tests <~a>\\n\");" (usage-names 'cpp))
           "    return 2;"
           "  }"
           "  std::string name = argv[1];"
           "  try {")
     (for/list ([n (in-list names)] [i (in-naturals)])
       (format "    ~aif (name == \"~a\") {\n      tests::~a();"
               (if (= i 0) "" "} else ")
               n n))
     (list "    } else {"
           "      std::fprintf(stderr, \"unknown test: %s\\n\", name.c_str());"
           "      return 2;"
           "    }"
           "    return 0;"
           "  } catch (const std::exception& e) {"
           "    std::fprintf(stderr, \"%s\\n\", e.what());"
           "    return 1;"
           "  }"
           "}")))
  (write-out (build-path root "cpp/tests/main.cpp")
             (string-append (string-join lines "\n") "\n")))

(define (emit-kotlin-main root)
  (define names (registry-dispatch 'kotlin))
  (define lines
    (append
     (list "// @generated by grpc-dc codegen. DO NOT EDIT."
           "package tests"
           ""
           "import kotlin.system.exitProcess"
           ""
           (format "// Test runner: java -jar tests.jar <~a>" (usage-names 'kotlin))
           "fun main(args: Array<String>) {"
           "    if (args.isEmpty()) {"
           (format "        System.err.println(\"usage: tests <~a>\")" (usage-names 'kotlin))
           "        exitProcess(2)"
           "    }"
           "    try {"
           "        when (args[0]) {")
     (for/list ([n (in-list names)])
       (format "            \"~a\" -> ~a()" n (snake->camel n)))
     (list "            else -> {"
           "                System.err.println(\"unknown test: ${args[0]}\")"
           "                exitProcess(2)"
           "            }"
           "        }"
           "    } catch (e: Throwable) {"
           "        e.printStackTrace()"
           "        exitProcess(1)"
           "    }"
           "}")))
  (write-out (build-path root "kotlin/tests/Main.kt")
             (string-append (string-join lines "\n") "\n")))

(define (emit-scala-main root)
  (define names (registry-dispatch 'scala))
  (define (entry n)
    (if (member n '(TestEventBus TestConnectMux TestConnectServerGenerated
                    TestClientInterceptors TestConnectMuxParity))
        (format "~a.run()" n)
        (format "~a()" (snake->camel n))))
  (define lines
    (append
     (list "// @generated by grpc-dc codegen. DO NOT EDIT."
           "package tests"
           ""
           (format "// Test runner: java -cp tests.jar:scala-library.jar tests.Main <~a>" (usage-names 'scala))
           "object Main {"
           "  def main(args: Array[String]): Unit = {"
           "    if (args.isEmpty) {"
           (format "      System.err.println(\"usage: tests.Main <~a>\")" (usage-names 'scala))
           "      System.exit(2)"
           "    }"
           "    try {"
           "      args(0) match {")
     (for/list ([n (in-list names)])
       (format "        case \"~a\" => ~a" n (entry n)))
     (list "        case _ =>"
           "          System.err.println(\"unknown test: \" + args(0))"
           "          System.exit(2)"
           "      }"
           "    } catch {"
           "      case e: Throwable =>"
           "        e.printStackTrace()"
           "        System.exit(1)"
           "    }"
           "  }"
           "}")))
  (write-out (build-path root "scala/tests/Main.scala")
             (string-append (string-join lines "\n") "\n")))

(define (emit-csharp-main root)
  (define names (registry-dispatch 'csharp))
  (define lines
    (append
     (list "// @generated by grpc-dc codegen. DO NOT EDIT."
           "namespace Tests;"
           ""
           (format "/// <summary>Test runner: dotnet run --project tests -- &lt;~a&gt;.</summary>" (usage-names 'csharp))
           "public static class Program"
           "{"
           "    public static int Main(string[] args)"
           "    {"
           "        if (args.Length < 1)"
           "        {"
           (format "            Console.Error.WriteLine(\"usage: GrpcdcTests <~a>\");" (usage-names 'csharp))
           "            return 2;"
           "        }"
           "        try"
           "        {"
           "            switch (args[0])"
           "            {")
     (for/list ([n (in-list names)])
       (format "                case \"~a\": ~a.Run(); break;" n n))
     (list "                default:"
           "                    Console.Error.WriteLine($\"unknown test: {args[0]}\");"
           "                    return 2;"
           "            }"
           "            return 0;"
           "        }"
           "        catch (Exception e)"
           "        {"
           "            Console.Error.WriteLine(e);"
           "            return 1;"
           "        }"
           "    }"
           ""
           "    public static void Check(bool condition, string what)"
           "    {"
           "        if (!condition)"
           "        {"
           "            throw new Exception($\"check failed: {what}\");"
           "        }"
           "    }"
           "}")))
  (write-out (build-path root "csharp/tests/Program.cs")
             (string-append (string-join lines "\n") "\n")))

(define (emit-ruby-main root)
  (define names (registry-dispatch 'ruby))
  (define lines
    (append
     (list "# @generated by grpc-dc codegen. DO NOT EDIT."
           (format "# Test runner: ruby tests/main.rb <~a>" (usage-names 'ruby))
           ""
           "root = File.expand_path(\"..\", __dir__)"
           "$LOAD_PATH.unshift(root)"
           "$LOAD_PATH.unshift(File.join(root, \"examples\"))"
           "$LOAD_PATH.unshift(__dir__)"
           ""
           "require_relative \"test_util\""
           ""
           "name = ARGV[0]"
           "if name.nil?"
           (format "  warn \"usage: main.rb <~a>\"" (usage-names 'ruby))
           "  exit(2)"
           "end"
           ""
           "begin"
           "  case name")
     (apply append
            (for/list ([n (in-list names)])
              (list (format "  when \"~a\"" n)
                    (format "    require_relative \"~a\"" (path-replace-extension (test-file 'ruby n) ""))
                    (format "    ~a.run" n))))
     (list "  else"
           "    warn \"unknown test: #{name}\""
           "    exit(2)"
           "  end"
           "rescue SkipTest => e"
           "  warn \"SKIP #{name}: #{e.message}\""
           "  exit(0)"
           "rescue StandardError => e"
           "  warn \"FAIL #{name}: #{e.class}: #{e.message}\""
           "  warn e.backtrace.first(12).join(\"\\n\")"
           "  exit(1)"
           "end")))
  (write-out (build-path root "ruby/tests/main.rb")
             (string-append (string-join lines "\n") "\n")))

(define (emit-php-main root)
  (define names (registry-dispatch 'php))
  (define (case-lines n)
    (if (eq? n 'TestClientInterceptors)
        (list (format "        case \"~a\":" n)
              (format "            require_once __DIR__ . \"/~a\";" (test-file 'php n))
              "            break;")
        (list (format "        case \"~a\":" n)
              (format "            require_once __DIR__ . \"/~a\";" (test-file 'php n))
              (format "            ~a::run();" n)
              "            break;")))
  (define lines
    (append
     (list "<?php"
           "// @generated by grpc-dc codegen. DO NOT EDIT."
           (format "// Test runner: php php/tests/main.php <~a>" (usage-names 'php))
           ""
           "require_once __DIR__ . \"/test_util.php\";"
           ""
           "$name = $argv[1] ?? null;"
           "if ($name === null) {"
           (format "    fwrite(STDERR, \"usage: main.php <~a>\\n\");" (usage-names 'php))
           "    exit(2);"
           "}"
           ""
           "try {"
           "    switch ($name) {")
     (apply append (map case-lines names))
     (list "        default:"
           "            fwrite(STDERR, \"unknown test: $name\\n\");"
           "            exit(2);"
           "    }"
           "} catch (SkipTest $e) {"
           "    fwrite(STDERR, \"SKIP $name: \" . $e->getMessage() . \"\\n\");"
           "    exit(0);"
           "} catch (\\Throwable $e) {"
           "    fwrite(STDERR, \"FAIL $name: \" . get_class($e) . \": \" . $e->getMessage() . \"\\n\");"
           "    exit(1);"
           "}")))
  (write-out (build-path root "php/tests/main.php")
             (string-append (string-join lines "\n") "\n")))

(define (emit-lua-main root)
  (define names (registry-dispatch 'lua))
  (define lines
    (append
     (list "-- @generated by grpc-dc codegen. DO NOT EDIT."
           "local scriptDir = arg[0]:match(\"^(.*)/lua/tests/[^/]+$\") or \".\""
           "package.path = scriptDir .. \"/lua/?.lua;\" .. scriptDir .. \"/lua/tests/?.lua;\" .. package.path"
           ""
           (format "-- Test runner: lua lua/tests/main.lua <~a>" (usage-names 'lua))
           "local name = arg[1]"
           "if name == nil then"
           (format "  io.stderr:write(\"usage: main.lua <~a>\\n\")" (usage-names 'lua))
           "  os.exit(2)"
           "end"
           ""
           "local ok, err = pcall(function()")
     (for/list ([n (in-list names)] [i (in-naturals)])
       (format "  ~a name == \"~a\" then\n    require(\"~a\")()"
               (if (= i 0) "if" "elseif") n
               (path-replace-extension (test-file 'lua n) "")))
     (list "  else"
           "    error(\"unknown test: \" .. name)"
           "  end"
           "end)"
           "if not ok then"
           "  if type(err) == \"table\" and err.skip then"
           "    print(\"SKIP \" .. name .. \": \" .. tostring(err.skip))"
           "    os.exit(0)"
           "  end"
           "  io.stderr:write(\"FAIL \" .. name .. \": \" .. tostring(err) .. \"\\n\")"
           "  os.exit(1)"
           "end")))
  (write-out (build-path root "lua/tests/main.lua")
             (string-append (string-join lines "\n") "\n")))

(define (emit-dart-main root)
  (define names (registry-dispatch 'dart))
  (define (import-line n)
    (case n
      [(TestConnectMux) "import 'test_connectmux.dart' as connectmux;"]
      [(TestConnectMuxParity) "import 'test_connectmux_parity.dart' as connectmux_parity;"]
      [else (format "import '~a';" (test-file 'dart n))]))
  (define (entry n)
    (case n
      [(TestConnectMux) "connectmux.testConnectMux()"]
      [(TestConnectMuxParity) "connectmux_parity.testConnectMuxParity()"]
      [else (format "~a()" (snake->camel n))]))
  (define lines
    (append
     (list "// @generated by grpc-dc codegen. DO NOT EDIT."
           "import 'dart:io';"
           "")
     (map import-line names)
     (list ""
           (format "// Test runner: ./tests <~a>" (usage-names 'dart))
           "Future<void> main(List<String> args) async {"
           "  if (args.isEmpty) {"
           (format "    stderr.writeln('usage: tests <~a>');" (usage-names 'dart))
           "    exit(2);"
           "  }"
           "  try {"
           "    switch (args[0]) {")
     (apply append
            (for/list ([n (in-list names)])
              (list (format "      case '~a':" n)
                    (format "        await ~a;" (entry n))
                    "        break;")))
     (list "      default:"
           "        stderr.writeln('unknown test: ${args[0]}');"
           "        exit(2);"
           "    }"
           "  } catch (e, stack) {"
           "    stderr.writeln('$e\\n$stack');"
           "    exit(1);"
           "  }"
           "  exit(0);"
           "}")))
  (write-out (build-path root "dart/tests/main.dart")
             (string-append (string-join lines "\n") "\n")))

;; C: the tests live in main.c; only the dispatch chain is
;; generated, between markers the generator owns.
(define (c-dispatch-lines)
  (define names (registry-dispatch 'c))
  (apply append
         (for/list ([n (in-list names)] [i (in-naturals)])
           (define fn (format "test_~a" (test-stem n)))
           (define head
             (format "    ~a (strcmp(argv[1], \"~a\") == 0)"
                     (if (= i 0) "if" "else if") n))
           (if (member n c-posix-only)
               (list head
                     "    {"
                     "#ifdef GRPCDC_POSIX"
                     (format "        ~a();" fn)
                     "#else"
                     (format "        printf(\"~a SKIP (POSIX only)\\n\");" n)
                     "#endif"
                     "    }")
               (list (format "~a ~a();"
                             head fn))))))

(define (emit-c-dispatch root)
  (define path (build-path root "c/tests/main.c"))
  (define text (file->string path))
  (define begin-marker "    // @generated:dispatch-begin\n")
  (define end-marker "    // @generated:dispatch-end\n")
  (define bi (let ([m (regexp-match-positions (regexp-quote begin-marker) text)]) (and m (cdar m))))
  (define ei (let ([m (regexp-match-positions (regexp-quote end-marker) text)]) (and m (caar m))))
  (unless (and bi ei)
    (error 'emit-c-dispatch "dispatch markers not found in ~a" path))
  (define updated
    (string-append (substring text 0 bi)
                   (string-join (c-dispatch-lines) "\n")
                   "\n"
                   (substring text ei)))
  (write-out path updated))

(define (generate-test-registry [root (current-directory)])
  (emit-tests-mk root)
  (emit-list-files root)
  (emit-zig-main root)
  (emit-swift-main root)
  (emit-cpp-main root)
  (emit-kotlin-main root)
  (emit-scala-main root)
  (emit-csharp-main root)
  (emit-ruby-main root)
  (emit-php-main root)
  (emit-lua-main root)
  (emit-dart-main root)
  (emit-c-dispatch root))

(define (test-file lang name)
  (define stem (test-stem name lang))
  (define pascal (symbol->string name))
  (case lang
    [(zig) (format "test_~a.zig" stem)]
    [(swift) (format "~a.swift" pascal)]
    [(cpp) (format "test_~a.cpp" stem)]
    [(c) (format "test_~a.h" stem)]
    [(kotlin) (format "~a.kt" pascal)]
    [(scala) (format "~a.scala" pascal)]
    [(csharp) (format "~a.cs" pascal)]
    [(ruby php lua) (format "test_~a.~a" stem (case lang [(ruby) "rb"] [(php) "php"] [(lua) "lua"]))]
    [(dart) (format "test_~a.dart" stem)]
    [(java) (format "~a.java" pascal)]
    [else (error 'test-file "unknown lang ~a" lang)]))
