import { unauthorized } from "@/lib/auth";
import { cancelPrompt, getHistoryEntry, getQueue, queueItems } from "@/lib/comfy";
import { errorResponse } from "@/lib/errors";
import { graphOf, livePasses, runKey } from "@/lib/meta-batch";
import { ParamError } from "@/lib/params";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * How many times a batched run's passes are looked for. VHS can queue the next
 * pass while this one is being cancelled, so once is not always enough.
 */
const ROUNDS = 3;

/**
 * Stop a generation, whether it is running or still waiting in the queue.
 *
 * `cancelled` is true only when ComfyUI took the cancel of something live, not
 * because a pass was found. False means there was nothing left to cancel, and
 * a failure of any part is an error: the client goes on tracking the run
 * through both, and its status settles how it ended.
 */
export async function POST(request: Request) {
  const denied = unauthorized(request);
  if (denied) return denied;

  try {
    const { promptId } = (await request.json()) as { promptId?: string };
    if (!promptId) throw new ParamError("promptId is required.");

    // A batched run is several prompts, and the one this app submitted may be
    // long finished. Find what the run is called — from the queue while its
    // first slice is still there, from history once it is not — and stop
    // every pass of it, not just the id the client holds. See meta-batch.ts.
    const queue = await getQueue();
    const own = queueItems(queue).find((item) => item[1] === promptId);
    const key = runKey(graphOf(own ?? (await getHistoryEntry(promptId))?.prompt));

    let cancelled = await cancelPrompt(promptId);
    const asked = new Set<unknown>([promptId]);
    for (let round = 0; key && round < ROUNDS; round += 1) {
      const passes = livePasses(await getQueue(), key)
        .map((item) => item[1])
        .filter((id): id is string => typeof id === "string" && !asked.has(id));
      if (passes.length === 0) break;
      for (const id of passes) {
        asked.add(id);
        cancelled = (await cancelPrompt(id)) || cancelled;
      }
    }
    return Response.json({ cancelled });
  } catch (error) {
    return errorResponse(error);
  }
}
