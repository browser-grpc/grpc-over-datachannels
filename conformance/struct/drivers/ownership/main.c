#include "msgs_struct.h"
#include <assert.h>

int struct_outstanding(void);

int main(void) {
    Inner msg = {0};
    MsgsPbBytes b = Inner_struct_marshal(&msg);
    assert(!struct_outstanding());
    assert(b.len == 4 && memcmp(b.data, "DCS1", 4) == 0);
    assert(!Inner_struct_unmarshal(&msg, b.data, b.len));
    assert(!struct_outstanding());
    free(b.data);
    return 0;
}
