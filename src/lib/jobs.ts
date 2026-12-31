"use client";

import { EARLIEST_LOCAL_DIRECTOR } from "@/lib/workflows/local-director";
import type { ParamValue } from "@/lib/workflows/types";

/**
 * A submitted generation, tracked from queue to result and kept afterwards as
 * history.
 *
 * Only the reference is stored, never the video itself: the file lives on the
 * ComfyUI box and is streamed through /api/media on demand. localStorage holds
 * a few megabytes at best, so storing media here would blow the budget after a
 * couple of clips. The trade is that history entries go dead if ComfyUI's
 * output directory is cleared.
 */

export type JobPhase =
  | "queued"
  | "running"
  | "done"
  | "error"
  | "cancelled"
  | "unknown";

export interface JobOutput {
  url: string;
  filename: string;
  subfolder: string;
  type: string;
  /**
   * What ComfyUI measured of a saved video, passed through from its history
   * as it is. Core's SaveVideo writes it; VHS's combine does not.
   */
  metadata?: { duration?: number; frame_count?: number; fps?: number };
}

export interface Job {
  promptId: string;
  workflowId: string;
  workflowName: string;
  /** Kept for the history list, where the prompt is the only useful label. */
  prompt: string;
  /**
   * The generation whose clip this one was made from — remixed or extended.
   * Lets the history show a clip and what came out of it as one family rather
   * than as unrelated entries that happen to sit near each other.
   */
  derivedFrom?: string;
  /**
   * Whether the turbo LoRA was spliced in. Recorded because it changes how
   * long the run takes by a factor, so mixing the two modes together would
   * teach the estimate a median that describes neither.
   */
  turbo?: boolean;
  /**
   * Which single-node switches were on, by id. Recorded for the same reason as
   * turbo: each sits in front of the sampler, so each changes what a run costs,
   * and the estimate is only honest if it is learned from runs made the same
   * way.
   */
  patches?: string[];
  /**
   * Whether the brief was written on the ComfyUI machine rather than by the
   * gateway. In `modeKey` for the reason turbo is: it adds time to every run,
   * so an estimate pooling the two would describe neither.
   */
  localDirector?: boolean;
  /**
   * Which local model, by id, where `localDirector` is set. In `modeKey` too:
   * the 27B takes twice Gemma's time. Absent on runs from before there was a
   * choice, which were Gemma's.
   */
  localModel?: string;
  /**
   * The value of the workflow's `estimateBy` control, where it has one —
   * Upscale's upscaler. In `modeKey` for the same reason: the same workflow at
   * seconds and at most of an hour, pooled, describes neither.
   */
  variant?: string;
  /**
   * What the director wrote, by what it was writing — the brief the video model
   * was actually given, which nothing else on the job records. Absent on a run
   * written as typed, and on anything from before it was kept.
   */
  briefs?: Record<string, string>;
  /**
   * What each content-LoRA switch actually applied, by patch id: which entry,
   * which file, at what strength, on which checkpoint.
   *
   * Recorded for the same reason `patches` is, and it matters more: two takes
   * with the same switches on can differ by which LoRA, how strong, and which
   * checkpoint, none of which the run's name shows. `file` and `base.file` are
   * what the run detail displays, since a filename keeps meaning the same after
   * the list behind the switch changes; `choice` and `base.alternate` are what
   * Reuse settings puts back, because the browser never sees a filename and
   * cannot work the controls out of one.
   *
   * Not in `modeKey`: which LoRA and which checkpoint do change what a run
   * costs, but splitting an already-narrow bucket by them would buy a worse
   * estimate than pooling them.
   */
  loras?: Record<
    string,
    {
      choice?: string;
      file?: string;
      strength?: number;
      /** The trigger text put in front of the prompt, and which tier it was. */
      prompt?: { text: string; tier?: string };
      base?: { file: string; alternate: boolean };
    }
  >;
  hasAudio: boolean;
  /**
   * The music video this run is a part of, and which part. A music video is
   * dozens of runs — a plan, a take per scene and any redos, a join, an
   * upscale per scene and a join of those — and the history shows them as one
   * entry with sections rather than as a tree of "made from" links, which
   * nested upscales two levels under scenes and scattered queued runs across
   * every level of it.
   */
  musicVideo?: MusicVideoTag;
  /**
   * Marked by the user as worth keeping. Purely an organising flag — it sorts
   * the entry into its own section at the top of the history and protects it
   * from the bulk clears and from eviction, but changes nothing about the file
   * itself, which is on the ComfyUI box either way.
   */
  favorite?: boolean;
  submittedAt: number;
  /**
   * When ComfyUI actually started rendering, as opposed to when it accepted
   * the job. With a queue these diverge, and mixing them up would make the
   * progress bar and every learned estimate include time spent waiting.
   */
  startedAt?: number;
  completedAt?: number;
  phase: JobPhase;
  queuePosition: number | null;
  outputs: JobOutput[];
  error?: string;
  /**
   * Given up on because the server stopped answering, not because the run
   * failed — it may well have finished on the box. See `lostTrackOf`.
   */
  lostContact?: boolean;
  /**
   * A cancel someone asked for that has not settled. The run stays in flight,
   * and polled, until ComfyUI's own answer says how it ended: it may finish
   * first, or the cancel may never have arrived. Gone once it has ended.
   *
   * - `pending`: asked, no answer yet.
   * - `accepted`: ComfyUI took it. A running prompt still has to stop.
   * - `failed`: it did not work, for the reason in `error`, and can be asked
   *   for again. Kept because one that timed out may have landed all the same.
   */
  cancelRequest?: CancelRequest;
  /** Its output was found on the box after the fact rather than reported. */
  recovered?: boolean;
  /**
   * The `filename_prefix` a batched run — an upscale — writes its file under,
   * unique to the run. Its prompt id dies with ComfyUI's history; this names
   * the file it leaves behind. See `recoverUpscales`.
   */
  runKey?: string;
  resolved: Record<string, ParamValue>;
  estimatedSeconds: number | null;
}

/** See `Job.cancelRequest`. */
export interface CancelRequest {
  state: "pending" | "accepted" | "failed";
  /** When it got to this state. */
  at: number;
  error?: string;
}

/** See `Job.musicVideo`. */
export interface MusicVideoTag {
  projectId: string;
  part: MusicVideoPart;
  /** Which scene, from 0, for a scene take or a scene's upscale. */
  scene?: number;
  /** The idea the video was planned from, as the entry's heading. */
  title?: string;
  /** How many scenes the video has, so the entry can say how far it has got. */
  scenes?: number;
  /**
   * Set on a multi-scene video's runs, and on a long Character swap's, whose
   * "scenes" are the segments of one clip (use-long-swap.ts). A music video's
   * runs have none. A long Remix's are "remix" and a long H3 Voice swap's
   * "voice" (use-clip-chain.ts).
   */
  kind?: "story" | "swap" | "remix" | "voice";
}

/** "voice": a long Character swap's sound, given a new voice once for both of its joins. */
export type MusicVideoPart = "plan" | "scene" | "join" | "upscale" | "upscaled-join" | "voice";

const STORAGE_KEY = "sorant-jobs";

/**
 * How much of `localStorage` the history may take, in characters of JSON.
 *
 * A budget rather than a count of runs, because a run is not a fixed size and
 * the count was answering the wrong question. What is stored per generation is
 * its references and the settings it was made with — no media, see above — and
 * that comes to roughly 0.8–1.3KB for an ordinary prompt and about 17KB for one
 * written to the 8000-character limit. A flat cap of fifty was therefore
 * somewhere between 40KB and 800KB depending on how much people type, which is
 * to say it was not a storage limit at all; it was a guess that cost most users
 * their history at around 1% of what the browser would have held.
 *
 * 2M characters is about as far as this can honestly go, and the reason is the
 * unit. An origin gets around 5MB, but browsers meter that in UTF-16 code
 * units — two bytes a character — so the real ceiling is nearer 2.5M
 * characters for everything this app stores, params included. A budget of
 * "5MB" would therefore ask for roughly twice the quota and be refused, which
 * is a worse failure than a smaller history: every write would fall down the
 * ladder in `writeJobs` before it stuck.
 *
 * At that size it holds around 1800 ordinary generations, and degrades the
 * right way — someone who writes enormous prompts keeps fewer of them rather
 * than getting a broken write.
 *
 * Compute is no longer the argument against a big history, but it was: this
 * blob used to be stringified on every poll tick, so its size was paid every
 * 1.5 seconds for as long as a render ran. A tick that changes nothing now
 * returns the same array and writes nothing at all — see the poll in
 * use-jobs.ts — so the cost is paid when something actually happens. What is
 * left is a parse on load, a few milliseconds at this size.
 *
 * Unlimited is not on the table whatever the compute: `localStorage` writes are
 * synchronous and block the main thread, and past the quota they throw. A cap
 * is what keeps the failure "the oldest entries went" instead of "history
 * silently stopped saving".
 */
const MAX_HISTORY_CHARS = 2_000_000;
/** A job still unresolved after this long is not coming back. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export function isActive(job: Job): boolean {
  return job.phase === "queued" || job.phase === "running";
}

/** Whether a cancel is under way: asked for, and not known to have failed. */
export function isCancelling(job: Job): boolean {
  return isActive(job) && job.cancelRequest !== undefined && job.cancelRequest.state !== "failed";
}

/**
 * A run ended by the cancel someone asked for. The sign is either ComfyUI
 * recording it as interrupted, or having no record of it: a prompt taken out
 * of the queue before it started leaves none.
 */
export function cancelledJob(job: Job, now = Date.now()): Job {
  return {
    ...job,
    phase: "cancelled",
    queuePosition: null,
    completedAt: now,
    error: undefined,
    lostContact: undefined,
    cancelRequest: undefined,
  };
}

export function isFavorite(job: Job): boolean {
  return job.favorite === true;
}

/**
 * Whether this run is one to offer a second attempt at.
 *
 * `error` and nothing else. A failure is the case where running the same thing
 * again is a reasonable next move and often the whole fix — the box was
 * offline, it ran out of memory, the rewrite call fell over — and it is the one
 * phase that left nothing behind, so there is nothing to lose by asking again.
 *
 * Not `cancelled`: stopping a run is a decision, and a button that undoes it
 * one click away from the one that made it is a button pressed by accident.
 * Not `unknown` either, which is the phase for a job this device lost track of
 * — it may well still be rendering on the box, and re-queueing it would put the
 * same work through a GPU that is already doing it.
 */
export function isRetryable(job: Job): boolean {
  return job.phase === "error";
}

/**
 * Whether this device stopped hearing about the run without ComfyUI ever
 * saying it failed: abandoned when the server went quiet, or `unknown` because
 * ComfyUI restarted and forgot it. Either may have finished and left a file.
 *
 * The error text covers runs abandoned before `lostContact` was recorded.
 */
export function lostTrackOf(job: Job): boolean {
  return (
    job.phase === "unknown" ||
    (job.phase === "error" &&
      (job.lostContact === true || /failed status checks/.test(job.error ?? "")))
  );
}

/**
 * A run this device lost track of, brought up to date by asking ComfyUI about
 * it again. See `useJobs().recheckLost`.
 *
 * The usual way to lose one is the connection, not the box: the tab stayed
 * open while the internet went, the poll loop gave up, and the run carried on
 * and finished. ComfyUI's history still has it under the same prompt id until
 * it restarts, so asking again is the whole recovery — no matching files to
 * runs, which only the music video needs, for runs a restart did forget.
 *
 * What ComfyUI says is authoritative, so the answer replaces the lost state
 * outright: a finished run gets its outputs, a failed one its real error, and
 * one still queued or running goes back to being polled. An `unknown` answer
 * changes nothing — the run stays as it was, with its Try again button, and
 * the music video's file search is still there for it. Unless someone had
 * cancelled it: then being gone is what they asked for, and it must not be
 * taken for a lost run to send again.
 *
 * The finish time is ComfyUI's, held between submitting and now so another
 * machine's clock cannot put it somewhere impossible. The moment of asking
 * would count the outage as render time and teach the estimate a lie.
 */
export function applyRecheck(
  job: Job,
  status: RecheckStatus | undefined,
  now = Date.now(),
): Job {
  if (!status || !lostTrackOf(job)) return job;
  if (job.cancelRequest && (status.interrupted || status.state === "unknown")) {
    return cancelledJob(job, now);
  }
  const cleared = {
    ...job,
    queuePosition: null,
    error: undefined,
    lostContact: undefined,
    recovered: undefined,
  };
  const finished = Math.min(now, Math.max(job.submittedAt, status.finishedAt ?? now));

  switch (status.state) {
    case "done":
      return {
        ...cleared,
        phase: "done",
        cancelRequest: undefined,
        outputs: status.outputs,
        briefs: status.briefs ?? job.briefs,
        completedAt: finished,
      };
    case "error":
      return {
        ...cleared,
        phase: "error",
        cancelRequest: undefined,
        outputs: [],
        error: status.error ?? "The workflow failed while executing.",
        briefs: status.briefs ?? job.briefs,
        completedAt: finished,
      };
    case "running":
    case "queued":
      return {
        ...cleared,
        phase: status.state,
        queuePosition: status.queuePosition,
        completedAt: undefined,
        startedAt:
          status.state === "running" ? (job.startedAt ?? now) : job.startedAt,
      };
    default:
      return job;
  }
}

/** The part of `/api/status`'s answer a recheck reads. */
export interface RecheckStatus {
  state: "queued" | "running" | "done" | "error" | "unknown";
  queuePosition: number | null;
  outputs: JobOutput[];
  error?: string;
  interrupted?: true;
  briefs?: Record<string, string>;
  finishedAt?: number;
}

/**
 * Whether this run is one to offer another take of — the same settings, new
 * noise. Only a finished one: it is the phase with a result worth repeating,
 * where a failure gets `isRetryable`'s exact repeat instead.
 */
export function isRerunnable(job: Job): boolean {
  return job.phase === "done";
}

/**
 * The favourited entries and everything else, each in the order they arrived.
 *
 * Lifted out rather than merely sorted to the top: an entry appears in the
 * favourites section *instead of* under its day, so the same generation is
 * never on screen twice and a day's Download and Delete act on exactly the rows
 * that day is showing.
 */
export function partitionFavorites(jobs: Job[]): {
  favorites: Job[];
  rest: Job[];
} {
  const favorites: Job[] = [];
  const rest: Job[] = [];
  for (const job of jobs) (isFavorite(job) ? favorites : rest).push(job);
  return { favorites, rest };
}

/** What a generation can come back as with no picture in it. */
const AUDIO_ONLY = /\.(mp3|flac|wav|opus|ogg|m4a)$/i;

/**
 * Whether this generation is sound and nothing else.
 *
 * Read off the file that came back rather than off the workflow that made it,
 * because history outlives the registry: a job stored last month names a
 * workflow id that may since have been renamed or removed, and its own filename
 * still answers the question. False while a job is still running, which is
 * correct — there is nothing to play yet either.
 */
export function isAudioOnly(job: Job): boolean {
  const primary = job.outputs[0];
  return primary !== undefined && AUDIO_ONLY.test(primary.filename);
}

const IMAGE_ONLY = /\.(png|jpe?g)$/i;

/**
 * Whether this generation is a still. The same rule as `isAudioOnly`, for the
 * same reason: the file answers it, not the workflow. Not webp, which ComfyUI
 * also writes for animations.
 */
export function isImageOnly(job: Job): boolean {
  const primary = job.outputs[0];
  return primary !== undefined && IMAGE_ONLY.test(primary.filename);
}

const PART_LABEL: Record<NonNullable<MusicVideoTag["kind"]> | "music", string> = {
  story: "Multi-scene video",
  music: "Music video",
  swap: "Character swap",
  remix: "Remix",
  voice: "Voice swap",
};

function clipped(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * What a desktop notification says about a run that just ended, and the tag it
 * is shown under.
 *
 * Named after the run's part in a bigger piece where it has one — a plan, a
 * scene, a join — since "Video ready" for a director that wrote text, or for
 * scene 3 of 12, sends someone back to the tab for nothing. Every run of one
 * project shares a tag, so a dozen scenes replace one notification rather
 * than stacking a dozen. Outside a project it is named after the file that
 * came back, and the body is the prompt, which is what tells two runs of one
 * workflow apart.
 */
export function notificationFor(job: Job): { title: string; body: string; tag: string } {
  const tag = job.musicVideo;
  const failed = job.phase !== "done";
  if (tag) {
    const label = PART_LABEL[tag.kind ?? "music"];
    const noun = tag.kind === "swap" || tag.kind === "remix" || tag.kind === "voice" ? "Segment" : "Scene";
    // A Character swap's segment tags survive splits, so they are not
    // positions; every other kind's are.
    const which =
      tag.scene === undefined || tag.kind === "swap"
        ? noun
        : `${noun} ${tag.scene + 1}${tag.scenes && tag.part === "scene" ? ` of ${tag.scenes}` : ""}`;
    const done: Record<MusicVideoPart, string> = {
      plan: "The director has finished",
      scene: `${which} rendered`,
      join: `${label} joined`,
      upscale: `${which} upscaled`,
      "upscaled-join": `${label} upscaled`,
      voice: "New voice ready",
    };
    const failure: Record<MusicVideoPart, string> = {
      plan: "The director failed",
      scene: `${which} failed`,
      join: "The join failed",
      upscale: `${which} upscale failed`,
      "upscaled-join": "The upscaled join failed",
      voice: "The new voice failed",
    };
    const about = clipped(tag.title || label);
    return {
      title: failed ? failure[tag.part] : done[tag.part],
      body: failed ? clipped(`${about}: ${job.error ?? "no reason given"}`, 200) : `${label}: ${about}`,
      tag: `project:${tag.projectId}`,
    };
  }
  const prompt = clipped(job.prompt ?? "");
  const about = prompt ? `${job.workflowName}: ${prompt}` : job.workflowName;
  if (failed) {
    return {
      title: `${job.workflowName} failed`,
      body: clipped(job.error ?? prompt ?? job.workflowName, 200),
      tag: job.promptId,
    };
  }
  const title = isAudioOnly(job)
    ? "Audio ready"
    : isImageOnly(job)
      ? "Picture ready"
      : job.outputs.length > 0
        ? "Video ready"
        : `${job.workflowName} finished`;
  return { title, body: about, tag: job.promptId };
}

export function readJobs(): Job[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Array<Job & { remixOf?: string }>;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((job) => typeof job?.promptId === "string")
      // History written before Extend existed keyed the lineage on `remixOf`,
      // back when a remix was the only way one generation could come from
      // another. Read it forward rather than dropping those threads.
      .map(({ remixOf, ...job }) =>
        job.derivedFrom === undefined && remixOf !== undefined
          ? { ...job, derivedFrom: remixOf }
          : job,
      )
      // The page that was waiting on this answer is gone.
      .map((job) =>
        job.cancelRequest?.state === "pending"
          ? {
              ...job,
              cancelRequest: {
                ...job.cancelRequest,
                state: "failed" as const,
                error: "The page closed before the cancel was answered. Cancel again if it is still going.",
              },
            }
          : job,
      );
  } catch {
    return [];
  }
}

/**
 * The newest entries that fit in the budget, plus anything still running.
 *
 * A job in flight is not history: its entry is the only record of what to poll
 * and what to cancel, so losing it to a size limit would strand a render nobody
 * can reach. Those are kept whatever they cost — there are only ever a handful,
 * and they become evictable the moment they finish.
 *
 * Favourites go next, newest first, because marking one is the user saying this
 * is the entry to keep — losing it to a run of newer takes would answer that
 * with the opposite. They still queue for the same budget rather than being
 * exempt from it like an in-flight job: there can be any number of them, and
 * "the newest favourites survive" degrades far better than a write the browser
 * refuses outright.
 *
 * The rest fill what is left, newest first, stopping at the first that does not
 * fit rather than skipping it to pack in smaller older ones. That keeps the
 * contract one sentence long — history is the most recent runs that fit — which
 * is worth more than the entries a knapsack would recover, given an entry would
 * have to be sixty times the usual size for the two to differ.
 */
export function trimToBudget(jobs: Job[], budget = MAX_HISTORY_CHARS): Job[] {
  const ordered = sortJobs(jobs);
  const keep = new Set<string>();
  // The array's own brackets, and a comma per entry after the first.
  let used = 2;

  const sizeOf = (job: Job) => JSON.stringify(job).length + 1;

  for (const job of ordered) {
    if (!isActive(job)) continue;
    keep.add(job.promptId);
    used += sizeOf(job);
  }

  for (const pass of [isFavorite, () => true]) {
    for (const job of ordered) {
      if (keep.has(job.promptId) || !pass(job)) continue;
      const size = sizeOf(job);
      // `break` rather than `continue`, per the note above — but only out of
      // this pass, so an oversized favourite does not also stop the ordinary
      // history from filling whatever is left.
      if (used + size > budget) break;
      keep.add(job.promptId);
      used += size;
    }
  }

  return ordered.filter((job) => keep.has(job.promptId));
}

export function writeJobs(jobs: Job[]): void {
  // Halving rather than giving up on the first refusal: the budget above is
  // this app's own share, but the quota is the origin's, so a write can be
  // refused while we are well inside our own limit. Shedding history is a
  // better answer than silently keeping none of it.
  for (const budget of [MAX_HISTORY_CHARS, MAX_HISTORY_CHARS / 4, 50_000]) {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify(trimToBudget(jobs, budget)),
      );
      return;
    } catch {
      // Try again with less. Storage being disabled outright fails every pass,
      // and falls out of the loop having done nothing — history is a
      // convenience, and it must not break generation.
    }
  }
}

/** Newest first, which is the order the history list wants. */
export function sortJobs(jobs: Job[]): Job[] {
  return [...jobs].sort((a, b) => b.submittedAt - a.submittedAt);
}

/**
 * Anything left queued or running from a previous session that ComfyUI can no
 * longer be asked about. Marked rather than deleted so the history does not
 * silently lose entries.
 */
export function expireStale(jobs: Job[], now = Date.now()): Job[] {
  return jobs.map((job) =>
    isActive(job) && now - job.submittedAt > STALE_AFTER_MS
      ? { ...job, phase: "unknown" as const }
      : job,
  );
}

/**
 * Render time, excluding any wait in the queue.
 *
 * Null when the job was never seen running, rather than falling back to
 * `submittedAt`. That fallback looked harmless but scored queue wait as render
 * time: close the tab with five jobs queued, come back, and every one of them
 * reports submit-to-reopen. Those samples then became the median and the
 * progress bar started pacing minutes of rendering against an hour.
 *
 * A job that taught us nothing is better than a job that taught us a lie —
 * learnedEstimateSeconds drops nulls and falls back to the static estimate.
 */
export function renderMs(job: Job): number | null {
  if (job.completedAt === undefined || job.startedAt === undefined) return null;
  return job.completedAt - job.startedAt;
}

/** How long a job waited in the queue before it rendered; null when never seen starting. */
export function queueMs(job: Job): number | null {
  return job.startedAt === undefined ? null : Math.max(0, job.startedAt - job.submittedAt);
}

/**
 * The render time of everything that went into one result — a chain's takes
 * and its join. Null when any part is missing or was never seen running: a
 * total short of a part would read as the whole.
 */
export function totalRenderMs(jobs: Array<Job | undefined>): number | null {
  let total = 0;
  for (const job of jobs) {
    const ms = job ? renderMs(job) : null;
    if (ms === null) return null;
    total += ms;
  }
  return total;
}

/**
 * The number to put on the clock, whatever state the job is in.
 *
 * One function because there were three, and they disagreed: the settings panel
 * reported render time, the history row reported submit-to-finish, and the
 * stage's live timer counted from submit even after rendering had begun. The
 * same generation could therefore be a different number of minutes long
 * depending on where you read it, and two of the three were counting a wait in
 * the queue as part of the render.
 *
 * Queue time is not dropped, it is kept apart. While a job is waiting, how long
 * it has waited is the only thing worth showing and the only honest thing to
 * call it — it is also the signal that something is stuck behind something
 * else. The moment it starts rendering the clock restarts against `startedAt`,
 * because from there on the question is how long the GPU has been at it.
 *
 * Null once finished if the job was never seen running: a run that started and
 * ended while the tab was closed has no `startedAt`, and the alternative is to
 * report the wait as though it were work. See `renderMs`, which refuses the
 * same fallback for the same reason.
 */
export function clockMs(job: Job, now: number): number | null {
  if (job.phase === "queued") return now - job.submittedAt;
  if (job.phase === "running") {
    return job.startedAt === undefined ? null : now - job.startedAt;
  }
  return renderMs(job);
}

/**
 * How long this workflow, in this mode, actually takes on this machine.
 *
 * ComfyUI's API carries no estimate — a running job reports only its id,
 * status, priority and creation time, and step-level progress exists solely on
 * the WebSocket, which cannot be proxied. But the history here already holds
 * real completion times, so the honest estimate is the user's own median
 * rather than a number hardcoded when the workflow was written.
 *
 * Median over the last few runs, so one anomalous render does not skew it.
 */
export function learnedEstimateSeconds(jobs: Job[], job: Job): number | null {
  const wanted = modeKey(job);
  const samples = jobs
    .filter(
      (other) =>
        other.workflowId === job.workflowId &&
        // Same graph, very different render time — for every switch, so the
        // whole set has to match. History from before a switch existed carries
        // no record of it and so reads as off, which is what those runs were.
        modeKey(other) === wanted &&
        other.phase === "done",
    )
    .map(renderMs)
    .filter((ms): ms is number => ms !== null && ms > 0)
    .slice(0, 5);

  if (samples.length === 0) return job.estimatedSeconds;

  const sorted = [...samples].sort((a, b) => a - b);
  return Math.round(sorted[Math.floor(sorted.length / 2)] / 1000);
}

/**
 * Which combination of switches a run was made with, as one comparable string.
 * Sorted so two runs with the same switches on match however they were stored.
 */
function modeKey(job: Job): string {
  return [
    job.turbo ? "turbo" : "",
    // Gemma's runs keep the key they had before there was a choice, so the
    // history they built still counts.
    job.localDirector
      ? (job.localModel ?? EARLIEST_LOCAL_DIRECTOR) === EARLIEST_LOCAL_DIRECTOR
        ? "local-director"
        : `local-director:${job.localModel}`
      : "",
    job.variant ? `variant:${job.variant}` : "",
    ...(job.patches ?? []),
  ]
    .sort()
    .join("|");
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return minutes === 0
    ? `${seconds}s`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Local calendar day, as a sortable key. Built from the date parts rather than
 * by dividing the timestamp: a day is not reliably 24 hours long once daylight
 * saving is involved, and "which day was this" has to agree with the calendar
 * the user is looking at, not with UTC.
 */
export function dayKey(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function dayLabel(timestamp: number, now = Date.now()): string {
  const key = dayKey(timestamp);
  if (key === dayKey(now)) return "Today";

  // Stepping the calendar date back by one rather than subtracting 24 hours,
  // for the same reason as above — on the day the clocks change, subtracting
  // would land on the wrong side of midnight.
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === dayKey(yesterday.getTime())) return "Yesterday";

  const date = new Date(timestamp);
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    // The year only earns its place once it is not this one.
    ...(date.getFullYear() === new Date(now).getFullYear()
      ? {}
      : { year: "numeric" }),
  });
}

/**
 * Newest day first, and newest job first within each — as `sortJobs` leaves them.
 *
 * Every part of a music video goes under the day of its newest part, so one
 * that renders past midnight stays one entry rather than being cut in two.
 */
export function groupByDay(
  jobs: Job[],
  now = Date.now(),
): Array<{ key: string; label: string; jobs: Job[] }> {
  const newestOf = new Map<string, number>();
  for (const job of jobs) {
    const id = job.musicVideo?.projectId;
    if (id) newestOf.set(id, Math.max(newestOf.get(id) ?? 0, job.submittedAt));
  }
  const groups = new Map<string, Job[]>();
  for (const job of jobs) {
    const id = job.musicVideo?.projectId;
    const key = dayKey(id ? newestOf.get(id)! : job.submittedAt);
    const existing = groups.get(key);
    if (existing) existing.push(job);
    else groups.set(key, [job]);
  }
  return [...groups.entries()].map(([key, dayJobs]) => ({
    key,
    label: dayLabel(dayJobs[0].submittedAt, now),
    jobs: dayJobs,
  }));
}

export interface LineageRow {
  job: Job;
  /** 0 for a source, deeper for a take on a take. Capped for indentation. */
  depth: number;
}

/**
 * Orders one day's jobs so a remix or extension sits directly beneath what it
 * came from.
 *
 * Families are placed by their *newest* member, but read oldest-first inside —
 * so recent work still surfaces at the top of the list while a source and what
 * came out of it stay together, in the order they actually happened.
 *
 * A derived job whose source is not in the same day, or has been deleted from
 * history, is simply a root of its own. Nothing here assumes the chain is
 * complete, because history is per-device and gets pruned.
 */
export function lineageOrder(jobs: Job[]): LineageRow[] {
  const present = new Map(jobs.map((job) => [job.promptId, job]));
  const parentOf = (job: Job) =>
    job.derivedFrom ? present.get(job.derivedFrom) : undefined;

  const rootOf = new Map<string, string>();
  const depthOf = new Map<string, number>();

  for (const job of jobs) {
    let current = job;
    let depth = 0;
    // `seen` guards against a cycle in stored data, which would otherwise be
    // an infinite loop on a value that came out of localStorage.
    const seen = new Set([job.promptId]);
    for (
      let parent = parentOf(current);
      parent && !seen.has(parent.promptId);
      parent = parentOf(current)
    ) {
      seen.add(parent.promptId);
      current = parent;
      depth += 1;
    }
    rootOf.set(job.promptId, current.promptId);
    depthOf.set(job.promptId, depth);
  }

  // Insertion order gives families their position: `jobs` arrives newest
  // first, so a family lands where its most recent member would have.
  const families = new Map<string, Job[]>();
  for (const job of jobs) {
    const root = rootOf.get(job.promptId)!;
    const existing = families.get(root);
    if (existing) existing.push(job);
    else families.set(root, [job]);
  }

  const rows: LineageRow[] = [];
  // Shared across families, not per family: a cycle can make two families name
  // each other's root, and a set scoped to one of them would emit both jobs
  // twice.
  const emitted = new Set<string>();

  for (const [rootId, members] of families) {
    // Siblings under each parent, oldest first, so a family reads downward in
    // the order it was actually made.
    const childrenOf = new Map<string, Job[]>();
    for (const member of members) {
      if (member.promptId === rootId) continue;
      const parent =
        member.derivedFrom && present.has(member.derivedFrom)
          ? member.derivedFrom
          : rootId;
      const siblings = childrenOf.get(parent);
      if (siblings) siblings.push(member);
      else childrenOf.set(parent, [member]);
    }
    for (const siblings of childrenOf.values()) {
      siblings.sort((a, b) => a.submittedAt - b.submittedAt);
    }

    // Depth-first, so a remix of a remix sits under the remix it came from
    // rather than merely later in the family.
    const walk = (job: Job) => {
      if (emitted.has(job.promptId)) return;
      emitted.add(job.promptId);
      rows.push({ job, depth: Math.min(depthOf.get(job.promptId) ?? 0, 2) });
      for (const child of childrenOf.get(job.promptId) ?? []) walk(child);
    };

    const root = present.get(rootId);
    if (root) walk(root);
    // A cycle in stored data can leave members unreachable from the root.
    // Losing an entry from the history would be worse than showing it flat.
    for (const member of [...members].sort((a, b) => a.submittedAt - b.submittedAt)) {
      walk(member);
    }
  }
  return rows;
}

/** One line of a day in the history: a run, or a whole music video. */
export type HistoryEntry =
  | { kind: "job"; job: Job; depth: number }
  | { kind: "music-video"; group: MusicVideoGroup };

export interface MusicVideoGroup {
  projectId: string;
  /** "Music video" or "Multi-scene video". */
  label: string;
  title: string;
  /** Every run in it, newest first. */
  jobs: Job[];
  /** How many scenes the video has, where its runs say. */
  sceneCount?: number;
  /** What its parts are called: a long Character swap's are segments. */
  noun: "scene" | "segment";
  /**
   * Its runs by part, each a list of slots in scene order (one slot for the
   * parts that have no scene). A slot is the takes of that one thing, newest
   * first: the first is the one that counts, the rest are what it replaced.
   */
  parts: Record<MusicVideoPart, Job[][]>;
  /**
   * Runs made from one of its parts that carry no tag: an Upscale or Remix of
   * the finished video, and scene redos from before the tag existed. Listed
   * straight after the project's tile as takes on it, by `historyEntries`.
   */
  untagged: Job[];
  newest: number;
}

/**
 * A day's runs as the history lists them: each music video as one entry, and
 * everything else in `lineageOrder`, both placed by their newest run.
 */
export function historyEntries(jobs: Job[]): HistoryEntry[] {
  const byId = new Map(jobs.map((job) => [job.promptId, job]));
  /** The project a run belongs to: its own tag, or the nearest tagged ancestor's. */
  const projectOf = (job: Job): string | undefined => {
    const seen = new Set<string>();
    for (let current: Job | undefined = job; current && !seen.has(current.promptId); ) {
      if (current.musicVideo) return current.musicVideo.projectId;
      seen.add(current.promptId);
      current = current.derivedFrom ? byId.get(current.derivedFrom) : undefined;
    }
    return undefined;
  };

  const projects = new Map<string, Job[]>();
  const loose: Job[] = [];
  for (const job of jobs) {
    const id = projectOf(job);
    if (!id) {
      loose.push(job);
      continue;
    }
    const members = projects.get(id);
    if (members) members.push(job);
    else projects.set(id, [job]);
  }

  const placed: Array<{ newest: number; entries: HistoryEntry[] }> = [];
  for (const [projectId, members] of projects) {
    const group = musicVideoGroup(projectId, members);
    placed.push({
      newest: Math.max(...members.map((job) => job.submittedAt)),
      entries: [
        { kind: "music-video", group },
        // What was made from one of its parts without being one — an Upscale or
        // a Remix of the finished video, handed over from its result. The tile
        // only draws tagged parts, so these follow it as takes on it, or they
        // would be in the history and nowhere on screen.
        ...lineageOrder(group.untagged).map(
          (row): HistoryEntry => ({ kind: "job", job: row.job, depth: row.depth + 1 }),
        ),
      ],
    });
  }
  // A family is a root and the rows under it, as `lineageOrder` emits them.
  for (const row of lineageOrder(loose)) {
    const family = row.depth === 0 ? undefined : placed.at(-1);
    if (family && family.entries[0]?.kind === "job") {
      family.entries.push({ kind: "job", ...row });
      family.newest = Math.max(family.newest, row.job.submittedAt);
    } else {
      placed.push({ newest: row.job.submittedAt, entries: [{ kind: "job", ...row }] });
    }
  }
  // Stable, so families keep `lineageOrder`'s order among themselves.
  return placed
    .map((family, index) => ({ family, index }))
    .sort((a, b) => b.family.newest - a.family.newest || a.index - b.index)
    .flatMap(({ family }) => family.entries);
}

function musicVideoGroup(projectId: string, members: Job[]): MusicVideoGroup {
  const newestFirst = [...members].sort((a, b) => b.submittedAt - a.submittedAt);
  const parts: MusicVideoGroup["parts"] = {
    plan: [],
    scene: [],
    join: [],
    upscale: [],
    "upscaled-join": [],
    voice: [],
  };
  const slots = new Map<string, Job[]>();
  const untagged: Job[] = [];
  for (const job of newestFirst) {
    const tag = job.musicVideo;
    if (!tag || tag.projectId !== projectId) {
      untagged.push(job);
      continue;
    }
    const key = `${tag.part}:${tag.scene ?? ""}`;
    const slot = slots.get(key);
    if (slot) slot.push(job);
    else {
      const fresh = [job];
      slots.set(key, fresh);
      parts[tag.part].push(fresh);
    }
  }
  const sceneOf = (slot: Job[]) => slot[0].musicVideo?.scene ?? 0;
  parts.scene.sort((a, b) => sceneOf(a) - sceneOf(b));
  parts.upscale.sort((a, b) => sceneOf(a) - sceneOf(b));
  const kind = newestFirst.find((job) => job.musicVideo?.kind)?.musicVideo?.kind;
  const label =
    kind === "swap"
      ? "Character swap"
      : kind === "remix"
        ? "Remix"
        : kind === "voice"
          ? "Voice swap"
          : kind === "story"
          ? "Multi-scene video"
          : "Music video";
  const title = newestFirst.find((job) => job.musicVideo?.title)?.musicVideo?.title?.trim() || label;
  const sceneCount = newestFirst.find((job) => job.musicVideo?.scenes)?.musicVideo?.scenes;
  return {
    projectId,
    label,
    title,
    sceneCount,
    noun: kind === "swap" || kind === "remix" || kind === "voice" ? "segment" : "scene",
    jobs: newestFirst,
    parts,
    untagged,
    newest: newestFirst[0]?.submittedAt ?? 0,
  };
}

export function formatWhen(timestamp: number, now = Date.now()): string {
  const elapsed = now - timestamp;
  if (elapsed < 60_000) return "just now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m ago`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}
