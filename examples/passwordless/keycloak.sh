#!/usr/bin/env bash
# Disposable test realm. Trust just its temporary TLS certificate for the test.
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
name=grpc-dc-keycloak-$$
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
port=${KEYCLOAK_TEST_PORT:-18443}
export CLIENT_SECRET=$(openssl rand -hex 32)
export OIDC_ISSUER=https://localhost:$port/realms/grpc-dc
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost,IP:127.0.0.1 -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
cat > "$work/grpc-dc-realm.json" <<JSON
{"realm":"grpc-dc","enabled":true,"clients":[{
 "clientId":"machine","secret":"$CLIENT_SECRET","enabled":true,
 "serviceAccountsEnabled":true,"standardFlowEnabled":false,
 "protocol":"openid-connect","protocolMappers":[
 {"name":"vault","protocol":"openid-connect","protocolMapper":"oidc-audience-mapper",
  "config":{"included.custom.audience":"example.Vault","access.token.claim":"true"}},
 {"name":"identity","protocol":"openid-connect","protocolMapper":"oidc-sub-mapper",
  "config":{"access.token.claim":"true"}}
 ]}]}
JSON
if [[ ${1:-} == --compose ]]; then
  export KEYCLOAK_CONFIG="$work" LOCAL_UID="$(id -u)" LOCAL_GID="$(id -g)"
  trap 'docker compose -p "$name" --profile keycloak down >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
  docker compose -p "$name" --profile keycloak up -d keycloak
  nameOfContainer=$(docker compose -p "$name" ps -q keycloak)
else
docker run --rm -d --name "$name" --user "$(id -u):$(id -g)" \
  -p "127.0.0.1:$port:8443" -v "$work:/opt/keycloak/data/import:ro" \
  quay.io/keycloak/keycloak:26.4.7 start-dev --import-realm \
  --hostname="https://localhost:$port" \
  --https-certificate-file=/opt/keycloak/data/import/cert.pem \
  --https-certificate-key-file=/opt/keycloak/data/import/key.pem >/dev/null
  nameOfContainer=$name
fi
for i in $(seq 1 120); do
  if curl -fs --cacert "$work/cert.pem" "$OIDC_ISSUER/.well-known/openid-configuration" >/dev/null; then
    NODE_EXTRA_CA_CERTS="$work/cert.pem" node keycloak.mjs
    NODE_EXTRA_CA_CERTS="$work/cert.pem" node machine.mjs
    exit
  fi
  if ! docker inspect "$nameOfContainer" >/dev/null 2>&1; then echo "Keycloak exited" >&2; exit 1; fi
  sleep 1
done
docker logs --tail=10 "$nameOfContainer"
exit 1
