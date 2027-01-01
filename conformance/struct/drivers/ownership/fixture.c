/* Simulate a library with a different allocator. These buffers are never
   valid arguments to free(). Require each release through its own ABI. */
#include <assert.h>
#include <stddef.h>
#include <stdint.h>

static uint8_t wire[] = {'D', 'C', 'S', '1'};
static char failure[] = "deliberate decoding failure";
static int live;

int struct_outstanding(void) { return live; }

int32_t grpcdc_struct_encode(const uint8_t *desc, size_t dl, const uint8_t *name, size_t nl,
                             const uint8_t *data, size_t len, uint8_t **out, size_t *n, char **err) {
    (void)desc; (void)dl; (void)name; (void)nl; (void)data; (void)len;
    assert(live == 0);
    *out = wire;
    *n = sizeof(wire);
    if (err) *err = NULL;
    live = 1;
    return 0;
}

int32_t grpcdc_struct_decode(const uint8_t *desc, size_t dl, const uint8_t *name, size_t nl,
                             const uint8_t *data, size_t len, uint8_t **out, size_t *n, char **err) {
    (void)desc; (void)dl; (void)name; (void)nl; (void)data; (void)len;
    assert(live == 0);
    *out = NULL;
    *n = 0;
    if (err) {
        *err = failure;
        live = 2;
    }
    return -1;
}

void grpcdc_struct_free(uint8_t *ptr, size_t len) {
    assert(live == 1 && ptr == wire && len == sizeof(wire));
    live = 0;
}

void grpcdc_struct_error_free(char *ptr) {
    assert(live == 2 && ptr == failure);
    live = 0;
}
