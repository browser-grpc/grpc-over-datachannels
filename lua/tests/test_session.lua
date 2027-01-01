-- Exercise the real generated handlers and Rust scheduler under a controlled
-- clock. The Go oracle can complete before a second OOB tick is due.
local root = arg[0]:match("^(.*)/lua/tests/[^/]+$") or "."
package.path = root .. "/lua/?.lua;" .. package.path

local session = require("grpcdc.session")
local wire = require("grpcdc.wire")
local codec = require("grpcdc.codec")
local messages = require("examples.messages_messages")
local report = require("examples.orca_load_report_messages").OrcaLoadReport
local impl = require("examples.interop_service_impl")
local server = require("grpcdc.server").Server.new()
require("examples.test_grpc_dc").registerTestServiceServer(server, impl)
require("examples.orca_grpc_dc").registerOpenRcaServiceServer(server, impl)

local function data(id, payload)
  return codec.encodeFrame(wire.FRAME_DATA, id, payload)
end
local function update(utilization)
  local req = messages.StreamingOutputCallRequest.new()
  req.responseParameters = {messages.ResponseParameters.new(1)}
  req.orcaOobReport = messages.TestOrcaReport.new(utilization)
  return data(3, req:marshalDc())
end
local function cancel(id)
  return codec.encodeFrame(wire.FRAME_RST, id, '{"code":1,"message":"done"}')
end
local duplex = "/grpc.testing.TestService/FullDuplexCall"
local traceId = "0123456789abcdef0123456789abcdef"
local parentId = "0123456789abcdef"
local frames = {
  {0, codec.headersFrame(1, "/xds.service.orca.v3.OpenRcaService/StreamCoreMetrics")},
  {0, data(1, "")},
  {0, codec.encodeFrame(wire.FRAME_HALF_CLOSE, 1, "")},
  {10, codec.headersFrame(3, duplex)},
  {10, update(0.25)},
  {20, codec.headersFrame(5, duplex, {
    ["grpc-timeout"]="49001u",
    traceparent="01-" .. traceId .. "-" .. parentId .. "-03-new",
  })},
  {275, update(0.5)},
  {415, cancel(1)},
  {425, cancel(3)},
  {1000, codec.headersFrame(7, duplex)},
}
local now, pos, ticks = 0, 1, 0
local reports, responses = {}, {}
local expired, closed = false, false
local transport = {}
function transport:nowMs() return now end
function transport:pollMessage(ms)
  ticks = ticks + 1
  assert(ticks < 50, "scheduler spun without work")
  local event = frames[pos]
  if not event then return nil, true end
  if ms >= 0 and now + ms < event[1] then
    now = now + ms
    return nil, false
  end
  now, pos = event[1], pos + 1
  return event[2], false
end
function transport:send(bytes)
  local f = codec.decodeFrame(bytes)
  if f.type == wire.FRAME_DATA and f.streamId == 1 then
    local r = report.new()
    r:unmarshalDc(f.payload)
    reports[#reports + 1] = {now, r.cpuUtilization}
  elseif f.type == wire.FRAME_DATA and f.streamId == 3 then
    responses[#responses + 1] = now
  elseif f.type == wire.FRAME_TRAILERS and f.streamId == 5 then
    local status = codec.parseStatus(f.payload)
    assert(status.code == wire.CODE_DEADLINE_EXCEEDED and now >= 70 and now <= 71)
    expired = true
  else
    assert(f.type == wire.FRAME_HEADERS and (f.streamId == 1 or f.streamId == 3))
  end
end
function transport:close() closed = true end

local status = require("grpcdc.status")
local continued = 0
status.setTracer({onStart = function(_, method, trace, _, parent)
  if method == duplex and trace == traceId and parent == parentId then continued = continued + 1 end
end})
-- Prove that this endpoint actually uses the linked metadata rules.
local oldParse, oldParent = codec.parseTimeout, status.parseTraceparent
codec.parseTimeout = function() error("unexpected standalone timeout parser") end
status.parseTraceparent = function() error("unexpected standalone trace parser") end
session.serve(server, transport, 3)
codec.parseTimeout, status.parseTraceparent = oldParse, oldParent
status.setTracer(nil)
assert(continued == 1)
assert(expired and closed and next(server:endpoint().streams) == nil)
assert(#reports == 3 and #responses == 2)
for i, cpu in ipairs({0, 0.25, 0.5}) do
  assert(reports[i][1] == (i - 1) * 200 and reports[i][2] == cpu)
end
assert(responses[1] == 10 and responses[2] == 275)

-- A producer that never reads or sleeps must still observe a peer reset.
local produced = 0
local server2 = require("grpcdc.server").Server.new()
server2:registerService({methods={{path="/echo.Echo/Stream", handler=function(_, _, send)
  for _ = 1, 1000 do send("test") end
end}}})
local pipe = {nowMs = function() return 0 end, close = function() end}
function pipe:pollMessage(wait)
  if not self.open then
    self.open = true
    return codec.headersFrame(1, "/echo.Echo/Stream"), false
  end
  if not self.cancelled then
    assert(wait == 0)
    self.cancelled = true
    return cancel(1), false
  end
  return nil, true
end
function pipe:send(bytes)
  assert(not self.cancelled)
  if codec.decodeFrame(bytes).type == wire.FRAME_DATA then produced = produced + 1 end
end
session.serve(server2, pipe)
assert(produced == 4)

-- Partial frames, oversize prefixes and EOF cannot stall the timer pump.
local stdio = require("examples.stdio_transport").StdioTransport
local function read(bytes, expected)
  local file <close> = assert(io.tmpfile())
  file:write(bytes)
  file:seek("set")
  local count = 0
  local reader = stdio.new(file, io.stdout, function() count = count + 1 end)
  reader:enablePolling()
  for _ = 1, 16 do
    local packet, eof = reader:pollMessage(10)
    if packet then assert(packet == expected) expected = nil end
    if eof then
      assert(expected == nil and count == 1)
      return
    end
  end
  error("reader never finished")
end
local bytes = string.rep("\0a", 20000)
read(string.pack(">s4", bytes), bytes)
read(string.pack(">I4", 0xffffffff))
read("\0\0")
read(string.pack(">I4", 9) .. "\0")
-- An oversized DATA record must only reset its call. Keep the large body
-- sparse and exercise both blocking reads and incremental timer wakes.
local function checkDiscard(polling, mode)
  local src <close> = assert(io.tmpfile())
  local dst <close> = assert(io.tmpfile())
  local n = codec.MAX_DATA_PAYLOAD + 1
  local total = mode == "prefix" and codec.MAX_IPC_DISCARD + 1 or n + codec.HEADER_LEN
  local id = 0xfedcba99
  local header = string.pack(">I4BI4I4", total, mode == "control" and wire.FRAME_HEADERS or wire.FRAME_DATA,
                             id, mode == "mismatch" and n + 1 or n)
  src:write(header)
  if mode == "ok" then
    assert(src:seek("cur", n))
    src:write(string.pack(">s4", "next"))
  end
  src:seek("set")
  local reader = stdio.new(src, dst)
  if mode ~= "raw" then reader.endpoint = true end
  if polling then reader:enablePolling() end
  local function nextPacket()
    if not polling then return reader:recvMessage() end
    for _ = 1, 2048 do
      local frame, eof = reader:pollMessage(10)
      if eof or frame then return frame end
    end
    error("oversize drain stalled")
  end
  local reset = nextPacket()
  dst:seek("set")
  if mode == "ok" then
    local frame = codec.decodeFrame(assert(reset))
    assert(frame.type == wire.FRAME_RST and frame.streamId == id)
    assert(codec.parseStatus(frame.payload).code == wire.CODE_RESOURCE_EXHAUSTED)
    assert(dst:read("a") == string.pack(">s4", reset))
    assert(nextPacket() == "next")
  else
    assert(reset == nil and reader.eof and dst:read("a") == "")
    if mode == "raw" or mode == "prefix" then assert(src:seek() == 4) end
  end
end
for _, linked in ipairs({false, true}) do
  if linked then codec.useRustControl() end
  for _, polling in ipairs({false, true}) do
    for _, mode in ipairs({"ok", "raw", "prefix", "control", "mismatch", "truncated"}) do
      checkDiscard(polling, mode)
    end
  end
end
print("Lua session OK (overlapping OOB, duplex, deadline, reset, EOF and bounded discard)")
