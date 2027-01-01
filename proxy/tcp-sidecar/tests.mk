# Included by the source Makefile. Also usable from the root of a
# generated checkout with make -f proxy/tcp-sidecar/tests.mk.
CARGO ?= cargo
H2_IP_FEATURE = $(if $(filter 1,$(H2_DUAL_STACK)),--features ipv6)
.PHONY: test-virtual-network test-tcp-sidecar test-tcp-ipv6 test-http2-virtual test-iot test-webrtc-nostd grpc-dc-h2

grpc-dc-h2:
	cd proxy/tcp-sidecar && $(CARGO) build --locked --features http2-tls $(H2_IP_FEATURE) --bin grpc-dc-h2

include oracle/interop/tests.mk

# No Go reference server, external interface or network privileges required.
test-http2-virtual: grpc-dc-h2
	cd rust && $(CARGO) test --locked --features http2-tls --test http2_tls --test tracing_proxy
	cd proxy/tcp-sidecar && $(CARGO) test --locked --features http2-tls $(H2_IP_FEATURE) --lib --bin grpc-dc-h2 --test echo --test http2_pair

# The full setup uses only loopback and in-process links, no host TUN.
test-virtual-network: test-iot test-webrtc-nostd test-tcp-sidecar
	cd webrtc/rust && $(CARGO) test --locked --test peer_trace --test sctp \
		--test sctp_queued_blast --test sctp_sack_vectors --test sctp_vectors --test streamreset
	cd webrtc/rust && $(CARGO) run --locked --example sctp_loss
	cd rust && $(CARGO) test --locked --features webrtc,http2-tls --test eth_framing \
		--test link_stats --test http2_robustness --test http2_tls --test tracing --test tracing_proxy

# Build the independent server with its own module pins. A missing
# reference binary must never silently remove the grpc-go portion.
test-tcp-sidecar: grpc-dc-h2 go-interop-oracle test-tcp-ipv6
	cd proxy/tcp-sidecar && GRPC_DC_REQUIRE_ORACLE=1 $(CARGO) test --locked --features http2-tls $(H2_IP_FEATURE)

# Preserve IPv4-only coverage above. This additional leg uses both
# families over the same listener without changing host routes.
test-tcp-ipv6:
	cd proxy/tcp-sidecar && $(CARGO) test --locked --features ipv6 --lib --test echo

test-iot:
	cd webrtc/rust && $(CARGO) test --locked --test net_stack --test platform_harness
	cd webrtc/rust && $(CARGO) run --locked --example iot_cable
	cd rust && $(CARGO) run --locked --features webrtc --example eth_echo

# No operating system, including no 64-bit atomics on Cortex-M.
test-webrtc-nostd:
	cd webrtc/rust && $(CARGO) build --locked --no-default-features
	cd webrtc/rust && $(CARGO) build --locked --no-default-features --target wasm32-unknown-unknown
	cd webrtc/rust && $(CARGO) build --locked --no-default-features --target thumbv7em-none-eabihf
