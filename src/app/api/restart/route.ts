import { unauthorized } from "@/lib/auth";
import { getQueue, restartComfy } from "@/lib/comfy";
import { errorResponse } from "@/lib/errors";
import { ParamError } from "@/lib/params";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Restart ComfyUI, from the status panel. Refused while anything is running or
 * waiting: a restart drops the queue, and a run lost to a button press is
 * worse than a slow machine. The panel then watches /api/health until ComfyUI
 * answers again.
 */
export async function POST(request: Request) {
  const denied = unauthorized(request);
  if (denied) return denied;

  try {
    const queue = await getQueue();
    const running = queue.queue_running?.length ?? 0;
    const pending = queue.queue_pending?.length ?? 0;
    if (running + pending > 0) {
      throw new ParamError(
        `ComfyUI is busy (${running} running, ${pending} queued). Restart it once the queue is empty, or cancel what is in it first.`,
      );
    }
    await restartComfy();
    return Response.json({ restarting: true });
  } catch (error) {
    return errorResponse(error);
  }
}
