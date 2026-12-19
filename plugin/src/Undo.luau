--!strict
-- Opens undo recordings that can only take back their own work.
--
-- Cancelling a recording rewinds to the last waypoint, and a plain run_code
-- edit never sets one. So one failed edit used to undo every unrecorded edit
-- since the last waypoint: 37 scripts in one go on 2026-12-19.
--
-- Only call this when a recording is about to open. SetWaypoint clears Redo,
-- even when nothing changed, and Redo is how such a loss gets recovered.

local ChangeHistoryService = game:GetService("ChangeHistoryService")

local Undo = {}

-- Closes off everything done so far as its own undo step.
function Undo.seal()
	if not ChangeHistoryService:IsRecordingInProgress() then
		ChangeHistoryService:SetWaypoint("Cubes MCP: earlier edits")
	end
end

-- Like TryBeginRecording: nil when another recording is already open.
function Undo.begin(label: string): string?
	Undo.seal()
	return ChangeHistoryService:TryBeginRecording(label)
end

return Undo
