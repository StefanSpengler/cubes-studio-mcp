--!nonstrict
-- Adapted from chrrxs/robloxstudio-mcp (MIT)
--
-- Which Studio window a DataModel belongs to.
--
-- Plugin settings are ONE store shared by every open Studio window, so
-- PlaytestBus puts its window's id in each key. The edit DataModel makes that id;
-- a play DataModel (the test's server and each client, which can be separate
-- processes) has to be told it:
--
--   1. A test started by the MCP server carries it in the test args, which only
--      that test's own DataModels can read.
--   2. Studio's own Play button passes no args. The edit DataModel sees
--      StudioTestService.EditModeActive go false and posts a ticket on a board in
--      the shared settings; the play server claims the one that fits its place.
--      Test args that are not a dictionary use a ticket too.
--   3. A test that does not flip EditModeActive leaves no ticket. Its server then
--      asks, and the idle windows of the same place answer with one.
--   4. The server leaves the id in ReplicatedStorage for its clients.
--
-- Two windows of one place that press Play together fit each other's tickets.
-- Then nothing is claimed: no bus is better than one wired to the wrong window.
--
-- A window can silently overwrite another window's settings write, so tickets are
-- published again every second and ignored once that stops.

local HttpService = game:GetService("HttpService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")
local StudioTestService = game:GetService("StudioTestService")

local PlaytestWindow = {}

-- The one key added to the caller's test args.
local ARGS_KEY = "__cubesMCP"
local BOARD_KEY = "__cubesMCP_tickets"
local ASK_KEY = "__cubesMCP_ask"
local CLAIM_KEY = "__cubesMCP_claim_"
-- Both names: a StringValue holding the window id.
local EDIT_MARKER = "__CubesMCPWindow"
local PLAY_MARKER = "__CubesMCPPlaytestWindow"

local BEAT_SECONDS = 1
local STALE_SECONDS = 5
local UNCLAIMED_SECONDS = 120
-- A ticket must be the only fit for this long, so a second window pressing Play
-- at the same moment is noticed.
local SETTLE_SECONDS = 1
local ASK_AFTER_SECONDS = 4
local WARN_AFTER_SECONDS = 15
-- A test asked for but never begun must not swallow a later press of Play.
local ARMED_SECONDS = 30

local _plugin = nil

local function get(key)
	local ok, value = pcall(function() return _plugin:GetSetting(key) end)
	return if ok then value else nil
end

local function set(key, value)
	pcall(function() _plugin:SetSetting(key, value) end)
end

local function getJson(key)
	local raw = get(key)
	if type(raw) ~= "string" or raw == "" then return nil end
	local ok, value = pcall(function() return HttpService:JSONDecode(raw) end)
	return if ok and type(value) == "table" then value else nil
end

local function fresh(entry)
	return type(entry) == "table" and type(entry.at) == "number" and math.abs(os.time() - entry.at) <= STALE_SECONDS
end

local function board()
	local out = {}
	for _, ticket in ipairs(getJson(BOARD_KEY) or {}) do
		if fresh(ticket) and type(ticket.id) == "string" and type(ticket.window) == "string" then
			out[#out + 1] = ticket
		end
	end
	return out
end

-- Puts `ticket` on the board, or with nil takes the one called `id` off it.
local function post(id, ticket)
	local list = {}
	local had = false
	for _, other in ipairs(board()) do
		if other.id == id then had = true else list[#list + 1] = other end
	end
	if ticket then
		ticket.at = os.time()
		list[#list + 1] = ticket
	elseif not had then
		return
	end
	set(BOARD_KEY, if #list > 0 then HttpService:JSONEncode(list) else nil)
end

function PlaytestWindow.bind(pluginInstance)
	_plugin = pluginInstance
end

-- Setting key of a window's ticket claim, for PlaytestBus to wipe.
function PlaytestWindow.claimKey(window)
	return CLAIM_KEY .. window
end

-- ---------------------------------------------------------------------------
-- Edit DataModel
-- ---------------------------------------------------------------------------

local editId = nil

-- This window's id. Kept in CoreGui, which outlives a plugin reload but is never
-- saved with the place or copied into a play DataModel, so a reload in the middle
-- of a playtest finds its bus again.
function PlaytestWindow.id()
	if editId then return editId end
	pcall(function()
		local CoreGui = game:GetService("CoreGui")
		local marker = CoreGui:FindFirstChild(EDIT_MARKER)
		if not marker then
			marker = Instance.new("StringValue")
			marker.Name = EDIT_MARKER
			marker.Value = HttpService:GenerateGUID(false)
			marker.Archivable = false
			marker.Parent = CoreGui
		end
		editId = marker.Value
	end)
	editId = editId or HttpService:GenerateGUID(false)
	return editId
end

-- Test args the MCP server just started a test with, until that test begins.
local armedAt = nil
local myTicket = nil

local function withdraw()
	local ticket = myTicket
	myTicket = nil
	if ticket then post(ticket.id, nil) end
end

local function postTicket(lifetime, answers)
	withdraw()
	local ticket = {
		id = HttpService:GenerateGUID(false),
		window = PlaytestWindow.id(),
		placeId = game.PlaceId,
		name = game.Name,
		answers = answers,
	}
	myTicket = ticket
	post(ticket.id, ticket)
	task.spawn(function()
		local deadline = os.clock() + lifetime
		while true do
			task.wait(BEAT_SECONDS)
			if myTicket ~= ticket then return end
			local claim = getJson(PlaytestWindow.claimKey(ticket.window))
			if (claim and claim.ticket == ticket.id) or os.clock() > deadline then
				withdraw()
				return
			end
			post(ticket.id, ticket)
		end
	end)
end

-- The test args to start a test with: the caller's own, plus this window's id.
-- Args that cannot carry a named key are passed as they are, with a ticket instead.
function PlaytestWindow.beginTest(testArgs)
	armedAt = os.clock()
	if testArgs == nil then testArgs = {} end
	if type(testArgs) == "table" and #testArgs == 0 then
		local out = table.clone(testArgs)
		out[ARGS_KEY] = { window = PlaytestWindow.id() }
		return out
	end
	postTicket(UNCLAIMED_SECONDS)
	return testArgs
end

-- The test never started, or is over.
function PlaytestWindow.endTest()
	armedAt = nil
	withdraw()
end

-- Watch for tests started from Studio's own buttons. `isLive` says whether this
-- window's play server bus is up.
function PlaytestWindow.watch(isLive)
	local function editMode()
		local ok, active = pcall(function() return (StudioTestService :: any).EditModeActive end)
		return if ok then active else nil
	end
	local function armed()
		return armedAt ~= nil and os.clock() - armedAt <= ARMED_SECONDS
	end
	local function began()
		local expected = armed()
		armedAt = nil
		if not expected then postTicket(UNCLAIMED_SECONDS) end
	end
	local conn
	pcall(function()
		conn = StudioTestService:GetPropertyChangedSignal("EditModeActive"):Connect(function()
			if editMode() == false then
				began()
			elseif armedAt == nil then
				-- Armed: a new test is already on its way, and this is the last one closing.
				withdraw()
			end
		end)
	end)
	-- Reloaded while a test that found no window yet is running.
	if editMode() == false and not isLive() then began() end

	local stopped = false
	task.spawn(function()
		local answered = nil
		while not stopped do
			task.wait(BEAT_SECONDS)
			local ask = getJson(ASK_KEY)
			if fresh(ask) and ask.id ~= answered and ask.placeId == game.PlaceId then
				if not (myTicket or armed() or isLive()) then
					answered = ask.id
					postTicket(UNCLAIMED_SECONDS, ask.id)
				end
			end
		end
	end)
	return function()
		stopped = true
		if conn then conn:Disconnect() end
		withdraw()
	end
end

-- ---------------------------------------------------------------------------
-- Play DataModels
-- ---------------------------------------------------------------------------

local function fromArgs()
	local ok, args = pcall(function() return StudioTestService:GetTestArgs() end)
	local mine = if ok and type(args) == "table" then args[ARGS_KEY] else nil
	return if type(mine) == "table" and type(mine.window) == "string" then mine.window else nil
end

local function fromMarker()
	local marker = ReplicatedStorage:FindFirstChild(PLAY_MARKER)
	return if marker and marker:IsA("StringValue") and marker.Value ~= "" then marker.Value else nil
end

-- The tickets this play server could belong to.
local function fitting(me)
	local played, answers = {}, {}
	for _, ticket in ipairs(board()) do
		local claim = getJson(PlaytestWindow.claimKey(ticket.window))
		local taken = claim and claim.ticket == ticket.id and claim.by ~= me
		if ticket.placeId == game.PlaceId and not taken then
			if ticket.answers == nil then
				played[#played + 1] = ticket
			elseif ticket.answers == me then
				answers[#answers + 1] = ticket
			end
		end
	end
	-- A window that saw its own Play begin beats one that only answered.
	local list = if #played > 0 then played else answers
	local named = {}
	for _, ticket in ipairs(list) do
		if ticket.name == game.Name then named[#named + 1] = ticket end
	end
	-- The name only counts when it tells some of them apart.
	return if #named > 0 then named else list
end

local function claimTicket()
	local me = HttpService:GenerateGUID(false)
	local startedAt = os.clock()
	local settling, settlingSince = nil, 0
	local askedAt = -math.huge
	local warned = false
	while RunService:IsRunning() do
		local now = os.clock()
		local list = fitting(me)
		local only = if #list == 1 then list[1] else nil
		if not only then
			settling = nil
		elseif settling ~= only.id then
			settling, settlingSince = only.id, now
		elseif now - settlingSince >= SETTLE_SECONDS then
			local key = PlaytestWindow.claimKey(only.window)
			set(key, HttpService:JSONEncode({ ticket = only.id, by = me }))
			task.wait(0.25)
			local claim = getJson(key)
			if claim and claim.ticket == only.id and claim.by == me then return only.window end
			settling = nil
		end
		if #list == 0 and now - startedAt >= ASK_AFTER_SECONDS and now - askedAt >= BEAT_SECONDS then
			askedAt = now
			set(ASK_KEY, HttpService:JSONEncode({ id = me, placeId = game.PlaceId, at = os.time() }))
		end
		if not warned and now - startedAt >= WARN_AFTER_SECONDS then
			warned = true
			warn(
				if #list > 1
					then "[Cubes MCP] several windows of this place started a playtest together, so this one is not connected. Stop it and press Play again."
					else "[Cubes MCP] no Studio window claims this playtest, so MCP tools cannot reach it. Restart Studio if the plugin was just updated."
			)
		end
		task.wait(0.25)
	end
	return nil
end

-- The id of the edit window this play server belongs to. Yields; nil when the
-- test ended before that was known.
function PlaytestWindow.resolveServer()
	local window = fromArgs() or fromMarker() or claimTicket()
	if window and not fromMarker() then
		-- Runtime only: a play DataModel is thrown away, never saved.
		pcall(function()
			local marker = Instance.new("StringValue")
			marker.Name = PLAY_MARKER
			marker.Value = window
			marker.Archivable = false
			marker.Parent = ReplicatedStorage
		end)
	end
	return window
end

function PlaytestWindow.resolveClient()
	while RunService:IsRunning() do
		local window = fromArgs() or fromMarker()
		if window then return window end
		task.wait(0.25)
	end
	return nil
end

return PlaytestWindow
