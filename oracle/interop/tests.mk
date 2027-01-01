# From a generated checkout use make -f oracle/interop/tests.mk test-interop-wire.
.PHONY: dart-interop-oracle go-interop-oracle java-interop-oracle test-interop-wire

test-interop-wire: dart-interop-oracle go-interop-oracle java-interop-oracle
	cd python && GRPC_DC_REQUIRE_ORACLE=1 python3 -m unittest discover -s tests -p test_interop_oracle.py -v

dart-interop-oracle:
	cd oracle/dart-interop && dart pub get --enforce-lockfile && \
	  dart compile exe bin/interop_server.dart -o interop-server && \
	  dart compile exe bin/interop_client.dart -o interop-client

go-interop-oracle:
	cd oracle/go-interop && GOWORK=off go build -mod=readonly -o interop-server ./oracle-server

java-interop-oracle:
	mvn -q -f oracle/java/pom.xml package
