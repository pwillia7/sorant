/**
 * How many runs one `/api/status` request may ask about: each is a history
 * lookup on the ComfyUI machine. Shared by the route, which refuses more, and
 * the client, which sends chunks of it (status-query.ts).
 */
export const MAX_STATUS_IDS = 25;
