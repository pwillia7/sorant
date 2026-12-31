"use client";

import { isActive, trimToBudget, type Job } from "@/lib/jobs";
import { takesOf, unitKey, type Claim, type ProjectLedger } from "@/lib/project-ledger";

/**
 * The parts of going back a version, and of a backup, that need no database.
 * `AppStore.rollBack`, `backUp` and `restore` use them; see "Rolling back the
 * storage" in docs/development.md.
 */

const FORMAT = "sorant-backup";

/** Everything kept, as it is kept. */
export interface StorageBackup {
  format: typeof FORMAT;
  version: 1;
  madeAt: string;
  jobs: Job[];
  /** By slot. */
  projects: Record<string, ProjectLedger>;
  /** What an earlier version's own storage held at the time, if anything. */
  localStorage?: Record<string, string>;
  /** As it all was right before the last rollback. */
  beforeRollBack?: StorageBackup;
}

export const makeBackup = (jobs: Job[], projects: Record<string, ProjectLedger>): StorageBackup => ({
  format: FORMAT, version: 1, madeAt: new Date().toISOString(), jobs, projects,
});

export function readBackup(text: string): StorageBackup {
  let backup: StorageBackup | null = null;
  try {
    backup = JSON.parse(text) as StorageBackup;
  } catch {
    // Said below.
  }
  if (
    backup?.format !== FORMAT || backup.version !== 1 || typeof backup.projects !== "object" || !Array.isArray(backup.jobs) ||
    backup.jobs.some((job) => typeof job?.promptId !== "string")
  ) {
    throw new Error("That is not a Soran’t backup this version can read. Nothing was changed.");
  }
  return backup;
}

type Planned = ProjectLedger & {
  segments?: Array<{ tag?: number }>;
  windows?: unknown[];
  scenes?: Array<Record<string, unknown>>;
  shotsPromptId?: string;
};

/** A project out of a backup, which may be old: it sends nothing until someone asks. */
export function heldProject(original: ProjectLedger): ProjectLedger {
  const project = original as Planned;
  // One that had sent nothing has nothing to wait for.
  const sending: Record<string, Claim> = Object.fromEntries(
    Object.entries(project.sending ?? {}).flatMap(([unit, claim]) =>
      claim.stage === "preparing" ? [] : [[unit, { ...claim, stage: "uncertain" as const }]]),
  );
  if (!project.scenes) return { ...project, sending, paused: true } as ProjectLedger;
  if (!project.shotsPromptId && !project.scenes.some((scene) => scene.shot)) {
    sending.shots ??= { attempt: 0, stage: "uncertain", at: Date.now() };
  }
  return {
    ...project,
    sending,
    upscaleRequested: undefined,
    scenes: project.scenes.map((scene) => ({ ...scene, waiting: undefined, stopped: true })),
  } as ProjectLedger;
}

/** A project as the version before could go on with, without sending anything on its own. */
function legacyProject(project: ProjectLedger, jobs: Job[]): object {
  const { ledger: _ledger, attempts, runs: _runs, sending: _sending, stops: _stops, ...rest } = project as Planned;
  const units = rest.segments ?? rest.windows;
  if (!units) {
    return {
      ...rest,
      scenes: rest.scenes?.map(({ stopped, ...scene }) => ({
        ...scene,
        waiting: undefined,
        // That version tries a gateway failure again unless its tries are used up.
        ...(stopped ? { retries: 2 } : {}),
      })),
    };
  }
  const own = jobs.filter((job) => job.musicVideo?.projectId === project.id);
  const redoneAt: Record<number, number> = {};
  units.forEach((unit, index) => {
    const tag = (unit as { tag?: number } | null)?.tag ?? index;
    const key = unitKey("scene", tag);
    if (!attempts?.[key]) return;
    const takes = takesOf(project, own, "scene", tag);
    redoneAt[index] = takes.length > 0 ? Math.min(...takes.map((job) => job.submittedAt)) : Date.now();
  });
  return { ...rest, redoneAt, paused: true };
}

/** Why the version before could not be given this, or null when it can. */
export function cannotGoBack({ jobs, projects }: StorageBackup): string | null {
  // That version takes a part with no job for one never sent.
  const sending =
    jobs.some((job) => job.sending && !job.sending.absent) ||
    Object.values(projects).some((project) => Object.values(project.sending ?? {}).some((claim) => claim.stage !== "uncertain"));
  if (sending) {
    return "Something is still being sent to ComfyUI, and the earlier version could send it twice. Wait two minutes with this tab open, or stop it, and try again.";
  }
  const old = legacyJobs(jobs);
  const over = old.length - trimToBudget(old).length;
  if (over > 0) {
    return `The earlier version keeps about 2 MB of history, and would drop ${over} of ${old.length} runs as it opened. Clear what you do not need from the library, or start over a finished project, and try again.`;
  }
  return null;
}

/** Without those that never reached ComfyUI, which are not runs. That version has no "out of the library". */
const legacyJobs = (jobs: Job[]): Job[] =>
  jobs.filter((job) => !job.sending).map(({ removed: _removed, ...job }) => job as Job);

/** What to write where, for the version before to read. A slot with no project gets null. */
export function legacyTexts(jobsKey: string, slots: readonly string[], { jobs, projects }: StorageBackup): Record<string, string | null> {
  const old = legacyJobs(jobs);
  return {
    [jobsKey]: JSON.stringify(old),
    ...Object.fromEntries(slots.map((slot) => [slot, projects[slot] ? JSON.stringify(legacyProject(projects[slot], old)) : null])),
  };
}

const setText = (key: string, text: string | null) =>
  text === null ? localStorage.removeItem(key) : localStorage.setItem(key, text);
const isThere = (texts: Record<string, string | null>) =>
  Object.entries(texts).every(([key, text]) => localStorage.getItem(key) === text);

/** Put these in localStorage, all or none, and read them back. Returns the way to undo it. */
export function writeTexts(texts: Record<string, string | null>): () => void {
  const before = Object.fromEntries(Object.keys(texts).map((key) => [key, localStorage.getItem(key)]));
  const undo = () => {
    // All of it out first: what was there fitted without the rest.
    for (const key of Object.keys(texts)) localStorage.removeItem(key);
    for (const [key, text] of Object.entries(before)) if (text !== null) localStorage.setItem(key, text);
    if (!isThere(before)) throw new Error("localStorage could not be put back as it was.");
  };
  try {
    for (const [key, text] of Object.entries(texts)) setText(key, text);
    if (!isThere(texts)) throw new Error("What was written did not read back the same.");
  } catch (cause) {
    undo();
    throw cause;
  }
  return undo;
}

/** How many still render, for whoever is told of the rollback. */
export const stillGoing = (jobs: Job[]) => jobs.filter((job) => !job.sending && isActive(job)).length;
