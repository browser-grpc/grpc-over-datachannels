#include "dc_connect.h"
#include <assert.h>
#include <string.h>

int main(void) {
    const uint8_t schema[] = "{\"version\":1,\"transport\":\"connect\",\"methods\":["
        "{\"path\":\"/example.Echo/Call\",\"kind\":\"unary\"}]}";
    const uint8_t msg[] = {2,0,0,0,1,0,0,0,2,0,42};
    const uint8_t mux[] = {0,0,0,1,0,0,0,0,2,0,42};
    uint8_t wire[64], decoded[64];
    dc_connect_adapter_t *client = dc_connect_adapter_new(schema, sizeof(schema)-1, 1);
    dc_connect_adapter_t *server = dc_connect_adapter_new(schema, sizeof(schema)-1, 0);
    assert(client && server);
    assert(!dc_connect_adapter_new(schema, 4, 0));
    assert(dc_connect_adapter_frame(client, 1, msg, 6, wire, sizeof(wire)) == -3);
    assert(dc_connect_adapter_frame(client, 1, msg, sizeof(msg), wire, 1) == -2);
    assert(dc_connect_adapter_frame(client, 1, msg, sizeof(msg), wire, sizeof(wire)) == sizeof(mux));
    assert(memcmp(wire, mux, sizeof(mux)) == 0);
    assert(dc_connect_adapter_frame(server, 0, wire, sizeof(mux), decoded, sizeof(decoded)) == sizeof(msg));
    assert(memcmp(decoded, msg, sizeof(msg)) == 0);
    dc_connect_adapter_free(client);
    dc_connect_adapter_free(server);
    return 0;
}
