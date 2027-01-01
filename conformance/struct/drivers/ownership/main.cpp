#include "grpc_dc_struct.hpp"
#include <cassert>
#include <new>

extern "C" int struct_outstanding(void);

struct ThrowingBuffer {
    ThrowingBuffer() = default;
    ThrowingBuffer(const uint8_t *, const uint8_t *) { throw std::bad_alloc(); }
    const uint8_t *data() const { return nullptr; }
    size_t size() const { return 0; }
};

int main() {
    const uint8_t descriptor[] = {0};
    try {
        grpcdc_struct_detail::Transcode(descriptor, true, "Test", ThrowingBuffer{});
        return 1;
    } catch (const std::bad_alloc&) {}
    assert(!struct_outstanding());
    try {
        grpcdc_struct_detail::Transcode(descriptor, false, "Test", ThrowingBuffer{});
        return 1;
    } catch (const std::runtime_error&) {}
    assert(!struct_outstanding());
}
