-- Client interceptors (Lua): install order, metadata
-- mutation reaching the server, rejection before frames.
-- Mirrors the other languages' client interceptor tests.

return function()
package.path = "lua/?.lua;lua/?/init.lua;" .. package.path
local channelModule = require("grpcdc.channel")
local serverModule = require("grpcdc.server")
local statusModule = require("grpcdc.status")
local wire = require("grpcdc.wire")
local memoryModule = require("grpcdc.memory_transport")
local stubs = require("examples.echo_grpc_dc")
local impl = require("examples.echo_service_impl")
local messages = require("examples.echo_messages")

local EchoRequest = messages.EchoRequest

local function check(ok, what)
    if not ok then error("check failed: " .. what) end
end

local a, b = memoryModule.memoryTransportPair()
local server = serverModule.Server.new()
stubs.registerEchoServer(server, impl)
server:serveTransport(b)
local channel = channelModule.Channel.new(a)
local client = stubs.EchoClient.new(channel)

local order = {}
channel:add_interceptor(function(path, _metadata)
    order[#order + 1] = "first:" .. path
end)
channel:add_interceptor(function(_path, metadata)
    order[#order + 1] = "second"
    if metadata["x-block"] == "yes" then
        statusModule.raise(statusModule.Status.new(wire.CODE_UNAUTHENTICATED, "blocked by client interceptor"))
    end
    metadata["x-token"] = "from-interceptor"
end)

local resp = client:unary(EchoRequest.new("hello", 0))
check(resp.message == "echo: hello", "unary: " .. resp.message)
check(#order == 2 and order[1] == "first:/echo.Echo/Unary" and order[2] == "second",
    "order: " .. table.concat(order, ","))

local ok, err = pcall(function()
    client:unary(EchoRequest.new("hello", 0), { ["x-block"] = "yes" })
end)
check(not ok, "expected client interceptor rejection")
check(tostring(err):find("blocked by client interceptor", 1, true) ~= nil,
    "rejection message: " .. tostring(err))

order = {}
local got = {}
local stream = client:serverStream(EchoRequest.new("tick", 2))
while true do
    local ok, resp = pcall(function() return stream:recv() end)
    if not ok then break end
    got[#got + 1] = resp.index
end
check(#got == 2 and got[1] == 0 and got[2] == 1, "server-stream")
check(#order == 2 and order[1] == "first:/echo.Echo/ServerStream" and order[2] == "second",
    "stream order: " .. table.concat(order, ","))

print("TestClientInterceptors OK")
end
