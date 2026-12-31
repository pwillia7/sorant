/**
 * Set on an error from /api/generate when the run is known not to be in
 * ComfyUI's queue: it was refused before being sent, or by ComfyUI itself.
 * Without it an error leaves that open — a request that timed out may have
 * been queued all the same — and the browser asks before calling it unsent.
 */
export const NOT_QUEUED_HEADER = "x-not-queued";
