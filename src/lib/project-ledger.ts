"use client";

import { isActive, lostTrackOf, type Job, type JobPhase, type MusicVideoPart, type RecheckStatus } from "@/lib/jobs";

/**
 * What a project has sent, kept on the project itself.
 *
 * A chain, a swap or a planned video is many runs, and what may be sent next
 * depends on what already was. That used to be read off the history: no job
 * for a part meant the part was not sent. But the history is the user's to
 * tidy and has a size limit, so clearing it had finished work rendered again.
 *
 * So each project carries its own record. A part of it, a "unit", is named by
 * `unitKey` and is in exactly one of these states for its current attempt:
 *
 * - **never sent**: no run in `runs` and no claim in `sending`. The only state
 *   anything is sent from.
 * - **being sent**: a claim, `preparing` (nothing has gone out yet) or `sent`
 *   (the request went out, under an id chosen and saved beforehand).
 * - **uncertain**: a claim whose request may or may not have arrived. Never
 *   sent again without someone asking for it.
 * - **in flight, completed, failed, forgotten**: a run in `runs`, with
 *   ComfyUI's last word on it. Forgotten is the phase `unknown`.
 *
 * Redo and Resume move a unit to a new attempt, which has nothing against it
 * yet; runs of the attempts before stay on record and no longer count.
 */
export interface ProjectLedger {
  id: string;
  /** Set on every project whose record can be trusted. See `upgradeProject`. */
  ledger?: 1;
  /** Which attempt each unit is on. Absent is the first, 0. */
  attempts?: Record<string, number>;
  /** Every run this project has sent, by prompt id. */
  runs?: Record<string, RunRecord>;
  /** Units being sent now, or whose sending never got an answer. */
  sending?: Record<string, Claim>;
  /** How many times it was stopped, so work still being got ready, in any tab, is not sent. */
  stops?: number;
}

/** A job without what only the history shows, so a project can keep all of its own. */
export type RunRecord = Pick<
  Job,
  | "promptId" | "workflowId" | "workflowName" | "derivedFrom" | "musicVideo" | "submittedAt" | "startedAt"
  | "completedAt" | "phase" | "outputs" | "error" | "lostContact" | "recovered" | "runKey"
>;

export interface Claim {
  /** The id the run is sent under. Absent only on one made by `upgradeProject`. */
  promptId?: string;
  attempt: number;
  stage: "preparing" | "sent" | "uncertain";
  /** When the claim was made, or last kept alive. */
  at: number;
  /** What to write on the project once the run is accepted. */
  note?: Record<string, unknown>;
  /** Someone asked for it to be sent again, if ComfyUI turns out not to have it. */
  resend?: boolean;
  /** Stopped while on its way: whoever hears it was accepted cancels it. */
  unwanted?: boolean;
}

/**
 * How long a claim that has sent nothing holds without being kept alive. A tab
 * renews its own every `CLAIM_RENEW_MS`, so past this the tab is gone.
 */
export const CLAIM_LEASE_MS = 45_000;
export const CLAIM_RENEW_MS = 15_000;
/** How long after sending a missing job record may still turn up: longer than /api/generate runs. */
export const SENT_LEASE_MS = 100_000;

export const unitKey = (part: MusicVideoPart | string, scene?: number): string =>
  scene === undefined ? part : `${part}:${scene}`;

export const attemptOf = (project: ProjectLedger, unit: string): number => project.attempts?.[unit] ?? 0;

const RUN_FIELDS = [
  "promptId", "workflowId", "workflowName", "derivedFrom", "musicVideo", "submittedAt", "startedAt",
  "completedAt", "phase", "outputs", "error", "lostContact", "recovered", "runKey",
] as const;

export function runRecord(job: Job): RunRecord {
  return Object.fromEntries(
    RUN_FIELDS.flatMap((field) => (job[field] === undefined ? [] : [[field, job[field]]])),
  ) as unknown as RunRecord;
}

/** A run as the panels take one, for when its job is not to be had. */
export const jobOfRun = (run: RunRecord): Job => ({
  prompt: "",
  hasAudio: true,
  queuePosition: null,
  resolved: {},
  estimatedSeconds: null,
  ...run,
});

/** Same data, whatever order it was written in. An undefined field is a missing one. */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (!sameData(left[key], right[key])) return false;
  }
  return true;
}

/** Every job of the project: the live record of each, and the project's own of any without one. */
export function projectJobs(project: ProjectLedger | null, jobs: Job[]): Job[] {
  if (!project) return [];
  const own = jobs.filter((job) => job.musicVideo?.projectId === project.id && !job.sending);
  const live = new Set(own.map((job) => job.promptId));
  // Not the director's: its runs are dropped once their reply has been read.
  const kept = Object.values(project.runs ?? {}).filter(
    (run) => !live.has(run.promptId) && run.musicVideo?.part !== "plan",
  );
  return [...own, ...kept.map(jobOfRun)];
}

/** The project with its record of these jobs brought up to date, or the same object. */
export function recordRuns<P extends ProjectLedger>(project: P, jobs: Job[]): P {
  let runs = project.runs;
  for (const job of jobs) {
    if (job.musicVideo?.projectId !== project.id || job.sending || job.musicVideo.part === "plan") continue;
    const run = runRecord(job);
    if (!sameData(runs?.[job.promptId], run)) runs = { ...runs, [job.promptId]: run };
  }
  return runs === project.runs ? project : { ...project, runs };
}

/** The jobs of one unit's current attempt, newest first. */
export function takesOf(project: ProjectLedger, jobs: Job[], part: MusicVideoPart, scene?: number): Job[] {
  const attempt = attemptOf(project, unitKey(part, scene));
  return jobs
    .filter(
      (job) =>
        job.musicVideo?.part === part &&
        job.musicVideo.scene === scene &&
        (job.musicVideo.attempt ?? 0) === attempt,
    )
    .sort((a, b) => b.submittedAt - a.submittedAt);
}

/** The same, newest only, by the project's own record: for asking inside a transaction. */
export const recordedTake = (project: ProjectLedger, part: MusicVideoPart, scene?: number): Job | undefined =>
  takesOf(project, Object.values(project.runs ?? {}) as Job[], part, scene)[0];

const without = <T,>(record: Record<string, T> | undefined, keys: string[]): Record<string, T> | undefined => {
  if (!record || !keys.some((key) => key in record)) return record;
  const rest = Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
  return Object.keys(rest).length > 0 ? rest : undefined;
};

export const withoutClaims = <P extends ProjectLedger>(project: P, units: string[]): P => {
  const sending = without(project.sending, units);
  return sending === project.sending ? project : { ...project, sending };
};

/** These units moved to a new attempt, free to be sent. */
export function newAttempt<P extends ProjectLedger>(project: P, units: string[]): P {
  const attempts = { ...project.attempts };
  for (const unit of units) attempts[unit] = attemptOf(project, unit) + 1;
  return { ...withoutClaims(project, units), attempts };
}

/** Units whose sending never got an answer let go of, because someone asked for them again. */
export function withoutUncertain<P extends ProjectLedger>(project: P, units: string[]): P {
  const unsure = units.filter((unit) => project.sending?.[unit]?.stage === "uncertain");
  return unsure.length > 0 ? newAttempt(project, unsure) : project;
}

/** Stop, for units nothing has gone out for yet: their claims let go. */
export const withoutUnsent = <P extends ProjectLedger>(project: P, units: string[]): P =>
  withoutClaims(project, units.filter((unit) => project.sending?.[unit]?.stage === "preparing"));

/** Stop, for the rest: every run on its way to ComfyUI, queued there or running, once each. */
export const goingRuns = (claims: Array<Claim | undefined>, jobs: Array<Job | undefined>): string[] => [
  ...new Set([
    ...claims.flatMap((claim) => (claim?.stage === "sent" && claim.promptId ? [claim.promptId] : [])),
    ...jobs.flatMap((job) => (job && isActive(job) ? [job.promptId] : [])),
  ]),
];

/**
 * Resume, for takes that failed: the ids of those that may be made again. One
 * ComfyUI lost touch with is asked about first, since it may still be
 * rendering, or be done. Null when ComfyUI did not answer for one of them, and
 * then nothing may be.
 */
export async function failedForGood(
  takes: Array<Job | undefined>,
  recheckLost: (promptIds: string[]) => Promise<Record<string, RecheckStatus> | null>,
): Promise<Set<string> | null> {
  const failed = takes.flatMap((job) => (job && hasFailed(job) ? [job] : []));
  const lost = failed.filter(lostTrackOf).map((job) => job.promptId);
  const answers = lost.length > 0 ? await recheckLost(lost) : {};
  if (lost.some((id) => !answers?.[id])) return null;
  return new Set(
    failed.flatMap((job) => {
      const answer = answers?.[job.promptId]?.state;
      return !lostTrackOf(job) || answer === "unknown" || answer === "error" ? [job.promptId] : [];
    }),
  );
}

/**
 * Resume, for units whose sending never got an answer: one ComfyUI has been
 * asked about and does not have goes again now, and one still being asked
 * about goes once the answer is no.
 */
export function resendUncertain<P extends ProjectLedger>(project: P): P {
  const claims = Object.entries(project.sending ?? {});
  const settled = claims.flatMap(([unit, claim]) => (claim.stage === "uncertain" ? [unit] : []));
  const open = claims.filter(([, claim]) => claim.stage === "sent" && !claim.resend);
  if (settled.length === 0 && open.length === 0) return project;
  return newAttempt(
    {
      ...project,
      sending: {
        ...project.sending,
        ...Object.fromEntries(open.map(([unit, claim]) => [unit, { ...claim, resend: true }])),
      },
    },
    settled,
  );
}

/**
 * For a Redo that had to wait for the runs it replaces to end: whether these
 * units are still as they were when it was asked for. Not so once it was
 * stopped, or another Redo got there first.
 */
export const unmoved = (current: ProjectLedger, before: ProjectLedger, units: string[]): boolean =>
  (current.stops ?? 0) === (before.stops ?? 0) &&
  units.every((unit) => attemptOf(current, unit) === attemptOf(before, unit));

const FAILED = new Set<JobPhase>(["error", "cancelled", "unknown"]);
const isDone = (job: Job | undefined) => job?.phase === "done";

interface OldChain extends ProjectLedger {
  windows?: Array<unknown>;
  segments?: Array<{ tag?: number; cut?: boolean; fresh?: boolean }>;
  continuous?: boolean;
  planning?: boolean;
  paused?: boolean;
  redoneAt?: Record<number, number>;
  joinTried?: string;
  values?: Record<string, unknown>;
}
interface OldPlanned extends ProjectLedger {
  scenes?: Array<{ promptId?: string; upscalePromptId?: string; waiting?: boolean }>;
  shotsPromptId?: string;
  upscaleRequested?: boolean;
  stitchPromptId?: string;
  upscaledStitchPromptId?: string;
}

/**
 * A project from before it kept its own record, given one.
 *
 * What it sent can only be read off the history it had, and a part with no job
 * there may have been sent and cleared since. Unless something shows it cannot
 * have been — a part that needs the one before it, which is not done — it is
 * marked uncertain and the project paused: Resume sends it, nothing else does.
 *
 * Returns the jobs too, since tags gain the attempt they belong to and a
 * planned video's cleared runs get a record to be asked about by.
 */
export function upgradeProject<P extends ProjectLedger>(
  original: P,
  jobs: Job[],
  now = Date.now(),
  /** Trust nothing to be unsent: for when what happens next cannot be saved. */
  hold = false,
): { project: P; jobs: Job[] } {
  if (original.ledger === 1) return { project: original, jobs };
  const project = { ...original, ledger: 1 as const } as P & OldChain & OldPlanned;
  const mine = (job: Job) => job.musicVideo?.projectId === project.id;

  const units = project.segments ?? project.windows;
  if (units) {
    const tags = units.map((unit, index) => (unit as { tag?: number } | undefined)?.tag ?? index);
    const attempts: Record<string, number> = {};
    const since = new Map<number, number>();
    tags.forEach((tag, index) => {
      const redone = project.redoneAt?.[index];
      if (redone === undefined) return;
      attempts[unitKey("scene", tag)] = 1;
      since.set(tag, redone);
    });
    const tagged = jobs.map((job) => {
      const scene = job.musicVideo?.scene;
      if (!mine(job) || job.musicVideo?.part !== "scene" || scene === undefined || !since.has(scene)) return job;
      return { ...job, musicVideo: { ...job.musicVideo, attempt: job.submittedAt >= since.get(scene)! ? 1 : 0 } };
    });
    project.attempts = attempts;
    const own = tagged.filter(mine);
    const takes = tags.map((tag) => takesOf(project, own, "scene", tag)[0]);
    const inOrder = Boolean(project.segments ?? project.continuous);
    const sending: Record<string, Claim> = {};
    const unsent: boolean[] = [];
    takes.forEach((take, index) => {
      const before = index > 0 ? takes[index - 1] : undefined;
      unsent[index] =
        !take &&
        (project.planning === true ||
          (inOrder &&
            index > 0 &&
            (before ? !isDone(before) : unsent[index - 1]) &&
            !takes.slice(index).some(Boolean)));
      if (!take && !unsent[index]) {
        sending[unitKey("scene", tags[index])] = {
          attempt: attempts[unitKey("scene", tags[index])] ?? 0, stage: "uncertain", at: now,
        };
      }
    });
    if (project.values?.voice_on === true && !project.planning && !own.some((job) => job.musicVideo?.part === "voice")) {
      sending.voice = { attempt: 0, stage: "uncertain", at: now };
    }
    if (Object.keys(sending).length > 0) {
      project.sending = sending;
      project.paused = true;
    }
    if (takes.length > 0 && takes.every(isDone)) {
      // Joined and cleared since, or never joined: the button is there for it.
      project.joinTried = takes.map((take) => take!.promptId).join(",");
    }
    if (hold && !project.planning) project.paused = true;
    return { project: recordRuns(project as P, own), jobs: tagged };
  }

  const known = new Set(jobs.map((job) => job.promptId));
  const missing: Job[] = [];
  const need = (promptId: string | undefined, part: MusicVideoPart, scene?: number, derivedFrom?: string) => {
    if (!promptId || known.has(promptId)) return;
    known.add(promptId);
    missing.push({
      ...jobOfRun({
        promptId, workflowId: "", workflowName: "", derivedFrom, submittedAt: now, phase: "unknown", outputs: [],
        musicVideo: { projectId: project.id, part, scene },
      }),
      removed: true,
    });
  };
  project.scenes?.forEach((scene, index) => {
    need(scene.promptId, "scene", index);
    need(scene.upscalePromptId, "upscale", index, scene.promptId);
  });
  need(project.stitchPromptId, "join");
  need(project.upscaledStitchPromptId, "upscaled-join");
  if (hold) {
    project.scenes = project.scenes?.map((scene) => ({ ...scene, waiting: undefined }));
    project.upscaleRequested = undefined;
    if (!project.shotsPromptId) project.sending = { shots: { attempt: 0, stage: "uncertain", at: now } };
  }
  const all = [...jobs, ...missing];
  return { project: recordRuns(project as P, all.filter(mine)), jobs: all };
}

export const hasFailed = (job: Job | undefined): boolean => job !== undefined && FAILED.has(job.phase);

/**
 * Where a part of a chain has got to. `waiting` has not been sent, by the
 * project's own record. `sending` is on its way, and `uncertain` may or may
 * not have arrived.
 */
export type UnitState = "waiting" | "sending" | "uncertain" | "queued" | "running" | "done" | "failed";

/** The same, from the part's newest take and any claim on it. */
export function unitState(job: Job | undefined, claim: Claim | undefined): UnitState {
  if (claim) return claim.stage === "uncertain" ? "uncertain" : "sending";
  if (!job) return "waiting";
  if (job.phase === "done") return "done";
  if (hasFailed(job)) return "failed";
  return job.phase === "running" ? "running" : "queued";
}
