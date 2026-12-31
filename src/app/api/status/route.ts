import { unauthorized } from "@/lib/auth";
import {
  collectOutputs,
  ComfyError,
  getHistoryEntries,
  getHistoryEntry,
  getQueue,
  outputKind,
  type ComfyFileRef,
  type ComfyHistoryEntry,
  type ComfyQueue,
} from "@/lib/comfy";
import { errorResponse } from "@/lib/errors";
import {
  followRun,
  graphOf,
  HISTORY_WINDOW,
  isUnfinishedBatch,
  runKey,
} from "@/lib/meta-batch";
import { ParamError } from "@/lib/params";
import { MAX_STATUS_IDS } from "@/lib/status-limit";
import { briefsFrom } from "@/lib/workflows/brief";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export type GenerationState =
  | "queued"
  | "running"
  | "done"
  | "error"
  | "unknown";

export interface StatusPayload {
  state: GenerationState;
  /** 0-based position in the pending queue; null when running or finished. */
  queuePosition: number | null;
  outputs: Array<ComfyFileRef & { url: string }>;
  error?: string;
  /**
   * With `error`: the run was stopped rather than failing. What tells a cancel
   * that worked from a render that broke while it was being cancelled.
   */
  interrupted?: true;
  /**
   * What each director wrote, by title, once the run is finished. On a failed
   * run too, where it is often the explanation — a brief that came back as a
   * refusal is a run that rendered something nobody asked for.
   */
  briefs?: Record<string, string>;
  /**
   * When ComfyUI finished the run, by its own clock, in ms. What a run this
   * device lost track of is stamped with when a later check catches up with it
   * — the moment of asking would count the whole outage as render time.
   */
  finishedAt?: number;
}

/** Build the proxied URL the <video> element will actually load. */
function mediaUrl(ref: ComfyFileRef): string {
  const query = new URLSearchParams({
    filename: ref.filename,
    subfolder: ref.subfolder ?? "",
    type: ref.type || "output",
  });
  return `/api/media?${query}`;
}

/**
 * ComfyUI reports failures as ["execution_error", { exception_message, ... }]
 * tuples in the history status. Pull out the first useful message.
 */
function extractError(entry: ComfyHistoryEntry): string | undefined {
  const messages = entry.status?.messages;
  if (!Array.isArray(messages)) return undefined;

  for (const message of messages) {
    if (!Array.isArray(message) || message[0] !== "execution_error") continue;
    const detail = message[1] as
      | { exception_message?: string; node_type?: string; node_id?: string }
      | undefined;
    if (!detail) continue;

    const where = detail.node_type
      ? ` in ${detail.node_type}${detail.node_id ? ` (node ${detail.node_id})` : ""}`
      : "";
    return `${detail.exception_message ?? "Execution failed"}${where}`;
  }

  return undefined;
}

/** A prompt that was cut off rather than failing: ["execution_interrupted", …]. */
function wasInterrupted(entry: ComfyHistoryEntry): boolean {
  const messages = entry.status?.messages;
  return (
    Array.isArray(messages) &&
    messages.some(
      (message) => Array.isArray(message) && message[0] === "execution_interrupted",
    )
  );
}

/** Why a run that did not succeed ended, or null for one that did. */
function endedBadly(entry: ComfyHistoryEntry): Pick<StatusPayload, "error" | "interrupted"> | null {
  const failure = extractError(entry);
  if (failure) return { error: failure };
  if (wasInterrupted(entry)) {
    return { error: "The run was stopped before it finished.", interrupted: true };
  }
  // No message to quote, but ComfyUI marked it failed all the same.
  if (entry.status?.status_str === "error") {
    return { error: "The workflow failed while executing." };
  }
  return null;
}

/** The timestamp ComfyUI put on the message that ended the run, if any. */
function finishedAtOf(entry: ComfyHistoryEntry): number | undefined {
  const messages = entry.status?.messages;
  if (!Array.isArray(messages)) return undefined;
  for (const message of messages) {
    if (!Array.isArray(message)) continue;
    if (!/^execution_(success|error|interrupted)$/.test(String(message[0]))) continue;
    const stamp = (message[1] as { timestamp?: unknown } | undefined)?.timestamp;
    if (typeof stamp === "number" && Number.isFinite(stamp)) return stamp;
  }
  return undefined;
}

/** Queue entries are positional arrays; the prompt id sits at index 1. */
function promptIdOf(entry: unknown): string | undefined {
  return Array.isArray(entry) ? (entry[1] as string | undefined) : undefined;
}

/** How long an answer may take in all: inside `maxDuration`, so there is one. */
const ANSWER_WITHIN_MS = 27_000;
/** How long ComfyUI gets for any one question. */
const LOOKUP_MS = 20_000;
/** How many history lookups go to ComfyUI at once. It answers them one by one anyway. */
const LOOKUPS_AT_ONCE = 8;

/** What one request to this route has read, shared by the ids in it. Never kept past it. */
interface Snapshot {
  queue: ComfyQueue;
  /** Where each live prompt is, by id. */
  live: Map<string, StatusPayload>;
  /** The recent history, read once, the first time something needs it. */
  recent: () => Promise<Record<string, ComfyHistoryEntry>>;
  /** What a lookup may still take. Throws once there is no time for another. */
  timeLeft: () => number;
}

async function takeSnapshot(): Promise<Snapshot> {
  const deadline = Date.now() + ANSWER_WITHIN_MS;
  const timeLeft = () => {
    const left = deadline - Date.now();
    if (left <= 0) throw new ComfyError("ComfyUI took too long to say how every run is going.", 502);
    return Math.min(LOOKUP_MS, left);
  };
  const queue = await getQueue();

  const live = new Map<string, StatusPayload>();
  // In run order. ComfyUI hands the pending list back in its heap's order,
  // which is not the order it will run them in — with a dozen music video
  // scenes queued, the seventh read as twelfth. Each item leads with the number
  // it runs by.
  [...(queue.queue_pending ?? [])]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .forEach((item, queuePosition) => {
      const id = promptIdOf(item);
      if (id && !live.has(id)) live.set(id, { state: "queued", queuePosition, outputs: [] });
    });
  for (const item of queue.queue_running ?? []) {
    const id = promptIdOf(item);
    if (id) live.set(id, { state: "running", queuePosition: null, outputs: [] });
  }

  let recent: ReturnType<Snapshot["recent"]> | undefined;
  return { queue, live, timeLeft, recent: () => (recent ??= (async () => getHistoryEntries(HISTORY_WINDOW, timeLeft()))()) };
}

/**
 * Resolve one prompt against an already-taken snapshot, so a batch costs a
 * single /queue call rather than one per job.
 *
 * The queue first. ComfyUI moves a prompt from running to its history in one
 * step, under a lock, so one that is in the queue has no result to look up. The
 * snapshot is a moment old by the time it is used: a run that ended since reads
 * as running until the next poll. One that is *not* in it is looked up after,
 * never before, so a run that ended in between is found.
 */
async function statusFor(promptId: string, snapshot: Snapshot): Promise<StatusPayload> {
  const live = snapshot.live.get(promptId);
  if (live) return live;

  let entry = await getHistoryEntry(promptId, snapshot.timeLeft());

  // The first slice of a batched run, which finishes long before the run
  // does. The rest of the run carries on under prompt ids this app never saw,
  // so it is followed by what they share instead. See meta-batch.ts.
  if (entry && isUnfinishedBatch(entry) && !extractError(entry)) {
    const key = runKey(graphOf(entry.prompt));
    if (key) {
      const run = await followRun(key, snapshot.queue, snapshot.recent);
      if (run.state === "running") {
        return { state: "running", queuePosition: null, outputs: [] };
      }
      if (run.state === "stopped") {
        return {
          state: "error",
          queuePosition: null,
          outputs: [],
          error: `The run stopped after ${run.passes} of its batches without finishing the file — it was interrupted, or ComfyUI restarted.`,
          interrupted: true,
        };
      }
      // An interrupted pass records no error, only that it stopped — which
      // for a run is the end of it: nothing is queued behind it to finish.
      if (wasInterrupted(run.entry)) {
        return {
          state: "error",
          queuePosition: null,
          outputs: [],
          error: "The run was stopped partway through, so its file was never finished.",
          interrupted: true,
        };
      }
      entry = run.entry;
    }
  }

  if (entry) {
    const briefs = briefsFrom(entry);
    const finishedAt = finishedAtOf(entry);

    // How it ended before what it left: a run that failed or was stopped still
    // reports whatever its loaders read and anything it had already saved.
    const ended = endedBadly(entry);
    if (ended) {
      return { state: "error", queuePosition: null, outputs: [], ...ended, briefs, finishedAt };
    }

    const files = collectOutputs(entry);
    const saves = savesAFile(entry);
    const saved = files.filter((ref) => outputKind(ref) === "saved");
    // A tool that saves nothing on purpose has its preview for a result. One
    // that was meant to save has not finished for having previewed something.
    const outputs =
      saved.length > 0 || saves ? saved : files.filter((ref) => outputKind(ref) === "preview");

    if (outputs.length > 0) {
      return {
        state: "done",
        queuePosition: null,
        outputs: outputs.map((ref) => ({ ...ref, url: mediaUrl(ref) })),
        briefs,
        finishedAt,
      };
    }

    // A graph whose only product is text — the music video's planner — is
    // finished when its director has written. Told apart by what was queued:
    // no node in it saves a file, so nothing was ever going to come back but
    // the brief.
    if (entry.status?.completed && Object.keys(briefs).length > 0 && !saves) {
      return { state: "done", queuePosition: null, outputs: [], briefs, finishedAt };
    }

    // A completed prompt with nothing to show means the graph has no save
    // node wired to an output, which is a workflow bug worth naming.
    if (entry.status?.completed) {
      return {
        state: "error",
        queuePosition: null,
        outputs: [],
        briefs,
        error:
          "The workflow finished but produced no file. Check that a save node (SaveVideo, SaveWEBM or VHS_VideoCombine) is connected in the graph.",
      };
    }
  }

  // Not in history and not in the queue. Usually a race right after
  // submitting; the client keeps polling for a short grace period.
  return { state: "unknown", queuePosition: null, outputs: [] };
}

export async function GET(request: Request) {
  const denied = unauthorized(request);
  if (denied) return denied;

  try {
    const search = new URL(request.url).searchParams;
    const single = search.get("promptId");
    const batch = search.get("promptIds");

    if (!single && !batch) {
      throw new ParamError("promptId or promptIds is required.");
    }

    const ids = [...new Set((batch ?? "").split(",").map((id) => id.trim()).filter(Boolean))];
    // Said rather than cut short: an id dropped without a word looks to its
    // asker like a run nobody has heard of. The app sends chunks of this size.
    if (!single && ids.length > MAX_STATUS_IDS) {
      throw new ParamError(
        `At most ${MAX_STATUS_IDS} promptIds can be asked about at once; got ${ids.length}. Send them in batches.`,
        "promptIds",
      );
    }

    // One queue read serves every id in the request.
    const snapshot = await takeSnapshot();

    if (single) {
      return Response.json(await statusFor(single, snapshot));
    }

    // One lookup failing is that id's alone. It is named in `unanswered`, not
    // called unknown: "could not ask" and "no record of it" are different
    // answers, and a caller may send a run again on the second.
    const answers = await settleSome(ids, (id) => statusFor(id, snapshot));
    const statuses: Record<string, StatusPayload> = {};
    const unanswered: string[] = [];
    let cause: unknown;
    answers.forEach((answer, index) => {
      if (answer.status === "fulfilled") {
        statuses[ids[index]] = answer.value;
        return;
      }
      unanswered.push(ids[index]);
      cause = answer.reason;
      if (!(cause instanceof ComfyError)) console.error("Could not read a run's status:", cause);
    });
    if (unanswered.length > 0 && unanswered.length === ids.length) throw cause;

    return Response.json({ statuses, unanswered });
  } catch (error) {
    return errorResponse(error);
  }
}

/**
 * `Promise.allSettled`, {@link LOOKUPS_AT_ONCE} at a time. It starts somewhere
 * else in the list each time, so that when ComfyUI is too slow for all of them
 * it is not always the same ones that go without.
 */
async function settleSome<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  const offset = Math.floor(Math.random() * items.length);
  let taken = 0;
  await Promise.all(
    Array.from({ length: Math.min(LOOKUPS_AT_ONCE, items.length) }, async () => {
      while (taken < items.length) {
        const index = (offset + taken++) % items.length;
        [results[index]] = await Promise.allSettled([work(items[index])]);
      }
    }),
  );
  return results;
}

/** Node classes that write a file: every core Save*, and VHS's combine unless it is told not to. */
const SAVES = /^Save|^VHS_VideoCombine$/;

/** Whether the graph a history entry ran has anything in it that saves a file. */
function savesAFile(entry: ComfyHistoryEntry): boolean {
  const queued = Array.isArray(entry.prompt)
    ? (entry.prompt[2] as Record<string, { class_type?: string; inputs?: Record<string, unknown> }> | undefined)
    : undefined;
  // Unknown is treated as "it does", which keeps the old, stricter answer.
  if (!queued) return true;
  return Object.values(queued).some(
    (node) => SAVES.test(node.class_type ?? "") && node.inputs?.save_output !== false,
  );
}
