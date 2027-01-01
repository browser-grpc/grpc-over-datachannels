/* Optional POSIX I/O for the Lua stdio example. Read at most one chunk
 * per wake so a stalled writer cannot block unrelated call timers. The
 * caller is the only reader of the unbuffered file descriptor. */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <limits.h>
#include <poll.h>
#include <stdint.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <lua.h>
#include <lauxlib.h>

static int now_ms(lua_State *L) {
    struct timespec t;
    if (clock_gettime(CLOCK_MONOTONIC, &t) != 0)
        return luaL_error(L, "clock_gettime: %s", strerror(errno));
    lua_pushinteger(L, (lua_Integer)t.tv_sec * 1000 + t.tv_nsec / 1000000);
    return 1;
}

static int read_chunk(lua_State *L) {
    luaL_Stream *s = luaL_checkudata(L, 1, LUA_FILEHANDLE);
    luaL_argcheck(L, s->f && s->closef, 1, "closed input");
    lua_Integer count = luaL_checkinteger(L, 2), ms = luaL_checkinteger(L, 3);
    luaL_argcheck(L, count > 0, 2, "expected a positive length");
    luaL_argcheck(L, ms >= -1, 3, "invalid timeout");
    struct pollfd file = {fileno(s->f), POLLIN, 0};
    if (file.fd < 0) return luaL_error(L, "input has no descriptor");
    int rc = poll(&file, 1, ms > INT_MAX ? INT_MAX : (int)ms);
    if (rc == 0 || (rc < 0 && errno == EINTR)) return 0;
    if (rc < 0) return luaL_error(L, "poll: %s", strerror(errno));
    char buf[16384];
    size_t n = (uint64_t)count > sizeof(buf) ? sizeof(buf) : (size_t)count;
    ssize_t got = read(file.fd, buf, n);
    if (got < 0) {
        if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) return 0;
        return luaL_error(L, "read: %s", strerror(errno));
    }
    lua_pushlstring(L, buf, (size_t)got);
    return 1;
}

int luaopen_dc_stdio(lua_State *L) {
    const luaL_Reg io[] = {{"nowMs", now_ms}, {"readChunk", read_chunk}, {NULL, NULL}};
    luaL_newlib(L, io);
    return 1;
}
