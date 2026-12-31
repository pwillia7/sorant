"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { JobsController } from "@/hooks/use-jobs";
import { clipRef } from "@/hooks/use-long-swap";
import { UnsavedError, useProject, type ProjectRun } from "@/hooks/use-project";
import { isSilentClip } from "@/lib/audio-track";
import type { ProjectSlot } from "@/lib/app-store";
import { api } from "@/lib/client";
import { lostTrackOf, type Job, type JobOutput, type MusicVideoPart, type MusicVideoTag } from "@/lib/jobs";
import {
  hasFailed, newAttempt, resendUncertain, takesOf, unitKey, withoutClaims, type Claim, type ProjectLedger,
} from "@/lib/project-ledger";
import type { RunModes } from "@/lib/workflows/modes";
import { CHAIN_FPS, chainValue, chainWindows, type ChainWindow } from "@/lib/workflows/chain";
import type { ParamValue, WorkflowSummary } from "@/lib/workflows/types";
import { parseVoicePlan, VOICE_PLAN_PARAM, voiceSpans } from "@/lib/workflows/voice";
import {
  isRawPart,
  planPauses,
  revoiceWindows,
  spansIn,
  windowRange,
  windowValue,
} from "@/lib/workflows/voice-windows";
import { newId } from "@/lib/new-id";

/**
 * A Remix of a clip longer than one window, as a chain of runs (chain.ts).
 *
 * Each window is an ordinary run of the workflow with its `segment` param
 * set, so the loader reads only that stretch of the clip. The windows do not
 * depend on one another, so every one is queued as soon as the chain starts —
 * there is no carrying on to wait for — and the multi-scene join lays the
 * takes end to end once the last is done. The project keeps its own record of
 * what it has sent (project-ledger.ts), so a closed tab loses nothing, and
 * neither does a cleared library: the box keeps working through the queue, and
 * the join is sent when the page next sees every window done.
 *
 * A window that failed is sent again by Resume; a finished one can be redone
 * with a new seed, and the join follows on its own.
 *
 * With **continuous parts** on, a window carries on from the one before it
 * (chain.ts), so it waits for that one's take: when it is done, its latent
 * tail is copied into ComfyUI's input folder — the hand-off Extend makes —
 * and the next window is sent with it. Redoing a window then redoes every
 * window after it, since each was made from the take before.
 *
 * A long **Voice swap on H3** is a chain of the same shape (chain kind
 * "voice"): its windows are voice-windows.ts's, which overlap, only those with
 * a chosen line in them are sent, each run returns its window's new sound
 * alone, and the Voice join (voice-join.ts) lays them together under the
 * clip's untouched picture. It keeps its own project, so a long remix and a
 * long voice swap can be under way at once.
 */

const STORAGE_KEY = "sorant-clip-chain" as const;
/** Where a long H3 Voice swap's project is kept. */
export const VOICE_CHAIN_STORAGE_KEY = "sorant-voice-chain" as const;

type SubmitModes = RunModes & { lowVram?: boolean; localDirector?: string; rewriteModel?: string };

/**
 * `waiting` has not been sent, by this project's own record. `sending` is on
 * its way, and `uncertain` may or may not have arrived. See project-ledger.ts.
 */
export type WindowState = "waiting" | "sending" | "uncertain" | "queued" | "running" | "done" | "failed";

export interface ClipChainProject extends ProjectLedger {
  id: string;
  /** The workflow every window runs. */
  workflowId: string;
  /** The form as it was at Generate, seed fixed, so every window is the same remix. */
  values: Record<string, ParamValue>;
  modes: SubmitModes;
  windows: ChainWindow[];
  /** The clip's length as measured. */
  seconds: number;
  title: string;
  createdAt: number;
  /** Set by Stop: nothing more is sent until Resume. */
  paused?: boolean;
  /** The takes last joined on their own, as their prompt ids: once per set. */
  joinTried?: string;
  /** The seed a redone window runs with, in place of the project's. */
  seeds?: Record<number, number>;
  /** Each window carries on from the take before it. See chain.ts. */
  continuous?: boolean;
  /** "voice" for a long H3 Voice swap: overlapping windows, each one's sound joined. See chain.ts. */
  kind?: "remix" | "voice";
}

export interface ClipChainController {
  project: ClipChainProject | null;
  /** Each window's newest take, in clip order. */
  windowJobs: Array<Job | undefined>;
  states: WindowState[];
  joinJob: Job | undefined;
  sending: boolean;
  error: string | null;
  start: (values: Record<string, ParamValue>, modes: SubmitModes) => void;
  resume: () => Promise<void>;
  stop: () => Promise<void>;
  join: () => Promise<void>;
  /** Remix one finished window again, with a new seed. */
  redo: (index: number) => void;
  clear: () => void;
}

/** Where a part of a chain has got to, from its newest take and any claim on it. */
export function stateOf(job: Job | undefined, claim: Claim | undefined): WindowState {
  if (claim) return claim.stage === "uncertain" ? "uncertain" : "sending";
  if (!job) return "waiting";
  if (job.phase === "done") return "done";
  if (hasFailed(job)) return "failed";
  return job.phase === "running" ? "running" : "queued";
}

/** How many frames a window delivers, the last one to the end of the clip. */
export function windowFrames(project: Pick<ClipChainProject, "windows" | "seconds" | "kind">, index: number): number {
  const window = project.windows[index];
  if (project.kind === "voice") {
    return Math.max(1, Math.min(window.frames, Math.round(project.seconds * CHAIN_FPS) - window.start));
  }
  if (index < project.windows.length - 1) return window.frames;
  return Math.max(1, Math.round(project.seconds * CHAIN_FPS) - window.start);
}

/**
 * A voice part's saved sound: `raw` the take the join reads (H3's whole
 * window, redrawn), `preview` the take laid over the window's own sound
 * inside the chosen lines, which parts from before 0.39.2 do not have.
 */
export function voicePartFiles(job: Job | undefined): { raw?: JobOutput; preview?: JobOutput } {
  if (job?.phase !== "done") return {};
  const sounds = job.outputs.filter(
    (file) => (file.type || "output") === "output" && /\.(flac|wav|mp3)$/i.test(file.filename),
  );
  return { raw: sounds.find((file) => isRawPart(file.filename)), preview: sounds.find((file) => !isRawPart(file.filename)) };
}

const randomSeed = () => Math.floor(Math.random() * 2 ** 31);

export function useClipChain({
  workflow,
  stitchWorkflow,
  jobs,
  storageKey = STORAGE_KEY,
}: {
  workflow: WorkflowSummary | undefined;
  /** What joins the takes: the multi-scene join, or for a voice chain the Voice join. */
  stitchWorkflow: WorkflowSummary | undefined;
  jobs: JobsController;
  storageKey?: ProjectSlot;
}): ClipChainController {
  const { project, own, get, replace, edit, dispatch } = useProject<ClipChainProject>({ slot: storageKey, jobs });
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chain = workflow?.chain;

  const tagFor = useCallback(
    (current: ClipChainProject, part: MusicVideoPart, index?: number): MusicVideoTag => ({
      projectId: current.id,
      part,
      scene: index,
      title: current.title,
      scenes: current.windows.length,
      kind: current.kind ?? "remix",
    }),
    [],
  );

  const windowJobs = useMemo(
    () => (project ? project.windows.map((_, index) => takesOf(project, own, "scene", index)[0]) : []),
    [project, own],
  );
  const states = useMemo(
    () => windowJobs.map((job, index) => stateOf(job, project?.sending?.[unitKey("scene", index)])),
    [windowJobs, project],
  );
  const joinJob = useMemo(() => {
    if (!project || !windowJobs.every(Boolean)) return undefined;
    const newestTake = Math.max(...windowJobs.map((job) => job!.submittedAt));
    return takesOf(project, own, "join").find((job) => job.submittedAt >= newestTake);
  }, [project, own, windowJobs]);

  const windowRun = useCallback(
    (current: ClipChainProject, index: number, tail = ""): ProjectRun | null => {
      if (!workflow || !chain) return null;
      if (current.kind === "voice") {
        const seedParam = chain.seedParam ?? "seed";
        return {
          workflow,
          values: {
            ...current.values,
            [seedParam]: current.seeds?.[index] ?? current.values[seedParam],
            [chain.segmentParam]: windowValue(current.windows[index], index + 1, current.windows.length),
          },
          options: { ...current.modes, musicVideo: tagFor(current, "scene", index) },
        };
      }
      const lead = current.windows[index].lead ?? 0;
      return {
        workflow,
        values: {
          ...current.values,
          seed: current.seeds?.[index] ?? current.values.seed,
          [chain.segmentParam]: chainValue(current.windows, index),
          ...(chain.continuous ? { [chain.continuous.tailParam]: tail } : {}),
          // What the director is told the clip runs: what this window loads.
          [chain.lengthParam]: (windowFrames(current, index) + lead) / CHAIN_FPS,
        },
        options: { ...current.modes, musicVideo: tagFor(current, "scene", index) },
      };
    },
    [workflow, chain, tagFor],
  );

  /**
   * The latent tail of the take a continuous window carries on from, copied
   * into ComfyUI's input folder. The tail and not the take: the window reads
   * its own stretch of the source clip. Empty when ComfyUI no longer has it (a
   * restart forgets run history): the window then runs without the held
   * frames, an ordinary part.
   */
  const tailOf = useCallback(async (job: Job): Promise<string> => {
    const saved = job.outputs.find(
      (file) => (file.type || "output") === "output" && /\.(mp4|webm|mov|mkv)$/i.test(file.filename),
    );
    if (!saved) return "";
    const { tail } = await api<{ tail?: string | null }>("/api/remix", {
      method: "POST",
      body: JSON.stringify({
        filename: saved.filename,
        subfolder: saved.subfolder,
        type: saved.type || "output",
        tailOf: job.promptId,
        tailOnly: true,
      }),
    });
    return tail ?? "";
  }, []);

  // Send every window its project has not sent, in order. `dispatch` makes
  // sure of each that no other pass, and no other tab, is sending it too.
  useEffect(() => {
    if (!project || project.paused || !workflow || sending) return;
    let waiting = states.flatMap((state, index) => (state === "waiting" ? [index] : []));
    // A continuous window goes only once the take before it is done: the
    // first that is ready, and the rest on a later pass.
    if (project.continuous) {
      waiting = waiting.filter((index) => index === 0 || states[index - 1] === "done").slice(0, 1);
    }
    if (waiting.length === 0) return;
    const paused = (current: ClipChainProject) => ({ ...current, paused: true });
    setSending(true);
    setError(null);
    void (async () => {
      try {
        for (const index of waiting) {
          const before = project.continuous && index > 0 ? windowJobs[index - 1] : undefined;
          const result = await dispatch(project.id, {
            unit: unitKey("scene", index),
            allow: (current) =>
              !current.paused &&
              takesOf(current, Object.values(current.runs ?? {}) as Job[], "scene", index).length === 0 &&
              // Carrying on from the take it is about to be handed, not one redone since.
              (!before || (current.attempts?.[unitKey("scene", index - 1)] ?? 0) === (before.musicVideo?.attempt ?? 0)),
            failed: paused,
            prepare: async (current) => windowRun(current, index, before ? await tailOf(before) : ""),
          });
          if (result.kind === "failed" && result.cause instanceof UnsavedError) setError(result.cause.message);
          else if (result.kind === "failed") {
            setError(`Part ${index} could not be handed on to part ${index + 1}. Press Resume to try again.`);
          } else if (result.kind === "refused") {
            setError(`Part ${index + 1} was refused. See the message above, then press Resume.`);
          } else if (result.kind === "uncertain") {
            setError(`Part ${index + 1} may not have reached ComfyUI, which is being asked. Resume sends it again if it did not.`);
          }
          const now = get();
          if (now?.id !== project.id || now.paused) return;
        }
      } finally {
        setSending(false);
      }
    })();
  }, [project, workflow, states, windowJobs, sending, windowRun, tailOf, dispatch, get]);

  const start = useCallback(
    (values: Record<string, ParamValue>, modes: SubmitModes) => {
      if (!workflow || !chain) return;
      const seconds = Number(values[chain.lengthParam]);
      if (!(seconds > 0)) {
        setError("The clip's length is not known yet. Wait for its preview to load, then try again.");
        return;
      }
      setError(null);
      if (chain.kind === "voice") {
        const source = String(values[chain.clipParam] ?? "");
        let chosen: number[][] | null;
        try {
          const spans = voiceSpans(values, source);
          chosen = spans ? (JSON.parse(spans) as number[][]) : null;
        } catch (refused) {
          setError(refused instanceof Error ? refused.message : "The voice plan could not be read.");
          return;
        }
        const plan = parseVoicePlan(values[VOICE_PLAN_PARAM]);
        // Only the windows with a chosen line in them are sent: the rest of
        // the clip keeps its own sound anyway.
        const windows = revoiceWindows(seconds, planPauses(plan)).filter(
          (window) => spansIn(chosen, windowRange(window)).length > 0,
        );
        if (windows.length === 0) {
          setError("Nothing chosen falls inside the clip. Find the voices again.");
          return;
        }
        const seedParam = chain.seedParam ?? "seed";
        const voiceSeed = Number(values[seedParam]);
        replace({
          id: newId(),
          ledger: 1,
          workflowId: workflow.id,
          values: { ...values, [seedParam]: Number.isInteger(voiceSeed) && voiceSeed >= 0 ? voiceSeed : randomSeed() },
          modes,
          windows,
          seconds,
          kind: "voice",
          title: String(values.voice_reference ?? "").replace(/\.[^.]+$/, "") || "New voice",
          createdAt: Date.now(),
        });
        return;
      }
      const seed = Number(values.seed);
      const prompt = String(values.prompt ?? "").trim();
      const continuous = chain.continuous !== undefined && values[chain.continuous.param] === true;
      replace({
        id: newId(),
        ledger: 1,
        workflowId: workflow.id,
        // One seed for every window, fixed now, so a random seed does not
        // make each part a different remix.
        values: { ...values, seed: Number.isInteger(seed) && seed >= 0 ? seed : randomSeed() },
        modes,
        windows: chainWindows(seconds, continuous),
        seconds,
        continuous,
        title: prompt ? prompt.slice(0, 80) : "Remix",
        createdAt: Date.now(),
      });
    },
    [workflow, chain, replace],
  );

  /**
   * Un-pause, and send every failed window again. One ComfyUI lost touch with
   * is asked about first: it may still be rendering, or be done.
   */
  const { recheckLost, cancel } = jobs;
  const resume = useCallback(async () => {
    if (!project) return;
    setError(null);
    const lost = windowJobs.flatMap((job) => (job && lostTrackOf(job) ? [job.promptId] : []));
    const answers = lost.length > 0 ? await recheckLost(lost) : {};
    const unanswered = lost.filter((id) => !answers?.[id]);
    if (unanswered.length > 0) {
      setError("ComfyUI did not say what became of a part it may still have, so nothing was sent. Press Resume to ask again.");
      return;
    }
    const again = windowJobs.flatMap((job, index) =>
      job && hasFailed(job) && (!lostTrackOf(job) || answers?.[job.promptId]?.state === "unknown" || answers?.[job.promptId]?.state === "error")
        ? [{ unit: unitKey("scene", index), promptId: job.promptId, index }]
        : [],
    );
    edit(project.id, (current) => {
      const own = Object.values(current.runs ?? {}) as Job[];
      // Only those still on the take that failed: another tab may have resumed.
      const units = again.filter(({ index, promptId }) => takesOf(current, own, "scene", index)[0]?.promptId === promptId);
      return { ...resendUncertain(newAttempt(current, units.map(({ unit }) => unit))), paused: false };
    });
  }, [project, windowJobs, recheckLost, edit]);

  /** Cancel every window still queued, running or on its way, and send no more until Resume. */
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
      ...windowJobs.flatMap((job) => (job && (job.phase === "queued" || job.phase === "running") ? [job.promptId] : [])),
    ];
    let missed = 0;
    for (const promptId of new Set(going)) if (!(await cancel(promptId))) missed += 1;
    if (missed > 0) {
      setError(`${missed} part${missed === 1 ? "" : "s"} could not be cancelled and may still be rendering. Cancel from the library to retry.`);
    }
  }, [project, windowJobs, cancel, edit, get]);

  // A continuous window's takes after it were made from the take being
  // replaced, so they go too, and follow it again in order.
  const redo = useCallback(
    (index: number) => {
      if (!project) return;
      const last = project.continuous ? project.windows.length : index + 1;
      const indexes = project.windows.flatMap((_, i) => (i >= index && i < last ? [i] : []));
      for (const i of indexes) {
        const job = windowJobs[i];
        if (job && (job.phase === "queued" || job.phase === "running")) void cancel(job.promptId);
        const claim = project.sending?.[unitKey("scene", i)];
        if (claim?.stage === "sent" && claim.promptId) void cancel(claim.promptId);
      }
      const seed = randomSeed();
      edit(project.id, (current) => ({
        ...newAttempt(current, indexes.map((i) => unitKey("scene", i))),
        paused: false,
        seeds: { ...current.seeds, [index]: seed },
      }));
    },
    [project, windowJobs, cancel, edit],
  );

  const joinTakes = windowJobs.map((job) => job?.promptId ?? "").join(",");
  const sendJoin = useCallback(async (auto: boolean) => {
    if (!project || !chain) return;
    const put = async (values: Record<string, ParamValue>) => {
      if (!stitchWorkflow) return;
      setError(null);
      setSending(true);
      try {
        const result = await dispatch(project.id, {
          unit: "join",
          allow: (current) => {
            if (auto && current.paused) return false;
            // Still of these takes.
            const own = Object.values(current.runs ?? {}) as Job[];
            return joinTakes === current.windows.map((_, i) => takesOf(current, own, "scene", i)[0]?.promptId ?? "").join(",");
          },
          // Once per set of takes, whatever comes of it.
          once: (current) => !auto || current.joinTried !== joinTakes,
          claimed: (current) => ({ ...current, joinTried: joinTakes }),
          failed: (current) => ({ ...current, joinTried: joinTakes }),
          prepare: () => ({
            workflow: stitchWorkflow,
            values,
            options: { derivedFrom: windowJobs[0]?.promptId, musicVideo: tagFor(project, "join") },
          }),
        });
        if (result.kind === "failed" && result.cause instanceof UnsavedError) setError(result.cause.message);
        if (result.kind === "refused") setError("The join was refused. See the message above.");
        if (result.kind === "uncertain") setError("The join may not have reached ComfyUI, which is being asked.");
      } finally {
        setSending(false);
      }
    };
    if (!stitchWorkflow) {
      setError("The join workflow is not available, so the parts cannot be joined here.");
      return;
    }
    const source = String(project.values[chain.clipParam] ?? "");
    if (project.kind === "voice") {
      const windows = windowJobs.map((job, index) => {
        const raw = voicePartFiles(job).raw;
        const file = raw ? `${raw.subfolder ? `${raw.subfolder}/` : ""}${raw.filename} [output]` : null;
        return file ? { file, start: project.windows[index].start / CHAIN_FPS } : null;
      });
      if (windows.some((window) => window === null)) {
        setError("Every part needs a finished take before they can be joined.");
        return;
      }
      await put({
        source_video: source,
        windows: JSON.stringify(windows),
        [VOICE_PLAN_PARAM]: project.values[VOICE_PLAN_PARAM] ?? "",
        prompt: `Voice swap: ${project.title}`,
      });
      return;
    }
    const sound = chain.keepsClipSound;
    const keepsClip =
      sound !== undefined && String(project.values[sound.param] ?? sound.fallback) === sound.value;
    const soundtrack = keepsClip && source && !isSilentClip(source) ? source : "";
    const clips = windowJobs.map((job, index) => {
      const file = clipRef(job);
      if (!file) return null;
      // The graph cuts each take to its window, and the sound is cut to
      // match here; a take measured short (a frame lost in the encode) is
      // timed as what it is, so the sound does not run ahead of the picture.
      const planned = windowFrames(project, index) / CHAIN_FPS;
      const saved = job?.outputs.find((output) => clipRef(job)?.endsWith(`${output.filename} [output]`));
      const measured = saved?.metadata?.duration;
      const seconds = typeof measured === "number" && measured > 0 ? Math.min(measured, planned) : planned;
      return soundtrack ? { file, seconds, from: project.windows[index].start / CHAIN_FPS } : { file, seconds };
    });
    if (clips.some((clip) => clip === null)) {
      setError("Every part needs a finished take before they can be joined.");
      return;
    }
    await put({ scenes: JSON.stringify(clips), soundtrack, prompt: `Remix: ${project.title}` });
  }, [project, chain, stitchWorkflow, windowJobs, joinTakes, dispatch, tagFor]);
  /** Asked for by hand, so one ComfyUI never got is no obstacle to another. */
  const join = useCallback(async () => {
    if (project) edit(project.id, (current) => (current.sending?.join?.stage === "uncertain" ? newAttempt(current, ["join"]) : current));
    await sendJoin(false);
  }, [project, edit, sendJoin]);

  // Join on its own once every window is done, once per set of takes. Not
  // while stopped: Resume, or the button, is what sends it then.
  useEffect(() => {
    if (!project || project.paused || !stitchWorkflow || sending || windowJobs.length === 0) return;
    if (!windowJobs.every((job) => job?.phase === "done")) return;
    if (joinJob || project.sending?.join || project.joinTried === joinTakes) return;
    void sendJoin(true);
  }, [project, stitchWorkflow, sending, windowJobs, joinJob, joinTakes, sendJoin]);

  const clear = useCallback(() => {
    replace(null);
    setError(null);
  }, [replace]);

  return { project, windowJobs, states, joinJob, sending, error, start, resume, stop, join, redo, clear };
}
