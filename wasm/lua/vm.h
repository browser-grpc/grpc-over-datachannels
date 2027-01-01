// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <lua.h>
#include <lauxlib.h>
#include <lualib.h>

#ifdef GRPCDC_RUST_CORE
int luaopen_dc_session(lua_State *L);
#endif

// The same small, filesystem-free VM for linked and standalone workers.
static lua_State *grpcdc_open_lua(void) {
    lua_State *L = luaL_newstate();
    if (L == NULL) return NULL;
    luaL_requiref(L, "_G", luaopen_base, 1);
    lua_pop(L, 1);
    luaL_requiref(L, "package", luaopen_package, 1);
    lua_pop(L, 1);
    luaL_requiref(L, "string", luaopen_string, 1);
    lua_pop(L, 1);
    luaL_requiref(L, "table", luaopen_table, 1);
    lua_pop(L, 1);
    luaL_requiref(L, "math", luaopen_math, 1);
    lua_pop(L, 1);
    luaL_requiref(L, "coroutine", luaopen_coroutine, 1);
    lua_pop(L, 1);
    luaL_requiref(L, "utf8", luaopen_utf8, 1);
    lua_pop(L, 1);
#ifdef GRPCDC_RUST_CORE
    luaL_requiref(L, "dc_session", luaopen_dc_session, 0);
    lua_pop(L, 1);
#endif
    return L;
}
