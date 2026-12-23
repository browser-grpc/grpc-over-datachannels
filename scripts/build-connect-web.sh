#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
out=browser-test/connect_http_gen
mkdir -p "$out" webapp/assets
browser-test/node_modules/.bin/esbuild browser-test/connect-web-entry.mjs \
  --bundle --platform=browser --format=esm --minify --legal-comments=inline --outfile="$out/connect-web.js"
cp "$out/connect-web.js" webapp/assets/connect-web.js
"${PROTOC:-protoc}" -Iproto --include_imports --descriptor_set_out="$out/echo.bin" proto/echo.proto
browser-test/node_modules/.bin/esbuild browser-test/discovery-http.mjs \
  --bundle --platform=browser --format=esm --minify --legal-comments=inline \
  --loader:.bin=binary --outfile=webapp/assets/discovery-http.js
browser-test/node_modules/.bin/esbuild browser-test/download-hash.mjs \
  --bundle --platform=browser --format=esm --minify --legal-comments=inline \
  --outfile=webapp/assets/sha256.js
