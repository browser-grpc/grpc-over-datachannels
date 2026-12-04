#lang racket

;;; webapp-assets.rkt — the single source for the webapp's
;;; bundled runtime assets: per language, the (repo source,
;;; assets/runtime/<lang> destination) pairs the app ships.
;;; From this one table the generator emits the Makefile's
;;; copy steps (scripts/webapp-assets-copy.sh) and the
;;; RUNTIME_FILES table in webapp/app.js (between generated
;;; markers), so the two can no longer drift: a runtime file
;;; added to a language appears in both or neither.

(provide (all-defined-out))

(require racket/string)

;; (lang ((source . dest) ...)); dest is relative to
;; webapp/assets/runtime/<lang>/.
(define webapp-runtime-assets
  (list
   (list 'js
         '(("js/src/codec.js" . "codec.js")
           ("js/src/endpoint.js" . "endpoint.js")
           ("js/src/channel.js" . "channel.js")
           ("js/src/server.js" . "server.js")
           ("js/src/loopback.js" . "loopback.js")
           ("js/src/dynamic.js" . "dynamic.js")
           ("js/src/structdc.js" . "structdc.js")
           ("js/src/connectmux.js" . "connectmux.js")
           ("js/src/connectdc.js" . "connectdc.js")
           ("js/src/rendezvous.js" . "rendezvous.js")
           ("js/src/signaling.js" . "signaling.js")))
   (list 'go
         '(("go/channel.go" . "channel.go")
           ("go/codec.go" . "codec.go")
           ("go/dynamic.go" . "dynamic.go")
           ("go/endpoint.go" . "endpoint.go")
           ("go/loopback.go" . "loopback.go")
           ("go/server.go" . "server.go")
           ("go/wire_gen.go" . "wire_gen.go")
           ("go/webrtc_transport.go" . "webrtc_transport.go")))
   (list 'python
         '(("python/grpcdc/__init__.py" . "__init__.py")
           ("python/grpcdc/channel.py" . "channel.py")
           ("python/grpcdc/codec.py" . "codec.py")
           ("python/grpcdc/dynamic.py" . "dynamic.py")
           ("python/grpcdc/endpoint.py" . "endpoint.py")
           ("python/grpcdc/http2.py" . "http2.py")
           ("python/grpcdc/loopback.py" . "loopback.py")
           ("python/grpcdc/server.py" . "server.py")
           ("python/grpcdc/sidecar.py" . "sidecar.py")
           ("python/grpcdc/structdc.py" . "structdc.py")
           ("python/grpcdc/wire_gen.py" . "wire_gen.py")))
   (list 'rust
         '(("rust/Cargo.toml" . "Cargo.toml")
           ("rust/src/channel.rs" . "src/channel.rs")
           ("rust/src/codec.rs" . "src/codec.rs")
           ("rust/src/dynamic.rs" . "src/dynamic.rs")
           ("rust/src/endpoint.rs" . "src/endpoint.rs")
           ("rust/src/lib.rs" . "src/lib.rs")
           ("rust/src/message.rs" . "src/message.rs")
           ("rust/src/server.rs" . "src/server.rs")
           ("rust/src/status.rs" . "src/status.rs")
           ("rust/src/transport.rs" . "src/transport.rs")
           ("rust/src/webrtc_transport.rs" . "src/webrtc_transport.rs")
           ("rust/src/wire_gen.rs" . "src/wire_gen.rs")))
   (list 'java
         '(("java/grpcdc/Channel.java" . "Channel.java")
           ("java/grpcdc/Codec.java" . "Codec.java")
           ("java/grpcdc/Dynamic.java" . "Dynamic.java")
           ("java/grpcdc/Endpoint.java" . "Endpoint.java")
           ("java/grpcdc/Marshaler.java" . "Marshaler.java")
           ("java/grpcdc/MemoryTransport.java" . "MemoryTransport.java")
           ("java/grpcdc/Server.java" . "Server.java")
           ("java/grpcdc/StatusException.java" . "StatusException.java")
           ("java/grpcdc/Transport.java" . "Transport.java")
           ("java/grpcdc/Unmarshaler.java" . "Unmarshaler.java")
           ("java/grpcdc/Wire.java" . "Wire.java")))
   (list 'csharp
         '(("csharp/grpcdc/AsyncPump.cs" . "AsyncPump.cs")
           ("csharp/grpcdc/Channel.cs" . "Channel.cs")
           ("csharp/grpcdc/Codec.cs" . "Codec.cs")
           ("csharp/grpcdc/Dynamic.cs" . "Dynamic.cs")
           ("csharp/grpcdc/Endpoint.cs" . "Endpoint.cs")
           ("csharp/grpcdc/Grpcdc.csproj" . "Grpcdc.csproj")
           ("csharp/grpcdc/MemoryTransport.cs" . "MemoryTransport.cs")
           ("csharp/grpcdc/Server.cs" . "Server.cs")
           ("csharp/grpcdc/StatusException.cs" . "StatusException.cs")
           ("csharp/grpcdc/Transport.cs" . "Transport.cs")
           ("csharp/grpcdc/Wire.cs" . "Wire.cs")))
   (list 'cpp
         '(("cpp/grpcdc/async.hpp" . "async.hpp")
           ("cpp/grpcdc/channel.hpp" . "channel.hpp")
           ("cpp/grpcdc/codec.hpp" . "codec.hpp")
           ("cpp/grpcdc/dynamic.hpp" . "dynamic.hpp")
           ("cpp/grpcdc/endpoint.hpp" . "endpoint.hpp")
           ("cpp/grpcdc/memory_transport.hpp" . "memory_transport.hpp")
           ("cpp/grpcdc/server.hpp" . "server.hpp")
           ("cpp/grpcdc/status.hpp" . "status.hpp")
           ("cpp/grpcdc/transport.hpp" . "transport.hpp")
           ("cpp/grpcdc/wire.hpp" . "wire.hpp")))
   (list 'swift
         '(("swift/grpcdc/Channel.swift" . "Channel.swift")
           ("swift/grpcdc/Codec.swift" . "Codec.swift")
           ("swift/grpcdc/Dynamic.swift" . "Dynamic.swift")
           ("swift/grpcdc/Endpoint.swift" . "Endpoint.swift")
           ("swift/grpcdc/MemoryTransport.swift" . "MemoryTransport.swift")
           ("swift/grpcdc/Server.swift" . "Server.swift")
           ("swift/grpcdc/Status.swift" . "Status.swift")
           ("swift/grpcdc/Transport.swift" . "Transport.swift")
           ("swift/grpcdc/Wire.swift" . "Wire.swift")))
   (list 'kotlin
         '(("kotlin/grpcdc/AsyncPump.kt" . "AsyncPump.kt")
           ("kotlin/grpcdc/Channel.kt" . "Channel.kt")
           ("kotlin/grpcdc/Codec.kt" . "Codec.kt")
           ("kotlin/grpcdc/Dynamic.kt" . "Dynamic.kt")
           ("kotlin/grpcdc/Endpoint.kt" . "Endpoint.kt")
           ("kotlin/grpcdc/MemoryTransport.kt" . "MemoryTransport.kt")
           ("kotlin/grpcdc/Server.kt" . "Server.kt")
           ("kotlin/grpcdc/Status.kt" . "Status.kt")
           ("kotlin/grpcdc/Transport.kt" . "Transport.kt")
           ("kotlin/grpcdc/Wire.kt" . "Wire.kt")))
   (list 'kotlin-native
         '(("wasm/kotlin/grpcdc/Channel.kt" . "Channel.kt")
           ("wasm/kotlin/grpcdc/Codec.kt" . "Codec.kt")
           ("wasm/kotlin/grpcdc/Endpoint.kt" . "Endpoint.kt")
           ("wasm/kotlin/grpcdc/MemoryTransport.kt" . "MemoryTransport.kt")
           ("wasm/kotlin/grpcdc/Server.kt" . "Server.kt")
           ("wasm/kotlin/grpcdc/Status.kt" . "Status.kt")
           ("wasm/kotlin/grpcdc/Transport.kt" . "Transport.kt")
           ("wasm/kotlin/grpcdc/Wire.kt" . "Wire.kt")))
   (list 'dart
         '(("dart/grpcdc/channel.dart" . "channel.dart")
           ("dart/grpcdc/codec.dart" . "codec.dart")
           ("dart/grpcdc/dynamic.dart" . "dynamic.dart")
           ("dart/grpcdc/endpoint.dart" . "endpoint.dart")
           ("dart/grpcdc/memory_transport.dart" . "memory_transport.dart")
           ("dart/grpcdc/server.dart" . "server.dart")
           ("dart/grpcdc/status.dart" . "status.dart")
           ("dart/grpcdc/structdc.dart" . "structdc.dart")
           ("dart/grpcdc/transport.dart" . "transport.dart")
           ("dart/grpcdc/wire.dart" . "wire.dart")))
   (list 'zig
         '(("zig/build.zig" . "build.zig")
           ("zig/grpcdc/channel.zig" . "grpcdc/channel.zig")
           ("zig/grpcdc/codec.zig" . "grpcdc/codec.zig")
           ("zig/grpcdc/dynamic.zig" . "grpcdc/dynamic.zig")
           ("zig/grpcdc/endpoint.zig" . "grpcdc/endpoint.zig")
           ("zig/grpcdc/grpcdc.zig" . "grpcdc/grpcdc.zig")
           ("zig/grpcdc/memory_transport.zig" . "grpcdc/memory_transport.zig")
           ("zig/grpcdc/server.zig" . "grpcdc/server.zig")
           ("zig/grpcdc/status.zig" . "grpcdc/status.zig")
           ("zig/grpcdc/transport.zig" . "grpcdc/transport.zig")
           ("zig/grpcdc/wire.zig" . "grpcdc/wire.zig")))
   (list 'c
         '(("c/grpcdc/grpcdc.h" . "grpcdc/grpcdc.h")
           ("c/grpcdc/grpcdc.c" . "grpcdc/grpcdc.c")
           ("c/grpcdc/memory_transport.h" . "grpcdc/memory_transport.h")
           ("c/grpcdc/memory_transport.c" . "grpcdc/memory_transport.c")))
   (list 'lua
         '(("lua/grpcdc/channel.lua" . "grpcdc/channel.lua")
           ("lua/grpcdc/codec.lua" . "grpcdc/codec.lua")
           ("lua/grpcdc/dynamic.lua" . "grpcdc/dynamic.lua")
           ("lua/grpcdc/endpoint.lua" . "grpcdc/endpoint.lua")
           ("lua/grpcdc/memory_transport.lua" . "grpcdc/memory_transport.lua")
           ("lua/grpcdc/server.lua" . "grpcdc/server.lua")
           ("lua/grpcdc/status.lua" . "grpcdc/status.lua")
           ("lua/grpcdc/structdc.lua" . "grpcdc/structdc.lua")
           ("lua/grpcdc/transport.lua" . "grpcdc/transport.lua")
           ("lua/grpcdc/wire.lua" . "grpcdc/wire.lua")))
   (list 'ruby
         '(("ruby/grpcdc.rb" . "grpcdc.rb")
           ("ruby/grpcdc/channel.rb" . "grpcdc/channel.rb")
           ("ruby/grpcdc/codec.rb" . "grpcdc/codec.rb")
           ("ruby/grpcdc/dynamic.rb" . "grpcdc/dynamic.rb")
           ("ruby/grpcdc/endpoint.rb" . "grpcdc/endpoint.rb")
           ("ruby/grpcdc/loopback.rb" . "grpcdc/loopback.rb")
           ("ruby/grpcdc/server.rb" . "grpcdc/server.rb")
           ("ruby/grpcdc/structdc.rb" . "grpcdc/structdc.rb")
           ("ruby/grpcdc/wire_gen.rb" . "grpcdc/wire_gen.rb")))
   (list 'php
         '(("php/grpcdc.php" . "grpcdc.php")
           ("php/grpcdc/channel.php" . "grpcdc/channel.php")
           ("php/grpcdc/codec.php" . "grpcdc/codec.php")
           ("php/grpcdc/dynamic.php" . "grpcdc/dynamic.php")
           ("php/grpcdc/endpoint.php" . "grpcdc/endpoint.php")
           ("php/grpcdc/loopback.php" . "grpcdc/loopback.php")
           ("php/grpcdc/server.php" . "grpcdc/server.php")
           ("php/grpcdc/structdc.php" . "grpcdc/structdc.php")
           ("php/grpcdc/wire_gen.php" . "grpcdc/wire_gen.php")))
   (list 'scala
         '(("scala/grpcdc/Channel.scala" . "Channel.scala")
           ("scala/grpcdc/Codec.scala" . "Codec.scala")
           ("scala/grpcdc/Dynamic.scala" . "Dynamic.scala")
           ("scala/grpcdc/Endpoint.scala" . "Endpoint.scala")
           ("scala/grpcdc/Futures.scala" . "Futures.scala")
           ("scala/grpcdc/MemoryTransport.scala" . "MemoryTransport.scala")
           ("scala/grpcdc/Server.scala" . "Server.scala")
           ("scala/grpcdc/Status.scala" . "Status.scala")
           ("scala/grpcdc/Transport.scala" . "Transport.scala")
           ("scala/grpcdc/WireGen.scala" . "WireGen.scala")))))

;; The wasm facades wrap the JS implementation: same sources,
;; one destination dir per facade.
(define wasm-facade-langs '(wasm-go wasm-zig wasm-cpp wasm-swift wasm-kotlin wasm-scala))
(define wasm-facade-files
  '("wasm_bridge.js" "codec.js" "endpoint.js" "channel.js"
    "server.js" "loopback.js" "dynamic.js" "structdc.js"))
(for ([lang (in-list wasm-facade-langs)])
  (set! webapp-runtime-assets
        (append webapp-runtime-assets
                (list (list lang
                            (for/list ([f (in-list wasm-facade-files)])
                              (cons (string-append "js/src/" f) f)))))))

;; Shared asset outside any language dir (app.js fetches
;; assets/runtime/wire_gen.js directly).
(define webapp-shared-assets
  '(("js/wire_gen.js" . "wire_gen.js")))

(define (lang-key-js lang)
  (define s (symbol->string lang))
  (if (regexp-match? #rx"^[a-z]+$" s)
      s
      (format "\"~a\"" s)))

(define (runtime-files-js)
  (string-join
   (for/list ([entry (in-list webapp-runtime-assets)])
     (define dests (map cdr (second entry)))
     (define line
       (format "  ~a: [~a],"
               (lang-key-js (first entry))
               (string-join (map (lambda (d) (format "\"~a\"" d)) dests) ", ")))
     (if (eq? (first entry) 'wasm-go)
         (string-append
          "  // Facades wrap the JS implementation: the \"runtime\" is the JS\n"
          "  // runtime plus its bridge (the page that hosts the wasm module\n"
          "  // wires the generated facade to these).\n"
          line)
         line))
   "\n"))

(define (copy-script)
  (define lines
    (append
     (list "#!/bin/sh"
           "# @generated by grpc-dc codegen (webapp-assets.rkt). DO NOT EDIT."
           "# Copies the webapp runtime assets listed in the single"
           "# source table; RUNTIME_FILES in webapp/app.js is generated"
           "# from the same table."
           "set -e")
     (for/list ([entry (in-list webapp-runtime-assets)])
       (define lang (symbol->string (first entry)))
       (define pairs (second entry))
       (define dirs
         (remove-duplicates
          (for/list ([p (in-list pairs)])
            (define dest (string-append "webapp/assets/runtime/" lang "/" (cdr p)))
            (define m (regexp-match #rx"^(.*)/[^/]*$" dest))
            (second m))))
       (string-append
        (format "mkdir -p ~a\n" (string-join dirs " "))
        (string-join
         (for/list ([p (in-list pairs)])
           (format "cp ~a webapp/assets/runtime/~a/~a" (car p) lang (cdr p)))
         "\n")))
     (for/list ([p (in-list webapp-shared-assets)])
       (format "cp ~a webapp/assets/runtime/~a" (car p) (cdr p)))))
  (string-append (string-join lines "\n") "\n"))

(define (webapp-write-out path text)
  (call-with-output-file path #:exists 'replace
    (lambda (out) (display text out))))

(define (emit-webapp-assets-copy-script root)
  (webapp-write-out (build-path root "scripts/webapp-assets-copy.sh") (copy-script)))

(define (emit-app-js-runtime-files root)
  (define path (build-path root "webapp/app.js"))
  (define text (file->string path))
  (define begin-marker "// @generated:runtime-files-begin\n")
  (define end-marker "// @generated:runtime-files-end\n")
  (define bi (let ([m (regexp-match-positions (regexp-quote begin-marker) text)]) (and m (cdar m))))
  (define ei (let ([m (regexp-match-positions (regexp-quote end-marker) text)]) (and m (caar m))))
  (unless (and bi ei)
    (error 'emit-app-js-runtime-files "runtime-files markers not found in ~a" path))
  (webapp-write-out path
             (string-append (substring text 0 bi)
                            (runtime-files-js)
                            "\n"
                            (substring text ei))))

(define (generate-webapp-assets [root (current-directory)])
  (emit-webapp-assets-copy-script root)
  (emit-app-js-runtime-files root))
