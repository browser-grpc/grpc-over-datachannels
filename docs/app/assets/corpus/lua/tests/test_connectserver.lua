-- Reversed differential (Lua): a mux client talks to a
-- GENERATED grpc-dc Echo server served by
-- ConnectMux.serve. The same Server also serves gRPC-DC
-- on a second transport (dual registration). Client
-- frames come from the Rust-core ConnectMux shim.
-- Env-gated on GRPC_DC_CONNECT_LIB; skipped otherwise.
-- Prints TestConnectServer OK.

return function()
local lib = os.getenv("GRPC_DC_CONNECT_LIB")
if lib == nil or lib == "" then
    print("TestConnectServer SKIP (GRPC_DC_CONNECT_LIB not set)")
    return
end

package.path = "lua/?.lua;lua/?/init.lua;" .. package.path
local ConnectMux = require("grpcdc.connectmux")
local Codec = require("grpcdc.codec")
local channelModule = require("grpcdc.channel")
local serverModule = require("grpcdc.server")
local memoryModule = require("grpcdc.memory_transport")
local stubs = require("examples.echo_grpc_dc")
local impl = require("examples.echo_service_impl")
local messages = require("examples.echo_messages")
local util = require("test_util")

local EchoRequest = messages.EchoRequest
local EchoResponse = messages.EchoResponse

local function check(ok, what)
    if not ok then error("check failed: " .. what) end
end

local server = serverModule.Server.new()
stubs.registerEchoServer(server, impl)

-- Dual registration: gRPC-DC endpoint on its own pair.
local ga, gb = memoryModule.memoryTransportPair()
server:serveTransport(gb)
local grpcClient = stubs.EchoClient.new(channelModule.Channel.new(ga))
local grpcResp = grpcClient:unary(EchoRequest.new("hello", 0))
check(grpcResp.message == "echo: hello", "grpc side unary: " .. grpcResp.message)

local a, b = memoryModule.memoryTransportPair()
local muxServer = ConnectMux.serve(server, b)
local client = ConnectMux.new(true)

local function collect(path, requests)
    local stream, frame = client:open_stream(path, "streaming")
    a:send(frame)
    for _, r in ipairs(requests) do
        a:send(client:data(stream, r:marshalDc()))
    end
    a:send(client:half_close(stream))
    local out = {}
    for _ = 1, 10000 do
        muxServer.pump()
        local raw = a:recvMessage()
        if raw ~= nil then
            local kind, evstream, payload = client:on_message(raw)
            if evstream == stream then
                if kind == "data" then
                    local resp = EchoResponse.new("", 0)
                    resp:unmarshalDc(payload)
                    out[#out + 1] = resp
                elseif kind == "end" then
                    return out, payload
                elseif kind == "reset" then
                    error("stream reset: " .. payload)
                end
            end
        end
    end
    error("timed out collecting " .. path)
end

local function req(message, count)
    return EchoRequest.new(message, count or 0)
end

local out, endJson = collect("/echo.Echo/Unary", { req("hello") })
check(#out == 1 and out[1].message == "echo: hello", "connect unary")
check(endJson == "{}", "connect unary end: " .. endJson)

out, endJson = collect("/echo.Echo/Unary", { req("fail") })
check(#out == 0, "connect error no data")
local doc = Codec.jsonDecode(endJson)
check(doc.error.code == "invalid_argument", "connect error code: " .. endJson)
check(doc.error.message == "asked to fail", "connect error message: " .. endJson)

out, endJson = collect("/echo.Echo/ServerStream", { req("tick", 3) })
check(#out == 3 and out[1].index == 0 and out[3].index == 2, "connect server-stream")

out, endJson = collect("/echo.Echo/ClientStream", { req("a"), req("b"), req("c") })
check(#out == 1 and out[1].message == "a+b+c" and out[1].index == 3, "connect client-stream")

out, endJson = collect("/echo.Echo/Bidi", { req("x"), req("y") })
check(#out == 2 and out[1].message == "x" and out[2].message == "y", "connect bidi")

out, endJson = collect("/echo.Echo/Nope", {})
check(Codec.jsonDecode(endJson).error.code == "unimplemented", "unknown method: " .. endJson)

client:close()
print("TestConnectServer OK")
end
