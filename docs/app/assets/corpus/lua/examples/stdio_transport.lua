local statusModule = require("grpcdc.status")
local Codec = require("grpcdc.codec")
if os and os.getenv and os.getenv("GRPC_DC_RUST_CORE") == "1" then Codec.useRustControl() end
local maxPacket = Codec.HEADER_LEN + Codec.MAX_DATA_PAYLOAD

--- Frames DataChannel messages over a byte stream with a 4-byte
--- big-endian length prefix (the prefix exists only to frame messages
--- on a byte stream; each framed unit is exactly one DataChannel
--- message). Used by the cross-language interop harnesses over
--- stdin/stdout or FIFO/file handles.
---
--- Lua caveat: stdlib file reads are blocking, so recvMessage blocks
--- until a full framed message arrives (or EOF). That is exactly
--- what a dedicated harness process wants; in-process loopback uses
--- the memory transport instead.
local StdioTransport = {}
StdioTransport.__index = StdioTransport

--- input/output are Lua file handles (io.stdin/io.stdout or opened
--- FIFO files). onEof (optional) runs once when input reaches EOF.
function StdioTransport.new(input, output, onEof)
  input:setvbuf("no")
  output:setvbuf("no")
  return setmetatable({
    input = input,
    output = output,
    onEof = onEof,
    closedFlag = false,
    eof = false,
    endpoint = nil,
  }, StdioTransport)
end

local function readExact(file, n)
  local parts = {}
  local got = 0
  while got < n do
    local chunk = file:read(n - got)
    if chunk == nil or chunk == "" then
      return nil
    end
    parts[#parts + 1] = chunk
    got = got + #chunk
  end
  return table.concat(parts)
end

function StdioTransport:enablePolling()
  self.io = require("dc_stdio")
  self.parts, self.want = {}, 4
  self.fragments, self.fragmentSize = {}, 0
end

function StdioTransport:nowMs()
  return self.io.nowMs()
end

function StdioTransport:endOfInput()
  self.eof = true
  if self.onEof then self.onEof() end
  return nil, true
end

-- Raw IPC readers reject the prefix immediately. Only a connected RPC
-- endpoint can send a reset and consume its local copy to wake the call.
local function recoverable(self, size)
  return self.endpoint and size <= Codec.MAX_IPC_DISCARD
end

local function finishDiscard(self, reset)
  self:send(reset)
  return reset, false
end

-- A partial prefix or body remains pending until the next wake. Never
-- wait for the rest of a frame after the caller's timer has expired.
function StdioTransport:pollMessage(timeoutMs)
  if self.eof then return nil, true end
  local chunk = self.io.readChunk(self.input, self.want, timeoutMs)
  if chunk == nil then return nil, false end
  if chunk == "" then return self:endOfInput() end
  if self.discardReset then
    self.want = self.want - #chunk
    if self.want > 0 then return nil, false end
    local reset = self.discardReset
    self.discardReset, self.want = nil, 4
    return finishDiscard(self, reset)
  end
  self.fragments[#self.fragments + 1] = chunk
  self.fragmentSize = self.fragmentSize + #chunk
  self.want = self.want - #chunk
  -- Cap table overhead even when the writer sends one byte at a time.
  if self.fragmentSize >= 16384 or self.want == 0 then
    self.parts[#self.parts + 1] = table.concat(self.fragments)
    self.fragments, self.fragmentSize = {}, 0
  end
  if self.want > 0 then return nil, false end
  local bytes = table.concat(self.parts)
  self.parts = {}
  if self.discardSize then
    self.discardReset = Codec.overLimitReset(bytes, self.discardSize)
    if not self.discardReset then return self:endOfInput() end
    self.want, self.discardSize = self.discardSize - Codec.HEADER_LEN, nil
    return nil, false
  end
  if not self.body then
    self.want = string.unpack(">I4", bytes)
    if self.want > maxPacket then
      if not recoverable(self, self.want) then return self:endOfInput() end
      self.discardSize, self.want = self.want, Codec.HEADER_LEN
      return nil, false
    end
    if self.want > 0 then
      self.body = true
      return nil, false
    end
    bytes = ""
  end
  self.body, self.want = false, 4
  return bytes, false
end

function StdioTransport:recvMessage()
  if self.eof then return nil end
  local header = readExact(self.input, 4)
  if header == nil then
    return self:endOfInput()
  end
  local len = string.unpack(">I4", header)
  if len > maxPacket then
    if not recoverable(self, len) then return self:endOfInput() end
    local prefix = readExact(self.input, Codec.HEADER_LEN)
    local reset = prefix and Codec.overLimitReset(prefix, len)
    if not reset then return self:endOfInput() end
    local left = len - Codec.HEADER_LEN
    while left > 0 do
      local buf = self.input:read(math.min(left, 8192))
      if not buf or #buf == 0 then return self:endOfInput() end
      left = left - #buf
    end
    return finishDiscard(self, reset)
  end
  if len == 0 then return "" end
  local body = readExact(self.input, len)
  if body == nil then
    return self:endOfInput()
  end
  return body
end

function StdioTransport:send(data)
  if self.closedFlag then
    error(statusModule.EndOfStream, 0)
  end
  self.output:write(string.pack(">I4", #data))
  self.output:write(data)
  self.output:flush()
end

function StdioTransport:close()
  self.closedFlag = true
end

return {
  StdioTransport = StdioTransport,
}
