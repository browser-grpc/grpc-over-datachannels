// SPDX-License-Identifier: Apache-2.0
// WASI command for the same fixture as the native Lua interpreter. The
// harness mounts just the generated package and the two file inputs.
#include "vm.h"
#include <stdio.h>

int main(int argc, char **argv) {
    lua_State *L = grpcdc_open_lua();
    if (!L) return 1;
    lua_createtable(L, argc, 0);
    for (int i = 0; i < argc; ++i) {
        lua_pushstring(L, argv[i]);
        lua_rawseti(L, -2, i);
    }
    lua_setglobal(L, "arg");
    int result = luaL_dofile(L, "main.lua");
    if (result) fprintf(stderr, "%s\n", lua_tostring(L, -1));
    lua_close(L);
    return result != LUA_OK;
}
