-- dc-connect mux parity for the Lua bridge shim: the
-- same conversation as the Rust/Go/Python/Ruby/JS mux
-- tests. Env-gated on GRPC_DC_CONNECT_LIB (used only as
-- a presence signal; the loader finds the library).
-- Prints TestConnectMux OK; without it, SKIPs.

return function()
local lib = os.getenv("GRPC_DC_CONNECT_LIB")
if lib == nil or lib == "" then
    print("TestConnectMux SKIP (GRPC_DC_CONNECT_LIB not set)")
    return
end

package.path = "lua/?.lua;lua/?/init.lua;" .. package.path
local ConnectMux = require("grpcdc.connectmux")

local function check(ok, what)
    if not ok then error("check failed: " .. what) end
end

local client = ConnectMux.new(true)
local server = ConnectMux.new(false)

local stream, frame = client:open_stream("/eliza.v1.ElizaService/Chat", "streaming")
check(stream == 1, "stream id")
local kind, evstream, payload = server:on_message(frame)
check(kind == "headers" and evstream == 1, "headers event")
check(payload:find("ElizaService/Chat", 1, true) ~= nil, "headers path")

kind, _, payload = server:on_message(client:data(stream, "hello"))
check(kind == "data" and payload == "hello", "data event")

kind = server:on_message(client:half_close(stream))
check(kind == "end", "half-close kind")

kind, _, payload = client:on_message(server:data(stream, "reply"))
check(payload == "reply", "reply payload")

kind = client:on_message(server:end_stream(stream, "{}"))
check(kind == "end", "end kind")

check(ConnectMux.code_string(3) == "invalid_argument", "code_string")
check(ConnectMux.code_from_string("unavailable") == 14, "code_from_string")
check(ConnectMux.code_http_status(5) == 404, "code_http_status")

client:close()
server:close()
print("TestConnectMux OK")
end
