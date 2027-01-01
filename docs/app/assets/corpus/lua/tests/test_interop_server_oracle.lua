local util = require("test_util")

--- Interop oracle, Direction B: the OFFICIAL interop clients
--- (grpc-java TestServiceClient, grpc-go interop-client, grpc-dart
--- interop-client) run the
--- canonical cases against the generated Lua TestService server
--- (examples/interop_server_stdio.lua), reached over HTTP/2
--- through oracle/bridge.mjs http2-to-dc. Skips when an oracle
--- binary or Node is unavailable. Mirrors
--- java/tests/TestInteropServerOracle.java. Process plumbing
--- uses output files (see test_util): Lua stdlib cannot read a
--- child exit code, so the Java and Dart clients are graded on
--- their "Test completed." marker and the Go client on the
--- shell success marker and absence of its FATAL failure line.
local CASES = {
  "empty_unary",
  "large_unary",
  "client_streaming",
  "server_streaming",
  "ping_pong",
  "empty_stream",
  "custom_metadata",
  "status_code_and_message",
  "special_status_message",
  "unimplemented_method",
  "unimplemented_service",
  "cancel_after_begin",
  "cancel_after_first_response",
  "timeout_on_sleeping_server",
}

local JAVA_ONLY = {
  "cacheable_unary",
  "client_compressed_unary",
  "client_compressed_streaming",
  "server_compressed_unary",
  "server_compressed_streaming",
}

-- The oracle target builds the timed session used for concurrent streams.
local GO_ONLY = { "orca_per_rpc", "orca_oob" }

local function runClient(dir, tag, cmd, marker)
  if marker == nil then
    cmd = "( " .. cmd .. " && echo GRPC_DC_ORACLE_EXIT_OK )"
  end
  local pid = util.spawnToFiles(cmd, dir .. "/" .. tag .. ".out", dir .. "/" .. tag .. ".err")
  util.check(pid ~= nil, "client spawn: " .. tag)
  local exited = util.waitPid(pid, 120)
  util.check(exited, "client did not exit: " .. tag)
  local output = util.readFile(dir .. "/" .. tag .. ".out")
    .. util.readFile(dir .. "/" .. tag .. ".err")
  if marker ~= nil then
    util.check(output:find(marker, 1, true) ~= nil,
      "client output for " .. tag .. ":\n" .. output)
  else
    util.check(output:find("GRPC_DC_ORACLE_EXIT_OK", 1, true) and output:find("FATAL", 1, true) == nil,
      "client output for " .. tag .. ":\n" .. output)
  end
end

local function testInteropServerOracle()
  local rootPath = util.root()
  local dir = util.tmpdir()
  local cp = util.javaClasspath(rootPath)
  if cp == nil then
    print("TestInteropServerOracle SKIP (java oracle not built)")
    return
  end
  local luaBin = os.getenv("LUA") or "lua"
  local serverBin = string.format("%s %s/lua/examples/interop_server_stdio.lua", luaBin, rootPath)
  local port = util.freePort()
  local bridgeCmd = string.format(
    "node %s/oracle/bridge.mjs http2-to-dc --port %d --target-cmd '%s'",
    rootPath, port, serverBin)
  local bridge = util.spawnToFiles(bridgeCmd, dir .. "/bridge.out", dir .. "/bridge.err")
  if bridge == nil or not util.waitReady(dir .. "/bridge.err", "listening", 60) then
    util.kill(bridge)
    print("TestInteropServerOracle SKIP (bridge did not start)")
    return
  end
  local ok, err = pcall(function()
    for _, cases in ipairs({ CASES, JAVA_ONLY }) do
      for _, testCase in ipairs(cases) do
        local cmd = string.format(
          "java -cp %s io.grpc.testing.integration.TestServiceClient --server_host=127.0.0.1 --server_port=%d --test_case=%s --use_tls=false",
          cp, port, testCase)
        runClient(dir, "java_" .. testCase, cmd, "Test completed.")
        print("interop B case ok: " .. testCase .. " (java client)")
      end
    end
    local goClient = rootPath .. "/oracle/go-interop/interop-client"
    if os.execute("test -f " .. goClient) ~= true then
      print("TestInteropServerOracle GO SKIP (go client not built)")
    else
      for _, cases in ipairs({ CASES, GO_ONLY }) do
        for _, testCase in ipairs(cases) do
          local cmd = string.format(
            "%s -server_host 127.0.0.1 -server_port %d -test_case %s",
            goClient, port, testCase)
          if testCase:sub(1, 4) == "orca" then
            cmd = cmd .. " -service_config_json '{ \"loadBalancingConfig\": [{ \"test_backend_metrics_load_balancer\": {} }]}'"
          end
          runClient(dir, "go_" .. testCase, cmd, nil)
          print("interop B case ok: " .. testCase .. " (go client)")
        end
      end
    end
    local dartClient = rootPath .. "/oracle/dart-interop/interop-client"
    if os.execute("test -f " .. dartClient) ~= true then
      print("TestInteropServerOracle DART SKIP (dart client not built)")
    else
      for _, testCase in ipairs(CASES) do
        local cmd = string.format(
          "%s -server_host 127.0.0.1 -server_port %d -test_case %s",
          dartClient, port, testCase)
        runClient(dir, "dart_" .. testCase, cmd, "Test completed.")
        print("interop B case ok: " .. testCase .. " (dart client)")
      end
    end
  end)
  util.kill(bridge)
  if not ok then error(err, 0) end
  print("TestInteropServerOracle OK")
end

return testInteropServerOracle
