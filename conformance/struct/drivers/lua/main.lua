-- Struct corpus driver (lua): generated struct codec vs Go golden.
local messages = require("msgs_messages")
local Outer, Inner, Hue = messages.Outer, messages.Inner, messages.Hue
local messages2 = require("msgs2_messages")
local P2 = messages2.P2

if package.loaded.dc_session or os.getenv("GRPC_DC_CORPUS_LINKED") == "1" then
  require("grpcdc.codec").useRustControl()
end

local empty = Inner.new()
empty:unmarshalStruct(empty:marshalStruct())
assert(empty:marshalDc() == "")
local valid, err = pcall(empty.unmarshalStruct, empty, "DCS1")
assert(not valid and err.code == 3 and #err.message > 0, tostring(err))

local goldenHex = arg[1]
local golden = (goldenHex:gsub("%s", "")):gsub("..", function(cc)
  return string.char(tonumber(cc, 16))
end)
local function hexOf(b)
  return (b:gsub(".", function(c) return string.format("%02x", c:byte()) end))
end

local function inner(v, n)
  return Inner.new(v, n or 0)
end

local m = Outer.new(
  inner("x", -3),
  Hue.RED,
  { 1, -2, 300 },
  { b = inner("second"), a = inner("first", 9) },
  "picked",
  nil,
  string.char(1, 2, 3),
  { "n1", "n2" },
  { inner("i1"), inner("i2"), inner("i3") },
  { [7] = "seven", [2] = "two" },
  3.5,
  0.25,
  true,
  123456789,
  -77
)

local got = m:marshalStruct()
if hexOf(got) ~= goldenHex then
  print("MARSHAL_MISMATCH\n got " .. hexOf(got) .. "\nwant " .. goldenHex)
  error("DCS1 mismatch")
end
local back = Outer.new()
back:unmarshalStruct(golden)
if hexOf(back:marshalStruct()) ~= goldenHex then
  print("ROUNDTRIP_MISMATCH")
  error("DCS1 mismatch")
end

-- Proto2 shape (msgs2.proto): explicit defaults, unpacked
-- repeated, extension field merged as extNote. Decode into a
-- zero-value message: applying proto2 defaults at decode would
-- manufacture presence (enabled=true) the struct bytes do not
-- carry.
local golden2Hex = arg[2]
local golden2 = (golden2Hex:gsub("%s", "")):gsub("..", function(cc)
  return string.char(tonumber(cc, 16))
end)
local p2 = P2.new("req", 42, "hi", false, 2.5, { 5, -6 }, "note!")
local got2 = p2:marshalStruct()
if hexOf(got2) ~= golden2Hex then
  print("P2_MARSHAL_MISMATCH\n got " .. hexOf(got2) .. "\nwant " .. golden2Hex)
  error("DCS1 mismatch")
end
local back2 = P2.new("", 0, "", false, 0.0, {}, "")
back2:unmarshalStruct(golden2)
if hexOf(back2:marshalStruct()) ~= golden2Hex then
  print("P2_ROUNDTRIP_MISMATCH")
  error("DCS1 mismatch")
end

local function checkProtobuf(model, path)
  local i = 0
  -- The worker has no io or os library. Load the same text as a module there.
  local lines = io and io.lines(path) or require("vectors")[path]:gmatch("[^\n]+")
  for line in lines do
    i = i + 1
    local src, want = line:match("^(%x+) (%S+)$")
    local raw = src:gsub("..", function(c) return string.char(tonumber(c, 16)) end)
    local message = model.new()
    local ok = pcall(message.unmarshalDc, message, raw)
    local got = ok and hexOf(message:marshalDc()) or "-"
    assert(got == want, path .. " vector " .. i)
  end
end
checkProtobuf(Inner, arg[3])
checkProtobuf(messages.WireSample, arg[4])

print("DECODE_OK")
