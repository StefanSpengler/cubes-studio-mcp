--!nonstrict
-- Cross-DataModel signal channel for cube's MCP.
--
-- WHY THIS EXISTS
-- ===============
-- Studio plugins run in a separate "edit" DataModel. When the user presses Play,
-- Studio spawns a new "play" DataModel (a clone of the edit DM) and the plugin
-- code is duplicated there too, but our entry point bails on IsRunning() so only
-- the edit-context plugin keeps polling the MCP server. That means tools like
-- character_teleport — which need a real Player.Character — execute in the edit
-- DM where Players[1].Character is always nil. The result: every Play Solo call
-- returns "no_character".
--
-- The proven pattern (used by Roblox's official MCP + Boshy MCP) is to inject
-- a real Script Instance into ServerScriptService BEFORE ExecutePlayModeAsync.
-- Studio clones that Script along with everything else into the play DM, where
-- it executes with full play-DM access (real Players, Characters, etc.).
--
-- Plugin (edit DM) and bootstrap (play DM) talk via plugin:SetSetting /
-- plugin:GetSetting. These settings are stored on the plugin instance itself,
-- which is shared across DM clones — so a write from the edit DM is visible
-- from the play DM and vice versa.
--
-- That store is also shared by every other Studio window, so each key carries the
-- id of the window it belongs to (setWindow; PlaytestWindow finds the id).
--
-- PROTOCOL (every key below really starts "__cubesMCP_<window id>_")
-- ==================================================================
--   __cubesMCP_cmd_<id>     (string|nil) JSON {tool=string, args=table}
--                           Written by plugin (edit DM), consumed by bootstrap.
--   __cubesMCP_result_<id>  (string|nil) JSON {ok=bool, value=any, error=any}
--                           Written by bootstrap (play DM), consumed by plugin.
--   __cubesMCP_stop         (string|nil) JSON {reason=string}
--                           Signals bootstrap to call StudioTestService:EndTest.
--   __cubesMCP_inbox        (string|nil) JSON [<id>, <id>, ...]
--                           Ordered list of pending command IDs. Bootstrap loop
--                           reads this rather than scanning all settings.
--
-- After read+ack, each side clears its consumed setting (writes nil) so the
-- store doesn't accumulate stale data across plays.

local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local GameEval = require(script.Parent.GameEval)
local PlaytestWindow = require(script.Parent.PlaytestWindow)
local ViewGuard = require(script.Parent.ViewGuard)
local Profilers = require(script.Parent.Profilers)

local PlaytestBus = {}

local _plugin = nil
local _cmdCounter = 0

-- All set by setWindow, before anything reads them.
local KEY_CMD, KEY_RESULT, KEY_STOP, KEY_INBOX
-- Written by whichever play-DM context is running the bus, every loop tick.
-- The edit DM uses its freshness as the ONLY authority on "is a playtest live".
local KEY_ALIVE
-- Seconds of silence before the edit DM calls the play DM gone.
local ALIVE_WINDOW = 5
-- The test's player names (JSON list, sorted), written by the server bus. Each
-- client also serves its own inbox, KEY_INBOX .. "client:" .. its name, so a
-- multi-player test can reach any one of them.
local KEY_PLAYERS
-- Which client serves the plain "client" inbox.
local KEY_OWNER
-- JSON list of every "client:<name>" ctx sent to, so cleanup() can wipe them.
local KEY_CTXS
local PLAYERS_EVERY = 1

-- Every window id that has used the store -> os.time() of its last test start.
-- Settings can't be listed, so this is how a closed window's keys are found.
local KEY_WINDOWS = "__cubesMCP_windows"
local WINDOW_KEEP_SECONDS = 24 * 60 * 60
local _window = nil

local function useKeys(prefix)
	KEY_CMD = prefix .. "cmd_"
	KEY_RESULT = prefix .. "result_"
	KEY_STOP = prefix .. "stop"
	KEY_INBOX = prefix .. "inbox"
	KEY_ALIVE = prefix .. "alive"
	KEY_PLAYERS = prefix .. "players"
	KEY_OWNER = prefix .. "owner_client"
	KEY_CTXS = prefix .. "ctxs"
end
-- The unscoped keys of plugins from before windows were told apart.
local LEGACY_PREFIX = "__cubesMCP_"
useKeys(LEGACY_PREFIX)

-- Which Studio window this bus belongs to. Called before the bus is used.
function PlaytestBus.setWindow(id)
	_window = id
	useKeys(LEGACY_PREFIX .. id .. "_")
end

local function setSetting(key, value)
	if not _plugin then return end
	pcall(function() _plugin:SetSetting(key, value) end)
end

local function getSetting(key)
	if not _plugin then return nil end
	local ok, v = pcall(function() return _plugin:GetSetting(key) end)
	if ok then return v end
	return nil
end

-- Ids whose poll() timed out; their result may still land after it.
local abandoned = {}

-- Settings shared between DataModels drop things: a stress test lost about 3% of
-- commands and answers, and a read can briefly come back nil. So the edit DM
-- resends until answered, and a bus runs each id once and repeats its answer.
local RESEND_EVERY = 1
local KEEP_ANSWERS = 16
-- A bus quiet this long has gone. A new test's bus has no memory of what the old
-- one ran, so a resend must not reach it.
local RESEND_QUIET_LIMIT = 2
-- id -> { inboxKey, payload, ctx } while a command is waiting for its answer.
local unanswered = {}

local function addToInbox(inboxKey, id)
	local inbox = {}
	local inboxRaw = getSetting(inboxKey)
	if type(inboxRaw) == "string" and #inboxRaw > 0 then
		local ok, decoded = pcall(function() return HttpService:JSONDecode(inboxRaw) end)
		if ok and type(decoded) == "table" then inbox = decoded end
	end
	-- The edit DM is the inbox's only writer (a bus clearing it raced this
	-- read-modify-write and lost ids), so drop ids whose command is consumed.
	local pending = {}
	for _, old in ipairs(inbox) do
		if old ~= id and (getSetting(KEY_CMD .. old) ~= nil or unanswered[old]) then
			pending[#pending + 1] = old
		end
	end
	pending[#pending + 1] = id
	setSetting(inboxKey, HttpService:JSONEncode(pending))
end

-- The bus side of that promise, for one inbox. take() returns commands not yet
-- run as { id, raw }, and answers any resend of one that has finished.
local function openInbox(inboxKey)
	local answers = {} -- id -> false while running, then the encoded answer
	local finished = {}
	local inbox = {}

	function inbox.take()
		local raw = getSetting(inboxKey)
		if type(raw) ~= "string" or #raw == 0 then return {} end
		local ok, decoded = pcall(function() return HttpService:JSONDecode(raw) end)
		if not ok or type(decoded) ~= "table" then return {} end
		local fresh = {}
		for _, id in ipairs(decoded) do
			local cmd = getSetting(KEY_CMD .. id)
			if type(cmd) == "string" and #cmd > 0 then
				setSetting(KEY_CMD .. id, nil)
				if answers[id] == nil then
					answers[id] = false
					fresh[#fresh + 1] = { id = id, raw = cmd }
				elseif answers[id] then
					setSetting(KEY_RESULT .. id, answers[id])
				end
			end
		end
		return fresh
	end

	function inbox.answer(id, encoded)
		setSetting(KEY_RESULT .. id, encoded)
		answers[id] = encoded
		finished[#finished + 1] = id
		if #finished > KEEP_ANSWERS then
			-- Still true, not nil, so a very late resend can't run it again.
			answers[table.remove(finished, 1)] = ""
		end
	end

	return inbox
end

-- Wipe the settings under the current keys. There's no enumerate API on settings,
-- so commands and answers are found through the inboxes that listed them.
local function wipe()
	local ctxs = { "server", "client" }
	for _, key in ipairs({ KEY_PLAYERS, KEY_CTXS }) do
		local raw = getSetting(key)
		local ok, list = pcall(function() return HttpService:JSONDecode(raw) end)
		if ok and type(list) == "table" then
			for _, v in ipairs(list) do
				if type(v) == "string" then
					ctxs[#ctxs + 1] = key == KEY_PLAYERS and ("client:" .. v) or v
				end
			end
		end
	end
	setSetting(KEY_STOP, nil)
	setSetting(KEY_PLAYERS, nil)
	setSetting(KEY_CTXS, nil)
	for _, ctx in ipairs(ctxs) do
		local raw = getSetting(KEY_INBOX .. ctx)
		local ok, ids = pcall(function() return HttpService:JSONDecode(raw) end)
		if ok and type(ids) == "table" then
			for _, id in ipairs(ids) do
				setSetting(KEY_CMD .. tostring(id), nil)
				setSetting(KEY_RESULT .. tostring(id), nil)
			end
		end
		setSetting(KEY_INBOX .. ctx, nil)
		setSetting(KEY_ALIVE .. ctx, nil)
	end
	setSetting(KEY_OWNER, nil)
end

local function knownWindows()
	local ok, map = pcall(function() return HttpService:JSONDecode(getSetting(KEY_WINDOWS)) end)
	return if ok and type(map) == "table" then map else {}
end

local function rememberWindow()
	local map = knownWindows()
	map[_window] = os.time()
	setSetting(KEY_WINDOWS, HttpService:JSONEncode(map))
end

-- Called at the start of every play so we don't inherit ghost commands/results
-- from a prior session of this window.
function PlaytestBus.cleanup()
	wipe()
	for _, id in ipairs(abandoned) do
		setSetting(KEY_RESULT .. id, nil)
	end
	table.clear(abandoned)
	rememberWindow()
end

-- Clear what closed windows, and plugins from before windows were told apart,
-- left in the store. Called once, when the edit plugin loads. A window that is
-- only idle loses nothing: its keys matter during a test, and starting one puts
-- it back on the list.
function PlaytestBus.sweep()
	local map = knownWindows()
	useKeys(LEGACY_PREFIX)
	if not PlaytestBus.isAnyLive() then wipe() end
	for id, at in pairs(map) do
		if id ~= _window and os.time() - (tonumber(at) or 0) > WINDOW_KEEP_SECONDS then
			useKeys(LEGACY_PREFIX .. id .. "_")
			if not PlaytestBus.isAnyLive() then
				wipe()
				setSetting(PlaytestWindow.claimKey(id), nil)
				map[id] = nil
			end
		end
	end
	useKeys(LEGACY_PREFIX .. _window .. "_")
	map[_window] = os.time()
	setSetting(KEY_WINDOWS, HttpService:JSONEncode(map))
end

-- Is a play DataModel currently running our bus?
--
-- This exists because the edit DM has no honest signal of its own:
-- RunService:IsRunning() is false in plugin context even mid-playtest, and
-- StudioTestService:ExecutePlayModeAsync returns when the session STARTS, not
-- when it ends. Both were previously used as "is it running" and both lie.
function PlaytestBus.isLive(ctx)
	local n = tonumber(getSetting(KEY_ALIVE .. (ctx or "server")))
	if not n then return false end
	return (os.time() - n) <= ALIVE_WINDOW
end

-- isLive, for when "no" would end or refuse something: one nil read is not a
-- playtest ending. Costs the wait only when nothing is running.
function PlaytestBus.awaitLive(ctx)
	local deadline = os.clock() + 0.5
	while not PlaytestBus.isLive(ctx) do
		if os.clock() >= deadline then return false end
		task.wait(0.05)
	end
	return true
end

-- Any play-DM context alive at all. The server bus is the one that owns the
-- session, so callers that just mean "is a playtest up" want this.
function PlaytestBus.isAnyLive()
	return PlaytestBus.isLive("server") or PlaytestBus.isLive("client")
end

-- The running test's player names, as the server bus last saw them.
function PlaytestBus.players()
	local raw = getSetting(KEY_PLAYERS)
	if type(raw) ~= "string" or #raw == 0 then return {} end
	local ok, decoded = pcall(function() return HttpService:JSONDecode(raw) end)
	if ok and type(decoded) == "table" then return decoded end
	return {}
end

function PlaytestBus.bind(pluginInstance)
	_plugin = pluginInstance
end

function PlaytestBus.isBound()
	return _plugin ~= nil
end

-- Compile a chunk INSIDE the play DM. Two routes, because neither is reliable:
--   loadstring is gated by a place setting (and ServerScriptService.LoadStringEnabled
--   is no longer even a member, so it cannot be turned on from here).
--   ModuleScript.Source + require needs the elevated security the plugin clone
--   may or may not carry. require caches per Instance, so a fresh one each call.
local function compileChunk(src)
	local okLs, produced = pcall(function() return loadstring(src) end)
	if okLs and type(produced) == "function" then return produced, nil, "loadstring" end
	if okLs and produced == nil then
		-- loadstring worked and the chunk itself is malformed: that is a real
		-- compile error, not a missing capability. Re-run for the message.
		local _, _, err = pcall(function() return loadstring(src) end)
		return nil, { code = "compile_error", message = tostring(err) }, nil
	end
	local m = Instance.new("ModuleScript")
	local nl = string.char(10)
	local okSrc = pcall(function() m.Source = "return function()" .. nl .. src .. nl .. "end" end)
	if not okSrc then
		m:Destroy()
		return nil, {
			code = "no_compiler",
			message = "the play DM allows neither loadstring (" .. tostring(produced) .. ") nor ModuleScript.Source",
		}, nil
	end
	m.Parent = game:GetService("ServerScriptService")
	local okReq, maker = pcall(require, m)
	m:Destroy()
	if not okReq then
		return nil, { code = "compile_error", message = tostring(maker) }, nil
	end
	if type(maker) ~= "function" then
		return nil, { code = "compile_error", message = "chunk did not produce a function" }, nil
	end
	return maker, nil, "modulescript"
end

-- tune and client_eval. context "game" runs the chunk in the game's script VM
-- (GameEval) and answers { __evalContext, value, fellBack? }, so that the caller
-- always learns where it ran. Anything else, which is also what servers from
-- before the option send, runs it here in the plugin VM and answers the bare value.
local function evalChunk(args)
	local src = tostring(args.luau or "")
	local wantsGame = args.context == "game"
	local fellBack = nil
	if wantsGame then
		local ran, success, ret = GameEval.run(src)
		if ran then
			if success then return true, { __evalContext = "game", value = ret } end
			return false, ret
		end
		fellBack = tostring(success)
	end
	local function fail(code, message)
		if fellBack then
			message ..= " (plugin context, not the game's: " .. fellBack .. ")"
		end
		return false, { code = code, message = message }
	end
	local fn, compileErr, via = compileChunk(src)
	if not fn then return fail(compileErr.code, compileErr.message) end
	local ok, ret = pcall(fn)
	if not ok then return fail("runtime_error", tostring(ret)) end
	if ret == nil then ret = { __void = true } end
	if wantsGame then
		return true, { __evalContext = "plugin", value = ret, fellBack = fellBack }
	end
	if type(ret) == "table" and ret.__via == nil then ret.__via = via end
	return true, ret
end

-- Allocate a fresh command id. Timestamp prefix prevents collision across plays
-- (the counter resets when the plugin reloads, but timestamp does not).
local function nextId()
	_cmdCounter += 1
	return tostring(os.time()) .. "_" .. tostring(_cmdCounter)
end

-- Note a per-player ctx in KEY_CTXS so cleanup() can clear its inbox and alive key.
local function rememberCtx(ctx)
	if type(ctx) ~= "string" or ctx:sub(1, 7) ~= "client:" then return end
	local list = {}
	local raw = getSetting(KEY_CTXS)
	local ok, decoded = pcall(function() return HttpService:JSONDecode(raw) end)
	if ok and type(decoded) == "table" then list = decoded end
	if table.find(list, ctx) then return end
	list[#list + 1] = ctx
	setSetting(KEY_CTXS, HttpService:JSONEncode(list))
end

-- Push a command to the play-DM bootstrap. Returns the cmd id (use with poll()).
function PlaytestBus.send(tool, args, ctx)
	local id = nextId()
	-- Address the plain "client" to the client holding it right now. Its own inbox
	-- has one reader, so a resend can't reach a second client if the claim moves.
	if ctx == "client" then
		local owner = getSetting(KEY_OWNER)
		local name = type(owner) == "string" and owner:match("^(.*)|%d+$")
		if name and PlaytestBus.isLive("client:" .. name) then
			ctx = "client:" .. name
		end
	end
	rememberCtx(ctx)
	local inboxKey = KEY_INBOX .. (ctx or "server")
	local payload = HttpService:JSONEncode({ tool = tool, args = args or {} })
	setSetting(KEY_CMD .. id, payload)
	unanswered[id] = { inboxKey = inboxKey, payload = payload, ctx = ctx }
	-- Also append to the inbox so the bootstrap doesn't have to guess ids.
	addToInbox(inboxKey, id)
	return id
end

-- Block until the bootstrap writes a result for this cmd id, or timeoutSec
-- elapses. Returns (decoded_result_table | nil, errStr | nil).
function PlaytestBus.poll(id, timeoutSec)
	timeoutSec = tonumber(timeoutSec) or 15
	local deadline = os.clock() + timeoutSec
	local resultKey = KEY_RESULT .. id
	local nextResend = os.clock() + RESEND_EVERY
	local quietSince = nil
	while os.clock() < deadline do
		local raw = getSetting(resultKey)
		if type(raw) == "string" and #raw > 0 then
			-- Consume the result so the store doesn't grow.
			setSetting(resultKey, nil)
			setSetting(KEY_CMD .. id, nil)
			unanswered[id] = nil
			local ok, decoded = pcall(function() return HttpService:JSONDecode(raw) end)
			if not ok then return nil, "decode_failed" end
			return decoded, nil
		end
		local sent = unanswered[id]
		if sent and os.clock() >= nextResend then
			nextResend = os.clock() + RESEND_EVERY
			if PlaytestBus.isLive(sent.ctx) then
				quietSince = nil
			else
				quietSince = quietSince or os.clock()
			end
			if quietSince and os.clock() - quietSince >= RESEND_QUIET_LIMIT then
				unanswered[id] = nil
				setSetting(KEY_CMD .. id, nil)
			else
				setSetting(KEY_CMD .. id, sent.payload)
				addToInbox(sent.inboxKey, id)
			end
		end
		task.wait(0.05)
	end
	-- Timeout: drop the command if nothing took it, and clear a late result at
	-- the next cleanup() so it doesn't sit in settings forever.
	unanswered[id] = nil
	setSetting(KEY_CMD .. id, nil)
	abandoned[#abandoned + 1] = id
	return nil, "timeout"
end

-- Signal the bootstrap to call StudioTestService:EndTest. Bootstrap clears its
-- own running flag on the way out.
function PlaytestBus.requestStop(reason)
	setSetting(KEY_STOP, HttpService:JSONEncode({ reason = tostring(reason or "stopped_by_mcp") }))
end

-- Is a stop request still waiting for a play DM to read it?
function PlaytestBus.isStopPending()
	local raw = getSetting(KEY_STOP)
	return type(raw) == "string" and #raw > 0
end

-- Drops a stop request that no play DM is left to read.
function PlaytestBus.clearStop()
	setSetting(KEY_STOP, nil)
end

-- Try to resolve a target hint (instance path like "workspace.SomePart") to a
-- position Vector3. The play DM has no Refs table, so we accept dotted paths
-- and basic names. Returns Vector3 or nil.
local function resolveTargetPos(target)
	if type(target) ~= "string" then return nil end
	local cur = game
	for seg in string.gmatch(target, "[^.]+") do
		if cur == game and (seg == "game" or seg == "Game") then
			-- skip
		else
			cur = cur:FindFirstChild(seg)
			if not cur then return nil end
		end
	end
	if cur and cur:IsA("BasePart") then return cur.Position end
	if cur and cur:IsA("Model") then
		local ok, pivot = pcall(function() return cur:GetPivot().Position end)
		if ok then return pivot end
	end
	if cur and cur:IsA("Attachment") then return cur.WorldPosition end
	return nil
end

-- camera_set / viewport_capture / raycast for a play DM. Shared by the server
-- and client buses: the edit DM forwards them to the client during a playtest,
-- since that is where the camera the user sees lives.
local function addViewHandlers(HANDLERS)
	-- Vision: project on-screen BaseParts to 2D bboxes + depth. Reimplements the
	-- core of Viewport.luau here (no Refs in play DM — return paths instead).
	local CORNER_SIGNS_BUS = {
		{1,1,1},{1,1,-1},{1,-1,1},{1,-1,-1},
		{-1,1,1},{-1,1,-1},{-1,-1,1},{-1,-1,-1},
	}
	HANDLERS.viewport_capture = function(args)
		local Workspace = game:GetService("Workspace")
		local camera = Workspace.CurrentCamera
		if not camera then return false, { error = "no_camera" } end
		local limit = tonumber(args.limit) or 20
		local viewportSize = camera.ViewportSize
		local cullX = viewportSize.X * 2
		local cullY = viewportSize.Y * 2
		local oversampleTarget = limit * 3
		local found = {}
		local scanned = 0
		local MAX_SCAN = 6000
		for _, inst in ipairs(Workspace:GetDescendants()) do
			if inst:IsA("BasePart") then
				if scanned >= MAX_SCAN then break end
				scanned += 1
				local center = camera:WorldToViewportPoint(inst.Position)
				if center.Z > 0 and math.abs(center.X) <= cullX and math.abs(center.Y) <= cullY then
					local cf, size = inst.CFrame, inst.Size
					local hx, hy, hz = size.X / 2, size.Y / 2, size.Z / 2
					local minX, minY = math.huge, math.huge
					local maxX, maxY = -math.huge, -math.huge
					for _, sign in ipairs(CORNER_SIGNS_BUS) do
						local world = cf:PointToWorldSpace(Vector3.new(sign[1] * hx, sign[2] * hy, sign[3] * hz))
						local sp = camera:WorldToViewportPoint(world)
						if sp.X < minX then minX = sp.X end
						if sp.X > maxX then maxX = sp.X end
						if sp.Y < minY then minY = sp.Y end
						if sp.Y > maxY then maxY = sp.Y end
					end
					local fx, fy, fz = math.floor(minX), math.floor(minY), math.floor(maxX), math.floor(maxY)
					local _ = fx + fy + fz -- silence
					found[#found + 1] = {
						refPath = inst:GetFullName(),
						name = inst.Name,
						class = inst.ClassName,
						position = { inst.Position.X, inst.Position.Y, inst.Position.Z },
						distance = math.floor(center.Z * 10) / 10,
						screen = {
							x = math.floor(minX),
							y = math.floor(minY),
							w = math.floor(maxX - minX),
							h = math.floor(maxY - minY),
						},
					}
					if #found >= oversampleTarget then break end
				end
			end
		end
		table.sort(found, function(a, b) return a.distance < b.distance end)
		local items = {}
		for i = 1, math.min(limit, #found) do items[i] = found[i] end
		local cf = camera.CFrame
		local pos = cf.Position
		local focus = camera.Focus.Position
		return true, {
			camera = {
				position = { pos.X, pos.Y, pos.Z },
				cframe = { cf:GetComponents() },
				lookVector = { cf.LookVector.X, cf.LookVector.Y, cf.LookVector.Z },
				fov = camera.FieldOfView,
				focus = { focus.X, focus.Y, focus.Z },
				viewportSize = { math.floor(viewportSize.X), math.floor(viewportSize.Y) },
			},
			items = items,
			count = #items,
			visibleCount = #found,
			scanned = scanned,
		}
	end

	HANDLERS.camera_set = function(args)
		local Workspace = game:GetService("Workspace")
		local camera = Workspace.CurrentCamera
		if not camera then return false, { error = "no_camera" } end
		-- Validated before anything is applied: a NaN or skewed CFrame leaves the
		-- camera unable to move until Workspace.Camera is deleted (ViewGuard).
		local goal, applied, badPlacement = ViewGuard.placement(camera, args)
		if badPlacement then
			return false, { code = "bad_args", error = "bad_args", message = badPlacement, hint = "Nothing was moved." }
		end
		if goal then
			camera.CFrame = goal
		end
		if args.fov ~= nil then
			local fov = tonumber(args.fov)
			if fov and fov == fov then
				camera.FieldOfView = math.clamp(fov, 1, 120)
				applied[#applied + 1] = "fov"
			end
		end
		if args.focus ~= nil then
			local f
			if type(args.focus) == "table" then
				f = ViewGuard.vec(args.focus)
			elseif type(args.focus) == "string" then
				local pos = resolveTargetPos(args.focus)
				if pos then f = pos end
			end
			if f then
				camera.Focus = CFrame.new(f)
				applied[#applied + 1] = "focus"
			end
		end
		local cf = camera.CFrame
		return true, {
			ok = true,
			applied = applied,
			camera = {
				position = { cf.Position.X, cf.Position.Y, cf.Position.Z },
				lookVector = { cf.LookVector.X, cf.LookVector.Y, cf.LookVector.Z },
				fov = camera.FieldOfView,
			},
		}
	end

	HANDLERS.raycast = function(args)
		local Workspace = game:GetService("Workspace")
		local origin
		local direction
		if args.fromCamera then
			local camera = Workspace.CurrentCamera
			if not camera then return false, { error = "no_camera" } end
			origin = camera.CFrame.Position
			if args.direction then
				direction = Vector3.new(args.direction[1] or 0, args.direction[2] or 0, args.direction[3] or 0)
			else
				direction = camera.CFrame.LookVector
			end
		else
			if not args.origin then return false, { error = "bad_args", hint = "origin or fromCamera required." } end
			if not args.direction then return false, { error = "bad_args", hint = "direction required." } end
			origin = Vector3.new(args.origin[1] or 0, args.origin[2] or 0, args.origin[3] or 0)
			direction = Vector3.new(args.direction[1] or 0, args.direction[2] or 0, args.direction[3] or 0)
		end
		if direction.Magnitude < 1e-6 then
			return false, { error = "bad_args", hint = "direction must be non-zero" }
		end
		local length = tonumber(args.length)
		if not length then
			length = direction.Magnitude
			if length < 1 then length = 500 end
		end
		local castVec = direction.Unit * length
		local params = RaycastParams.new()
		params.FilterType = Enum.RaycastFilterType.Exclude
		if args.ignore and type(args.ignore) == "table" then
			local ignoreList = {}
			for _, refPath in ipairs(args.ignore) do
				local inst = resolveTargetPos(refPath) -- only resolves position; need instance
				-- Resolve to instance manually:
				local cur = game
				for seg in string.gmatch(tostring(refPath), "[^.]+") do
					if cur == game and (seg == "game" or seg == "Game") then
						-- skip
					else
						cur = cur:FindFirstChild(seg)
						if not cur then break end
					end
				end
				if cur and cur ~= game then ignoreList[#ignoreList + 1] = cur end
				local _ = inst -- unused
			end
			params.FilterDescendantsInstances = ignoreList
		end
		local result = Workspace:Raycast(origin, castVec, params)
		if not result then
			return true, {
				hit = false,
				origin = { origin.X, origin.Y, origin.Z },
				direction = { castVec.X, castVec.Y, castVec.Z },
				length = length,
			}
		end
		return true, {
			hit = true,
			instance = result.Instance and result.Instance:GetFullName() or nil,
			class = result.Instance and result.Instance.ClassName or nil,
			position = { result.Position.X, result.Position.Y, result.Position.Z },
			normal = { result.Normal.X, result.Normal.Y, result.Normal.Z },
			material = tostring(result.Material.Name),
			distance = result.Distance,
		}
	end
end

-- Server-side bus loop. Called from init.server.luau on the Server-DataModel
-- clone of the plugin during Play Solo (RunService:IsRunning() and IsServer()).
-- Studio shares the `plugin` global across plugin script clones, so
-- _plugin:SetSetting / :GetSetting hit the same key/value store as the edit-DM
-- plugin — that's our cross-DM channel.
function PlaytestBus.startServerBus()
	local Players = game:GetService("Players")
	local LogService = game:GetService("LogService")
	local StudioTestService = game:GetService("StudioTestService")

	if not RunService:IsRunning() then return end

	local logs = {}
	local errors = {}
	local MAX_LOG = 500

	LogService.MessageOut:Connect(function(msg, mt)
		if #logs >= MAX_LOG then table.remove(logs, 1) end
		logs[#logs + 1] = { msg = msg, type = tostring(mt) }
		if mt == Enum.MessageType.MessageError then
			if #errors >= MAX_LOG then table.remove(errors, 1) end
			errors[#errors + 1] = msg
		end
	end)

	local function getS(key)
		if not _plugin then return nil end
		local ok, v = pcall(function() return _plugin:GetSetting(key) end)
		if ok then return v end
		return nil
	end
	local function setS(key, value)
		if not _plugin then return end
		pcall(function() _plugin:SetSetting(key, value) end)
	end

	local function resolvePlayer(hint)
		if hint ~= nil then
			local asNum = tonumber(hint)
			if asNum then
				local p = Players:GetPlayerByUserId(asNum)
				if p then return p end
			end
			if type(hint) == "string" then
				for _, p in ipairs(Players:GetPlayers()) do
					if p.Name == hint then return p end
				end
			end
		end
		return Players:GetPlayers()[1]
	end

	-- Wait briefly for first character to spawn (Players[1] exists before
	-- LoadCharacter completes).
	local function waitForCharacter(plr, sec)
		sec = sec or 5
		if plr.Character and plr.Character:FindFirstChild("HumanoidRootPart") then
			return plr.Character
		end
		local deadline = os.clock() + sec
		while os.clock() < deadline do
			if plr.Character and plr.Character:FindFirstChild("HumanoidRootPart") then
				return plr.Character
			end
			task.wait(0.1)
		end
		return plr.Character
	end

	local function resolveCharacter(args)
		local plr = resolvePlayer(args.player)
		if not plr then return nil, nil, nil, "no_player" end
		local char = waitForCharacter(plr, 5)
		if not char then return nil, nil, nil, "no_character" end
		local hum = char:FindFirstChildOfClass("Humanoid")
		local hrp = char:FindFirstChild("HumanoidRootPart")
		if not hum or not hrp then return nil, char, nil, "no_character" end
		return hum, char, hrp, nil
	end

	local HANDLERS = {}

	HANDLERS.tune = evalChunk

	HANDLERS.character_state = function(args)
		local hum, char, hrp, err = resolveCharacter(args)
		if err then return false, { error = err } end
		local toolInst = char:FindFirstChildOfClass("Tool")
		return true, {
			position = { hrp.Position.X, hrp.Position.Y, hrp.Position.Z },
			velocity = { hrp.AssemblyLinearVelocity.X, hrp.AssemblyLinearVelocity.Y, hrp.AssemblyLinearVelocity.Z },
			health = hum.Health,
			maxHealth = hum.MaxHealth,
			walkSpeed = hum.WalkSpeed,
			jumpPower = hum.JumpPower,
			jumpHeight = hum.JumpHeight,
			moveDirection = { hum.MoveDirection.X, hum.MoveDirection.Y, hum.MoveDirection.Z },
			state = tostring(hum:GetState().Name),
			isOnGround = hum.FloorMaterial ~= Enum.Material.Air,
			equippedTool = toolInst and toolInst.Name or nil,
			characterName = char.Name,
		}
	end

	HANDLERS.character_teleport = function(args)
		local hum, char, hrp, err = resolveCharacter(args)
		if err then return false, { error = err } end
		local fromV = hrp.Position
		local toV
		if args.position then
			toV = Vector3.new(args.position[1] or 0, args.position[2] or 0, args.position[3] or 0)
		elseif args.target then
			local tpos = resolveTargetPos(args.target)
			if not tpos then return false, { error = "target_not_found", target = args.target } end
			toV = tpos + Vector3.new(0, 5, 0)
		else
			return false, { error = "bad_args", hint = "Pass position or target." }
		end
		hrp.CFrame = CFrame.new(toV)
		return true, {
			ok = true,
			from = { fromV.X, fromV.Y, fromV.Z },
			to = { toV.X, toV.Y, toV.Z },
		}
	end

	-- Take server-side network ownership of the character so server-driven Move()
	-- and property writes aren't clobbered by the local client (who, in Play Solo,
	-- owns their own character by default). Idempotent — safe to call repeatedly.
	local function seizeAuthority(hrp)
		pcall(function() hrp:SetNetworkOwner(nil) end)
	end

	HANDLERS.character_walk = function(args)
		local hum, char, hrp, err = resolveCharacter(args)
		if err then return false, { error = err } end
		if not args.direction then return false, { error = "bad_args", hint = "direction is required." } end
		seizeAuthority(hrp)
		local raw = Vector3.new(args.direction[1] or 0, args.direction[2] or 0, args.direction[3] or 0)
		if raw.Magnitude < 1e-6 then
			return false, { error = "bad_args", hint = "direction must be non-zero" }
		end
		local dir = raw.Unit
		local dur = math.min(math.max(tonumber(args.duration) or 1, 0), 10)
		-- Humanoid:Move() is for client-side input emulation; on the server it gets
		-- overridden by client control even after SetNetworkOwner. Humanoid:MoveTo()
		-- is the right server-side primitive — it commands the humanoid AI to walk
		-- to a target point at WalkSpeed. Compute target from direction + duration.
		local target = hrp.Position + dir * (hum.WalkSpeed * dur)
		hum:MoveTo(target)
		task.wait(dur)
		-- Stop by writing MoveDirection directly via :Move(zero). Don't use MoveTo
		-- to "cancel" — chaining MoveTo calls leaves the AI in a confused state
		-- that breaks subsequent jumps and walks.
		hum:Move(Vector3.zero, false)
		return true, {
			ok = true,
			walked = true,
			duration = dur,
			target = { target.X, target.Y, target.Z },
			finalPosition = { hrp.Position.X, hrp.Position.Y, hrp.Position.Z },
		}
	end

	HANDLERS.character_jump = function(args)
		local hum, char, hrp, err = resolveCharacter(args)
		if err then return false, { error = err } end
		seizeAuthority(hrp)
		-- Belt + suspenders: drive Humanoid.Jump (client-input style) AND change
		-- state AND apply an impulse for the velocity itself. Server-side jumps
		-- are flaky if you rely on any single mechanism — the client (who owns
		-- input replication in Play Solo) tends to override pure state changes.
		hum.Jump = true
		hum:ChangeState(Enum.HumanoidStateType.Jumping)
		local jp = hum.JumpPower
		if jp and jp > 0 then
			local mass = hrp.AssemblyMass
			pcall(function() hrp:ApplyImpulse(Vector3.new(0, jp * mass, 0)) end)
		end
		return true, { ok = true, jumped = true, jumpPower = jp, state = tostring(hum:GetState().Name) }
	end

	HANDLERS.character_set = function(args)
		local hum, char, hrp, err = resolveCharacter(args)
		if err then return false, { error = err } end
		seizeAuthority(hrp)
		local applied = {}
		local map = {
			walkSpeed = "WalkSpeed",
			jumpPower = "JumpPower",
			jumpHeight = "JumpHeight",
			maxHealth = "MaxHealth",
			health = "Health",
			autoRotate = "AutoRotate",
			hipHeight = "HipHeight",
		}
		for k, prop in pairs(map) do
			if args[k] ~= nil then
				hum[prop] = args[k]
				applied[#applied + 1] = k
			end
		end
		return true, { ok = true, applied = applied }
	end

	HANDLERS.character_respawn = function(args)
		local plr = resolvePlayer(args.player)
		if not plr then return false, { error = "no_player" } end
		plr:LoadCharacter()
		local newChar = waitForCharacter(plr, 5)
		if not newChar then return false, { error = "respawn_timeout" } end
		return true, { ok = true, respawned = true, characterName = newChar.Name }
	end

	HANDLERS.players_state = function(args)
		local out = {}
		for _, plr in ipairs(Players:GetPlayers()) do
			local char = plr.Character
			local entry = {
				name = plr.Name,
				userId = plr.UserId,
				hasCharacter = char ~= nil,
			}
			if char then
				local hrp = char:FindFirstChild("HumanoidRootPart")
				if hrp then
					entry.position = { hrp.Position.X, hrp.Position.Y, hrp.Position.Z }
				end
				local hum = char:FindFirstChildOfClass("Humanoid")
				if hum then
					entry.health = hum.Health
					entry.walkSpeed = hum.WalkSpeed
					entry.jumpPower = hum.JumpPower
				end
			end
			out[#out + 1] = entry
		end
		return true, { players = out, count = #out }
	end

	addViewHandlers(HANDLERS)
	HANDLERS.script_profile = Profilers.scriptProfile
	HANDLERS.frame_capture = function(args) return Profilers.frameCapture(_plugin, args) end

	-- Read-only: the edit DM owns the inbox (see PlaytestBus.send).
	local inbox = openInbox(KEY_INBOX .. "server")

	local function processCommand(id, raw)
		local okDec, cmd = pcall(function() return HttpService:JSONDecode(raw) end)
		if not okDec or type(cmd) ~= "table" then
			inbox.answer(id, HttpService:JSONEncode({ ok = false, error = { code = "decode_failed" } }))
			return
		end
		local handler = HANDLERS[cmd.tool]
		if not handler then
			inbox.answer(id, HttpService:JSONEncode({ ok = false, error = { code = "unknown_tool", tool = cmd.tool } }))
			return
		end
		local ok, success, ret = pcall(handler, cmd.args or {})
		local resultPayload
		if not ok then
			resultPayload = { ok = false, error = { code = "handler_error", message = tostring(success) } }
		elseif success then
			resultPayload = { ok = true, value = ret }
		else
			resultPayload = { ok = false, error = ret }
		end
		local okEnc, encoded = pcall(function() return HttpService:JSONEncode(resultPayload) end)
		if not okEnc then
			encoded = HttpService:JSONEncode({
				ok = false,
				error = { code = "encode_failed", message = tostring(encoded) },
			})
		end
		inbox.answer(id, encoded)
	end

	print("[Cubes MCP bootstrap] play-DM bus running")

	local playersWrittenAt = -math.huge
	-- os.time() has 1s resolution, so rewriting it every 0.05s tick stored the
	-- same value 20 times. Write only when it changes; ALIVE_WINDOW is 5s.
	local aliveWritten = nil
	while RunService:IsRunning() do
		local now = os.time()
		if now ~= aliveWritten then
			aliveWritten = now
			setS(KEY_ALIVE .. "server", now)
		end
		if os.clock() - playersWrittenAt >= PLAYERS_EVERY then
			playersWrittenAt = os.clock()
			local names = {}
			for _, p in ipairs(Players:GetPlayers()) do names[#names + 1] = p.Name end
			table.sort(names)
			setS(KEY_PLAYERS, HttpService:JSONEncode(names))
		end
		local stopRaw = getS(KEY_STOP)
		if type(stopRaw) == "string" and #stopRaw > 0 then
			setS(KEY_STOP, nil)
			local reason = "stopped_by_mcp"
			local okDec, decoded = pcall(function() return HttpService:JSONDecode(stopRaw) end)
			if okDec and type(decoded) == "table" and decoded.reason then
				reason = tostring(decoded.reason)
			end
			Profilers.cancel()
			pcall(function()
				StudioTestService:EndTest({ logs = logs, errors = errors, reason = reason })
			end)
			break
		end
		-- Spawned, so a long command (character_walk, a waiting tune) doesn't
		-- stall the heartbeat and read as the session ending.
		for _, cmd in ipairs(inbox.take()) do
			task.spawn(processCommand, cmd.id, cmd.raw)
		end
		task.wait(0.05)
	end
	Profilers.cancel()
	setS(KEY_ALIVE .. "server", nil)
	setS(KEY_PLAYERS, nil)
end

-- ---------------------------------------------------------------------------
-- Generic instrumentation: capture + client eval
--
-- Everything that matters about a camera, a GUI or any render-time signal only
-- exists in the play DM's CLIENT context, which nothing could reach before.
-- ---------------------------------------------------------------------------

-- Sample a caller-supplied function every frame and hand back dense numeric
-- channels. The caller sends a chunk that RETURNS a sampler function; the
-- sampler returns a flat table of numbers, whose keys become channel names.
-- Deliberately dumb about meaning: any signal, any subsystem.
local function makeCaptureHandler(isClient)
	return function(args)
		local fn, err = compileChunk(tostring(args.setup or ""))
		if not fn then return false, err end
		local okSetup, sampler = pcall(fn)
		if not okSetup then
			return false, { code = "setup_error", message = tostring(sampler) }
		end
		if type(sampler) ~= "function" then
			return false, {
				code = "setup_error",
				message = "the setup chunk must RETURN a sampler function; it returned " .. typeof(sampler),
			}
		end

		local RunService = game:GetService("RunService")
		local duration = math.clamp(tonumber(args.duration) or 3, 0.1, 20)
		local hz = math.clamp(tonumber(args.hz) or 60, 1, 240)
		local step = 1 / hz

		local t, chans, order, n = {}, {}, {}, 0
		local elapsed, acc, done, sampleErr = 0, math.huge, false, nil
		-- RenderStepped is the only place a camera offset is observable; the
		-- server has no such frame, so it samples physics instead.
		local sig = if isClient then RunService.RenderStepped else RunService.Heartbeat

		local conn
		conn = sig:Connect(function(dt)
			if done then return end
			elapsed += dt
			acc += dt
			if acc < step then return end
			acc = 0
			local ok, row = pcall(sampler, elapsed)
			if not ok then
				sampleErr = tostring(row)
				done = true
				return
			end
			if type(row) == "table" then
				n += 1
				t[n] = elapsed
				for k, v in pairs(row) do
					local num = tonumber(v)
					if num then
						local c = chans[k]
						if not c then
							c = {}
							chans[k] = c
							order[#order + 1] = k
						end
						c[n] = num
					end
				end
			end
			if elapsed >= duration then done = true end
		end)

		local deadline = os.clock() + duration + 3
		while not done and os.clock() < deadline do
			task.wait(0.03)
		end
		conn:Disconnect()

		if sampleErr then
			return false, { code = "sampler_error", message = sampleErr, samplesBefore = n }
		end
		if n == 0 then
			return false, { code = "no_samples", message = "the sampler never returned a table of numbers" }
		end
		-- A nil hole would make JSON encode the channel as an object instead of
		-- an array, which silently breaks every downstream index.
		for _, k in ipairs(order) do
			local c = chans[k]
			for i = 1, n do
				if c[i] == nil then c[i] = 0 end
			end
		end
		local total = n * #order
		if total > 24000 then
			return false, {
				code = "too_much_data",
				message = string.format("capture would return %d numbers; lower hz or duration", total),
			}
		end
		return true, {
			context = if isClient then "client" else "server",
			sampleCount = n,
			duration = elapsed,
			hz = hz,
			channelNames = order,
			t = t,
			channels = chans,
		}
	end
end

-- One bus loop, shared by contexts. Commands run spawned, not inline, so a
-- long capture cannot starve the heartbeat and make the edit DM think the
-- session died mid-measurement.
-- shouldServe, when given, is asked every tick; while it says no, this loop
-- neither claims the context (alive) nor takes its commands.
local function runBusLoop(ctx, HANDLERS, shouldServe)
	local RunService = game:GetService("RunService")
	local aliveKey = KEY_ALIVE .. ctx
	rememberCtx(ctx)
	-- Read-only: the edit DM owns the inbox (see PlaytestBus.send).
	local inbox = openInbox(KEY_INBOX .. ctx)

	local function processCommand(id, raw)
		local okDec, cmd = pcall(function() return HttpService:JSONDecode(raw) end)
		if not okDec or type(cmd) ~= "table" then
			inbox.answer(id, HttpService:JSONEncode({ ok = false, error = { code = "decode_failed" } }))
			return
		end
		local handler = HANDLERS[cmd.tool]
		if not handler then
			inbox.answer(id, HttpService:JSONEncode({
				ok = false,
				error = { code = "unknown_tool", tool = cmd.tool, context = ctx },
			}))
			return
		end
		local ok, success, ret = pcall(handler, cmd.args or {})
		local payload
		if not ok then
			payload = { ok = false, error = { code = "handler_error", message = tostring(success) } }
		elseif success then
			payload = { ok = true, value = ret }
		else
			payload = { ok = false, error = ret }
		end
		local okEnc, encoded = pcall(function() return HttpService:JSONEncode(payload) end)
		if not okEnc then
			encoded = HttpService:JSONEncode({
				ok = false,
				error = { code = "encode_failed", message = tostring(encoded) },
			})
		end
		inbox.answer(id, encoded)
	end

	local served = false
	local aliveWritten = nil -- same 1s-resolution dedupe as the server bus
	while RunService:IsRunning() do
		if not shouldServe or shouldServe() then
			served = true
			local now = os.time()
			if now ~= aliveWritten then
				aliveWritten = now
				setSetting(aliveKey, now)
			end
			for _, cmd in ipairs(inbox.take()) do
				task.spawn(processCommand, cmd.id, cmd.raw)
			end
		end
		task.wait(0.05)
	end
	if served then
		setSetting(aliveKey, nil)
	end
end

-- Client-side bus. Started from init.server.luau on the play DM's Client clone,
-- which previously just printed "idle" and did nothing.
function PlaytestBus.startClientBus()
	local RunService = game:GetService("RunService")
	if not RunService:IsRunning() or not RunService:IsClient() then return end

	local HANDLERS = {}

	HANDLERS.client_eval = evalChunk
	HANDLERS.signal_capture = makeCaptureHandler(true)
	HANDLERS.script_profile = Profilers.scriptProfile
	addViewHandlers(HANDLERS)

	-- Every client answers to its own name; one client claims plain "client",
	-- so a call without a player keeps one target. GetPlayers() can't decide
	-- it: a client that starts early doesn't see the others yet.
	local Players = game:GetService("Players")
	local me = Players.LocalPlayer
	while not me do
		task.wait(0.05)
		me = Players.LocalPlayer
	end
	-- The claim is "name|os.time()", refreshed while held. A client claims
	-- only a missing or stale one, and serves from the tick after, so two
	-- clients claiming together settle on the last writer before either serves.
	local claimMissingSince = nil
	local function ownsClientInbox()
		local raw = getSetting(KEY_OWNER)
		local name, at = nil, nil
		if type(raw) == "string" then
			name, at = raw:match("^(.*)|(%d+)$")
			at = tonumber(at)
		end
		-- One nil read is not a missing claim, and taking it would steal it.
		if at == nil then
			claimMissingSince = claimMissingSince or os.clock()
			if os.clock() - claimMissingSince < 1 then return false end
		else
			claimMissingSince = nil
		end
		local mine = name == me.Name
		-- The claim holds whole seconds; rewriting an identical one is a no-op.
		if (mine and at ~= os.time()) or at == nil or os.time() - at > ALIVE_WINDOW then
			setSetting(KEY_OWNER, me.Name .. "|" .. os.time())
		end
		return mine
	end
	print("[Cubes MCP] play-DM Client bus running for " .. me.Name)
	task.spawn(runBusLoop, "client:" .. me.Name, HANDLERS)
	runBusLoop("client", HANDLERS, ownsClientInbox)
end

return PlaytestBus
