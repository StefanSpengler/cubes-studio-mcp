--!nonstrict
-- Adapted from chrrxs/robloxstudio-mcp (MIT): EvalBridges, EvalRuntimeHandlers.
--
-- Runs Luau in the game's own script VM during a playtest.
--
-- A chunk compiled by the plugin runs in the plugin's VM, which keeps its own
-- require cache: `require(SomeModule)` there returns a fresh copy, not the table
-- the running game scripts hold. So this puts a real Script (server) or
-- LocalScript (client) in the running game, hands it each chunk as a
-- ModuleScript, and lets it do the require.
--
-- Created on first use and only in a running play DataModel, so it is gone when
-- the test ends and never touches the edit place. Scripts under an Actor have a
-- VM each, so a module only they require is still out of reach.

local HttpService = game:GetService("HttpService")
local LogService = game:GetService("LogService")
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local ServerScriptService = game:GetService("ServerScriptService")

local GameEval = {}

local BRIDGE_NAME = "__CubesMCP_GameEval"
local CHUNK_NAME = "__CubesMCP_Chunk"
-- How long the bridge gets to appear, and then to pick a chunk up.
local READY_WITHIN = 2

-- A BindableFunction mangles tables (mixed keys, metatables, functions), so the
-- answer is made JSON-safe and encoded on the game side and crosses as a string.
local BRIDGE_SOURCE = [==[
-- Made by the Cubes MCP plugin for this playtest only; never saved to the place.
local HttpService = game:GetService("HttpService")
if not game:GetService("RunService"):IsStudio() then return end

local MAX_DEPTH = 10
local MAX_NODES = 20000

local function clean(v, depth, open, count)
	local t = typeof(v)
	if t == "string" or t == "boolean" then return v end
	if t == "number" then
		if v ~= v or v == math.huge or v == -math.huge then return tostring(v) end
		return v
	end
	if t == "Instance" then return { __path = v:GetFullName(), __class = v.ClassName } end
	if t == "EnumItem" then return { __enum = tostring(v) } end
	if t ~= "table" then return { __t = t, value = tostring(v) } end
	if open[v] then return "<cycle>" end
	if depth >= MAX_DEPTH then return "<max-depth>" end
	open[v] = true
	local keys, array = 0, true
	-- next, not pairs: a metatable's __iter must not decide what is in the table.
	for k in next, v do
		keys += 1
		if type(k) ~= "number" or k < 1 or k % 1 ~= 0 then array = false end
	end
	array = array and keys == rawlen(v)
	local out = {}
	for k, item in next, v do
		count.n += 1
		if count.n > MAX_NODES then
			if not array then out.__truncated = true end
			break
		end
		out[if array then k else tostring(k)] = clean(item, depth + 1, open, count)
	end
	open[v] = nil
	return out
end

local bridge = Instance.new("BindableFunction")
bridge.Name = "Run"
bridge.Archivable = false
bridge.OnInvoke = function(chunk)
	-- The plugin gave up on this one and ran it itself.
	if chunk:GetAttribute("Cancelled") then return "cancelled", "" end
	chunk:SetAttribute("Started", true)
	local loaded, fn = pcall(require, chunk)
	if not loaded then return "load_error", tostring(fn) end
	local ok, ret = pcall(fn)
	if not ok then return "runtime_error", tostring(ret) end
	local encoded, json = pcall(function()
		return HttpService:JSONEncode({
			value = if ret == nil then { __void = true } else clean(ret, 0, {}, { n = 0 }),
		})
	end)
	if not encoded then return "encode_failed", tostring(json) end
	return "ok", json
end
bridge.Parent = script
]==]

local bridgeScript = nil

-- Returns the BindableFunction, or nil and why there is none.
local function ensureBridge()
	if not RunService:IsRunning() then
		return nil, "no playtest is running in this DataModel"
	end
	if not (bridgeScript and bridgeScript.Parent) then
		local isServer = RunService:IsServer()
		local home = ServerScriptService
		if not isServer then
			local me = Players.LocalPlayer
			home = me and me:WaitForChild("PlayerScripts", 5)
			if not home then return nil, "this client has no PlayerScripts" end
		end
		-- WaitForChild yields, so another chunk may have made it meanwhile.
		if not (bridgeScript and bridgeScript.Parent) then
			local made, err = pcall(function()
				local old = home:FindFirstChild(BRIDGE_NAME)
				if old then old:Destroy() end
				local s = Instance.new(if isServer then "Script" else "LocalScript")
				s.Name = BRIDGE_NAME
				s.Archivable = false
				s.Source = BRIDGE_SOURCE
				s.Parent = home
				bridgeScript = s
			end)
			if not made then return nil, "the bridge script could not be created: " .. tostring(err) end
		end
	end
	local bridge = bridgeScript:WaitForChild("Run", READY_WITHIN)
	if not bridge then return nil, "the bridge script did not start" end
	return bridge
end

-- "ServerScriptService.__CubesMCP_GameEval.__CubesMCP_Chunk:3: x" -> "luau:3: x"
local function tidy(message)
	return (string.gsub(message, "[%w_%.]*" .. CHUNK_NAME, "luau"))
end

-- require() reports every load failure with one generic line; the real one goes
-- to the log a frame later.
local function loadError(message, historyStart)
	task.wait(0.05)
	local history = LogService:GetLogHistory()
	for i = #history, historyStart + 1, -1 do
		local entry = history[i]
		if entry.messageType == Enum.MessageType.MessageError
			and string.find(entry.message, CHUNK_NAME .. ":%d+") then
			return entry.message
		end
	end
	return message
end

-- Returns ran, success, value|error. When ran is false the second value is the
-- reason, and the chunk is certain not to have run, so the caller may run it
-- another way.
function GameEval.run(src)
	-- Compiling runs nothing, and loadstring gives the exact error.
	local canCompile, fn, compileErr = pcall(loadstring, src)
	if canCompile and fn == nil then
		return true, false, { code = "compile_error", message = tostring(compileErr) }
	end

	local bridge, why = ensureBridge()
	if not bridge then return false, why end

	local chunk = Instance.new("ModuleScript")
	chunk.Name = CHUNK_NAME
	chunk.Archivable = false
	-- On one line with the source, so line numbers stay the caller's.
	local set, setErr = pcall(function()
		chunk.Source = "return function(...) " .. src .. "\nend"
		chunk.Parent = bridgeScript
	end)
	if not set then
		chunk:Destroy()
		return false, "the chunk could not be written to a ModuleScript: " .. tostring(setErr)
	end

	local historyStart = #LogService:GetLogHistory()
	local done, invoked, status, body = false, false, nil, nil
	task.spawn(function()
		invoked, status, body = pcall(function() return bridge:Invoke(chunk) end)
		done = true
	end)
	-- Invoke waits forever on a bridge that died, so give up unless the chunk was
	-- picked up. Once it was, it may have had effects: never run it again.
	local deadline = os.clock() + READY_WITHIN
	while not done do
		if not chunk:GetAttribute("Started") and os.clock() >= deadline then
			chunk:SetAttribute("Cancelled", true)
			chunk:Destroy()
			if bridgeScript then bridgeScript:Destroy() end
			bridgeScript = nil
			return false, "the bridge script did not answer"
		end
		task.wait()
	end
	local started = chunk:GetAttribute("Started")
	chunk:Destroy()

	if not invoked then
		if not started then return false, "the bridge call failed: " .. tostring(status) end
		return true, false, { code = "runtime_error", message = tidy(tostring(status)) }
	end
	if status == "ok" then
		local decoded, answer = pcall(function() return HttpService:JSONDecode(body) end)
		if not decoded then
			return true, false, { code = "encode_failed", message = tostring(answer) }
		end
		return true, true, answer.value
	elseif status == "load_error" then
		return true, false, { code = "compile_error", message = tidy(loadError(body, historyStart)) }
	elseif status == "runtime_error" then
		local message = tidy(body)
		if string.find(message, "lacking capability", 1, true) then
			message ..= ' (game scripts can\'t use this API; context "plugin" can)'
		end
		return true, false, { code = "runtime_error", message = message }
	elseif status == "cancelled" then
		return false, "the bridge call was cancelled"
	end
	return true, false, { code = status or "runtime_error", message = tostring(body) }
end

return GameEval
