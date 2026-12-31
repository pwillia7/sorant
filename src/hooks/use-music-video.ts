"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JobsController } from "@/hooks/use-jobs";
import { UnsavedError, useProject, type Dispatched, type ProjectRun } from "@/hooks/use-project";
import type { ProjectSlot } from "@/lib/app-store";
import { api, ApiError, getToken } from "@/lib/client";
import {
  isActive,
  applyRecheck,
  lostTrackOf,
  type Job,
  type JobOutput,
  type MusicVideoPart,
  type MusicVideoTag,
} from "@/lib/jobs";
import { analyseSong } from "@/lib/music-video/beats";
import {
  lostScenes,
  lostUpscales,
  recoverScenes,
  recoverUpscales,
} from "@/lib/music-video/recover";
import {
  askSnapshot,
  carriesOn,
  chainStale,
  chainValues,
  composeLook,
  planRevision,
  restoreSnapshot,
  revisedLook,
  outlined,
  outlineShot,
  parsePlan,
  bringsInPictured,
  readShots,
  sceneHasReferences,
  sceneInputs,
  sceneList,
  sceneValues,
  shotRequest,
  storySceneList,
  storyIdea,
  type MusicVideoProject,
  type ProjectScene,
  type SceneReference,
  type SceneVoice,
  type VoiceOpener,
} from "@/lib/music-video/project";
import {
  CAST_BRIEF,
  INSTRUMENTAL_PARAM,
  keptFrames,
  mergeContinuousScenes,
  MUSIC_VIDEO_PICTURES,
  CHOOSE_SCENE_COUNT_PARAM,
  MAX_STORY_SCENES,
  plannedStorySeconds,
  storyTargetSeconds,
  PLAN_BRIEF,
  sceneJoins,
  sceneLengths,
  noVocal,
  splitSong,
  storyLengths,
  vocalsIn,
  storyWindows,
  asTakes,
  type PlannedKind,
} from "@/lib/music-video/scenes";
import { findVocals } from "@/lib/music-video/vocals";
import { jobOfRun, newAttempt, unitKey, withoutClaims, type Claim } from "@/lib/project-ledger";
import { FPS } from "@/lib/workflows/minimax-common";
import type { RunModes } from "@/lib/workflows/modes";
import { SCRIPT_PARAM } from "@/lib/workflows/script-lines";
import { defaultValuesFor, type ParamValue, type WorkflowSummary } from "@/lib/workflows/types";

/**
 * The music video, from a song in the form to a finished file.
 *
 * Four steps, each waiting on the one before: cut the song (here, in the
 * browser), plan the scenes (a run of the plan graph), render them (one
 * Reference to Video job each, all queued at once — they do not depend on each
 * other), and join them (a run of the stitch graph). The scenes, the plan and
 * the stitch are jobs
 * like any other, so their progress, their history entries and the box's queue
 * are the job list's business; this only remembers which jobs belong to which
 * scene, and moves the project along as they finish.
 *
 * One project at a time, kept in the browser's storage (app-store.ts) so a reload part-way through a
 * long render finds it again. Starting a new plan replaces it — the old scenes
 * stay in the history.
 */

/** Where each kind keeps its project: one of each at a time. */
const STORAGE_KEYS: Record<PlannedKind, ProjectSlot> = {
  music: "sorant-music-video",
  story: "sorant-multi-scene",
};

export type MusicVideoStep =
  | "idle"
  | "cutting"
  | "listening"
  | "planning"
  | "planned"
  | "rendering"
  | "rendered"
  | "stitching"
  | "done";

export interface MusicVideoController {
  /** Which planned video this is, before there is a project to say. */
  kind: PlannedKind;
  project: MusicVideoProject | null;
  step: MusicVideoStep;
  error: string | null;
  /** Each scene's job, where it has one. */
  jobFor: (scene: ProjectScene) => Job | undefined;
  /** Cut the song and ask for a plan. */
  plan: () => Promise<void>;
  editShot: (index: number, shot: string) => void;
  /** Change a scene's outline line. Its shot changes only when rewritten. */
  editOutline: (
    index: number,
    patch: Partial<Pick<ProjectScene, "place" | "happens" | "sings" | "lines">>,
  ) => void;
  /** Write one scene's shot again from its outline line. */
  rewriteShot: (index: number) => Promise<void>;
  /**
   * Ask the director to change one scene's shot — "make him angrier", "end
   * on the glass" — revised from the shot as it stands. Its outline is left
   * as it is.
   */
  askScene: (index: number, ask: string) => Promise<void>;
  /**
   * Ask the director to change the whole video — "more like a Monty Python
   * sketch" — which revises the outline and the look, then every shot from
   * the shot it has now. The scenes stay as many, and as long, as they are.
   */
  askVideo: (ask: string) => Promise<void>;
  /** Put back the outline, look and shots as they were before the last ask. */
  undoAsk: () => void;
  /** Whether the director is busy with an ask, or writing shots. */
  asking: boolean;
  editLook: (look: string) => void;
  editCast: (picture: number, name: string) => void;
  /**
   * Whether a multi-scene video's scene carries on from the end of the one
   * before, rendered from its last second, or is drawn afresh after a cut.
   */
  editContinues: (index: number, continues: boolean) => void;
  /**
   * Give a scene pictures of its own, or with none, put it back on the
   * video's. Read when the scene is next sent, like every other edit. Takes
   * an update of the scene's current pictures as well, for edits that can
   * land together: two pictures found missing on the box in one render.
   */
  editReferences: (
    index: number,
    references:
      | SceneReference[]
      | undefined
      | ((current: SceneReference[] | undefined) => SceneReference[] | undefined),
  ) => void;
  /**
   * A multi-scene video's: give a scene voices of its own, or with none, put
   * it back on the video's. An update as well, as for the pictures.
   */
  editVoices: (
    index: number,
    voices:
      | SceneVoice[]
      | undefined
      | ((current: SceneVoice[] | undefined) => SceneVoice[] | undefined),
  ) => void;
  /** Which voice's speaker opens a scene; with none, it is read off the lines. */
  editOpener: (index: number, opener: VoiceOpener | undefined) => void;
  /** A multi-scene video's: how long a scene runs. The scenes after it move along. */
  editLength: (index: number, seconds: number) => void;
  /**
   * A multi-scene video's: put a blank scene in after this one (-1 for the
   * start), to fill in and write a shot for. The scenes after it move along.
   */
  addScene: (after: number) => void;
  /** A multi-scene video's: take a scene out. The scenes after it move up. */
  removeScene: (index: number) => void;
  /**
   * Whether scenes can go in or come out at this position: only where nothing
   * from it on has been sent anywhere. A run is filed under its scene's
   * number, so moving a rendered scene along would hand its takes and
   * upscales to whichever scene took its place.
   */
  canReshapeAt: (index: number) => boolean;
  /** Queue every scene that has no job, or whose job failed. */
  renderAll: () => Promise<void>;
  /**
   * Stop the render: take every scene still queued or rendering off the
   * machine, and keep the ones waiting on the scene before them from being
   * sent. Finished scenes keep their takes; Render picks up where it stopped.
   */
  stopAll: () => Promise<void>;
  /**
   * Stop one scene: off the machine if it is queued or rendering, and no
   * longer waiting to be sent. The scenes that carry on from it stop too,
   * since they cannot start without it.
   */
  cancelScene: (index: number) => Promise<void>;
  /** Whether any scene is queued, rendering or waiting to be sent. */
  rendering: boolean;
  /** The finished video, once the stitch has run. */
  final: Job | undefined;
  /** The upscaled version, once every scene has been upscaled and rejoined. */
  upscaledFinal: Job | undefined;
  /** Each scene's upscale job, where it has one. */
  upscaleFor: (scene: ProjectScene) => Job | undefined;
  /** How far the upscale has got: scenes done, and whether it is running. */
  upscale: { done: number; active: boolean; joining: boolean };
  /**
   * Upscale every scene that has no upscale yet, then join the upscaled clips.
   * The size is the shorter side, and only the first call's counts: see
   * `upscaleSize` on the project.
   */
  upscaleAll: (size: number, frameRate: number) => Promise<void>;
  /**
   * Upscale every scene again at another size or frame rate, from its take,
   * then join them into another video. The one before stays to download.
   */
  upscaleAgain: (size: number, frameRate: number) => Promise<void>;
  /** Finished upscaled videos from before the newest, newest first. */
  earlierUpscaled: Array<{ job: Job; size: number; frameRate: number }>;
  /**
   * Join the upscaled scenes. It happens on its own once every scene is
   * upscaled; this is for after that join failed.
   */
  joinUpscaled: () => Promise<void>;
  /**
   * Render another take of a scene, on a fresh seed, and use it. The earlier
   * takes are kept to pick from: see `takesFor`.
   */
  redo: (index: number) => Promise<void>;
  /**
   * Send a queued scene again with what has changed since it was sent — its
   * pictures, voices, lines or shot — on the seed it had. The queued run is
   * taken out of the queue first. See `sceneInputs`.
   */
  requeue: (index: number) => Promise<void>;
  /**
   * Every take of a scene worth offering, oldest first: the finished ones, and
   * whichever the scene is using or still has in the queue.
   */
  takesFor: (index: number) => Job[];
  /** Use an earlier (or later) take of a scene instead of the one it has. */
  pickTake: (index: number, promptId: string) => void;
  stitch: () => Promise<void>;
  /**
   * How many scenes and upscales this device lost track of — abandoned when
   * the server went quiet, or forgotten by a ComfyUI restart — and so may have
   * clips on the box.
   */
  lostCount: number;
  /** Whether `recover` is looking. */
  recovering: boolean;
  /** Look on the box for the lost clips. See `recoverScenes` and `recoverUpscales`. */
  recover: () => Promise<void>;
  /** What the last `recover` found, to say so. */
  recoveryNote: string | null;
  clear: () => void;
  dismissError: () => void;
}

interface Options {
  /** Which planned video this is. Each keeps its own project. */
  kind: PlannedKind;
  workflow: WorkflowSummary | undefined;
  sceneWorkflow: WorkflowSummary | undefined;
  /** What a scene with nothing to build from runs as. See `scenes.bare`. */
  bareSceneWorkflow?: WorkflowSummary;
  /** What a scene that carries on from the one before runs as. See `scenes.continued`. */
  continuedSceneWorkflow?: WorkflowSummary;
  stitchWorkflow: WorkflowSummary | undefined;
  upscaleWorkflow: WorkflowSummary | undefined;
  values: Record<string, ParamValue>;
  modes: RunModes & { lowVram?: boolean; localDirector?: string; rewriteModel?: string };
  jobs: JobsController;
  /** Whether ComfyUI is answering, so lost upscales can be sent again. */
  online: boolean;
}

/** The gateway's own "try again" answers, as the director node reports them. */
const TRANSIENT = /AI Gateway request failed \(HTTP (429|5\d\d)\)/;
const MAX_RETRIES = 2;
/** How long before asking again about a lost upscale nobody could answer for. */
const RESUME_RETRY_MS = 30_000;

/**
 * The video a job saved, not a preview of what it read: a run that loads clips
 * reports each loader's input too. See collectOutputs.
 */
const savedVideo = (job: Job | undefined) =>
  job?.phase === "done"
    ? job.outputs.find(
        (file) => (file.type || "output") === "output" && /\.(mp4|webm|mov|mkv)$/i.test(file.filename),
      )
    : undefined;

/**
 * The copy of a clip a join reads. The song replaces every scene's own sound,
 * but trimming a scene to its window re-encodes the sound it has, and FFmpeg's
 * AAC encoder can abort on a soundtrack it decoded without complaint — taking
 * ComfyUI down with it, every time the join is sent (one 4K upscale of 13,
 * 2026-10-30). VHS keeps the silent file beside each "-audio" one it writes,
 * so an upscale is joined from that and has no sound to re-encode.
 */
const SOUNDTRACKED = /^(.+_\d{5,})-audio(\.[a-z0-9]+)$/i;
const silentCopy = (output: JobOutput): JobOutput => ({
  ...output,
  filename: output.filename.replace(SOUNDTRACKED, "$1$2"),
});

/** A saved file as LoadVideo and LoadAudio name one in another of ComfyUI's folders. */
const loaderName = (output: JobOutput): string =>
  `${output.subfolder ? `${output.subfolder}/${output.filename}` : output.filename} [${output.type || "output"}]`;

/**
 * The copy of a clip with its sound, for a multi-scene video, whose join
 * keeps every scene's own. An upscale reports the silent file and the one
 * with sound; a scene's own run, only the one.
 */
const soundtracked = (job: Job | undefined): JobOutput | undefined =>
  job?.phase === "done"
    ? (job.outputs.find(
        (file) => (file.type || "output") === "output" && SOUNDTRACKED.test(file.filename),
      ) ?? savedVideo(job))
    : undefined;

/** What a run of this project is tagged with in the history. See `Job.musicVideo`. */
const tagFor = (
  project: MusicVideoProject,
  part: MusicVideoPart,
  scene?: number,
): MusicVideoTag => ({
  projectId: project.id,
  part,
  scene,
  title: String(project.values.prompt ?? "").trim() || undefined,
  scenes: project.scenes.length,
  ...(project.kind === "story" ? { kind: "story" as const } : {}),
});

/**
 * A story's scenes laid end to end again from their lengths, after the plan
 * gave them theirs or someone changed one.
 */
function retimed(scenes: ProjectScene[]): ProjectScene[] {
  const windows = storyWindows(scenes.map((scene) => scene.seconds));
  return scenes.map((scene, index) => ({ ...scene, ...windows[index] }));
}

const failed = (job: Job | undefined) =>
  job !== undefined && ["error", "cancelled", "unknown"].includes(job.phase);

/** Which scene a unit is of, where it is of one. */
const sceneOf = (unit: string): number | undefined => (unit.includes(":") ? Number(unit.split(":")[1]) : undefined);

const withScene = (
  project: MusicVideoProject,
  index: number,
  change: (scene: ProjectScene) => ProjectScene,
): MusicVideoProject => ({
  ...project,
  scenes: project.scenes.map((scene, i) => (i === index ? change(scene) : scene)),
});

/**
 * An accepted run written on the project. In one place because it need not be
 * the tab that sent it that sees it accepted. `claim.note` is what `prepare`
 * left for it.
 */
function linkRun(project: MusicVideoProject, unit: string, promptId: string, claim: Claim): MusicVideoProject {
  const index = sceneOf(unit);
  const note = (claim.note ?? {}) as { continuedFrom?: string; inputs?: string; take?: string; ask?: string; at?: number };
  const asked = (scene?: number) =>
    note.ask === undefined
      ? {}
      : { asks: [...(project.asks ?? []), { ask: note.ask, ...(scene === undefined ? {} : { scene }), at: note.at ?? claim.at }] };
  switch (unit.split(":")[0]) {
    case "scene":
      return {
        ...withScene(project, index!, (scene) => ({
          ...scene,
          ...sentPatch({ promptId, continuedFrom: note.continuedFrom, inputs: note.inputs }),
          // Its upscale was of the take being put down, which stays in
          // `takesFor` with that upscale for picking back up.
          upscalePromptId: undefined,
        })),
        stitchPromptId: undefined,
        upscaledStitchPromptId: undefined,
      };
    case "upscale":
      return project.scenes[index!]?.promptId === note.take
        ? { ...withScene(project, index!, (scene) => ({ ...scene, upscalePromptId: promptId })), upscaledStitchPromptId: undefined }
        : project;
    case "join":
      return { ...project, stitchPromptId: promptId };
    case "upscaled-join":
      return { ...project, upscaledStitchPromptId: promptId };
    case "shots":
      return { ...project, shotsPromptId: promptId };
    case "revise":
      return { ...project, revisePromptId: promptId, revising: note.ask, ...asked() };
    case "rewrite":
      return index === undefined
        ? { ...project, scenes: project.scenes.map((scene) => ({ ...scene, rewritePromptId: promptId })) }
        : {
            ...withScene(project, index, (scene) => ({ ...scene, rewritePromptId: promptId })),
            ...(note.ask === undefined ? {} : { beforeAsk: askSnapshot(project), ...asked(index) }),
          };
    default:
      return project;
  }
}

/** The outline standing in for shots the director did not write. */
const outlineAsShots = (project: MusicVideoProject): MusicVideoProject => ({
  ...project,
  scenes: project.scenes.map((scene) => ({ ...scene, shot: scene.shot || outlineShot(scene) })),
});

const scenesInUse = (project: MusicVideoProject) => project.scenes.map((scene) => scene.promptId ?? "").join(",");

const messageFor = (result: Dispatched, what: string): string | null => {
  switch (result.kind) {
    case "refused":
      return `${what} was refused — see the message above.`;
    case "uncertain":
      return `${what} may not have reached ComfyUI, which is being asked. Nothing is sent again meanwhile.`;
    case "failed":
      return result.cause instanceof Error ? result.cause.message : `${what} could not be sent.`;
    default:
      return null;
  }
};

/** A scene's run recorded against it, once sent. */
const sentPatch = (sent: {
  promptId: string;
  continuedFrom?: string;
  inputs?: string;
}): Partial<ProjectScene> => ({
  promptId: sent.promptId,
  continuedFrom: sent.continuedFrom,
  sentInputs: sent.inputs,
  waiting: undefined,
});

export function useMusicVideo({
  kind,
  workflow,
  sceneWorkflow,
  bareSceneWorkflow,
  continuedSceneWorkflow,
  stitchWorkflow,
  upscaleWorkflow,
  values,
  modes,
  jobs,
  online,
}: Options): MusicVideoController {
  const { project, own, get, edit, commit, dispatch } = useProject<MusicVideoProject>({
    slot: STORAGE_KEYS[kind],
    jobs,
    link: linkRun,
  });
  const { store, tracked, forget, cancel } = jobs;
  const [busy, setBusy] = useState<"cutting" | "listening" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Runs this project submitted before runs were tagged with it, found by the
  // ids it kept. A redo it has since replaced is no longer among them; the
  // history still files that one with the video, through what it was made from.
  const { tagMusicVideo } = jobs;
  useEffect(() => {
    if (!project) return;
    const tags: Record<string, MusicVideoTag> = {};
    if (project.planPromptId) tags[project.planPromptId] = tagFor(project, "plan");
    if (project.revisePromptId) tags[project.revisePromptId] = tagFor(project, "plan");
    if (project.stitchPromptId) tags[project.stitchPromptId] = tagFor(project, "join");
    if (project.upscaledStitchPromptId) {
      tags[project.upscaledStitchPromptId] = tagFor(project, "upscaled-join");
    }
    project.scenes.forEach((scene, index) => {
      if (scene.promptId) tags[scene.promptId] = tagFor(project, "scene", index);
      if (scene.upscalePromptId) {
        tags[scene.upscalePromptId] = tagFor(project, "upscale", index);
      }
    });
    tagMusicVideo(tags);
  }, [project, tagMusicVideo]);

  const byId = useMemo(
    () => new Map([...tracked.filter((job) => !job.sending), ...own].map((job) => [job.promptId, job])),
    [tracked, own],
  );
  /** A run as it is now rather than when this render was, for work that waits in between. */
  const jobNow = useCallback(
    (promptId: string | undefined): Job | undefined => {
      if (!promptId) return undefined;
      const live = store.getJobs().find((job) => job.promptId === promptId && !job.sending);
      const run = get()?.runs?.[promptId];
      return live ?? (run && jobOfRun(run));
    },
    [store, get],
  );
  /** Let go of parts whose sending never got an answer, because someone asked for them again. */
  const letGo = useCallback(
    (id: string, units: string[]) =>
      edit(id, (current) => {
        const unsure = units.filter((unit) => current.sending?.[unit]?.stage === "uncertain");
        return unsure.length > 0 ? newAttempt(current, unsure) : current;
      }),
    [edit],
  );
  const jobFor = useCallback(
    (scene: ProjectScene) => (scene.promptId ? byId.get(scene.promptId) : undefined),
    [byId],
  );
  const upscaleFor = useCallback(
    (scene: ProjectScene) =>
      scene.upscalePromptId ? byId.get(scene.upscalePromptId) : undefined,
    [byId],
  );

  /** This project's runs of one part for one scene, oldest first. */
  const partRuns = useCallback(
    (part: MusicVideoPart, index: number) =>
      own
        .filter((job) => job.musicVideo?.part === part && job.musicVideo.scene === index)
        .sort((a, b) => a.submittedAt - b.submittedAt),
    [own],
  );

  // Read off the history rather than kept on the project: every scene run is
  // tagged with its scene, so a take retried from the history is one too.
  const takesFor = useCallback(
    (index: number) => {
      const using = project?.scenes[index]?.promptId;
      return partRuns("scene", index).filter(
        (job) => job.promptId === using || (!job.removed && (job.phase === "done" || isActive(job))),
      );
    },
    [project, partRuns],
  );

  const pickTake = useCallback(
    (index: number, promptId: string) => {
      if (!project || project.scenes[index]?.promptId === promptId) return;
      // An upscale made of this take before, if one is still good, so going
      // back to a take does not mean upscaling it again.
      const upscale = partRuns("upscale", index)
        .filter(
          (job) =>
            job.derivedFrom === promptId &&
            !failed(job) &&
            job.submittedAt >= (project.upscalesSince ?? 0),
        )
        .at(-1);
      edit(project.id, (current) => ({
        ...current,
        // Both joins were of the take being put down.
        stitchPromptId: undefined,
        upscaledStitchPromptId: undefined,
        scenes: current.scenes.map((scene, i) =>
          i === index
            ? { ...scene, promptId, upscalePromptId: upscale?.promptId }
            : scene,
        ),
      }));
    },
    [project, partRuns, edit],
  );

  // The plan arriving. Read off the plan job's brief, which is the planner's
  // outline, and folded into the scenes — once, since every edit after that
  // is the user's. The shots are written from it next, below.
  const planJob = project?.planPromptId ? byId.get(project.planPromptId) : undefined;
  const shotsJob = project?.shotsPromptId ? byId.get(project.shotsPromptId) : undefined;
  useEffect(() => {
    if (!project || !planJob) return;
    const written = (current: MusicVideoProject) => current.scenes.some((scene) => scene.shot || outlined(scene));
    if (written(project)) return;
    // Another tab may be reading the same reply: the first to store it wins.
    const fold = (change: (current: MusicVideoProject) => MusicVideoProject) =>
      edit(project.id, (current) =>
        written(current) || current.planPromptId !== planJob.promptId ? current : change(current));
    if (planJob.phase === "done") {
      const briefs = planJob.briefs ?? {};
      const reply = briefs[PLAN_BRIEF] ?? Object.values(briefs)[0] ?? "";
      const plan = parsePlan(reply, project.scenes.length);
      const look = composeLook(
        briefs[CAST_BRIEF],
        plan.look,
        project.values,
        MUSIC_VIDEO_PICTURES,
        project.kind === "story",
        plan.cast,
      );
      // The plan is a step, not a result: it has no file, and a history entry
      // that never shows anything is clutter.

      // A plan with its shots already in it — the shape the planner wrote
      // before shots were their own step — needs nothing more.
      if (plan.shots.some((shot) => shot)) {
        fold((current) => ({
          ...current,
          look,
          scenes: current.scenes.map((scene, index) => ({ ...scene, shot: plan.shots[index] })),
        }));
        forget(planJob.promptId);
        return;
      }
      // Finished but unreadable would otherwise read as still planning, for
      // ever: the step waits for a scene with a shot.
      if (!plan.outline.some(outlined)) {
        setError("The plan came back in a form that could not be read. Plan it again.");
        fold((current) => ({ ...current, planPromptId: undefined }));
        forget(planJob.promptId);
        return;
      }
      const story = project.kind === "story";
      // A story whose planner chose its own count keeps as many scenes as it
      // planned, up to the last one it wrote; the rest were only the limit.
      const planned =
        story && project.values[CHOOSE_SCENE_COUNT_PARAM] === true
          ? project.scenes.slice(0, plan.outline.findLastIndex(outlined) + 1)
          : project.scenes;
      // A single take may run longer than the slider lets one of many.
      const lengths = storyLengths(project.values, planned.length);
      const timed = planned.map((scene, index) => ({
        ...scene,
        ...plan.outline[index],
        // Held to the user's range, and long enough for its own lines.
        ...(story
          ? {
              seconds: plannedStorySeconds(
                plan.outline[index],
                lengths,
                // A length asked for, in the idea or the Length setting, is
                // what the planner's lengths were chosen to fill.
                storyTargetSeconds(project.values) !== null,
              ),
            }
          : {}),
        // An instrumental is told to the planner, and held here too: it
        // cannot hear the song, and its guess is what this switch overrules.
        ...(project.values[INSTRUMENTAL_PARAM] === true || noVocal(scene) ? { sings: false } : {}),
        // And a story with the dialogue off, for one stray line.
        ...(project.kind === "story" && project.values.dialogue === false ? { lines: "" } : {}),
      }));
      // A story whose planner chose its count has each run of scenes in one
      // place made into as few renders as fit; one whose count the user set
      // keeps the number they asked for.
      const merged =
        story && project.values[CHOOSE_SCENE_COUNT_PARAM] === true
          ? mergeContinuousScenes(timed, lengths.max)
          : timed;
      // Whether each scene carries on from the last: the director's call,
      // unless the form settled it for every scene.
      const joins = sceneJoins(project.values);
      const scenes = story
        ? asTakes(
            merged.map((scene, index) => ({
              ...scene,
              continues:
                index > 0 &&
                (joins === "continuous" ||
                  (joins === "director" &&
                    scene.continues === true &&
                    // Someone with a picture arriving is drawn afresh, from it.
                    !bringsInPictured(plan.cast, merged[index - 1], scene))),
            })),
          )
        : merged;
      fold((current) => ({
        ...current,
        look,
        ...(story ? { cast: plan.cast } : {}),
        concept: plan.concept,
        // A story's scenes are as long as the planner made them.
        scenes: project.kind === "story" ? retimed(scenes) : scenes,
      }));
      forget(planJob.promptId);
    } else if (failed(planJob)) {
      setError(planJob.error ?? "The plan did not come back. Try again.");
      fold((current) => ({ ...current, planPromptId: undefined }));
    }
  }, [project, planJob, edit, forget]);

  /** One run of the plan graph that writes shots from the outline: all of them, or one. */
  const shotsRun = useCallback(
    (
      current: MusicVideoProject,
      rewrite?: { scenes: number[]; take: number; ask?: string },
      note?: ProjectRun["note"],
    ): ProjectRun | null =>
      workflow
        ? {
            workflow,
            values: {
              ...current.values,
              prompt:
                String(current.values.prompt ?? "").trim() ||
                (current.kind === "story" ? "A short story told in a few scenes." : "A performance video for this song."),
              scene_list:
                current.kind === "story"
                  ? storySceneList(current.scenes.length, storyLengths(current.values, current.scenes.length))
                  : sceneList(current.scenes),
              scene_outline: shotRequest(current, rewrite),
            },
            options: {
              localDirector: modes.localDirector,
              rewriteModel: modes.rewriteModel,
              musicVideo: tagFor(current, "plan"),
            },
            note,
          }
        : null,
    [workflow, modes.localDirector, modes.rewriteModel],
  );

  // An outline with no shots and nothing writing them: send it to be written.
  // Its own step rather than part of the plan's arrival, so a reload between
  // the two — the outline kept, the submission lost — picks up here.
  useEffect(() => {
    if (!project || project.shotsPromptId || !workflow) return;
    if (project.scenes.some((scene) => scene.shot) || !project.scenes.some(outlined)) return;
    const claim = project.sending?.shots;
    if (claim) {
      // Sent, and ComfyUI does not have it: the outline stands in for the
      // shots rather than a director being run twice.
      if (claim.stage === "uncertain") {
        edit(project.id, (current) =>
          current.sending?.shots?.stage === "uncertain" ? outlineAsShots(withoutClaims(current, ["shots"])) : current,
        );
      }
      return;
    }
    void dispatch(project.id, {
      unit: "shots",
      allow: (current) =>
        !current.shotsPromptId && current.scenes.some(outlined) && !current.scenes.some((scene) => scene.shot),
      failed: outlineAsShots,
      prepare: (current) => shotsRun(current),
    });
  }, [project, workflow, shotsRun, dispatch, edit]);

  // The shots arriving. A scene the writers left blank gets its outline line,
  // which is something to render or edit rather than an empty box.
  useEffect(() => {
    if (!project || !shotsJob || project.scenes.some((scene) => scene.shot)) return;
    const done = shotsJob.phase === "done";
    if (!done && !failed(shotsJob)) return;
    const shots = done ? readShots(shotsJob.briefs ?? {}, project.scenes.length) : [];
    if (!done) {
      setError(
        `${shotsJob.error ?? "The shots were not written."} Each scene has its line of the outline instead — edit them, or plan again.`,
      );
    }
    edit(project.id, (current) =>
      current.shotsPromptId !== shotsJob.promptId || current.scenes.some((scene) => scene.shot)
        ? current
        : {
            ...current,
            scenes: current.scenes.map((scene, index) => ({ ...scene, shot: shots[index] || outlineShot(scene) })),
          },
    );
    forget(shotsJob.promptId);
  }, [project, shotsJob, edit, forget]);

  // A scene's shot rewritten from its line arriving, into that scene alone.
  useEffect(() => {
    if (!project) return;
    project.scenes.forEach((scene, index) => {
      const job = scene.rewritePromptId ? byId.get(scene.rewritePromptId) : undefined;
      if (!job || (job.phase !== "done" && !failed(job))) return;
      const shot = job.phase === "done" ? readShots(job.briefs ?? {}, project.scenes.length)[index] : "";
      if (!shot) setError(job.error ?? `Scene ${index + 1}'s shot was not rewritten.`);
      edit(project.id, (current) =>
        current.scenes[index]?.rewritePromptId === job.promptId
          ? withScene(current, index, (s) => ({ ...s, shot: shot || s.shot, rewritePromptId: undefined }))
          : current,
      );
      forget(job.promptId);
    });
  }, [project, byId, edit, forget]);

  // A director's run nobody can say was queued: let go, to be asked for again.
  useEffect(() => {
    if (!project) return;
    const unsure = Object.entries(project.sending ?? {}).flatMap(([unit, claim]) =>
      claim.stage === "uncertain" && /^(rewrite|revise)/.test(unit) ? [unit] : [],
    );
    if (unsure.length === 0) return;
    letGo(project.id, unsure);
    setError("The last request may never have reached the director. Ask again.");
  }, [project, letGo]);

  /** Write one scene's shot again from its outline line, as it reads now. */
  const rewriteShot = useCallback(
    async (index: number) => {
      if (!project || project.scenes[index]?.rewritePromptId) return;
      setError(null);
      const take = Math.floor(Math.random() * 1_000_000);
      const result = await dispatch(project.id, {
        unit: unitKey("rewrite", index),
        allow: (current) => current.scenes[index] !== undefined && !current.scenes[index].rewritePromptId,
        prepare: (current) => shotsRun(current, { scenes: [index], take }),
      });
      if (result.kind !== "refused") setError(messageFor(result, "The rewrite"));
    },
    [project, dispatch, shotsRun],
  );

  const asking = Boolean(
    project &&
      (project.revisePromptId ||
        (project.shotsPromptId && !project.scenes.some((scene) => scene.shot)) ||
        project.scenes.some((scene) => scene.rewritePromptId) ||
        Object.keys(project.sending ?? {}).some((unit) => /^(rewrite|revise|shots)/.test(unit))),
  );

  /** Revise one scene's shot to an ask, from the shot it has now. */
  const askScene = useCallback(
    async (index: number, ask: string) => {
      const text = ask.trim();
      if (!project || !text || asking || !project.scenes[index]) return;
      setError(null);
      const take = Math.floor(Math.random() * 1_000_000);
      const at = Date.now();
      const result = await dispatch(project.id, {
        unit: unitKey("rewrite", index),
        allow: (current) => current.scenes[index] !== undefined && !current.scenes[index].rewritePromptId,
        prepare: (current) => shotsRun(current, { scenes: [index], take, ask: text }, { ask: text, at }),
      });
      if (result.kind !== "refused") setError(messageFor(result, "The request"));
    },
    [project, asking, dispatch, shotsRun],
  );

  /** Revise the whole plan to an ask: the planner first, then every shot. */
  const askVideo = useCallback(
    async (ask: string) => {
      const text = ask.trim();
      if (!project || !workflow || !text || asking) return;
      setError(null);
      const at = Date.now();
      const result = await dispatch(project.id, {
        unit: "revise",
        allow: (current) => !current.revisePromptId,
        prepare: (current) => ({
          workflow,
          values: {
            ...current.values,
            prompt:
              String(current.values.prompt ?? "").trim() ||
              (current.kind === "story" ? "A short story told in a few scenes." : "A performance video for this song."),
            // Held to the scenes the video has: some may be rendered already,
            // and the scene cards are where scenes go in and come out.
            scene_list:
              current.kind === "story"
                ? storySceneList(current.scenes.length, storyLengths(current.values, current.scenes.length))
                : sceneList(current.scenes),
            plan_revision: planRevision(current, text),
          },
          options: {
            localDirector: modes.localDirector,
            rewriteModel: modes.rewriteModel,
            musicVideo: tagFor(current, "plan"),
          },
          note: { ask: text, at },
        }),
      });
      if (result.kind !== "refused") setError(messageFor(result, "The request"));
    },
    [project, workflow, asking, dispatch, modes.localDirector, modes.rewriteModel],
  );

  // The revised plan arriving: folded into the outline and the look, then
  // every shot is revised to the same ask from the shot it has. Once per
  // run — the shots' submission is what clears the revision from the project.
  const reviseJob = project?.revisePromptId ? byId.get(project.revisePromptId) : undefined;
  const revisionsTaken = useRef(new Set<string>());
  useEffect(() => {
    if (!project || !reviseJob || revisionsTaken.current.has(reviseJob.promptId)) return;
    if (reviseJob.phase !== "done" && !failed(reviseJob)) return;
    revisionsTaken.current.add(reviseJob.promptId);
    const ask = project.revising ?? "";
    const reply = reviseJob.phase === "done" ? (reviseJob.briefs?.[PLAN_BRIEF] ?? Object.values(reviseJob.briefs ?? {})[0] ?? "") : "";
    const plan = reply ? parsePlan(reply, project.scenes.length) : null;
    if (!plan || !plan.outline.some(outlined)) {
      setError(
        reviseJob.phase === "done"
          ? "The director's revision came back in a form that could not be read. Ask again."
          : (reviseJob.error ?? "The director did not answer. Ask again."),
      );
      edit(project.id, (current) =>
        current.revisePromptId === reviseJob.promptId ? { ...current, revisePromptId: undefined, revising: undefined } : current,
      );
      forget(reviseJob.promptId);
      return;
    }
    const story = project.kind === "story";
    const revise = (project: MusicVideoProject): MusicVideoProject => ({
      ...project,
      revisePromptId: undefined,
      revising: undefined,
      beforeAsk: askSnapshot(project),
      concept: plan.concept || project.concept,
      look: story ? revisedLook(project.look, plan.look) : project.look,
      // A revision that recast someone says so; one that said nothing keeps the cast.
      cast: story && Object.keys(plan.cast).length > 0 ? plan.cast : project.cast,
      scenes: project.scenes.map((scene, index) => {
        const line = plan.outline[index];
        // A scene the reply left out keeps its line; its shot is still
        // revised to the ask below.
        if (!line || !outlined(line)) return scene;
        return {
          ...scene,
          place: line.place || scene.place,
          happens: line.happens || scene.happens,
          ...(story
            ? { lines: project.values.dialogue === false ? "" : line.lines }
            : {
                part: line.part || scene.part,
                sings: project.values[INSTRUMENTAL_PARAM] === true || noVocal(scene) ? false : line.sings,
              }),
        };
      }),
    });
    const take = Math.floor(Math.random() * 1_000_000);
    void (async () => {
      // Every tab sees the reply; the one whose change is stored sends the shots.
      const revised = await commit(project.id, (current) =>
        current.revisePromptId === reviseJob.promptId ? revise(current) : current,
      ).catch(() => null);
      forget(reviseJob.promptId);
      if (!revised) return;
      const result = await dispatch(project.id, {
        unit: "rewrite",
        allow: (current) => !current.scenes.some((scene) => scene.rewritePromptId),
        prepare: (current) => shotsRun(current, { scenes: current.scenes.map((_, index) => index), take, ask }),
      });
      if (result.kind !== "refused") setError(messageFor(result, "The request"));
    })();
  }, [project, reviseJob, edit, commit, forget, dispatch, shotsRun]);

  const undoAsk = useCallback(() => {
    if (!project) return;
    edit(project.id, (current) =>
      current.beforeAsk && !current.scenes.some((scene) => scene.rewritePromptId)
        ? restoreSnapshot(current, current.beforeAsk)
        : current,
    );
  }, [project, edit]);

  const stitchJob = project?.stitchPromptId ? byId.get(project.stitchPromptId) : undefined;
  const final = stitchJob?.phase === "done" ? stitchJob : undefined;
  const upscaledStitchJob = project?.upscaledStitchPromptId
    ? byId.get(project.upscaledStitchPromptId)
    : undefined;
  const upscaledFinal = upscaledStitchJob?.phase === "done" ? upscaledStitchJob : undefined;

  const step: MusicVideoStep = useMemo(() => {
    if (busy) return busy;
    if (!project) return "idle";
    if (final) return "done";
    if (stitchJob && !failed(stitchJob)) return "stitching";
    if (!project.scenes.some((scene) => scene.shot)) {
      return project.planPromptId || project.shotsPromptId ? "planning" : "idle";
    }
    const sceneJobs = project.scenes.map(jobFor);
    // A scene waiting on the one before is part of the render; one carrying
    // on from a take that is no longer used still has to be made again.
    const onItsWay = project.scenes.some((_, index) => {
      const claim = project.sending?.[unitKey("scene", index)];
      return claim !== undefined && claim.stage !== "uncertain";
    });
    if (onItsWay) return "rendering";
    const behind = project.scenes.some((scene, index) => scene.waiting || chainStale(project, index));
    if (!behind && sceneJobs.every((job) => job?.phase === "done")) return "rendered";
    if (project.scenes.some((scene) => scene.waiting)) return "rendering";
    if (sceneJobs.some((job) => job && !failed(job)) && !sceneJobs.every((job) => job?.phase === "done")) {
      return "rendering";
    }
    if (behind) return "planned";
    return "planned";
  }, [busy, project, jobFor, final, stitchJob]);

  // A stitch that failed says so and lets the button be pressed again.
  useEffect(() => {
    if (!project || !stitchJob || !failed(stitchJob)) return;
    setError(stitchJob.error ?? "The scenes could not be joined.");
    edit(project.id, (current) =>
      current.stitchPromptId === stitchJob.promptId ? { ...current, stitchPromptId: undefined } : current,
    );
  }, [project, stitchJob, edit]);
  useEffect(() => {
    if (!project || !upscaledStitchJob || !failed(upscaledStitchJob)) return;
    setError(upscaledStitchJob.error ?? "The upscaled scenes could not be joined.");
    edit(project.id, (current) =>
      current.upscaledStitchPromptId === upscaledStitchJob.promptId
        ? { ...current, upscaledStitchPromptId: undefined }
        : current,
    );
  }, [project, upscaledStitchJob, edit]);

  /** Moved by a new plan and by starting over, so a plan still being made knows it is no longer wanted. */
  const intent = useRef(0);
  const plan = useCallback(async () => {
    if (!workflow) return;
    setError(null);
    const run = ++intent.current;
    const replacing = get()?.id;
    const wanted = () => intent.current === run && get()?.id === replacing;
    // Put in place of the project it was asked for beside, and no other.
    const put = (next: MusicVideoProject, promptId: string) => {
      if (!wanted()) {
        void cancel(promptId);
        return;
      }
      store.updateProject(STORAGE_KEYS[kind], (current) =>
        current?.id === replacing ? ({ ...next, planPromptId: promptId } as MusicVideoProject) : current,
      );
    };

    // A story has no song to cut: as many scenes as were asked for, each at
    // a placeholder length until the planner gives it its own.
    if (kind === "story") {
      // On unless switched off: a form saved before the switch existed has
      // no value for it. Settled here and kept on the project, so the plan's
      // arrival reads the same answer the request was made with.
      const choosing = values[CHOOSE_SCENE_COUNT_PARAM] !== false;
      // With the planner choosing, the Scenes slider is hidden and plays no
      // part: placeholders up to the ceiling until the plan says how many.
      const count = choosing
        ? MAX_STORY_SCENES
        : Math.max(1, Math.min(MAX_STORY_SCENES, Math.round(Number(values.scene_count ?? 6))));
      const lengths = storyLengths(values, count);
      const windows = storyWindows(Array.from({ length: count }, () => (lengths.min + lengths.max) / 2));
      const next: MusicVideoProject = {
        id: Date.now().toString(36),
        ledger: 1,
        createdAt: Date.now(),
        kind: "story",
        song: "",
        songSeconds: windows.at(-1)?.end ?? 0,
        values: { ...values, [CHOOSE_SCENE_COUNT_PARAM]: choosing },
        scenes: windows.map((window) => ({ ...window, shot: "" })),
      };
      const idea = String(values.prompt ?? "").trim() || "A short story told in a few scenes.";
      // The length the user chose, said at the head of the idea the planner
      // reads (see storyIdea) — unless that would take the idea over its
      // limit, when the scene list's word on it has to do.
      const target = choosing ? storyTargetSeconds(values) : null;
      const sized = storyIdea(idea, target, lengths);
      const limit = workflow.params.find((param) => param.id === "prompt" && "maxLength" in param);
      const fits = !limit || !("maxLength" in limit) || !limit.maxLength || sized.length <= limit.maxLength;
      const promptId = await jobs.submit(
        workflow,
        {
          ...values,
          prompt: fits ? sized : idea,
          scene_list: storySceneList(count, lengths, choosing, sceneJoins(values) === "continuous", target),
        },
        {
          localDirector: modes.localDirector,
          rewriteModel: modes.rewriteModel,
          musicVideo: tagFor(next, "plan"),
        },
      );
      if (promptId) put(next, promptId);
      return;
    }

    const song = String(values.reference_audio ?? "").trim();
    if (!song) {
      setError("Add the song first.");
      return;
    }

    setBusy("cutting");
    try {
      // The song from ComfyUI's input directory, where the upload put it.
      const query = new URLSearchParams({ filename: song, subfolder: "", type: "input" });
      const headers = new Headers();
      const token = getToken();
      if (token) headers.set("x-app-token", token);
      const response = await fetch(`/api/media?${query}`, { headers });
      if (!response.ok) throw new Error("Could not load the song to cut it.");
      const analysis = await analyseSong(await response.arrayBuffer());

      let windows = splitSong(
        analysis.seconds,
        analysis.onsets,
        sceneLengths(values),
        analysis.loudness,
      );
      // Where the singing is, unless the user has said there is none. See
      // vocals.ts; a failure plans on the planner's guess, as before.
      if (values[INSTRUMENTAL_PARAM] !== true) {
        setBusy("listening");
        const sung = await findVocals(song);
        if (sung) windows = windows.map((window) => ({ ...window, vocals: vocalsIn(window, sung) }));
      }

      const next: MusicVideoProject = {
        id: Date.now().toString(36),
        ledger: 1,
        createdAt: Date.now(),
        song,
        songSeconds: analysis.seconds,
        values: { ...values },
        scenes: windows.map((window) => ({ ...window, shot: "" })),
      };

      if (!wanted()) return;
      const promptId = await jobs.submit(
        workflow,
        {
          ...values,
          prompt: String(values.prompt ?? "").trim() || "A performance video for this song.",
          scene_list: sceneList(windows),
        },
        {
          localDirector: modes.localDirector,
          rewriteModel: modes.rewriteModel,
          musicVideo: tagFor(next, "plan"),
        },
      );
      if (promptId) put(next, promptId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not cut the song.");
    } finally {
      setBusy(null);
    }
  }, [kind, workflow, values, jobs, store, get, cancel, modes.localDirector, modes.rewriteModel]);

  /** An edit someone makes to the project on screen. */
  const amend = useCallback(
    (apply: (project: MusicVideoProject | null) => MusicVideoProject | null) => {
      const id = get()?.id;
      if (id) edit(id, (current) => apply(current) ?? current);
    },
    [get, edit],
  );

  const editShot = useCallback((index: number, shot: string) => {
    amend((previous) =>
      previous
        ? {
            ...previous,
            scenes: previous.scenes.map((scene, i) => (i === index ? { ...scene, shot } : scene)),
          }
        : previous,
    );
  }, [amend]);

  /** Change a scene's outline line: where it is, what happens, whether anyone sings. */
  const editOutline = useCallback(
    (index: number, patch: Partial<Pick<ProjectScene, "place" | "happens" | "sings" | "lines">>) => {
      amend((previous) =>
        previous
          ? {
              ...previous,
              scenes: previous.scenes.map((scene, i) => (i === index ? { ...scene, ...patch } : scene)),
            }
          : previous,
      );
    },
    [amend],
  );

  /** How the subjects look in every scene. Read by each scene as it is sent. */
  const editLook = useCallback((look: string) => {
    amend((previous) => (previous ? { ...previous, look } : previous));
  }, [amend]);

  /** Who one picture is in the story. Read by each scene as it is sent. */
  const editCast = useCallback((picture: number, name: string) => {
    amend((previous) => {
      if (!previous) return previous;
      const cast = { ...(previous.cast ?? {}) };
      if (name.trim()) cast[String(picture)] = name;
      else delete cast[String(picture)];
      return { ...previous, cast };
    });
  }, [amend]);

  const editContinues = useCallback((index: number, continues: boolean) => {
    amend((previous) =>
      previous
        ? {
            ...previous,
            scenes: previous.scenes.map((scene, i) =>
              i === index ? { ...scene, continues: index > 0 && continues, waiting: undefined } : scene,
            ),
          }
        : previous,
    );
  }, [amend]);

  const editReferences = useCallback<MusicVideoController["editReferences"]>((index, references) => {
    amend((previous) =>
      previous
        ? {
            ...previous,
            scenes: previous.scenes.map((scene, i) =>
              i === index
                ? {
                    ...scene,
                    references: typeof references === "function" ? references(scene.references) : references,
                  }
                : scene,
            ),
          }
        : previous,
    );
  }, [amend]);

  /** One scene of the project changed, from what it is now. */
  const editScene = useCallback(
    (index: number, change: (scene: ProjectScene) => ProjectScene) => {
      amend((previous) =>
        previous
          ? {
              ...previous,
              scenes: previous.scenes.map((scene, i) => (i === index ? change(scene) : scene)),
            }
          : previous,
      );
    },
    [amend],
  );

  const editVoices = useCallback<MusicVideoController["editVoices"]>(
    (index, voices) =>
      editScene(index, (scene) => ({
        ...scene,
        voices: typeof voices === "function" ? voices(scene.voices) : voices,
      })),
    [editScene],
  );

  const editOpener = useCallback(
    (index: number, opener: VoiceOpener | undefined) => editScene(index, (scene) => ({ ...scene, opener })),
    [editScene],
  );

  const editLength = useCallback((index: number, seconds: number) => {
    amend((previous) =>
      previous
        ? {
            ...previous,
            // The join was of the scenes as they were timed.
            stitchPromptId: undefined,
            upscaledStitchPromptId: undefined,
            scenes: retimed(previous.scenes.map((scene, i) => (i === index ? { ...scene, seconds } : scene))),
          }
        : previous,
    );
  }, [amend]);

  const canReshapeAt = useCallback(
    (index: number) => {
      if (!project || project.kind !== "story") return false;
      if (
        project.scenes
          .slice(index)
          .some((scene) => scene.promptId || scene.rewritePromptId || scene.upscalePromptId) ||
        // A claim names its scene by where it is.
        Object.keys(project.sending ?? {}).some((unit) => (sceneOf(unit) ?? (unit === "rewrite" ? index : -1)) >= index)
      ) {
        return false;
      }
      return !own.some(
        (job) =>
          (job.musicVideo?.part === "scene" || job.musicVideo?.part === "upscale") &&
          (job.musicVideo.scene ?? -1) >= index,
      );
    },
    [project, own],
  );

  const addScene = useCallback(
    (after: number) => {
      if (!project || !canReshapeAt(after + 1)) return;
      const lengths = storyLengths(project.values);
      const blank: ProjectScene = {
        id: `added-${Date.now().toString(36)}`,
        start: 0,
        end: 0,
        energy: 0.5,
        shot: "",
        place: "",
        happens: "",
        lines: "",
        seconds: Math.round((lengths.min + lengths.max) / 2),
      };
      edit(project.id, (current) => ({
        ...current,
        // The join was of the scenes as they were.
        stitchPromptId: undefined,
        upscaledStitchPromptId: undefined,
        scenes: retimed([
          ...current.scenes.slice(0, after + 1),
          blank,
          ...current.scenes.slice(after + 1),
        ]),
      }));
    },
    [project, canReshapeAt, edit],
  );

  const removeScene = useCallback(
    (index: number) => {
      if (!project || project.scenes.length < 2 || !canReshapeAt(index)) return;
      edit(project.id, (current) => ({
        ...current,
        stitchPromptId: undefined,
        upscaledStitchPromptId: undefined,
        scenes: retimed(current.scenes.filter((_, i) => i !== index)),
      }));
    },
    [project, canReshapeAt, edit],
  );

  /** Which form ids every scene run inherits — the ones scoped to scenes. */
  const scoped = useMemo(
    () => (workflow?.params ?? []).filter((param) => param.scope === "scenes").map((param) => param.id),
    [workflow],
  );

  /**
   * One scene's run. A scene that carries on from the one before is an Extend
   * of that scene's clip, and is sent only once that clip exists: `waiting`
   * comes back for one whose scene before has not finished, and the caller
   * marks it to go when that one does.
   */
  const sceneRun = useCallback(
    async (
      current: MusicVideoProject,
      index: number,
      fresh: boolean,
    ): Promise<ProjectRun | "waiting" | null> => {
      const scene = current.scenes[index];
      // Under the first scene in the history, so a video's scenes read as one
      // family rather than forty unrelated clips.
      const first = current.scenes[0]?.promptId;
      const options = {
        ...modes,
        derivedFrom: index > 0 ? first : undefined,
        musicVideo: tagFor(current, "scene", index),
      };

      if (carriesOn(current, index)) {
        if (!continuedSceneWorkflow) return null;
        const before = current.scenes[index - 1];
        const beforeJob = jobNow(before.promptId);
        const output = savedVideo(beforeJob);
        if (!output || !beforeJob) return "waiting";
        // Into ComfyUI's input folder with its latent tail beside it — the
        // same hand-off the Extend button makes.
        const { ref, tail } = await api<{ ref: string; tail?: string | null }>("/api/remix", {
          method: "POST",
          body: JSON.stringify({
            filename: output.filename,
            subfolder: output.subfolder,
            type: output.type,
            tailOf: beforeJob.promptId,
          }),
        });
        const known = new Set(continuedSceneWorkflow.params.map((param) => param.id));
        const values = chainValues(
          current,
          scene,
          index,
          scoped,
          { ref, tail: tail ?? null },
          known.has(SCRIPT_PARAM),
        );
        for (const id of Object.keys(values)) if (!known.has(id)) delete values[id];
        if (fresh) values.seed = -1;
        return {
          workflow: continuedSceneWorkflow,
          values,
          options,
          note: { continuedFrom: beforeJob.promptId, inputs: sceneInputs(current, index) },
        };
      }

      // Nothing for Reference to Video to build from: Text to Video, with
      // the values it has controls for.
      const bare = !sceneHasReferences(current, scene);
      const target = bare ? bareSceneWorkflow : sceneWorkflow;
      if (!target) return null;
      const known = new Set(target.params.map((param) => param.id));
      const values = sceneValues(current, scene, index, scoped, known.has(SCRIPT_PARAM));
      if (bare) {
        for (const id of Object.keys(values)) if (!known.has(id)) delete values[id];
      }
      if (fresh) values.seed = -1;
      return { workflow: target, values, options, note: { inputs: sceneInputs(current, index) } };
    },
    [sceneWorkflow, bareSceneWorkflow, continuedSceneWorkflow, scoped, modes, jobNow],
  );

  /**
   * Send one scene, unless something moved on while it was got ready: `allow`
   * is asked again right before it goes. One that has to wait for the scene
   * before it is marked to, if it is still wanted by then.
   */
  const sendScene = useCallback(
    async (
      id: string,
      index: number,
      {
        fresh = false,
        allow,
        once,
        claimed,
        failed,
      }: {
        fresh?: boolean;
        allow: (project: MusicVideoProject) => boolean;
        once?: (project: MusicVideoProject) => boolean;
        claimed?: (project: MusicVideoProject) => MusicVideoProject;
        failed?: (project: MusicVideoProject) => MusicVideoProject;
      },
    ): Promise<Dispatched | { kind: "waiting" } | { kind: "missing" }> => {
      let why: "waiting" | "missing" | undefined;
      const result = await dispatch(id, {
        unit: unitKey("scene", index),
        allow: (current) => current.scenes[index] !== undefined && allow(current),
        once,
        claimed,
        failed,
        prepare: async (current) => {
          const run = await sceneRun(current, index, fresh);
          if (run === null) why = "missing";
          if (run === "waiting") why = "waiting";
          return run === "waiting" ? null : run;
        },
      });
      if (why === "waiting") {
        edit(id, (current) =>
          current.scenes[index] && allow(current) ? withScene(current, index, (scene) => ({ ...scene, waiting: true })) : current,
        );
      }
      return why ? { kind: why } : result;
    },
    [dispatch, edit, sceneRun],
  );


  /**
   * A scene whose brief never got written because the gateway was briefly
   * unavailable is put straight back in the queue, twice at most.
   *
   * Over a song's worth of scenes the rewrite is called a dozen times or more,
   * and a 503 on one of them — seen on the first full test, four scenes in a
   * row — would otherwise leave a hole for someone to notice and fill. Only
   * the gateway's own transient answers count: anything else that fails a
   * scene is worth a person looking at.
   */
  const retrying = useRef(new Set<string>());
  useEffect(() => {
    if (!project || !sceneWorkflow) return;
    project.scenes.forEach((scene, index) => {
      const job = jobFor(scene);
      if (!job || job.phase !== "error" || !TRANSIENT.test(job.error ?? "") || retrying.current.has(job.promptId)) return;
      retrying.current.add(job.promptId);
      if ((scene.retries ?? 0) >= MAX_RETRIES) {
        setError(
          `Scene ${index + 1} failed, and again both times it was sent back: ${job.error}. Render sends it again once the gateway is answering.`,
        );
        return;
      }
      void sendScene(project.id, index, {
        // Still the take that failed, with a try left. The try is counted as
        // it is claimed, so a reload or another tab does not get two more.
        allow: (current) => current.scenes[index].promptId === job.promptId,
        once: (current) => (current.scenes[index]?.retries ?? 0) < MAX_RETRIES,
        claimed: (current) => withScene(current, index, (s) => ({ ...s, retries: (s.retries ?? 0) + 1 })),
      }).then((result) => {
        if (result.kind === "refused" || result.kind === "uncertain" || result.kind === "failed") {
          setError(messageFor(result, `Scene ${index + 1}, sent again after the gateway failed it,`));
        }
      });
    });
  }, [project, sceneWorkflow, jobFor, sendScene]);

  const renderAll = useCallback(async () => {
    if (!project) return;
    setError(null);
    // One at a time, so the queue receives them in song order — a refusal
    // part-way leaves the rest unsubmitted rather than half-tracked. Each
    // scene is read as it is when its turn comes, since sending fourteen takes
    // a while and an edit made meanwhile is meant for the ones still to go.
    const { id } = project;
    letGo(id, project.scenes.map((_, index) => unitKey("scene", index)));
    const stops = get()?.stops ?? 0;
    for (let index = 0; index < project.scenes.length; index += 1) {
      const current = get();
      // Stopped, here or in another tab, while the scenes were still going out.
      if (current?.id !== id || (current.stops ?? 0) !== stops) break;
      const scene = current.scenes[index];
      if (!scene) break;
      const job = jobNow(scene.promptId);
      // A scene that carries on from a take of the scene before that the
      // video no longer uses is rendered again, from the one it does.
      if (scene.promptId && !failed(job) && !chainStale(current, index)) continue;
      // A scene put in by hand and not yet written: nothing to send.
      if (!scene.shot.trim()) {
        setError(
          `Scene ${index + 1} has no shot yet. Fill in its outline and press Rewrite shot, or write the shot yourself.`,
        );
        break;
      }
      const result = await sendScene(id, index, {
        fresh: failed(job),
        allow: (now) => (now.stops ?? 0) === stops && now.scenes[index].promptId === scene.promptId,
      });
      if (result.kind === "missing") {
        setError(`Scene ${index + 1} was refused — see the message above.`);
        break;
      }
      // Carrying on from a scene that has not finished: it goes when that
      // one does (see the chain below), and the scenes after it carry on. One
      // another tab is sending is not this one's concern either.
      if (result.kind === "waiting" || result.kind === "sent" || result.kind === "dropped") continue;
      setError(messageFor(result, `Scene ${index + 1}`));
      break;
    }
  }, [project, get, jobNow, letGo, sendScene]);

  /** Scene indexes to stop: those given, and every scene carrying on from one of them. */
  const stopScenes = useCallback(
    async (current: MusicVideoProject, from: number[], all = false) => {
      const stopping = new Set(from);
      current.scenes.forEach((_, index) => {
        if (stopping.has(index - 1) && carriesOn(current, index)) stopping.add(index);
      });
      const units = [...stopping].map((index) => unitKey("scene", index));
      const claims = get()?.sending ?? {};
      edit(current.id, (now) => ({
        ...withoutClaims(now, units.filter((unit) => now.sending?.[unit]?.stage === "preparing")),
        ...(all ? { stops: (now.stops ?? 0) + 1 } : {}),
        scenes: now.scenes.map((scene, i) => (stopping.has(i) ? { ...scene, waiting: undefined } : scene)),
      }));
      const going = new Set([
        ...units.flatMap((unit) => (claims[unit]?.stage === "sent" ? (claims[unit].promptId ?? []) : [])),
        ...[...stopping].flatMap((index) => {
          const job = jobNow(current.scenes[index]?.promptId);
          return job && isActive(job) ? [job.promptId] : [];
        }),
      ]);
      const stopped = await Promise.all([...going].map((promptId) => cancel(promptId)));
      const missed = stopped.filter((ok) => !ok).length;
      if (missed > 0) {
        setError(
          `${missed} scene${missed === 1 ? "" : "s"} could not be cancelled and may still be rendering. Stop again to retry.`,
        );
      }
    },
    [jobNow, cancel, edit, get],
  );

  const stopAll = useCallback(async () => {
    const current = get();
    if (!current) return;
    await stopScenes(
      current,
      current.scenes.map((_, index) => index),
      true,
    );
  }, [get, stopScenes]);

  const cancelScene = useCallback(
    async (index: number) => {
      const current = get();
      if (current) await stopScenes(current, [index]);
    },
    [get, stopScenes],
  );

  const rendering = useMemo(
    () =>
      Boolean(
        project?.scenes.some((scene, index) => {
          if (scene.waiting) return true;
          const claim = project.sending?.[unitKey("scene", index)];
          if (claim && claim.stage !== "uncertain") return true;
          const job = jobFor(scene);
          return job?.phase === "queued" || job?.phase === "running";
        }),
      ),
    [project, jobFor],
  );

  /**
   * The chain: a scene waiting on the one before it is sent once that one's
   * clip is in, and given up — with the reason — if that one fails.
   */
  useEffect(() => {
    if (!project) return;
    project.scenes.forEach((scene, index) => {
      if (!scene.waiting || !carriesOn(project, index)) return;
      const before = project.scenes[index - 1];
      if (before.waiting) return;
      const beforeJob = jobFor(before);
      if (!before.promptId || failed(beforeJob)) {
        setError(
          `Scene ${index + 1} carries on from scene ${index}, which has no finished clip. Render scene ${index} again, then this one.`,
        );
        edit(project.id, (current) =>
          current.scenes[index] ? withScene(current, index, (s) => ({ ...s, waiting: undefined })) : current,
        );
        return;
      }
      if (!savedVideo(beforeJob) || project.sending?.[unitKey("scene", index)]) return;
      void sendScene(project.id, index, {
        allow: (current) =>
          current.scenes[index].waiting === true && current.scenes[index - 1]?.promptId === before.promptId,
        // Not tried again on its own: Render is there for it.
        failed: (current) => withScene(current, index, (s) => ({ ...s, waiting: undefined })),
      }).then((result) => {
        if (result.kind === "refused" || result.kind === "uncertain" || result.kind === "failed") {
          setError(messageFor(result, `Scene ${index + 1}`));
        }
      });
    });
  }, [project, jobFor, sendScene, edit]);

  const resend = useCallback(
    async (index: number, fresh: boolean) => {
      const start = get();
      const scene = start?.scenes[index];
      if (!start || !scene) return;
      const { id } = start;
      const unit = unitKey("scene", index);
      setError(null);
      letGo(id, [unit]);
      // One on its way is of the scene as it was: this one takes its place.
      const claim = start.sending?.[unit];
      if (claim && claim.stage !== "uncertain") {
        edit(id, (current) => (current.sending?.[unit]?.promptId === claim.promptId ? newAttempt(current, [unit]) : current));
        if (claim.stage === "sent" && claim.promptId) void cancel(claim.promptId);
      }
      const old = jobNow(scene.promptId);
      if (old && isActive(old)) {
        // Sending the new one anyway would leave both rendering.
        if (!(await cancel(old.promptId))) {
          setError(`Scene ${index + 1} is still going and could not be cancelled, so it was not sent again. Try again.`);
          return;
        }
      }
      const stops = start.stops ?? 0;
      const result = await sendScene(id, index, {
        fresh,
        allow: (current) => (current.stops ?? 0) === stops && current.scenes[index].promptId === scene.promptId,
      });
      if (result.kind === "waiting") {
        // The joins were of the take being put down.
        edit(id, (current) => ({ ...current, stitchPromptId: undefined, upscaledStitchPromptId: undefined }));
      } else if (result.kind !== "missing" && result.kind !== "refused" && result.kind !== "sent" && result.kind !== "dropped") {
        setError(messageFor(result, `Scene ${index + 1}`));
      }
    },
    [get, jobNow, cancel, edit, letGo, sendScene],
  );
  const redo = useCallback((index: number) => resend(index, true), [resend]);
  const requeue = useCallback((index: number) => resend(index, false), [resend]);

  /**
   * Join a set of clips, one per scene, under the song. The same graph for the
   * original takes and for their upscales: each is trimmed to its scene's
   * window by time, so a clip at another size or frame rate joins the same way.
   */
  const join = useCallback(
    async (
      current: MusicVideoProject,
      pick: (scene: ProjectScene) => Job | undefined,
      part: "join" | "upscaled-join",
      claims: Pick<Parameters<typeof dispatch>[1], "allow" | "once" | "claimed" | "failed">,
    ) => {
      if (!stitchWorkflow) return;
      const story = current.kind === "story";
      const clips = current.scenes.map((scene) => {
        // A story keeps each scene's sound; a music video lays the song over
        // silent ones.
        const saved = story ? soundtracked(pick(scene)) : savedVideo(pick(scene));
        if (!saved) return null;
        const output = story ? saved : silentCopy(saved);
        const seconds = keptFrames(scene) / FPS;
        // An upscaled story takes each scene's sound from the take it
        // upscaled: the upscale's copy comes back a few milliseconds short,
        // which stutters at every join. See multiSceneStitch.
        if (story && part === "upscaled-join") {
          const take = savedVideo(jobFor(scene));
          if (!take) return null;
          // Its sound is trimmed to this, so the take's measured length where
          // ComfyUI kept it: a scene's plan can run a few frames past its clip.
          const measured = take.metadata?.duration;
          const length = typeof measured === "number" && measured > 0 ? measured : seconds;
          return { file: loaderName(output), seconds: length, sound: loaderName(take) };
        }
        return { file: loaderName(output), seconds };
      });
      if (clips.some((clip) => clip === null)) {
        setError("Every scene needs a finished clip before they can be joined.");
        return;
      }
      const idea = String(current.values.prompt ?? "").trim();
      const result = await dispatch(current.id, {
        ...claims,
        unit: part,
        // Of the clips these were read from, and not one redone since.
        allow: (now) => scenesInUse(now) === scenesInUse(current) && claims.allow(now),
        prepare: (): ProjectRun => ({
          workflow: stitchWorkflow,
          values: story
            ? { scenes: JSON.stringify(clips), prompt: `Multi-scene video: ${idea}` }
            : {
                scenes: JSON.stringify(clips),
                song: current.song,
                song_seconds: Math.round(current.songSeconds * 1000) / 1000,
                prompt: `Music video: ${idea}`,
              },
          // Under the first scene in the history, with the rest of the video.
          options: { derivedFrom: current.scenes[0]?.promptId, musicVideo: tagFor(current, part) },
        }),
      });
      if (result.kind === "uncertain" || result.kind === "failed") setError(messageFor(result, "The join"));
    },
    [stitchWorkflow, dispatch, jobFor],
  );

  const stitch = useCallback(async () => {
    if (!project) return;
    setError(null);
    letGo(project.id, ["join"]);
    // Of the join this button was pressed beside: another tab may have made one.
    const beside = project.stitchPromptId;
    await join(project, jobFor, "join", { allow: (now) => now.stitchPromptId === beside });
  }, [project, join, jobFor, letGo]);

  /**
   * Upscale the video: every scene through the upscale workflow at its
   * defaults bar the size, then a join of the upscaled clips — a second video beside the
   * original rather than in place of it.
   *
   * Scene by scene rather than the joined file, for two reasons. The upscale
   * takes a minute of video at most, and most songs are longer. And a scene is
   * a job of a few minutes: a failure, or a reset of the box, costs that scene
   * and not hours of work, and a redone scene needs only its own upscale again.
   */
  const sendUpscales = useCallback(async (
    size: number,
    frameRate: number,
    /** Send only these scenes, rather than every one without a good upscale. */
    only?: number[],
  ) => {
    const id = get()?.id;
    if (!id || !upscaleWorkflow) return;
    setError(null);
    edit(id, (start) => ({
      ...start,
      upscaleRequested: true,
      upscaleSize: start.upscaleSize ?? size,
      // A project upscaled before the choice existed kept the clip's own rate.
      upscaleFrameRate:
        start.upscaleFrameRate ?? (start.upscaleSize ? 1 : frameRate),
    }));
    if (!only) letGo(id, (get()?.scenes ?? []).map((_, index) => unitKey("upscale", index)));
    const since = get()?.upscalesSince;
    const count = get()?.scenes.length ?? 0;
    for (let index = 0; index < count; index += 1) {
      const current = get();
      if (current?.id !== id || current.upscalesSince !== since) return;
      const scene = current.scenes[index];
      if (!scene) return;
      const existing = jobNow(scene.upscalePromptId);
      if (only ? !only.includes(index) : scene.upscalePromptId && !failed(existing)) continue;
      const output = savedVideo(jobNow(scene.promptId));
      if (!output) {
        setError(`Scene ${index + 1} has no finished clip to upscale yet.`);
        return;
      }
      const result = await dispatch(id, {
        unit: unitKey("upscale", index),
        // Of this take, at this size, in place of this upscale.
        allow: (now) =>
          now.upscalesSince === since &&
          now.scenes[index]?.promptId === scene.promptId &&
          now.scenes[index].upscalePromptId === scene.upscalePromptId,
        prepare: async (now) => {
          // Into ComfyUI's input folder, where the upscale's loader reads — the
          // same copy the Upscale button makes.
          const { ref } = await api<{ ref: string }>("/api/remix", {
            method: "POST",
            body: JSON.stringify({
              filename: output.filename,
              subfolder: output.subfolder,
              type: output.type,
            }),
          });
          return {
            workflow: upscaleWorkflow,
            values: {
              ...defaultValuesFor(upscaleWorkflow),
              source_video: ref,
              shorter_side: now.upscaleSize ?? size,
              frame_rate: String(now.upscaleFrameRate ?? 1),
            },
            options: { derivedFrom: scene.promptId, musicVideo: tagFor(now, "upscale", index) },
            note: { take: scene.promptId },
          };
        },
      });
      if (result.kind === "sent" || result.kind === "dropped") continue;
      if (result.kind === "failed") {
        setError(
          result.cause instanceof ApiError || result.cause instanceof UnsavedError
            ? result.cause.message
            : `Scene ${index + 1} could not be sent to the upscale.`,
        );
      } else if (result.kind === "uncertain") setError(messageFor(result, `Scene ${index + 1}'s upscale`));
      return;
    }
  }, [get, edit, dispatch, jobNow, letGo, upscaleWorkflow]);
  const upscaleAll = useCallback(
    (size: number, frameRate: number) => sendUpscales(size, frameRate),
    [sendUpscales],
  );

  /**
   * Upscale every scene again at another size or frame rate — 1080 first to
   * look, then 4K — and join them into another video. Each scene goes from
   * its own take, not from the earlier upscale, so nothing is upscaled twice;
   * the earlier video stays to download.
   */
  const upscaleAgain = useCallback(
    async (size: number, frameRate: number) => {
      if (!project?.upscaledStitchPromptId || !project.upscaleSize) return;
      const since = Date.now();
      const made = project.upscaledStitchPromptId;
      edit(project.id, (current) =>
        current.upscaledStitchPromptId !== made
          ? current
          : {
              ...current,
              upscaleSize: size,
              upscaleFrameRate: frameRate,
              upscalesSince: since,
              upscaledStitchPromptId: undefined,
              upscaledJoinTried: undefined,
              upscaleResumed: undefined,
              earlierUpscaled: [
                { promptId: made, size: current.upscaleSize ?? size, frameRate: current.upscaleFrameRate ?? 1 },
                ...(current.earlierUpscaled ?? []),
              ],
              scenes: current.scenes.map((scene) => ({ ...scene, upscalePromptId: undefined })),
            },
      );
      await sendUpscales(size, frameRate);
    },
    [project, edit, sendUpscales],
  );

  // Earlier upscaled videos still of the takes in use: finished, and made
  // after the newest of them.
  const newestTake = Math.max(
    0,
    ...(project?.scenes ?? []).map((scene) => jobFor(scene)?.submittedAt ?? 0),
  );
  const earlierUpscaled = (project?.earlierUpscaled ?? []).flatMap((entry) => {
    const job = byId.get(entry.promptId);
    return job?.phase === "done" && job.submittedAt >= newestTake
      ? [{ job, size: entry.size, frameRate: entry.frameRate }]
      : [];
  });

  // Once every scene's upscale is done, join them — once. The person asked for
  // an upscaled video, not for forty upscaled clips. Once per set of upscales,
  // too: a join that failed waits for `joinUpscaled` rather than going again,
  // because one that took ComfyUI down would go again the moment it was back
  // up, and take it down again, for as long as the page stayed open.
  const upscaleJobs = project?.scenes.map(upscaleFor) ?? [];
  const upscalesDone = upscaleJobs.filter((job) => job?.phase === "done").length;
  const allUpscaled =
    project !== null && upscaleJobs.length > 0 && upscalesDone === upscaleJobs.length;
  const upscaleSet = upscaleJobs.map((job) => job?.promptId ?? "").join(",");
  const joinUpscaledNow = useCallback(
    (current: MusicVideoProject, auto: boolean) => {
      const tried = (now: MusicVideoProject) => ({ ...now, upscaledJoinTried: upscaleSet });
      return join(current, upscaleFor, "upscaled-join", {
        allow: (now) =>
          !now.upscaledStitchPromptId &&
          now.scenes.map((scene) => scene.upscalePromptId ?? "").join(",") === upscaleSet,
        once: (now) => !auto || now.upscaledJoinTried !== upscaleSet,
        claimed: tried,
        failed: tried,
      });
    },
    [join, upscaleFor, upscaleSet],
  );
  useEffect(() => {
    if (!project?.upscaleRequested || !allUpscaled || project.upscaledStitchPromptId) return;
    if (project.upscaledJoinTried === upscaleSet || project.sending?.["upscaled-join"]) return;
    void joinUpscaledNow(project, true);
  }, [project, allUpscaled, upscaleSet, joinUpscaledNow]);
  const joinUpscaled = useCallback(async () => {
    if (!project || !allUpscaled || project.upscaledStitchPromptId) return;
    setError(null);
    letGo(project.id, ["upscaled-join"]);
    await joinUpscaledNow(project, false);
  }, [project, allUpscaled, joinUpscaledNow, letGo]);

  // Upscales ComfyUI forgot — it restarted, or the box did — picked back up
  // once it answers again: the finished ones found by name, the rest sent
  // again, each scene once. A real failure is left for the button, which says
  // what went wrong.
  const resuming = useRef(false);
  // Moves to look again at upscales nobody could say anything about. A timer,
  // since nothing else changes when a question goes unanswered.
  const [resumeRetry, setResumeRetry] = useState(0);
  const resumeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(resumeTimer.current), []);
  const upscaling = upscaleJobs.some((job) => job !== undefined && isActive(job));
  const { recover: recoverJobs, recheckLost } = jobs;
  useEffect(() => {
    if (!online || !project?.upscaleRequested || upscaling || resuming.current) return;
    const lost = project.scenes.flatMap((scene, index) => {
      const job = upscaleFor(scene);
      if (project.sending?.[unitKey("upscale", index)]) return [];
      return job && lostTrackOf(job) && !project.upscaleResumed?.includes(index) ? [index] : [];
    });
    if (lost.length === 0) return;
    resuming.current = true;
    void (async () => {
      try {
        // Asked by prompt id first: an upscale the connection lost is usually
        // still running or finished, and sending it again would render it
        // twice. Only one ComfyUI says it has no record of goes on to the file
        // search, and only one that search came back empty for is sent again.
        // No answer to either question is not a no: those are left as they
        // are and asked about again in a while.
        const lookAgain = () => {
          clearTimeout(resumeTimer.current);
          resumeTimer.current = setTimeout(() => setResumeRetry((n) => n + 1), RESUME_RETRY_MS);
        };
        const lostIds = lost.flatMap((index) => project.scenes[index].upscalePromptId ?? []);
        const statuses = await recheckLost(lostIds);
        if (statuses === null) return lookAgain();
        const forgotten = tracked
          .map((job) => applyRecheck(job, statuses[job.promptId]))
          .filter((job) => statuses[job.promptId]?.state === "unknown" && lostTrackOf(job));
        const { found, unchecked } = await recoverUpscales(project, forgotten);
        recoverJobs(found);
        if (unchecked.length > 0 || lostIds.some((id) => !statuses[id])) lookAgain();

        // As the project is now: a scene redone, or a video started over,
        // while the answers were coming is no longer this upscale's.
        const now = get();
        if (now?.id !== project.id) return;
        const absent = new Set(
          forgotten
            // One with no file name of its own could not be searched for, so
            // finding nothing says nothing: the button is there for it.
            .filter((job) => job.runKey && !found[job.promptId] && !unchecked.includes(job.promptId))
            .map((job) => job.promptId),
        );
        const resend = lost.filter((index) => {
          const promptId = now.scenes[index]?.upscalePromptId;
          return promptId !== undefined && absent.has(promptId);
        });
        if (resend.length > 0 && project.upscaleSize) {
          // Each scene once, and one tab's to do: the marks are stored before
          // anything goes.
          let marked: number[] = [];
          const taken = await commit(project.id, (current) => {
            marked = resend.filter(
              (index) =>
                !current.upscaleResumed?.includes(index) &&
                absent.has(current.scenes[index]?.upscalePromptId ?? ""),
            );
            return marked.length > 0
              ? { ...current, upscaleResumed: [...(current.upscaleResumed ?? []), ...marked] }
              : current;
          }).catch(() => null);
          if (taken) await sendUpscales(project.upscaleSize, project.upscaleFrameRate ?? 1, marked);
        }
      } finally {
        resuming.current = false;
      }
    })();
  }, [online, project, upscaling, upscaleFor, tracked, recheckLost, recoverJobs, sendUpscales, resumeRetry, get, commit]);

  const lostCount = project
    ? lostScenes(project, (id) => byId.get(id)).length +
      lostUpscales(project, (id) => byId.get(id)).length
    : 0;
  const [recovering, setRecovering] = useState(false);
  const [recoveryNote, setRecoveryNote] = useState<string | null>(null);
  const recover = useCallback(async () => {
    if (!project) return;
    setError(null);
    setRecoveryNote(null);
    setRecovering(true);
    try {
      const lookup = (list: Job[]) => {
        const map = new Map(list.map((job) => [job.promptId, job]));
        return (id: string) => map.get(id);
      };
      const lostJobs = [
        ...lostScenes(project, lookup(tracked)),
        ...lostUpscales(project, lookup(tracked)),
      ];
      const lost = lostJobs.length;
      // ComfyUI asked by prompt id first, which settles every run it still
      // remembers — the usual case, when the connection rather than the box
      // went. The file searches are for what a restart made it forget, and
      // run on the jobs as that answer left them.
      const statuses = await recheckLost(lostJobs.map((job) => job.promptId));
      if (statuses === null) throw new Error("Could not reach ComfyUI to look for the lost scenes.");
      // The search below matches files to scenes by their order, which only
      // holds with every lost scene accounted for.
      if (lostJobs.some((job) => !statuses[job.promptId])) {
        throw new Error("ComfyUI only answered for some of the lost scenes. Look again in a moment.");
      }
      const current = tracked.map((job) => applyRecheck(job, statuses[job.promptId]));
      // The upscales first: found by name, they need nothing the scenes'
      // search can fail for.
      const upscales = await recoverUpscales(project, current);
      recoverJobs(upscales.found);
      const scenes = await recoverScenes(project, current);
      recoverJobs(scenes.found);
      const stillMissing = scenes.stillMissing + upscales.stillMissing;
      const count = lost - stillMissing;
      setRecoveryNote(
        upscales.unchecked.length > 0
          ? `Found ${count} of ${lost}. ${upscales.unchecked.length} could not be looked for just now, so look again before sending them again.`
          : stillMissing === 0
          ? `Found all ${lost} on the ComfyUI machine.`
          : `Found ${count} of ${lost} on the ComfyUI machine. Render or Upscale sends the rest again.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not look for the lost scenes.");
    } finally {
      setRecovering(false);
    }
  }, [project, tracked, recheckLost, recoverJobs]);

  // Forgetting the plan also stops the director's runs for it — the plan, the
  // shots, a revision, a rewrite — since nothing is left to read their reply
  // and a local director holds the GPU while it writes. Renders already sent
  // carry on: their scenes stay in the history, as the button says.
  const clear = useCallback(() => {
    if (project) {
      const directed = [
        project.planPromptId,
        project.shotsPromptId,
        project.revisePromptId,
        ...project.scenes.map((scene) => scene.rewritePromptId),
      ];
      for (const promptId of new Set(directed)) {
        const job = promptId ? byId.get(promptId) : undefined;
        if (job && (job.phase === "queued" || job.phase === "running")) void cancel(job.promptId);
      }
      for (const [unit, claim] of Object.entries(project.sending ?? {})) {
        if (/^(shots|revise|rewrite)/.test(unit) && claim.stage === "sent" && claim.promptId) void cancel(claim.promptId);
      }
    }
    // A plan still being made was for the project being put away.
    intent.current += 1;
    store.updateProject(STORAGE_KEYS[kind], () => null);
    setError(null);
    setRecoveryNote(null);
  }, [project, byId, cancel, store, kind]);

  // Renders nobody can say were queued. Said for as long as it is so, since
  // the tab that sent them may not be this one.
  const unsure = (project?.scenes ?? []).flatMap((_, index) =>
    project?.sending?.[unitKey("scene", index)]?.stage === "uncertain" ? [index + 1] : [],
  );
  const doubt =
    unsure.length > 0
      ? `Scene${unsure.length === 1 ? "" : "s"} ${unsure.join(", ")} may never have reached ComfyUI, which has no record of ${unsure.length === 1 ? "it" : "them"}. Render sends ${unsure.length === 1 ? "it" : "them"} again.`
      : null;

  return {
    kind,
    project,
    step,
    error: error ?? doubt,
    jobFor,
    plan,
    editShot,
    editOutline,
    rewriteShot,
    askScene,
    askVideo,
    undoAsk,
    asking,
    editLook,
    editCast,
    editContinues,
    editReferences,
    editVoices,
    editOpener,
    editLength,
    addScene,
    removeScene,
    canReshapeAt,
    renderAll,
    requeue,
    stopAll,
    cancelScene,
    rendering,
    redo,
    takesFor,
    pickTake,
    final,
    upscaledFinal,
    upscaleFor,
    upscale: {
      done: upscalesDone,
      active: upscaleJobs.some((job) => job && (job.phase === "queued" || job.phase === "running")),
      joining: Boolean(upscaledStitchJob && !upscaledFinal && !failed(upscaledStitchJob)),
    },
    upscaleAll,
    upscaleAgain,
    earlierUpscaled,
    joinUpscaled,
    stitch,
    lostCount,
    recovering,
    recover,
    recoveryNote,
    clear,
    dismissError: useCallback(() => setError(null), []),
  };
}
