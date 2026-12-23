FROM node:24-trixie-slim
WORKDIR /work
COPY browser-test/package*.json ./browser-test/
RUN npm ci --prefix browser-test --ignore-scripts --no-audit --no-fund
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN apt-get update && apt-get install -y --no-install-recommends coturn openssl iproute2 iptables \
  && cd browser-test && npx playwright install --with-deps --only-shell chromium \
  && rm -rf /var/lib/apt/lists/*
COPY js/src ./js/src
COPY js/package.json js/wire_gen.js ./js/
COPY js/examples/echo_pb.js js/examples/echo_grpc_dc.js ./js/examples/
COPY browser-test/network-bench.mjs ./browser-test/
COPY scripts/cgnat-network.sh scripts/benchmark-network.sh ./scripts/
ENTRYPOINT ["timeout","240","bash","scripts/benchmark-network.sh"]
