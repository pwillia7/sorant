"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { JobsController } from "@/hooks/use-jobs";
import { UnsavedError, useProject, type ProjectRun } from "@/hooks/use-project";
import { api, ApiError, withToken } from "@/lib/client";
import { isSilentClip } from "@/lib/audio-track";
import { lostTrackOf, type Job, type JobOutput, type MusicVideoPart, type MusicVideoTag } from "@/lib/jobs";
import {
  hasFailed, newAttempt, resendUncertain, takesOf, unitKey, withoutClaims, type Claim, type ProjectLedger,
} from "@/lib/project-ledger";
import type { RunModes } from "@/lib/workflows/modes";
import {
  CHAIN_OVER_SECONDS,
  chainSegments,
  FRESH_EVERY_PARAM,
  PASS_THROUGH_PARAM,
  segmentFrames,
  shotSegments,
  SLICE_FPS,
  segmentTag,
  splitSegment,
  SPLIT_SHOTS_PARAM,
  SLICE_FRAMES,
  type ChainSegment,
} from "@/lib/workflows/slices";
import {
  CARRY_MASK_PREFIX,
  END_MASK_PREFIX,
  PICK_PARAM,
  pointedOut,
  ruleBesidePoints,
  SUBJECT_BOX_PARAM,
  SUBJECT_MASK_PARAM,
} from "@/lib/workflows/subject-box";
import { defaultValuesFor, type ParamValue, type WorkflowSummary } from "@/lib/workflows/types";
import { BACK_PARAM, FROM_BEHIND_PARAM, VOICE_ON_PARAM } from "@/lib/workflows/minimax-h3-swap";
import { AUDIO_ONLY_PARAM } from "@/lib/workflows/voice-swap";
import { newId } from "@/lib/new-id";

/**
 * A Character swap of a clip too long for one run, as a chain of runs.
 *
 * One run holds the whole clip in the box's RAM (minimax-h3-swap.ts), which a
 * minute at 1 MP does not fit. Past CHAIN_OVER_SECONDS the page sends the clip
 * as segments of one Relay window each, in order: each segment starts from the
 * last 18 frames of the one before's output, so it carries on rather than
 * starting over, the same as the windows inside a single run. When the last
 * is done, the multi-scene join lays them end to end, each with its own
 * stretch of the clip's sound.
 *
 * Because each segment needs the one before's video, the next is sent only
 * once this page sees the last one finish. So the chain moves while the tab is
 * open; closed, it waits, and carries on when the page is opened again. A
 * segment that failed, or was lost to a restart, is sent again by Resume.
 *
 * The project keeps its own record of what it has sent (project-ledger.ts),
 * so clearing the library sends nothing again. A segment's runs are told by
 * their tag, so a retry from the history counts as its newest take.
 *
 * Two things break the carry-on on purpose:
 * - **A fresh start** every `freshEvery` segments. Carried on for minutes, the
 *   small errors in each segment compound — the face darkens and gets
 *   grainier, segment on segment — so now and then a segment is swapped from
 *   the clip and the picture alone, with no history, which resets it.
 * - **A pass-through.** A segment where SAM finds no one to replace (the shot
 *   has moved off them) cannot be swapped, so it is sent again as the clip's
 *   own footage and the chain carries on. The segment after it starts fresh.
 *
 * Once joined, the swap can be upscaled the way a music video is: each segment
 * through the Upscale workflow at one size and frame rate, then the upscaled
 * segments joined again — a second video beside the first. Segment by segment
 * because Upscale takes a minute of video at most and a swap runs to eight,
 * and because a failure then costs one segment's upscale, not the lot. The
 * upscales are found by their history tags too, each tied to the take it was
 * made from by `derivedFrom`, so a segment swapped again needs its own again.
 *
 * Any finished segment can be redone, with a new seed: on its own, carrying on
 * from the segment before as it did the first time, or with every segment
 * after it too. On its own leaves the segment after it carrying on from frames
 * that are no longer there, which can show as a jump at that join; from here
 * on costs a run per segment but keeps every join a carry-on. Either way a
 * redo moves the segment to a new attempt, which has no take yet, so the chain
 * sees it as waiting and sends it, and the join follows on its own once all are done.
 *
 * **Who is swapped stays who was swapped.** Each segment runs SAM afresh, and
 * picked by the form's rule alone, a segment could follow someone else — the
 * one now biggest in frame. So each segment saves the person's mask on the
 * frame the next one starts on (the swap graph's `saveMaskForNext`), and the
 * next starts tracking from it (`subject_mask`) instead of picking. The form's
 * box is drawn on the clip's first frame, so it applies to the first segment
 * only. A redo can choose for itself (`choices`): a rule, or a box drawn on
 * that segment's own first frame, in place of carrying on from the one before.
 * A redo can also say what happens where SAM loses the person (`lostFrames`),
 * for that segment alone, in place of the form's "If SAM loses them".
 *
 * **Which way they face.** The form's From behind picture goes to every
 * segment; it does no harm where the person faces the camera (tested
 * 2026-12-10), so nothing needs to know which way they face. A redo can say it
 * for its segment (`facing`): away from the camera sends the back view as the
 * only picture — the form's, or one added on the redo (`backImage`) when the
 * form had none — since with the front one in too the segment's first frames
 * faced the camera; toward the camera leaves the back view out.
 *
 * **Cuts added on a redo.** Where SAM picks the wrong person or loses them
 * part-way through a segment, a redo can cut it in two (`splitSegment`) and
 * choose for each part. The second part carries on from the first, or starts
 * fresh — for a camera cut the finder missed, or when the first part's take is
 * kept as it is, which runs past the cut and so has nothing to carry on from.
 * A kept take is trimmed to the shorter part by the join, which cuts every
 * clip to its segment's length. Segments are found in the history by their
 * `tag`, not their index, so those after a cut keep their takes.
 *
 * **Shots.** A clip cut together from several shots is split at its camera
 * cuts before anything is sent (`planning`; the cuts are found in the browser,
 * scene-cuts.ts). Each shot's first segment starts fresh — the frames and the
 * mask before a cut show another shot, so carrying them over only misleads —
 * and each shot says for itself who to replace (`shotChoices`): the form's
 * rule, another rule, a box drawn on its first frame, or no one, which sends
 * it as the clip's own footage.
 */

/** How a redone segment picks who to replace, in place of the carried mask. */
export interface SegmentChoice {
  /** The rule, as the form's "If several match" takes it. */
  pick?: string;
  /** A box drawn on the segment's first frame (subject-box.ts). */
  box?: string;
  /** "If SAM loses them" for this segment alone: leave, recover or stop. */
  lostFrames?: string;
  /** No one: the segment is sent as the clip's own footage. */
  original?: boolean;
  /** Which way the person faces in it; "auto" is the form's From behind picture as it is. */
  facing?: Facing;
  /** A back view added on the redo, for a swap whose form had none. */
  back?: string;
}

/** Which way a segment's person faces, as a redo sets it. */
export type Facing = "auto" | "away" | "toward";

/** A cut added on a redo, splitting the segment in two at `at`. */
export interface SegmentSplit {
  /** Where the second part starts, in frames at 24 fps. */
  at: number;
  /** The second part starts over rather than carrying on from the first. */
  fresh: boolean;
  /** The first part's take is kept as it is; only the second is swapped. */
  keep: boolean;
  /** Who the second part follows, and what it does where SAM loses them. */
  after?: SegmentChoice;
}

/** Who a shot replaces: the form's rule when neither is set. */
export type ShotChoice = SegmentChoice;

const STORAGE_KEY = "sorant-long-swap" as const;

export interface LongSwapProject extends ProjectLedger {
  id: string;
  /** The form as it was at Generate, seed fixed, so every segment is the same swap. */
  values: Record<string, ParamValue>;
  modes: SubmitModes;
  segments: ChainSegment[];
  /** The clip's length as measured. */
  seconds: number;
  /** For the history entry's heading. */
  title: string;
  createdAt: number;
  /** Set by Stop: no more segments are sent until Resume. */
  paused?: boolean;
  /** Start a segment without history every this many segments; 0 or absent, never. */
  freshEvery?: number;
  /** Segments sent as the clip's own footage, because SAM found no one in them. */
  passedThrough?: number[];
  /**
   * The shorter side the segments are upscaled to, set when the first upscale
   * is sent: one size for all of them, or the join has two to reconcile.
   */
  upscaleSize?: number;
  /** The frame-rate multiplier the segments are upscaled with, fixed with the size. */
  upscaleFrameRate?: number;
  /** Set once someone asks for the upscaled video; the join of it follows on its own. */
  upscaleRequested?: boolean;
  /**
   * The upscales the upscaled join last went ahead with on its own, as their
   * prompt ids in order. Once per set: a join that failed is offered again
   * rather than sent again, since one that took ComfyUI down would do so every
   * time the page came back.
   */
  upscaledJoinTried?: string;
  /**
   * The size and frame rate each upscaled join was made at, by prompt id, so
   * the earlier ones can be told apart once there is more than one.
   */
  upscaledAt?: Record<string, { size: number; frameRate: number }>;
  /**
   * When the segments were last sent to be upscaled again. Upscales from
   * before it are another size, so they do not count towards this one's join
   * even where a segment's new upscale failed.
   */
  upscalesSince?: number;
  /** The takes last joined on their own, as their prompt ids: once per set. */
  joinTried?: string;
  /** The seed each redone segment runs with in place of the swap's own. */
  seeds?: Record<number, number>;
  /** How a redone segment picks who to replace, where it was told. */
  choices?: Record<number, SegmentChoice>;
  /**
   * "If SAM loses them" for a segment, set on a redo, in place of the form's.
   * Kept when a later redo reaches the segment from one before it.
   */
  lostFrames?: Record<number, string>;
  /** Which way the person faces, for segments a redo said it for. */
  facing?: Record<number, Exclude<Facing, "auto">>;
  /** A back view added on a redo, used where `facing` says away and the form had none. */
  backImage?: string;
  /**
   * Set while the clip's shots are being found and chosen for: nothing is
   * sent until `plan` clears it.
   */
  planning?: boolean;
  /** Where each shot after the first starts, in frames at 24 fps, once planned. */
  cuts?: number[];
  /**
   * Who each shot replaces, by the index of its first segment; `original` on
   * every segment of a shot sent as the clip's own footage.
   */
  shotChoices?: Record<number, ShotChoice>;
}

type SubmitModes = RunModes & { lowVram?: boolean; localDirector?: string; rewriteModel?: string };

/**
 * `waiting` has not been sent, by this project's own record. `sending` is on
 * its way, and `uncertain` may or may not have arrived. See project-ledger.ts.
 */
export type SegmentState = "waiting" | "sending" | "uncertain" | "queued" | "running" | "done" | "failed";

export interface LongSwapController {
  project: LongSwapProject | null;
  /** Each segment's newest take, in clip order. */
  segmentJobs: Array<Job | undefined>;
  states: SegmentState[];
  /** The newest join, if one has been sent. */
  joinJob: Job | undefined;
  /** "Change the voice too": the run converting the clip's sound, once sent. */
  voiceJob: Job | undefined;
  /** Send the clip's sound to be converted again, after a failed try. */
  redoVoice: () => Promise<void>;
  /** Each segment's upscale of its current take, where it has one. */
  upscaleJobs: Array<Job | undefined>;
  /** The newest join of the upscaled segments, if one has been sent. */
  upscaledJoinJob: Job | undefined;
  /**
   * Finished upscaled joins of these takes before the newest, newest first:
   * the 4K one while a 1080p one is being made, and after.
   */
  earlierUpscaledJoins: Job[];
  /** Whether the Upscale workflow is there to send segments to. */
  canUpscale: boolean;
  sending: boolean;
  error: string | null;
  start: (values: Record<string, ParamValue>, modes: SubmitModes) => Promise<void>;
  resume: () => Promise<void>;
  stop: () => Promise<void>;
  join: () => Promise<void>;
  /**
   * Upscale every segment without a good upscale of its current take, then
   * join them. The size and rate are the project's once the first has gone.
   */
  upscaleAll: (size: number, frameRate: number) => Promise<void>;
  /**
   * Upscale every segment again at another size or frame rate, then join them
   * into another upscaled video. The ones made before stay to download.
   */
  upscaleAgain: (size: number, frameRate: number) => Promise<void>;
  /** Join the upscaled segments; on its own once they are all done, this is for after that failed. */
  joinUpscaled: () => Promise<void>;
  /**
   * Swap finished segments again with a new seed: `index` up to, not
   * including, `through` — each after the first carrying on from the one
   * before. Up to `shotEndOf` leaves no seam a later segment carries on from.
   */
  redo: (index: number, through: number, choice?: SegmentChoice, split?: SegmentSplit) => void;
  /**
   * End planning: split the clip at these cuts, with who each shot replaces,
   * and start sending. A clip short enough for one run with no cuts in it is
   * sent as that one run instead, and the project closes.
   */
  plan: (cuts: number[], shots: ShotChoice[], cutTimes?: Record<number, number>) => Promise<void>;
  clear: () => void;
}

/** Relay's error when the first frame has no one matching "Who to replace". */
const NO_SUBJECT = /SAM found no subject/i;

/**
 * Where the run of carried-on segments holding `index` ends: the next segment
 * that starts at a cut or a fresh start, or the end of the clip. That segment
 * takes nothing from the one before it, so a redo reaching it leaves no take
 * carrying on from frames that are gone — no jump. (A pass-through is left
 * out: whether a redone segment passes through is not known until it runs.)
 */
export function shotEndOf(project: Pick<LongSwapProject, "segments" | "freshEvery">, index: number): number {
  for (let j = index + 1; j < project.segments.length; j += 1) {
    const segment = project.segments[j];
    if (segment.cut || segment.fresh || (project.freshEvery && j % project.freshEvery === 0)) return j;
  }
  return project.segments.length;
}

/**
 * The project's per-segment records with every segment after `index` moved on
 * by one, for a cut that makes `index` two segments. The new one, `index + 1`,
 * starts with none.
 */
function shiftedAfter(project: LongSwapProject, index: number): LongSwapProject {
  const shift = <T,>(record: Record<number, T> | undefined) =>
    record
      ? Object.fromEntries(
          Object.entries(record).map(([key, value]) => [Number(key) > index ? Number(key) + 1 : Number(key), value]),
        )
      : undefined;
  return {
    ...project,
    seeds: shift(project.seeds),
    choices: shift(project.choices),
    lostFrames: shift(project.lostFrames),
    facing: shift(project.facing),
    shotChoices: shift(project.shotChoices),
    passedThrough: project.passedThrough?.map((i) => (i > index ? i + 1 : i)),
  };
}

/** Whether a segment's newest take failed because there was no one to swap. */
export function foundNoOne(job: Job | undefined): boolean {
  return job?.phase === "error" && NO_SUBJECT.test(job.error ?? "");
}

/** Segments per fresh start, from the form's seconds; 0 for never. */
function freshEveryOf(values: Record<string, ParamValue>): number {
  const seconds = Number(values[FRESH_EVERY_PARAM] ?? 0);
  if (!(seconds > 0)) return 0;
  return Math.max(2, Math.round((seconds * SLICE_FPS) / (SLICE_FRAMES - 1)));
}

/**
 * Whether a segment starts without history: the first, one after a
 * pass-through, and every `freshEvery`th.
 */
export function startsFresh(project: LongSwapProject, index: number): boolean {
  if (index === 0 || project.segments[index]?.cut || project.segments[index]?.fresh) return true;
  if (project.passedThrough?.includes(index - 1)) return true;
  return Boolean(project.freshEvery && index % project.freshEvery === 0);
}

function stateOf(job: Job | undefined, claim: Claim | undefined): SegmentState {
  if (claim) return claim.stage === "uncertain" ? "uncertain" : "sending";
  if (!job) return "waiting";
  if (job.phase === "done") return "done";
  if (hasFailed(job)) return "failed";
  return job.phase === "running" ? "running" : "queued";
}

/** The video a segment saved, as LoadVideo names a file in the output folder. */
export function clipRef(job: Job | undefined): string | null {
  const saved: JobOutput | undefined =
    job?.phase === "done"
      ? job.outputs.find(
          (file) => (file.type || "output") === "output" && /\.(mp4|webm|mov|mkv)$/i.test(file.filename),
        )
      : undefined;
  if (!saved) return null;
  const path = saved.subfolder ? `${saved.subfolder}/${saved.filename}` : saved.filename;
  return `${path} [output]`;
}

/** A finished run's saved sound, as a file a LoadAudio node can read. */
function soundRef(job: Job): string | null {
  if (job.phase !== "done") return null;
  const saved = job.outputs.find(
    (file) => (file.type || "output") === "output" && /\.(flac|wav|mp3)$/i.test(file.filename),
  );
  if (!saved) return null;
  return `${saved.subfolder ? `${saved.subfolder}/` : ""}${saved.filename} [output]`;
}

/**
 * The clip the swap was made from, for its sound to run under the join: every
 * segment is a stretch of it cut by time, and keeps its sound. Empty for a
 * clip stored as having none, which LoadAudio could not read.
 */
function soundtrackOf(project: LongSwapProject): string {
  const source = String(project.values.source_video ?? "");
  return source && !isSilentClip(source) ? source : "";
}

/**
 * How long a segment's take really is: what ComfyUI measured of it, or the
 * segment's plan where that was not kept. They differ by a frame where a
 * segment ends at a shot's exact cut, and a join that cuts each segment's
 * sound from the clip has to cut it to the picture's length.
 */
function takeSeconds(job: Job | undefined, project: LongSwapProject, index: number): number {
  const saved = job?.outputs.find((file) => clipRef(job) === `${file.subfolder ? `${file.subfolder}/` : ""}${file.filename} [output]`);
  const measured = saved?.metadata?.duration;
  if (typeof measured === "number" && measured > 0) return measured;
  return segmentFrames(project.segments[index], project.seconds) / SLICE_FPS;
}

/** Where in the clip a segment's frames start, as its run cuts them: see `segmentStart` in the swap. */
function soundFrom(project: LongSwapProject, index: number): number {
  const segment = project.segments[index];
  const grid = segment.start / SLICE_FPS;
  // The swap takes an exact cut time only within a frame of the grid (`segmentOf`).
  const exact = segment.startTime;
  return exact !== undefined && Math.abs(exact - grid) <= 1 / SLICE_FPS ? exact : grid;
}

/**
 * The upscale's copy of a segment with its sound. VHS writes a silent file and
 * an "-audio" one beside it. The join reads the one with sound, since
 * ConcatenateVideo refuses a mix, but lays the takes' own sound over the
 * result (see sendUpscaledJoin).
 */
const SOUNDTRACKED = /^(.+_\d{5,})-audio(\.[a-z0-9]+)$/i;
function soundtrackedRef(job: Job | undefined): string | null {
  const saved =
    job?.phase === "done"
      ? job.outputs.find((file) => (file.type || "output") === "output" && SOUNDTRACKED.test(file.filename))
      : undefined;
  if (!saved) return clipRef(job);
  const path = saved.subfolder ? `${saved.subfolder}/${saved.filename}` : saved.filename;
  return `${path} [output]`;
}

/**
 * The mask a finished segment saved for the next one, as LoadImage names a
 * file in the output folder: the frame the next starts on when it carries on,
 * or its own last frame when the next starts fresh.
 */
export function savedMask(job: Job | undefined, carriesOn: boolean): string | null {
  const saved = savedMaskFile(job, carriesOn);
  return saved ? `${saved.subfolder}/${saved.filename} [output]` : null;
}

function savedMaskFile(job: Job | undefined, carriesOn: boolean): JobOutput | undefined {
  if (job?.phase !== "done") return undefined;
  const prefix = carriesOn ? CARRY_MASK_PREFIX : END_MASK_PREFIX;
  const [folder, name] = prefix.split("/");
  return job.outputs.find(
    (file) =>
      (file.type || "output") === "output" &&
      file.subfolder === folder &&
      file.filename.startsWith(`${name}_`) &&
      file.filename.endsWith(".png"),
  );
}

/**
 * Whether a saved mask has no one in it: the hand-off frame fell where the
 * person was lost and left so ("Leave those frames as they are"). Tracking
 * from it would follow no one, so the next segment picks by the rule instead.
 * Unreadable counts as not empty — the run then says what is wrong itself.
 */
async function maskIsEmpty(file: JobOutput): Promise<boolean> {
  try {
    const image = new Image();
    image.src = withToken(file.url);
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth / 4));
    canvas.height = Math.max(1, Math.round(image.naturalHeight / 4));
    const context = canvas.getContext("2d");
    if (!context) return false;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < data.length; i += 4) if (data[i] > 127) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Who a segment replaces, as the swap's params take it. A redo's own choice
 * first; then, after the first segment, the person as the segment before
 * tracked them; the first segment uses the form's box or rule.
 */
function subjectValues(
  project: LongSwapProject,
  index: number,
  carriesOn: boolean,
  previous: Job | undefined,
): Record<string, ParamValue> {
  const choice = project.choices?.[index];
  if (choice?.box) return { ...pointedOut(project.values, choice.box), [SUBJECT_MASK_PARAM]: "" };
  if (choice?.pick) return { [PICK_PARAM]: choice.pick, [SUBJECT_BOX_PARAM]: "", [SUBJECT_MASK_PARAM]: "" };
  // A cut added on a redo carries no mask: the take before it may run past it.
  if (project.segments[index]?.fresh) return { [SUBJECT_BOX_PARAM]: "", [SUBJECT_MASK_PARAM]: "" };
  if (index === 0 || project.segments[index]?.cut) {
    // A shot's own choice, or the form's rule. The form's box was drawn on the
    // clip's first frame, so it is the first shot's alone.
    const shot = project.shotChoices?.[index];
    if (shot?.box) return { ...pointedOut(project.values, shot.box), [SUBJECT_MASK_PARAM]: "" };
    if (shot?.pick) return { [PICK_PARAM]: shot.pick, [SUBJECT_BOX_PARAM]: "", [SUBJECT_MASK_PARAM]: "" };
    return index === 0 ? { [SUBJECT_MASK_PARAM]: "" } : { [SUBJECT_BOX_PARAM]: "", [SUBJECT_MASK_PARAM]: "" };
  }
  // The form's box was drawn on the clip's first frame, which is not this one.
  // With no saved mask (the segment before was the clip's own footage, or ran
  // before masks were saved), the form's rule picks. The rule is the one the
  // run of segments started with: "everyone" ignores the carried mask and
  // detects afresh, so a carried-on segment has to know which it is.
  const pick = runPick(project, index);
  return {
    ...(pick ? { [PICK_PARAM]: pick } : {}),
    [SUBJECT_BOX_PARAM]: "",
    [SUBJECT_MASK_PARAM]: savedMask(previous, carriesOn) ?? "",
  };
}

/**
 * The rule the carried-on run holding `index` started with: a redo's or a
 * shot's own, or undefined for the form's (or where it started from a box).
 */
function runPick(project: LongSwapProject, index: number): string | undefined {
  for (let j = index; j >= 0; j--) {
    const choice = project.choices?.[j];
    if (choice?.box) return ruleBesidePoints(project.values[PICK_PARAM]);
    if (choice?.pick) return choice.pick;
    if (j === 0 || project.segments[j]?.cut || project.segments[j]?.fresh) {
      const shot = project.shotChoices?.[j];
      return shot?.box ? ruleBesidePoints(project.values[PICK_PARAM]) : shot?.pick;
    }
  }
  return undefined;
}

/** Whether the mask `subjectValues` would carry into this segment is empty. */
async function carriesNoOne(
  project: LongSwapProject,
  index: number,
  carriesOn: boolean,
  previous: Job | undefined,
): Promise<boolean> {
  if (index === 0 || project.segments[index]?.cut || project.segments[index]?.fresh) return false;
  if (project.choices?.[index]?.box || project.choices?.[index]?.pick) return false;
  const file = savedMaskFile(previous, carriesOn);
  return file ? maskIsEmpty(file) : false;
}

/**
 * A segment as the swap workflow's `segment` param takes it: start, frames and
 * history on the 24 fps grid, then the exact times of the cuts either side
 * where it has them (`segmentOf` in minimax-h3-swap.ts).
 */
const segmentValue = (segment: ChainSegment, history: number) => {
  const grid = `${segment.start}:${segment.frames}:${history}`;
  const startTime = history === 0 ? segment.startTime : undefined;
  if (startTime === undefined && segment.endTime === undefined) return grid;
  return `${grid}:${startTime ?? ""}:${segment.endTime ?? ""}`;
};

/** The back view this project has, the form's or one added on a redo. */
export function backViewOf(project: LongSwapProject): string {
  return String(project.values[BACK_PARAM] ?? "").trim() || project.backImage || "";
}

/** The From behind picture for a segment, where a redo said which way they face. */
function facingValues(project: LongSwapProject, index: number): Record<string, ParamValue> {
  const facing = project.facing?.[index];
  if (facing === "toward") return { [BACK_PARAM]: "" };
  // Only the back view: with the front picture in too, a window opening on
  // their back faced the camera for its first frames (2026-12-10).
  if (facing === "away") return { [BACK_PARAM]: backViewOf(project), [FROM_BEHIND_PARAM]: "1" };
  return {};
}

/** The upscaled join remembers what it was made at, since the next one may be made at another. */
function linkRun(project: LongSwapProject, unit: string, promptId: string): LongSwapProject {
  if (unit !== "upscaled-join" || !project.upscaleSize) return project;
  const at = { size: project.upscaleSize, frameRate: project.upscaleFrameRate ?? 1 };
  return { ...project, upscaledAt: { ...project.upscaledAt, [promptId]: at } };
}

/** What a segment's runs and claims are filed under: its tag, which a cut leaves alone. */
const sceneUnit = (project: Pick<LongSwapProject, "segments">, index: number) =>
  unitKey("scene", segmentTag(project.segments, index));

/** A segment's newest take by the project's own record, for asking inside a transaction. */
const recordedTake = (project: LongSwapProject, index: number): Job | undefined =>
  takesOf(project, Object.values(project.runs ?? {}) as Job[], "scene", segmentTag(project.segments, index))[0];
const recordedTakes = (project: LongSwapProject): string =>
  project.segments.map((_, index) => recordedTake(project, index)?.promptId ?? "").join(",");

export function useLongSwap({
  workflow,
  stitchWorkflow,
  upscaleWorkflow,
  voiceWorkflow,
  jobs,
}: {
  workflow: WorkflowSummary | undefined;
  stitchWorkflow: WorkflowSummary | undefined;
  /** The Voice swap, for "Change the voice too" on a chain: the clip's sound, converted once. */
  voiceWorkflow?: WorkflowSummary;
  /** Whichever workflow the Upscale button sends a clip to. */
  upscaleWorkflow: WorkflowSummary | undefined;
  jobs: JobsController;
}): LongSwapController {
  const { project, own, get, replace, edit, dispatch } = useProject<LongSwapProject>({ slot: STORAGE_KEY, jobs, link: linkRun });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tagFor = useCallback(
    (current: LongSwapProject, part: MusicVideoPart, index?: number): MusicVideoTag => ({
      projectId: current.id,
      part,
      scene: index === undefined ? undefined : segmentTag(current.segments, index),
      title: current.title,
      scenes: current.segments.length,
      kind: "swap",
    }),
    [],
  );

  /** The joins and the voice, newest first, of the project's runs. */
  const runs = useMemo(() => {
    const of = (part: MusicVideoPart) => (project ? takesOf(project, own, part) : []);
    return { joins: of("join"), upscaledJoins: of("upscaled-join"), voices: of("voice") };
  }, [project, own]);

  const segmentJobs = useMemo(
    () =>
      project
        ? project.segments.map((_, index) => takesOf(project, own, "scene", segmentTag(project.segments, index))[0])
        : [],
    [project, own],
  );
  const states = useMemo(
    () => segmentJobs.map((job, index) => stateOf(job, project?.sending?.[sceneUnit(project, index)])),
    [segmentJobs, project],
  );
  const takes = segmentJobs.map((job) => job?.promptId ?? "").join(",");
  // A join of takes since replaced is not this swap's any more; the chain
  // joins again once the redone segments are done.
  const newestTake = segmentJobs.every(Boolean) ? Math.max(...segmentJobs.map((job) => job!.submittedAt)) : Infinity;
  const joinJob = runs.joins[0] && runs.joins[0].submittedAt >= newestTake ? runs.joins[0] : undefined;

  // "Change the voice too": the clip's sound is converted once, as its own
  // run, and both joins lay that under the segments instead of the clip's.
  // Conversion keeps the timing, so cutting it by time works the same.
  const wantsVoice = project?.values[VOICE_ON_PARAM] === true;
  const voiceJob = wantsVoice ? runs.voices[0] : undefined;
  const voiceSound = voiceJob ? soundRef(voiceJob) : null;
  const sendVoice = useCallback(async (auto: boolean) => {
    if (!project || !voiceWorkflow) return;
    const result = await dispatch(project.id, {
      unit: "voice",
      allow: (current) =>
        !auto ||
        (!current.paused && !current.planning && !Object.values(current.runs ?? {}).some((run) => run.musicVideo?.part === "voice")),
      failed: (current) => (auto ? { ...current, paused: true } : current),
      prepare: (current) => {
        const picks = Object.fromEntries(
          Object.entries(current.values).filter(([id]) => id.startsWith("voice_") && id !== VOICE_ON_PARAM),
        );
        return {
          workflow: voiceWorkflow,
          values: { ...picks, source_video: current.values.source_video, [AUDIO_ONLY_PARAM]: "1", prompt: `New voice: ${current.title}` },
          options: { musicVideo: tagFor(current, "voice") },
        };
      },
    });
    if (result.kind === "refused") setError("The new voice was refused. See the message above.");
    if (result.kind === "uncertain") setError("The new voice may not have reached ComfyUI, which is being asked.");
  }, [project, voiceWorkflow, dispatch, tagFor]);
  const redoVoice = useCallback(async () => {
    if (project) edit(project.id, (current) => (current.sending?.voice?.stage === "uncertain" ? newAttempt(current, ["voice"]) : current));
    await sendVoice(false);
  }, [project, edit, sendVoice]);
  useEffect(() => {
    if (!wantsVoice || !voiceWorkflow || !project || project.planning || project.paused) return;
    if (runs.voices.length > 0 || project.sending?.voice) return;
    void sendVoice(true);
  }, [wantsVoice, voiceWorkflow, runs.voices.length, project, sendVoice]);
  // An upscale counts for a segment only while the take it was made from is
  // still that segment's newest.
  const upscaleJobs = useMemo(
    () =>
      segmentJobs.map((take, index) =>
        take && project
          ? takesOf(project, own, "upscale", segmentTag(project.segments, index))
              .find((job) => job.derivedFrom === take.promptId && job.submittedAt >= (project.upscalesSince ?? 0))
          : undefined,
      ),
    [project, segmentJobs, own],
  );
  // Likewise an upscaled join of upscales that no longer match the takes.
  const newestUpscale = upscaleJobs.every(Boolean)
    ? Math.max(...upscaleJobs.map((job) => job!.submittedAt))
    : Infinity;
  const upscaledJoinJob =
    runs.upscaledJoins[0] && runs.upscaledJoins[0].submittedAt >= newestUpscale ? runs.upscaledJoins[0] : undefined;
  // Earlier upscaled joins still of these takes: made after the newest take.
  const earlierUpscaledJoins = useMemo(
    () =>
      runs.upscaledJoins.filter(
        (job) => job !== upscaledJoinJob && job.phase === "done" && job.submittedAt >= newestTake,
      ),
    [runs, upscaledJoinJob, newestTake],
  );

  /**
   * Send one segment, carrying on from the one before's video. Its clip
   * length is the segment's own, so the run's estimate is one window's.
   */
  const segmentRun = useCallback(
    async (
      current: LongSwapProject,
      index: number,
      history: string | null,
      passThrough = false,
      /** The segment before's finished take, for the mask it saved. */
      previous?: Job,
    ): Promise<ProjectRun | null> => {
      if (!workflow) return null;
      const segment = current.segments[index];
      // A fresh start or a pass-through loads no history, so its source begins
      // at its own first frame rather than `history` frames earlier.
      const carried = history && !passThrough ? segment.history : 0;
      const values: Record<string, ParamValue> = {
        ...current.values,
        ...(passThrough ? {} : subjectValues(current, index, carried > 0, previous)),
        ...(!passThrough && (await carriesNoOne(current, index, carried > 0, previous))
          ? { [SUBJECT_MASK_PARAM]: "" }
          : {}),
        ...(current.lostFrames?.[index] ? { lost_frames: current.lostFrames[index] } : {}),
        ...facingValues(current, index),
        seed: current.seeds?.[index] ?? current.values.seed,
        segment: segmentValue(segment, carried),
        history_clip: carried ? history! : "",
        [PASS_THROUGH_PARAM]: passThrough ? "1" : "",
        clip_seconds: (carried + segmentFrames(segment, current.seconds)) / SLICE_FPS,
      };
      return { workflow, values, options: { ...current.modes, musicVideo: tagFor(current, "scene", index) } };
    },
    [workflow, tagFor],
  );

  // The chain: send the first segment without a finished take, once the one
  // before it has one. `dispatch` sees to it that nothing else, here or in
  // another tab, is sending it as well.
  useEffect(() => {
    if (!project || project.paused || project.planning || !workflow || sending) return;
    const next = states.findIndex((state) => state !== "done");
    if (next === -1) return;
    const take = segmentJobs[next];
    // No one to swap in this stretch: send it as the clip's own footage, once.
    const passing = states[next] === "failed" && foundNoOne(take) && !project.passedThrough?.includes(next);
    if (!passing && states[next] !== "waiting") return; // on its way, or failed (Resume)
    // A shot chosen to be left as it is, or a stretch already found to have
    // no one in it.
    const original = passing || (project.passedThrough?.includes(next) ?? false);
    const fresh = startsFresh(project, next);
    const before = segmentJobs[next - 1];
    const history = fresh || original ? null : clipRef(before);
    if (!fresh && !original && !history) {
      setError(`Segment ${next} finished without a saved video to carry on from. Press Resume to swap it again.`);
      return;
    }
    setSending(true);
    setError(null);
    void dispatch(project.id, {
      unit: sceneUnit(project, next),
      allow: (current) =>
        !current.paused &&
        !current.planning &&
        // The segment this was worked out for, carrying on from the take it was worked out with.
        segmentTag(current.segments, next) === segmentTag(project.segments, next) &&
        recordedTake(current, next)?.promptId === take?.promptId &&
        (next === 0 || recordedTake(current, next - 1)?.promptId === before?.promptId),
      claimed: (current) =>
        passing && !current.passedThrough?.includes(next)
          ? { ...current, passedThrough: [...(current.passedThrough ?? []), next] }
          : current,
      failed: (current) => ({ ...current, paused: true }),
      prepare: (current) => segmentRun(current, next, history, original, before),
    })
      .then((result) => {
        if (result.kind === "failed" && result.cause instanceof UnsavedError) setError(result.cause.message);
        else if (result.kind === "refused" || result.kind === "failed") {
          setError(
            passing
              ? `Segment ${next + 1} could not be sent as the original footage. Press Resume to try again.`
              : `Segment ${next + 1} was refused. See the message above, then press Resume.`,
          );
        } else if (result.kind === "uncertain") {
          setError(`Segment ${next + 1} may not have reached ComfyUI, which is being asked. Resume sends it again if it did not.`);
        }
      })
      .finally(() => setSending(false));
  }, [project, workflow, states, segmentJobs, sending, segmentRun, dispatch]);

  const start = useCallback(async (values: Record<string, ParamValue>, modes: SubmitModes) => {
    const seconds = Number(values.clip_seconds);
    if (!(seconds > 0)) {
      setError("The clip's length is not known yet. Wait for its preview to load, then try again.");
      return;
    }
    // One seed for every segment, fixed now, so a random seed does not give
    // each segment a different swap.
    const seed = Number(values.seed);
    const who = String(values.prompt ?? "").trim();
    const character = String(values.character ?? "").trim();
    setError(null);
    // Split at the camera cuts unless the form says not to: the panel finds
    // them and the chain waits for `plan`.
    const split = values[SPLIT_SHOTS_PARAM] !== false;
    replace({
      id: newId(),
      ledger: 1,
      planning: split || undefined,
      freshEvery: freshEveryOf(values),
      values: {
        ...values,
        seed: Number.isInteger(seed) && seed >= 0 ? seed : Math.floor(Math.random() * 2 ** 31),
      },
      modes,
      segments: chainSegments(seconds),
      seconds,
      title: [who, character].filter(Boolean).join(" → ") || "Character swap",
      createdAt: Date.now(),
    });
  }, [replace]);

  /**
   * Carry on: un-pause, and send failed or lost segments again, each in its
   * turn. One ComfyUI lost touch with is asked about first: it may still be
   * rendering, or be done.
   */
  const { recheckLost, cancel } = jobs;
  const resume = useCallback(async () => {
    if (!project) return;
    setError(null);
    const lost = segmentJobs.flatMap((job) => (job && lostTrackOf(job) ? [job.promptId] : []));
    const answers = lost.length > 0 ? await recheckLost(lost) : {};
    if (lost.some((id) => !answers?.[id])) {
      setError("ComfyUI did not say what became of a segment it may still have, so nothing was sent. Press Resume to ask again.");
      return;
    }
    const again = new Set(
      segmentJobs.flatMap((job, index) => {
        if (!job || !hasFailed(job)) return [];
        // No one to swap there: the chain sends it as the original footage itself.
        if (foundNoOne(job) && !project.passedThrough?.includes(index)) return [];
        const answer = answers?.[job.promptId]?.state;
        return !lostTrackOf(job) || answer === "unknown" || answer === "error" ? [job.promptId] : [];
      }),
    );
    edit(project.id, (current) => {
      // Only those still on the take that failed: another tab may have resumed.
      const units = current.segments.flatMap((_, index) =>
        again.has(recordedTake(current, index)?.promptId ?? "") ? [sceneUnit(current, index)] : [],
      );
      return { ...resendUncertain(newAttempt(current, units)), paused: false };
    });
  }, [project, segmentJobs, recheckLost, edit]);

  /** Cancel what is queued, running or on its way, and send no more until Resume. */
  const stop = useCallback(async () => {
    if (!project) return;
    const { sending: claims = {} } = get() ?? {};
    const preparing = Object.keys(claims).filter((unit) => claims[unit].stage === "preparing");
    edit(project.id, (current) => ({
      ...withoutClaims(current, preparing.filter((unit) => current.sending?.[unit]?.stage === "preparing")),
      paused: true,
    }));
    const going = [
      ...Object.values(claims).flatMap((claim) => (claim.stage === "sent" && claim.promptId ? [claim.promptId] : [])),
      ...segmentJobs.flatMap((job) => (job && (job.phase === "queued" || job.phase === "running") ? [job.promptId] : [])),
    ];
    let missed = false;
    for (const promptId of new Set(going)) if (!(await cancel(promptId))) missed = true;
    if (missed) {
      setError("The segment could not be cancelled and may still be rendering. Cancel it from the library to retry.");
    }
  }, [project, segmentJobs, cancel, edit, get]);

  const sendJoin = useCallback(async (auto: boolean) => {
    if (!project) return;
    if (!stitchWorkflow) {
      setError("The join workflow is not available, so the segments cannot be joined here.");
      return;
    }
    if (wantsVoice && !voiceSound) {
      setError("The new voice is not ready yet. The join follows once it is.");
      return;
    }
    const soundtrack = wantsVoice ? voiceSound! : soundtrackOf(project);
    const clips = segmentJobs.map((job, index) => {
      const file = clipRef(job);
      if (!file) return null;
      const seconds = takeSeconds(job, project, index);
      return soundtrack ? { file, seconds, from: soundFrom(project, index) } : { file, seconds };
    });
    if (clips.some((clip) => clip === null)) {
      setError("Every segment needs a finished take before they can be joined.");
      return;
    }
    setError(null);
    setSending(true);
    try {
      const result = await dispatch(project.id, {
        unit: "join",
        allow: (current) => !(auto && current.paused) && recordedTakes(current) === takes,
        // Once per set of takes, whatever comes of it.
        once: (current) => !auto || current.joinTried !== takes,
        claimed: (current) => ({ ...current, joinTried: takes }),
        failed: (current) => ({ ...current, joinTried: takes }),
        prepare: () => ({
          workflow: stitchWorkflow,
          values: { scenes: JSON.stringify(clips), soundtrack, prompt: `Character swap: ${project.title}` },
          options: { derivedFrom: segmentJobs[0]?.promptId, musicVideo: tagFor(project, "join") },
        }),
      });
      if (result.kind === "refused") setError("The join was refused. See the message above.");
      if (result.kind === "uncertain") setError("The join may not have reached ComfyUI, which is being asked.");
    } finally {
      setSending(false);
    }
  }, [project, stitchWorkflow, segmentJobs, takes, dispatch, tagFor, wantsVoice, voiceSound]);
  /** Asked for by hand, so one ComfyUI never got is no obstacle to another. */
  const join = useCallback(async () => {
    if (project) edit(project.id, (current) => (current.sending?.join?.stage === "uncertain" ? newAttempt(current, ["join"]) : current));
    await sendJoin(false);
  }, [project, edit, sendJoin]);

  // Join on its own once every segment is done, once per set of takes. Not
  // while stopped: Resume, or the button, is what sends it then.
  useEffect(() => {
    if (!project || project.paused || !stitchWorkflow || sending || segmentJobs.length === 0) return;
    if (!segmentJobs.every((job) => job?.phase === "done")) return;
    if (wantsVoice && !voiceSound) return;
    if (joinJob || project.sending?.join || project.joinTried === takes) return;
    void sendJoin(true);
  }, [project, stitchWorkflow, sending, segmentJobs, joinJob, takes, sendJoin, wantsVoice, voiceSound]);

  /**
   * Send every segment without a good upscale to the Upscale workflow, at its
   * defaults bar the size and frame rate. One after another into the queue;
   * the join follows on its own once they are all done.
   */
  const sendUpscales = useCallback(
    async (size: number, frameRate: number, again: boolean) => {
      if (!project || !upscaleWorkflow) return;
      if (!segmentJobs.every((job) => job?.phase === "done")) {
        setError("Every segment needs a finished take before it can be upscaled.");
        return;
      }
      // Again: a new size and rate for every segment, and a join of its own
      // to follow. Otherwise the first size sent holds for the rest.
      const since = Date.now();
      const set = (project: LongSwapProject): LongSwapProject => again
        ? {
            ...project,
            upscaleRequested: true,
            upscaleSize: size,
            upscaleFrameRate: frameRate,
            upscaledJoinTried: undefined,
            upscalesSince: since,
            // The size the newest was made at, before the project's changes,
            // for an upscale from before sizes were recorded.
            upscaledAt:
              upscaledJoinJob && project.upscaleSize && !project.upscaledAt?.[upscaledJoinJob.promptId]
                ? {
                    ...project.upscaledAt,
                    [upscaledJoinJob.promptId]: {
                      size: project.upscaleSize,
                      frameRate: project.upscaleFrameRate ?? 1,
                    },
                  }
                : project.upscaledAt,
          }
        : {
            ...project,
            upscaleRequested: true,
            upscaleSize: project.upscaleSize ?? size,
            upscaleFrameRate: project.upscaleFrameRate ?? frameRate,
          };
      // Asked for, so it goes on after a Stop, and one ComfyUI never got may go again.
      edit(project.id, (current) => {
        const unsure = Object.keys(current.sending ?? {}).filter(
          (unit) => unit.startsWith("upscale") && current.sending![unit].stage === "uncertain",
        );
        return newAttempt({ ...set(current), paused: false }, unsure);
      });
      setError(null);
      setSending(true);
      try {
        for (let index = 0; index < segmentJobs.length; index += 1) {
          const existing = upscaleJobs[index];
          if (!again && existing && !hasFailed(existing)) continue;
          const take = segmentJobs[index]!;
          const output = take.outputs.find(
            (file) => (file.type || "output") === "output" && /\.(mp4|webm|mov|mkv)$/i.test(file.filename),
          );
          if (!output) {
            setError(`Segment ${index + 1} has no saved video to upscale.`);
            return;
          }
          const result = await dispatch(project.id, {
            unit: unitKey("upscale", segmentTag(project.segments, index)),
            // Still of this take, at the size this was asked for.
            allow: (current) =>
              !current.paused &&
              (!again || current.upscalesSince === since) &&
              recordedTake(current, index)?.promptId === take.promptId,
            prepare: async (current) => {
              // Into ComfyUI's input folder, where the upscale's loader reads —
              // the same copy the Upscale button makes.
              const { ref } = await api<{ ref: string }>("/api/remix", {
                method: "POST",
                body: JSON.stringify({ filename: output.filename, subfolder: output.subfolder, type: output.type }),
              });
              return {
                workflow: upscaleWorkflow,
                values: {
                  ...defaultValuesFor(upscaleWorkflow),
                  source_video: ref,
                  shorter_side: current.upscaleSize!,
                  frame_rate: String(current.upscaleFrameRate ?? 1),
                },
                options: { derivedFrom: take.promptId, musicVideo: tagFor(current, "upscale", index) },
              };
            },
          });
          if (result.kind === "failed") {
            setError(result.cause instanceof ApiError ? result.cause.message : "A segment could not be sent to the upscale.");
          } else if (result.kind === "uncertain") {
            setError(`Segment ${index + 1}'s upscale may not have reached ComfyUI, which is being asked.`);
          }
          if (result.kind !== "sent") {
            // Another tab's to send is no reason to stop; anything else is.
            const now = get();
            if (result.kind !== "dropped" || now?.id !== project.id || now.paused) return;
          }
        }
      } finally {
        setSending(false);
      }
    },
    [project, upscaleWorkflow, segmentJobs, upscaleJobs, upscaledJoinJob, dispatch, edit, get, tagFor],
  );
  const upscaleAll = useCallback(
    (size: number, frameRate: number) => sendUpscales(size, frameRate, false),
    [sendUpscales],
  );
  const upscaleAgain = useCallback(
    (size: number, frameRate: number) => sendUpscales(size, frameRate, true),
    [sendUpscales],
  );

  const allUpscaled = upscaleJobs.length > 0 && upscaleJobs.every((job) => job?.phase === "done");
  const upscaleSet = upscaleJobs.map((job) => job?.promptId ?? "").join(",");
  const sendUpscaledJoin = useCallback(async (auto: boolean) => {
    if (!project || !stitchWorkflow || !allUpscaled) return;
    // Under the clip's own sound or, with no sound in it, each segment's from
    // the take it upscaled — never the upscale's copy, which comes back a few
    // milliseconds short and stutters at every join. See multiSceneStitch.
    if (wantsVoice && !voiceSound) {
      setError("The new voice is not ready yet.");
      return;
    }
    const soundtrack = wantsVoice ? voiceSound! : soundtrackOf(project);
    const clips = upscaleJobs.map((job, index) => {
      const file = soundtrackedRef(job);
      const take = segmentJobs[index];
      const sound = clipRef(take);
      if (!file || !sound) return null;
      // The take's length by time: the upscale has its frames, at whatever rate.
      const seconds = takeSeconds(take, project, index);
      return soundtrack ? { file, seconds, from: soundFrom(project, index) } : { file, seconds, sound };
    });
    if (clips.some((clip) => clip === null)) {
      setError("Every segment needs a finished upscale before they can be joined.");
      return;
    }
    setError(null);
    const result = await dispatch(project.id, {
      unit: "upscaled-join",
      allow: (current) => !(auto && current.paused) && recordedTakes(current) === takes,
      once: (current) => !auto || current.upscaledJoinTried !== upscaleSet,
      claimed: (current) => ({ ...current, upscaledJoinTried: upscaleSet }),
      failed: (current) => ({ ...current, upscaledJoinTried: upscaleSet }),
      prepare: () => ({
        workflow: stitchWorkflow,
        values: { scenes: JSON.stringify(clips), soundtrack, prompt: `Character swap, upscaled: ${project.title}` },
        options: { derivedFrom: segmentJobs[0]?.promptId, musicVideo: tagFor(project, "upscaled-join") },
      }),
    });
    if (result.kind === "refused") setError("The join of the upscaled segments was refused. See the message above.");
    if (result.kind === "uncertain") setError("The join of the upscaled segments may not have reached ComfyUI, which is being asked.");
  }, [project, stitchWorkflow, allUpscaled, upscaleJobs, upscaleSet, segmentJobs, takes, dispatch, tagFor, wantsVoice, voiceSound]);

  // Join the upscales on their own once they are all done, once per set.
  useEffect(() => {
    if (!project?.upscaleRequested || project.paused || !allUpscaled || project.sending?.["upscaled-join"]) return;
    const joined =
      upscaledJoinJob !== undefined &&
      upscaledJoinJob.submittedAt >= Math.max(...upscaleJobs.map((job) => job!.submittedAt));
    if (joined || project.upscaledJoinTried === upscaleSet) return;
    void sendUpscaledJoin(true);
  }, [project, allUpscaled, upscaleJobs, upscaleSet, upscaledJoinJob, sendUpscaledJoin]);

  const joinUpscaled = useCallback(async () => {
    if (project) {
      edit(project.id, (current) =>
        current.sending?.["upscaled-join"]?.stage === "uncertain" ? newAttempt(current, ["upscaled-join"]) : current,
      );
    }
    await sendUpscaledJoin(false);
  }, [project, edit, sendUpscaledJoin]);

  const redo = useCallback(
    (index: number, through: number, choice?: SegmentChoice, split?: SegmentSplit) => {
      if (!project) return;
      let base = project;
      // `through` counts the segments as they were; a cut adds one before it.
      let last = Math.max(through, index + 1);
      if (split) {
        const segments = splitSegment(project.segments, index, split.at, split.fresh || split.keep, project.seconds);
        if (!segments) {
          setError(`Segment ${index + 1} cannot be cut there.`);
          return;
        }
        base = { ...shiftedAfter(project, index), segments };
        last += 1;
      }
      const first = split?.keep ? index + 1 : index;
      const redone = base.segments.map((_, i) => i).filter((i) => i >= first && i < last);
      const seeds = { ...base.seeds };
      const choices = { ...base.choices };
      const lostFrames = { ...base.lostFrames };
      const facing = { ...base.facing };
      let backImage = base.backImage;
      for (const i of redone) {
        seeds[i] = Math.floor(Math.random() * 2 ** 31);
        // Those after the first carry on from it, whatever they were told before.
        delete choices[i];
      }
      const formLost = String(base.values.lost_frames ?? "leave");
      const shotChoices = { ...base.shotChoices };
      /** Segments chosen to be the clip's own footage on this redo. */
      const originals: number[] = [];
      const decide = (i: number, told: SegmentChoice | undefined) => {
        if (told?.original) {
          // Left as it is, the way a shot set to no one is: passed through,
          // and the segment after it starts fresh.
          shotChoices[i] = { original: true };
          originals.push(i);
          return;
        }
        // Swapped after all, if it was left as it is before.
        const wasOriginal = shotChoices[i]?.original;
        if (wasOriginal) delete shotChoices[i];
        if (told && (told.box || told.pick)) choices[i] = { box: told.box, pick: told.pick };
        // A shot left as it is, redone: swapped after all, by the form's rule
        // unless told otherwise.
        else if (wasOriginal) choices[i] = { pick: String(base.values[PICK_PARAM] ?? "largest") };
        if (told?.lostFrames && told.lostFrames !== formLost) lostFrames[i] = told.lostFrames;
        else if (told?.lostFrames) delete lostFrames[i];
        if (told?.back) backImage = told.back;
        if (told?.facing === "auto") delete facing[i];
        else if (told?.facing) facing[i] = told.facing;
      };
      if (!split?.keep) decide(index, choice);
      if (split) decide(index + 1, split.after);
      setError(null);
      // What is under way for these is of the attempt being put down.
      const units = redone.map((i) => sceneUnit(base, i));
      for (const unit of units) {
        const claim = project.sending?.[unit];
        if (claim?.stage === "sent" && claim.promptId) void cancel(claim.promptId);
      }
      for (const i of redone) {
        const job = takesOf(base, own, "scene", segmentTag(base.segments, i))[0];
        if (job && (job.phase === "queued" || job.phase === "running")) void cancel(job.promptId);
      }
      edit(project.id, (current) => ({
        // Built on the project as this tab showed it, but for what was sent
        // meanwhile, which is never this tab's to take back.
        ...newAttempt({ ...base, runs: current.runs, attempts: current.attempts, sending: current.sending }, units),
        paused: false,
        seeds,
        choices,
        lostFrames,
        facing,
        backImage,
        shotChoices,
        passedThrough: [
          // A redone segment is tried for a swap again (if SAM still finds no
          // one, it passes through again), unless it is left as it is.
          ...(base.passedThrough ?? []).filter((i) => !redone.includes(i) || shotChoices[i]?.original),
          ...originals,
        ].filter((i, at, all) => all.indexOf(i) === at),
      }));
    },
    [project, own, cancel, edit],
  );

  const { submit } = jobs;
  const plan = useCallback(
    async (cuts: number[], shots: ShotChoice[], cutTimes: Record<number, number> = {}) => {
      if (!project || !workflow) return;
      setError(null);
      if (cuts.length === 0 && project.seconds <= CHAIN_OVER_SECONDS) {
        // One shot, short enough for one run: an ordinary run, as it would
        // have been without the split.
        const shot = shots[0] ?? {};
        setSending(true);
        try {
          const { id } = project;
          const promptId = await submit(
            workflow,
            {
              ...project.values,
              ...(shot.box ? pointedOut(project.values, shot.box) : {}),
              ...(shot.pick ? { [PICK_PARAM]: shot.pick, [SUBJECT_BOX_PARAM]: "" } : {}),
            },
            project.modes,
          );
          // Closed only if it is still this one: another may have been started meanwhile.
          if (promptId && get()?.id === id) replace(null);
          else if (!promptId) setError("The swap was refused. See the message above.");
        } finally {
          setSending(false);
        }
        return;
      }
      const segments = shotSegments(project.seconds, cuts, cutTimes);
      const firsts = segments.flatMap((segment, index) => (index === 0 || segment.cut ? [index] : []));
      const shotChoices: Record<number, ShotChoice> = {};
      const originals: number[] = [];
      firsts.forEach((first, shot) => {
        const choice = shots[shot] ?? {};
        const end = firsts[shot + 1] ?? segments.length;
        if (choice.original) {
          for (let index = first; index < end; index += 1) {
            shotChoices[index] = { original: true };
            originals.push(index);
          }
        } else if (choice.box || choice.pick) {
          shotChoices[first] = choice.box ? { box: choice.box } : { pick: choice.pick };
        }
      });
      if (originals.length === segments.length) {
        setError("Every shot is set to be left as it is, so there is no one to swap.");
        return;
      }
      edit(project.id, (current) => ({
        ...current,
        planning: undefined,
        cuts,
        segments,
        shotChoices,
        passedThrough: originals,
      }));
    },
    [project, workflow, submit, get, replace, edit],
  );

  const clear = useCallback(() => {
    replace(null);
    setError(null);
  }, [replace]);

  return {
    project,
    segmentJobs,
    states,
    joinJob,
    voiceJob,
    redoVoice,
    upscaleJobs,
    upscaledJoinJob,
    earlierUpscaledJoins,
    canUpscale: upscaleWorkflow !== undefined && stitchWorkflow !== undefined,
    sending,
    error,
    start,
    resume,
    stop,
    join,
    upscaleAll,
    upscaleAgain,
    joinUpscaled,
    redo,
    plan,
    clear,
  };
}
