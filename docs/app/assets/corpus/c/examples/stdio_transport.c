#include "stdio_transport.h"

void stdio_transport_init(stdio_transport *t, int in_fd, int out_fd) {
    grpcdc_posix_stream_init(t, in_fd, out_fd);
    t->recover_data = true;
}

grpcdc_transport stdio_transport_iface(stdio_transport *t) {
    return t->io;
}
