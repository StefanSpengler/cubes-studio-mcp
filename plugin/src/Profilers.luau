--!nonstrict
-- Which code is slow: the two engine profilers, driven from inside a playtest.
-- Adapted from chrrxs/robloxstudio-mcp (MIT).
--
-- Both run in the play DataModel (PlaytestBus handlers), and both put the
-- profiler back the way it was found, also on an error or when the test ends.
--
--   scriptProfile  ScriptProfilerService: which functions use the CPU. The raw
--                  profile can be megabytes and the bus is made of plugin
--                  settings, so it is summed up here and only a ranked list leaves.
--   frameCapture   MicroProfilerService: where frame time goes. Decoding a
--                  capture in Luau is about 100x slower than on the server, so
--                  the raw bytes are POSTed to the bridge and read there
--                  (src/micro-profiler.ts). Only the play SERVER can do this:
--                  clients may not make HTTP requests.

local HttpService = game:GetService("HttpService")
local Config = require(script.Parent.Config)

local Profilers = {}

-- What is running now, so Profilers.cancel() can stop it when the test ends.
local stopScriptProfile = nil
local stopFrameCapture = nil

local function failure(code, message, hint)
	return false, { code = code, message = message, hint = hint }
end

-- ---------------------------------------------------------------------------
-- Script profiler
-- ---------------------------------------------------------------------------

-- The engine default. 10000 is more exact but slows the game being measured.
local SAMPLES_PER_SECOND = 1000

local function round2(n)
	return math.floor(n * 100 + 0.5) / 100
end

local function descending(key)
	return function(a, b) return a[key] > b[key] end
end

local function firstN(list, n)
	return table.move(list, 1, math.min(n, #list), 1, {})
end

-- Sums a decoded profile (format: create.roblox.com/docs/studio/optimization/scriptprofiler).
-- Durations are microseconds and include callees; a node's own time is what its
-- children leave over. Ids are 1-based.
function Profilers.summarize(profile, opts)
	local functions = type(profile.Functions) == "table" and profile.Functions or {}
	local nodes = type(profile.Nodes) == "table" and profile.Nodes or {}
	local categories = type(profile.Categories) == "table" and profile.Categories or {}
	local filter = type(opts.filter) == "string" and opts.filter ~= "" and string.lower(opts.filter) or nil

	local function sourceOf(f)
		local s = f and f.Source
		if type(s) == "string" and s ~= "" and s ~= "[C]" and s ~= "GC" then return s end
		return nil
	end
	-- Flags bit 1 is IsPlugin; Studio's own plugins may only carry the builtin_ prefix.
	local function isPlugin(f)
		if bit32.band(tonumber(f.Flags) or 0, 2) ~= 0 then return true end
		return type(f.Source) == "string" and string.sub(f.Source, 1, 8) == "builtin_"
	end

	-- Own time per function, and per script with the engine calls it makes.
	local selfUs, scriptUs = {}, {}
	local function walk(nodeId, fnId, owner, depth)
		local node = nodes[nodeId]
		if type(node) ~= "table" or depth > 180 then return end
		local fn = functions[fnId]
		if fn then
			if isPlugin(fn) then owner = nil else owner = sourceOf(fn) or owner end
		end
		local own = tonumber(node.TotalDuration) or 0
		local childFns = type(node.FunctionIds) == "table" and node.FunctionIds or {}
		local childNodes = type(node.NodeIds) == "table" and node.NodeIds or {}
		for i, childId in ipairs(childNodes) do
			local child = nodes[childId]
			if type(child) == "table" then
				own -= tonumber(child.TotalDuration) or 0
				walk(childId, childFns[i], owner, depth + 1)
			end
		end
		own = math.max(0, own)
		if fnId then selfUs[fnId] = (selfUs[fnId] or 0) + own end
		if owner then scriptUs[owner] = (scriptUs[owner] or 0) + own end
	end

	local phases = {}
	for _, c in ipairs(categories) do
		local node = type(c) == "table" and nodes[c.NodeId]
		if type(node) == "table" then
			phases[#phases + 1] = { name = tostring(c.Name), ms = round2((tonumber(node.TotalDuration) or 0) / 1000) }
			walk(c.NodeId, nil, nil, 0)
		end
	end
	table.sort(phases, descending("ms"))

	local rows = {}
	for i, f in ipairs(functions) do
		if type(f) == "table" then
			local total = tonumber(f.TotalDuration) or 0
			local source = type(f.Source) == "string" and f.Source or nil
			local name = type(f.Name) == "string" and f.Name ~= "" and f.Name or "<anonymous>"
			if isPlugin(f) then
				continue -- Studio plugins, this one included: not the game
			elseif source == nil and (selfUs[i] or 0) <= 0 then
				-- A container ("main", "Script"), not code: its time is its children's.
				continue
			elseif total > 0 and (not filter or string.find(string.lower(name .. " " .. (source or "")), filter, 1, true)) then
				rows[#rows + 1] = {
					name = name,
					source = source,
					line = tonumber(f.Line),
					ms = round2(total / 1000),
					selfMs = round2((selfUs[i] or 0) / 1000),
				}
			end
		end
	end
	table.sort(rows, descending("ms"))

	local scripts = {}
	for source, us in pairs(scriptUs) do
		if us > 0 and (not filter or string.find(string.lower(source), filter, 1, true)) then
			scripts[#scripts + 1] = { name = source, ms = round2(us / 1000) }
		end
	end
	table.sort(scripts, descending("ms"))

	local limit = math.clamp(math.floor(tonumber(opts.limit) or 15), 1, 50)
	return {
		functions = firstN(rows, limit),
		functionCount = #rows,
		scripts = firstN(scripts, math.min(limit, 10)),
		phases = firstN(phases, 5),
	}
end

function Profilers.scriptProfile(args)
	if stopScriptProfile then
		return failure("profiler_busy", "A script profile is already running here; retry when it returns.")
	end
	local RunService = game:GetService("RunService")
	local okService, service = pcall(function() return game:GetService("ScriptProfilerService" :: any) end)
	if not okService or not service then
		return failure("profiler_unavailable", "ScriptProfilerService is not available: " .. tostring(service), "Update Roblox Studio.")
	end
	local seconds = math.clamp(tonumber(args.seconds) or 3, 0.1, 15)
	-- On a client the profiler only accepts the local player.
	local player = nil
	if not RunService:IsServer() then player = game:GetService("Players").LocalPlayer end

	local raw = nil
	local connection = nil
	local running = true
	local function stop()
		if not running then return end
		running = false
		if player then service:ClientStop(player) else service:ServerStop() end
	end
	stopScriptProfile = stop

	local startedAt, elapsed = os.clock(), 0
	local ok, err = pcall(function()
		connection = service.OnNewData:Connect(function(_, json)
			if raw == nil then raw = json end
		end)
		if player then service:ClientStart(player, SAMPLES_PER_SECOND) else service:ServerStart(SAMPLES_PER_SECOND) end
		startedAt = os.clock()
		task.wait(seconds)
		elapsed = os.clock() - startedAt
		stop()
		raw = nil -- only the data asked for next; the console's live view also fires this
		if player then service:ClientRequestData(player) else service:ServerRequestData() end
		local deadline = os.clock() + 5
		while raw == nil and os.clock() < deadline do task.wait(0.05) end
	end)
	pcall(stop)
	if connection then connection:Disconnect() end
	stopScriptProfile = nil

	if not ok then return failure("profiler_failed", tostring(err)) end
	if raw == nil then return failure("profiler_no_data", "ScriptProfilerService sent no data after the recording.") end
	local okJson, profile = pcall(function() return HttpService:JSONDecode(raw) end)
	if not okJson or type(profile) ~= "table" then
		return failure("profiler_bad_data", "The script profile could not be read (" .. #raw .. " bytes).")
	end
	local out = Profilers.summarize(profile, args)
	out.seconds = round2(elapsed)
	return true, out
end

-- ---------------------------------------------------------------------------
-- MicroProfiler
--
-- Roblox's LibMP is the documented client of MicroProfilerService, but its Luau
-- build is 3.3 MB of compiled WASM, nearly all of it for decoding. Recording needs
-- only a few control commands, so they are sent directly. Format (LibMP 1.1,
-- github.com/Roblox/libmp, src/mp_api/control_channel.cpp, MIT): a 32-byte
-- header, then a fixed struct.
-- ---------------------------------------------------------------------------

local CMD_ENABLE_PROFILER = 10
local CMD_ENABLE_CAPTURE = 20
local CMD_RESET_SLOT = 60
local CMD_STREAM_STOP = 10002
local CMD_STREAM_STATUS = 10004
local CMD_STREAM_START = 10006

local MAGIC = 0x46423041
local HEADER = 32
local RESPONSE_MAX = 4096
local LIVE_SLOT = 0
-- A stream's data trails the frame being rendered by 7 frames (measured by the
-- reference in Studio), and stopping drops what is not written yet.
local STREAM_TAIL_FRAMES = 8
-- base64 of this stays well under the bridge's 8 MB body limit.
local CHUNK_BYTES = 3 * 1024 * 1024

local ticket = 0

local function control(service, command, payload)
	ticket += 1
	local size = buffer.len(payload)
	local message = buffer.create(HEADER + size)
	buffer.writeu32(message, 4, MAGIC)
	buffer.writeu16(message, 8, command)
	buffer.writeu16(message, 10, 1) -- session
	buffer.writeu32(message, 12, ticket)
	buffer.writeu16(message, 16, 0x0401) -- block type; the bytes after it are request + raw
	buffer.writeu32(message, 20, 1)
	buffer.writeu32(message, 24, size)
	buffer.writeu32(message, 28, size)
	buffer.copy(message, HEADER, payload)
	local response = buffer.create(RESPONSE_MAX)
	local got = service:ProcessCommand(message, 0, HEADER + size, response, 0, RESPONSE_MAX)
	if got <= HEADER or buffer.readu32(response, 4) ~= MAGIC then return nil end
	if buffer.readu16(response, 8) ~= command or buffer.readu32(response, 12) ~= ticket then return nil end
	if buffer.readu8(response, 18) ~= 1 then return nil end -- not a response
	return response
end

local function controlBool(service, command, value)
	local payload = buffer.create(1)
	buffer.writeu8(payload, 0, value and 1 or 0)
	local response = control(service, command, payload)
	return response ~= nil and buffer.readu8(response, HEADER) ~= 0
end

local function controlU32(service, command, value)
	local payload = buffer.create(4)
	buffer.writeu32(payload, 0, value)
	local response = control(service, command, payload)
	return response ~= nil and buffer.readu8(response, HEADER) ~= 0
end

local function streamStatus(service)
	local response = control(service, CMD_STREAM_STATUS, buffer.create(1))
	if not response then return nil end
	return {
		active = buffer.readu8(response, HEADER) ~= 0,
		frame = buffer.readu32(response, HEADER + 8),
		kb = buffer.readu32(response, HEADER + 16),
		maxKb = buffer.readu32(response, HEADER + 20),
	}
end

-- An empty message asks for versions: data format, control channel, library,
-- library warning, error code. Returns why the profiler can't be used, or nil.
local function backendProblem(service)
	local response = buffer.create(RESPONSE_MAX)
	if service:ProcessCommand(buffer.create(1), 0, 0, response, 0, RESPONSE_MAX) ~= 20 then
		return "MicroProfilerService did not answer."
	end
	if buffer.readu32(response, 16) ~= 0 then
		return "The engine says MicroProfiler access is unavailable (error " .. buffer.readu32(response, 16) .. ")."
	end
	for offset = 0, 8, 4 do
		if bit32.rshift(buffer.readu32(response, offset), 16) ~= 1 then
			return "This Studio's MicroProfiler version is newer than this plugin understands."
		end
	end
	return nil
end

local function readSlot(service, slot)
	-- The live slot can change size while it is copied, which reads short.
	for _ = 1, 3 do
		local size = service:GetDataSize(slot)
		local data = buffer.create(size)
		if size == 0 or service:GetDataInRange(slot, 0, size, data, 0) == size then return data end
		task.wait()
	end
	return nil
end

-- The engine doesn't say whether capture is on. A paused one serves the same
-- cached frames on every read, so changing bytes mean someone is recording. Must
-- run before anything is enabled: enabling the profiler alone can start frames.
local function isRecording(service)
	local first = readSlot(service, LIVE_SLOT)
	for _ = 1, 3 do
		task.wait(0.1)
		local again = readSlot(service, LIVE_SLOT)
		if first and again and buffer.tostring(first) ~= buffer.tostring(again) then return true end
		first = first or again
	end
	return false
end

local function waitFor(seconds, done)
	local deadline = os.clock() + seconds
	while not done() do
		if os.clock() >= deadline then return false end
		task.wait()
	end
	return true
end

-- The play DM's plugin clone shares the edit one's settings, which hold the port
-- and token Transport connects with.
local function upload(plugin, uploadId, data)
	local EncodingService = game:GetService("EncodingService" :: any)
	local port = plugin:GetSetting("port")
	if type(port) == "number" then Config.setPort(port) end
	local headers = { ["Content-Type"] = "application/json" }
	local token = plugin:GetSetting("token")
	if type(token) == "string" and token ~= "" then headers["Authorization"] = "Bearer " .. token end

	local size = buffer.len(data)
	local count = math.max(1, math.ceil(size / CHUNK_BYTES))
	for index = 0, count - 1 do
		local length = math.min(CHUNK_BYTES, size - index * CHUNK_BYTES)
		local chunk = buffer.create(length)
		buffer.copy(chunk, 0, data, index * CHUNK_BYTES, length)
		local body = HttpService:JSONEncode({
			id = uploadId,
			index = index,
			count = count,
			data = buffer.tostring(EncodingService:Base64Encode(chunk)),
		})
		local problem = nil
		for attempt = 1, 2 do
			local ok, res = pcall(function()
				return HttpService:RequestAsync({ Url = Config.HOST .. "/upload", Method = "POST", Headers = headers, Body = body })
			end)
			if ok and res.Success then
				problem = nil
				break
			end
			problem = if ok then "HTTP " .. tostring(res.StatusCode) else tostring(res)
			if attempt == 1 then task.wait(0.5) end
		end
		if problem then return problem end
	end
	return nil
end

function Profilers.frameCapture(plugin, args)
	if stopFrameCapture then
		return failure("profiler_busy", "A frame capture is already running; retry when it returns.")
	end
	local okService, service = pcall(function() return game:GetService("MicroProfilerService" :: any) end)
	if not okService or not service then
		return failure("profiler_unavailable", "MicroProfilerService is not available: " .. tostring(service), "Update Roblox Studio.")
	end
	local seconds = math.clamp(tonumber(args.seconds) or 2, 0.2, 10)

	local slot, wasRecording, touched, streaming, ended = nil, false, false, false, false
	local function stop()
		if ended then return end
		ended = true
		-- Each on its own, so one failing doesn't leave the others running.
		if streaming then pcall(controlBool, service, CMD_STREAM_STOP, false) end
		if touched and not wasRecording then pcall(controlBool, service, CMD_ENABLE_CAPTURE, false) end
		if slot then pcall(controlU32, service, CMD_RESET_SLOT, slot) end
	end
	stopFrameCapture = stop

	local meta = { method = "stream", notes = {} }
	local data, problem = nil, nil
	local ok, err = pcall(function()
		-- A play DataModel that just started can need a moment.
		waitFor(2, function()
			problem = backendProblem(service)
			return problem == nil
		end)
		if problem then return end

		wasRecording = isRecording(service)
		if ended then return end
		touched = true
		controlBool(service, CMD_ENABLE_PROFILER, true)

		-- A stream keeps every frame; the live history only the last 11-256.
		-- Slots 1-4 are the user's own saved captures: only ever use an empty one.
		local status = streamStatus(service)
		if status and not status.active then
			for candidate = 4, 1, -1 do
				if service:GetDataSize(candidate) == 0 then
					slot = candidate
					break
				end
			end
			if slot then streaming = controlU32(service, CMD_STREAM_START, slot) end
		end
		if not wasRecording and not controlBool(service, CMD_ENABLE_CAPTURE, true) then
			problem = "The engine refused to start capturing."
			return
		end
		if streaming then
			local started = waitFor(1, function()
				status = streamStatus(service)
				return status ~= nil and status.active and status.frame > 0
			end)
			if started then
				meta.startFrame = status.frame
			else
				controlBool(service, CMD_STREAM_STOP, false)
				streaming = false
			end
		end

		local startedAt = os.clock()
		task.wait(seconds)
		meta.seconds = round2(os.clock() - startedAt)
		if ended then return end

		if streaming then
			status = streamStatus(service)
			if status and status.active then
				meta.stopFrame = status.frame
				waitFor(2, function()
					local now = streamStatus(service)
					return now == nil or not now.active or now.frame >= meta.stopFrame + STREAM_TAIL_FRAMES
				end)
			else
				meta.notes[#meta.notes + 1] = "The recording hit its size limit and ended early."
			end
			-- Finalized on the next frame flip, readable the frame after.
			controlBool(service, CMD_STREAM_STOP, false)
			waitFor(2, function()
				task.wait()
				local now = streamStatus(service)
				return now == nil or not now.active
			end)
			streaming = false
			task.wait()
			data = readSlot(service, slot)
		end
		if data == nil or buffer.len(data) == 0 then
			-- Before capture is switched off: a paused read can be stale.
			data = readSlot(service, LIVE_SLOT)
			meta.method = "history"
			meta.startFrame, meta.stopFrame = nil, nil
			meta.notes[#meta.notes + 1] =
				"No stream could be recorded, so this covers only the last frames Studio had kept."
		end
	end)
	stop()
	stopFrameCapture = nil

	if not ok then return failure("profiler_failed", tostring(err)) end
	if problem then return failure("profiler_unavailable", problem) end
	if data == nil or buffer.len(data) == 0 then
		return failure(
			"profiler_no_frames",
			"Studio drew no frames while capturing.",
			"Studio stops drawing while it is minimized or the screen is off. Bring it back and retry."
		)
	end
	meta.bytes = buffer.len(data)
	meta.leftRecording = wasRecording or nil
	meta.players = #game:GetService("Players"):GetPlayers()
	local okUpload, uploadProblem = pcall(upload, plugin, args.uploadId, data)
	if not okUpload or uploadProblem then
		return failure(
			"upload_failed",
			"The capture was recorded but could not be sent to the MCP server: " .. tostring(uploadProblem),
			"If another copy of the MCP server owns the port, it may be an older version: restart it."
		)
	end
	return true, meta
end

-- The test is ending: stop what is still recording. The MicroProfiler belongs to
-- the whole Studio process, so it would otherwise outlive the play DataModel.
function Profilers.cancel()
	if stopScriptProfile then pcall(stopScriptProfile) end
	if stopFrameCapture then pcall(stopFrameCapture) end
end

return Profilers
