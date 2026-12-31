"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JobsController } from "@/hooks/use-jobs";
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
 * One project at a time, kept in localStorage so a reload part-way through a
 * long render finds it again. Starting a new plan replaces it — the old scenes
 * stay in the history.
 */

/** Where each kind keeps its project: one of each at a time. */
const STORAGE_KEYS: Record<PlannedKind, string> = {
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

function readProject(kind: PlannedKind): MusicVideoProject | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS[kind]);
    return raw ? (JSON.parse(raw) as MusicVideoProject) : null;
  } catch {
    return null;
  }
}

function writeProject(kind: PlannedKind, project: MusicVideoProject | null): void {
  try {
    if (project) localStorage.setItem(STORAGE_KEYS[kind], JSON.stringify(project));
    else localStorage.removeItem(STORAGE_KEYS[kind]);
  } catch {
    // Storage full or disabled: the project lives for this tab only.
  }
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
  const [project, setProject] = useState<MusicVideoProject | null>(() => readProject(kind));
  const [busy, setBusy] = useState<"cutting" | "listening" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => writeProject(kind, project), [kind, project]);

  // The project as last rendered, for a loop that outlives the render it
  // started in. See renderAll.
  const latest = useRef(project);
  useEffect(() => {
    latest.current = project;
  }, [project]);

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
    () => new Map(jobs.jobs.map((job) => [job.promptId, job])),
    [jobs.jobs],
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
      project
        ? jobs.jobs
            .filter(
              (job) =>
                job.musicVideo?.projectId === project.id &&
                job.musicVideo.part === part &&
                job.musicVideo.scene === index,
            )
            .sort((a, b) => a.submittedAt - b.submittedAt)
        : [],
    [project, jobs.jobs],
  );

  // Read off the history rather than kept on the project: every scene run is
  // tagged with its scene, so a take retried from the history is one too.
  const takesFor = useCallback(
    (index: number) => {
      const using = project?.scenes[index]?.promptId;
      return partRuns("scene", index).filter(
        (job) => job.phase === "done" || job.promptId === using || isActive(job),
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
      setProject({
        ...project,
        // Both joins were of the take being put down.
        stitchPromptId: undefined,
        upscaledStitchPromptId: undefined,
        scenes: project.scenes.map((scene, i) =>
          i === index
            ? { ...scene, promptId, upscalePromptId: upscale?.promptId }
            : scene,
        ),
      });
    },
    [project, partRuns],
  );

  // The plan arriving. Read off the plan job's brief, which is the planner's
  // outline, and folded into the scenes — once, since every edit after that
  // is the user's. The shots are written from it next, below.
  const planJob = project?.planPromptId ? byId.get(project.planPromptId) : undefined;
  const shotsJob = project?.shotsPromptId ? byId.get(project.shotsPromptId) : undefined;
  useEffect(() => {
    if (!project || !planJob) return;
    if (project.scenes.some((scene) => scene.shot || outlined(scene))) return;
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
      jobs.remove(planJob.promptId);

      // A plan with its shots already in it — the shape the planner wrote
      // before shots were their own step — needs nothing more.
      if (plan.shots.some((shot) => shot)) {
        setProject({
          ...project,
          look,
          scenes: project.scenes.map((scene, index) => ({ ...scene, shot: plan.shots[index] })),
        });
        return;
      }
      // Finished but unreadable would otherwise read as still planning, for
      // ever: the step waits for a scene with a shot.
      if (!plan.outline.some(outlined)) {
        setError("The plan came back in a form that could not be read. Plan it again.");
        setProject({ ...project, planPromptId: undefined });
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
      setProject({
        ...project,
        look,
        ...(story ? { cast: plan.cast } : {}),
        concept: plan.concept,
        // A story's scenes are as long as the planner made them.
        scenes: project.kind === "story" ? retimed(scenes) : scenes,
      });
    } else if (failed(planJob)) {
      setError(planJob.error ?? "The plan did not come back. Try again.");
      setProject({ ...project, planPromptId: undefined });
    }
  }, [project, planJob, jobs]);

  /** One run of the plan graph that writes shots from the outline: all of them, or one. */
  const submitShots = useCallback(
    (current: MusicVideoProject, rewrite?: { scenes: number[]; take: number; ask?: string }) =>
      workflow
        ? jobs.submit(
            workflow,
            {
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
            {
              localDirector: modes.localDirector,
              rewriteModel: modes.rewriteModel,
              musicVideo: tagFor(current, "plan"),
            },
          )
        : Promise.resolve(null),
    [workflow, jobs, modes.localDirector, modes.rewriteModel],
  );

  // An outline with no shots and nothing writing them: send it to be written.
  // Its own step rather than part of the plan's arrival, so a reload between
  // the two — the outline kept, the submission lost — picks up here.
  const shotsAskedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!project || project.shotsPromptId || !workflow) return;
    if (project.scenes.some((scene) => scene.shot) || !project.scenes.some(outlined)) return;
    if (shotsAskedFor.current === project.id) return;
    shotsAskedFor.current = project.id;
    const id = project.id;
    void submitShots(project).then((promptId) => {
      setProject((previous) =>
        previous?.id !== id
          ? previous
          : promptId
            ? { ...previous, shotsPromptId: promptId }
            : // Not queued: the outline stands in for the shots.
              {
                ...previous,
                scenes: previous.scenes.map((scene) => ({ ...scene, shot: outlineShot(scene) })),
              },
      );
    });
  }, [project, workflow, submitShots]);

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
    setProject({
      ...project,
      scenes: project.scenes.map((scene, index) => ({
        ...scene,
        shot: shots[index] || outlineShot(scene),
      })),
    });
    jobs.remove(shotsJob.promptId);
  }, [project, shotsJob, jobs]);

  // A scene's shot rewritten from its line arriving, into that scene alone.
  useEffect(() => {
    if (!project) return;
    project.scenes.forEach((scene, index) => {
      const job = scene.rewritePromptId ? byId.get(scene.rewritePromptId) : undefined;
      if (!job || (job.phase !== "done" && !failed(job))) return;
      const shot = job.phase === "done" ? readShots(job.briefs ?? {}, project.scenes.length)[index] : "";
      if (!shot) setError(job.error ?? `Scene ${index + 1}'s shot was not rewritten.`);
      setProject((previous) =>
        previous
          ? {
              ...previous,
              scenes: previous.scenes.map((s, i) =>
                i === index ? { ...s, shot: shot || s.shot, rewritePromptId: undefined } : s,
              ),
            }
          : previous,
      );
      jobs.remove(job.promptId);
    });
  }, [project, byId, jobs]);

  /** Write one scene's shot again from its outline line, as it reads now. */
  const rewriteShot = useCallback(
    async (index: number) => {
      if (!project || project.scenes[index]?.rewritePromptId) return;
      setError(null);
      const promptId = await submitShots(project, {
        scenes: [index],
        take: Math.floor(Math.random() * 1_000_000),
      });
      if (!promptId) return;
      setProject((previous) =>
        previous?.id !== project.id
          ? previous
          : {
              ...previous,
              scenes: previous.scenes.map((scene, i) =>
                i === index ? { ...scene, rewritePromptId: promptId } : scene,
              ),
            },
      );
    },
    [project, submitShots],
  );

  const asking = Boolean(
    project &&
      (project.revisePromptId ||
        (project.shotsPromptId && !project.scenes.some((scene) => scene.shot)) ||
        project.scenes.some((scene) => scene.rewritePromptId)),
  );

  /** Revise one scene's shot to an ask, from the shot it has now. */
  const askScene = useCallback(
    async (index: number, ask: string) => {
      const text = ask.trim();
      if (!project || !text || asking || !project.scenes[index]) return;
      setError(null);
      const promptId = await submitShots(project, {
        scenes: [index],
        take: Math.floor(Math.random() * 1_000_000),
        ask: text,
      });
      if (!promptId) return;
      setProject((previous) =>
        previous?.id !== project.id
          ? previous
          : {
              ...previous,
              beforeAsk: askSnapshot(previous),
              asks: [...(previous.asks ?? []), { ask: text, scene: index, at: Date.now() }],
              scenes: previous.scenes.map((scene, i) =>
                i === index ? { ...scene, rewritePromptId: promptId } : scene,
              ),
            },
      );
    },
    [project, asking, submitShots],
  );

  /** Revise the whole plan to an ask: the planner first, then every shot. */
  const askVideo = useCallback(
    async (ask: string) => {
      const text = ask.trim();
      if (!project || !workflow || !text || asking) return;
      setError(null);
      const promptId = await jobs.submit(
        workflow,
        {
          ...project.values,
          prompt:
            String(project.values.prompt ?? "").trim() ||
            (project.kind === "story" ? "A short story told in a few scenes." : "A performance video for this song."),
          // Held to the scenes the video has: some may be rendered already,
          // and the scene cards are where scenes go in and come out.
          scene_list:
            project.kind === "story"
              ? storySceneList(project.scenes.length, storyLengths(project.values, project.scenes.length))
              : sceneList(project.scenes),
          plan_revision: planRevision(project, text),
        },
        {
          localDirector: modes.localDirector,
          rewriteModel: modes.rewriteModel,
          musicVideo: tagFor(project, "plan"),
        },
      );
      if (!promptId) return;
      setProject((previous) =>
        previous?.id !== project.id
          ? previous
          : {
              ...previous,
              revisePromptId: promptId,
              revising: text,
              asks: [...(previous.asks ?? []), { ask: text, at: Date.now() }],
            },
      );
    },
    [project, workflow, asking, jobs, modes.localDirector, modes.rewriteModel],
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
    jobs.remove(reviseJob.promptId);
    const ask = project.revising ?? "";
    const reply = reviseJob.phase === "done" ? (reviseJob.briefs?.[PLAN_BRIEF] ?? Object.values(reviseJob.briefs ?? {})[0] ?? "") : "";
    const plan = reply ? parsePlan(reply, project.scenes.length) : null;
    if (!plan || !plan.outline.some(outlined)) {
      setError(
        reviseJob.phase === "done"
          ? "The director's revision came back in a form that could not be read. Ask again."
          : (reviseJob.error ?? "The director did not answer. Ask again."),
      );
      setProject({ ...project, revisePromptId: undefined, revising: undefined });
      return;
    }
    const story = project.kind === "story";
    const revised: MusicVideoProject = {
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
    };
    setProject(revised);
    const all = revised.scenes.map((_, index) => index);
    void submitShots(revised, { scenes: all, take: Math.floor(Math.random() * 1_000_000), ask }).then(
      (promptId) => {
        if (!promptId) return;
        setProject((previous) =>
          previous?.id !== revised.id
            ? previous
            : {
                ...previous,
                scenes: previous.scenes.map((scene) => ({ ...scene, rewritePromptId: promptId })),
              },
        );
      },
    );
  }, [project, reviseJob, jobs, submitShots]);

  const undoAsk = useCallback(() => {
    setProject((previous) =>
      previous?.beforeAsk && !previous.scenes.some((scene) => scene.rewritePromptId)
        ? restoreSnapshot(previous, previous.beforeAsk)
        : previous,
    );
  }, []);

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
    setProject({ ...project, stitchPromptId: undefined });
  }, [project, stitchJob]);
  useEffect(() => {
    if (!project || !upscaledStitchJob || !failed(upscaledStitchJob)) return;
    setError(upscaledStitchJob.error ?? "The upscaled scenes could not be joined.");
    setProject({ ...project, upscaledStitchPromptId: undefined });
  }, [project, upscaledStitchJob]);

  const plan = useCallback(async () => {
    if (!workflow) return;
    setError(null);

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
      if (promptId) setProject({ ...next, planPromptId: promptId });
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
        createdAt: Date.now(),
        song,
        songSeconds: analysis.seconds,
        values: { ...values },
        scenes: windows.map((window) => ({ ...window, shot: "" })),
      };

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
      if (!promptId) return;
      setProject({ ...next, planPromptId: promptId });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not cut the song.");
    } finally {
      setBusy(null);
    }
  }, [kind, workflow, values, jobs, modes.localDirector, modes.rewriteModel]);

  const editShot = useCallback((index: number, shot: string) => {
    setProject((previous) =>
      previous
        ? {
            ...previous,
            scenes: previous.scenes.map((scene, i) => (i === index ? { ...scene, shot } : scene)),
          }
        : previous,
    );
  }, []);

  /** Change a scene's outline line: where it is, what happens, whether anyone sings. */
  const editOutline = useCallback(
    (index: number, patch: Partial<Pick<ProjectScene, "place" | "happens" | "sings" | "lines">>) => {
      setProject((previous) =>
        previous
          ? {
              ...previous,
              scenes: previous.scenes.map((scene, i) => (i === index ? { ...scene, ...patch } : scene)),
            }
          : previous,
      );
    },
    [],
  );

  /** How the subjects look in every scene. Read by each scene as it is sent. */
  const editLook = useCallback((look: string) => {
    setProject((previous) => (previous ? { ...previous, look } : previous));
  }, []);

  /** Who one picture is in the story. Read by each scene as it is sent. */
  const editCast = useCallback((picture: number, name: string) => {
    setProject((previous) => {
      if (!previous) return previous;
      const cast = { ...(previous.cast ?? {}) };
      if (name.trim()) cast[String(picture)] = name;
      else delete cast[String(picture)];
      return { ...previous, cast };
    });
  }, []);

  const editContinues = useCallback((index: number, continues: boolean) => {
    setProject((previous) =>
      previous
        ? {
            ...previous,
            scenes: previous.scenes.map((scene, i) =>
              i === index ? { ...scene, continues: index > 0 && continues, waiting: undefined } : scene,
            ),
          }
        : previous,
    );
  }, []);

  const editReferences = useCallback<MusicVideoController["editReferences"]>((index, references) => {
    setProject((previous) =>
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
  }, []);

  /** One scene of the project changed, from what it is now. */
  const editScene = useCallback(
    (index: number, change: (scene: ProjectScene) => ProjectScene) => {
      setProject((previous) =>
        previous
          ? {
              ...previous,
              scenes: previous.scenes.map((scene, i) => (i === index ? change(scene) : scene)),
            }
          : previous,
      );
    },
    [],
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
    setProject((previous) =>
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
  }, []);

  const canReshapeAt = useCallback(
    (index: number) => {
      if (!project || project.kind !== "story") return false;
      if (
        project.scenes
          .slice(index)
          .some((scene) => scene.promptId || scene.rewritePromptId || scene.upscalePromptId)
      ) {
        return false;
      }
      return !jobs.jobs.some(
        (job) =>
          job.musicVideo?.projectId === project.id &&
          (job.musicVideo.part === "scene" || job.musicVideo.part === "upscale") &&
          (job.musicVideo.scene ?? -1) >= index,
      );
    },
    [project, jobs.jobs],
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
      setProject({
        ...project,
        // The join was of the scenes as they were.
        stitchPromptId: undefined,
        upscaledStitchPromptId: undefined,
        scenes: retimed([
          ...project.scenes.slice(0, after + 1),
          blank,
          ...project.scenes.slice(after + 1),
        ]),
      });
    },
    [project, canReshapeAt],
  );

  const removeScene = useCallback(
    (index: number) => {
      if (!project || project.scenes.length < 2 || !canReshapeAt(index)) return;
      setProject({
        ...project,
        stitchPromptId: undefined,
        upscaledStitchPromptId: undefined,
        scenes: retimed(project.scenes.filter((_, i) => i !== index)),
      });
    },
    [project, canReshapeAt],
  );

  /** Which form ids every scene run inherits — the ones scoped to scenes. */
  const scoped = useMemo(
    () => (workflow?.params ?? []).filter((param) => param.scope === "scenes").map((param) => param.id),
    [workflow],
  );

  /**
   * Send one scene to render. A scene that carries on from the one before is
   * an Extend of that scene's clip, and is sent only once that clip exists:
   * `waiting` comes back for one whose scene before has not finished, and the
   * caller marks it to go when that one does.
   */
  const submitScene = useCallback(
    async (
      current: MusicVideoProject,
      index: number,
      fresh: boolean,
    ): Promise<{ promptId: string; continuedFrom?: string; inputs: string } | "waiting" | null> => {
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
        const beforeJob = jobFor(before);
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
        const promptId = await jobs.submit(continuedSceneWorkflow, values, options);
        return promptId
          ? { promptId, continuedFrom: beforeJob.promptId, inputs: sceneInputs(current, index) }
          : null;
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
      const promptId = await jobs.submit(target, values, options);
      return promptId ? { promptId, inputs: sceneInputs(current, index) } : null;
    },
    [sceneWorkflow, bareSceneWorkflow, continuedSceneWorkflow, scoped, jobs, modes, jobFor],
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
      if (!job || job.phase !== "error" || !TRANSIENT.test(job.error ?? "")) return;
      if ((scene.retries ?? 0) >= MAX_RETRIES || retrying.current.has(job.promptId)) return;
      retrying.current.add(job.promptId);
      void submitScene(project, index, false).then((result) => {
        if (!result || result === "waiting") return;
        setProject((previous) =>
          previous
            ? {
                ...previous,
                scenes: previous.scenes.map((s, i) =>
                  i === index ? { ...s, ...sentPatch(result), retries: (s.retries ?? 0) + 1 } : s,
                ),
              }
            : previous,
        );
      });
    });
  }, [project, sceneWorkflow, jobFor, submitScene]);

  /** Bumped by a stop, so a render still sending scenes sends no more. */
  const sending = useRef(0);

  const renderAll = useCallback(async () => {
    if (!project) return;
    setError(null);
    // One at a time, so the queue receives them in song order and each id is
    // recorded as it arrives — a refusal part-way leaves the rest unsubmitted
    // rather than half-tracked.
    //
    // Each scene is read as it is when its turn comes, and only its id is
    // written back. Sending fourteen takes a while, and a copy of the project
    // taken at the click both sent a later scene as it was then and, written
    // back whole, undid whatever was changed in the meantime — a picture set
    // to Style only while the earlier scenes went out was lost both ways.
    const { id } = project;
    const run = ++sending.current;
    for (let index = 0; index < project.scenes.length; index += 1) {
      const current = latest.current;
      if (current?.id !== id) break;
      // Stopped while the scenes were still going out.
      if (sending.current !== run) break;
      const scene = current.scenes[index];
      if (!scene) break;
      const job = jobFor(scene);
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
      let result: Awaited<ReturnType<typeof submitScene>>;
      try {
        result = await submitScene(current, index, failed(job));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : `Scene ${index + 1} could not be sent.`);
        break;
      }
      if (!result) {
        setError(`Scene ${index + 1} was refused — see the message above.`);
        break;
      }
      // Carrying on from a scene that has not finished: it goes when that
      // one does (see the chain below), and the scenes after it carry on.
      const patch: Partial<ProjectScene> = result === "waiting" ? { waiting: true } : sentPatch(result);
      const recorded = (previous: MusicVideoProject | null) =>
        previous?.id === id
          ? {
              ...previous,
              scenes: previous.scenes.map((s, i) => (i === index ? { ...s, ...patch } : s)),
            }
          : previous;
      // Into the ref as well as the state, so the next scene sees this one
      // as sent even before React has rendered it.
      latest.current = recorded(latest.current);
      setProject(recorded);
    }
  }, [project, jobFor, submitScene]);

  /** Scene indexes to stop: those given, and every scene carrying on from one of them. */
  const stopScenes = useCallback(
    async (current: MusicVideoProject, from: number[]) => {
      const stopping = new Set(from);
      current.scenes.forEach((_, index) => {
        if (stopping.has(index - 1) && carriesOn(current, index)) stopping.add(index);
      });
      setProject((previous) =>
        previous?.id === current.id
          ? {
              ...previous,
              scenes: previous.scenes.map((scene, i) => (stopping.has(i) ? { ...scene, waiting: undefined } : scene)),
            }
          : previous,
      );
      latest.current =
        latest.current?.id === current.id
          ? {
              ...latest.current,
              scenes: latest.current.scenes.map((scene, i) =>
                stopping.has(i) ? { ...scene, waiting: undefined } : scene,
              ),
            }
          : latest.current;
      const stopped = await Promise.all(
        [...stopping].map((index) => {
          const job = jobFor(current.scenes[index]);
          return job && isActive(job) ? jobs.cancel(job.promptId) : true;
        }),
      );
      const missed = stopped.filter((ok) => !ok).length;
      if (missed > 0) {
        setError(
          `${missed} scene${missed === 1 ? "" : "s"} could not be cancelled and may still be rendering. Stop again to retry.`,
        );
      }
    },
    [jobFor, jobs],
  );

  const stopAll = useCallback(async () => {
    if (!project) return;
    sending.current += 1;
    await stopScenes(
      project,
      project.scenes.map((_, index) => index),
    );
  }, [project, stopScenes]);

  const cancelScene = useCallback(
    async (index: number) => {
      if (!project) return;
      await stopScenes(project, [index]);
    },
    [project, stopScenes],
  );

  const rendering = useMemo(
    () =>
      Boolean(
        project?.scenes.some((scene) => {
          if (scene.waiting) return true;
          const job = jobFor(scene);
          return job?.phase === "queued" || job?.phase === "running";
        }),
      ),
    [project, jobFor],
  );

  /**
   * The chain: a scene waiting on the one before it is sent once that one's
   * clip is in, and given up — with the reason — if that one fails. Once per
   * take of the scene before, so a slow answer is not sent twice.
   */
  const chained = useRef(new Set<string>());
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
        setProject((previous) =>
          previous?.id === project.id
            ? {
                ...previous,
                scenes: previous.scenes.map((s, i) => (i === index ? { ...s, waiting: undefined } : s)),
              }
            : previous,
        );
        return;
      }
      if (!savedVideo(beforeJob)) return;
      const key = `${project.id}:${index}:${before.promptId}`;
      if (chained.current.has(key)) return;
      chained.current.add(key);
      void submitScene(project, index, false)
        .then((result) => {
          if (!result || result === "waiting") {
            chained.current.delete(key);
            return;
          }
          setProject((previous) =>
            previous?.id === project.id
              ? {
                  ...previous,
                  stitchPromptId: undefined,
                  upscaledStitchPromptId: undefined,
                  scenes: previous.scenes.map((s, i) =>
                    i === index ? { ...s, ...sentPatch(result), upscalePromptId: undefined } : s,
                  ),
                }
              : previous,
          );
        })
        .catch((cause: unknown) => {
          chained.current.delete(key);
          setError(cause instanceof Error ? cause.message : `Scene ${index + 1} could not be sent.`);
        });
    });
  }, [project, jobFor, submitScene]);

  const resend = useCallback(
    async (index: number, fresh: boolean) => {
      if (!project) return;
      const old = jobFor(project.scenes[index]);
      if (old && (old.phase === "queued" || old.phase === "running")) {
        // Sending the new one anyway would leave both rendering.
        if (!(await jobs.cancel(old.promptId))) {
          setError(`Scene ${index + 1} is still going and could not be cancelled, so it was not sent again. Try again.`);
          return;
        }
      }
      let result: Awaited<ReturnType<typeof submitScene>>;
      try {
        result = await submitScene(project, index, fresh);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : `Scene ${index + 1} could not be sent.`);
        return;
      }
      if (!result) return;
      const patch: Partial<ProjectScene> =
        result === "waiting" ? { waiting: true } : { ...sentPatch(result), upscalePromptId: undefined };
      setProject((previous) =>
        previous
          ? {
              ...previous,
              stitchPromptId: undefined,
              upscaledStitchPromptId: undefined,
              // Its upscale was of the take being put down, which stays in
              // `takesFor` with that upscale for picking back up.
              scenes: previous.scenes.map((s, i) => (i === index ? { ...s, ...patch } : s)),
            }
          : previous,
      );
    },
    [project, jobFor, jobs, submitScene],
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
    ) => {
      if (!stitchWorkflow) return null;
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
        return null;
      }
      const idea = String(current.values.prompt ?? "").trim();
      return jobs.submit(
        stitchWorkflow,
        story
          ? { scenes: JSON.stringify(clips), prompt: `Multi-scene video: ${idea}` }
          : {
              scenes: JSON.stringify(clips),
              song: current.song,
              song_seconds: Math.round(current.songSeconds * 1000) / 1000,
              prompt: `Music video: ${idea}`,
            },
        // Under the first scene in the history, with the rest of the video.
        { derivedFrom: current.scenes[0]?.promptId, musicVideo: tagFor(current, part) },
      );
    },
    [stitchWorkflow, jobs, jobFor],
  );

  const stitch = useCallback(async () => {
    if (!project) return;
    setError(null);
    const promptId = await join(project, jobFor, "join");
    if (promptId) setProject({ ...project, stitchPromptId: promptId });
  }, [project, join, jobFor]);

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
    /** The project to start from, where the caller has just changed it. */
    base?: MusicVideoProject,
  ) => {
    const start = base ?? project;
    if (!start || !upscaleWorkflow) return;
    setError(null);
    let current: MusicVideoProject = {
      ...start,
      upscaleRequested: true,
      upscaleSize: start.upscaleSize ?? size,
      // A project upscaled before the choice existed kept the clip's own rate.
      upscaleFrameRate:
        start.upscaleFrameRate ?? (start.upscaleSize ? 1 : frameRate),
      upscaleResumed: only
        ? [...new Set([...(start.upscaleResumed ?? []), ...only])]
        : start.upscaleResumed,
    };
    setProject(current);
    for (let index = 0; index < current.scenes.length; index += 1) {
      const scene = current.scenes[index];
      const existing = scene.upscalePromptId ? byId.get(scene.upscalePromptId) : undefined;
      if (only ? !only.includes(index) : scene.upscalePromptId && !failed(existing)) continue;
      const output = savedVideo(jobFor(scene));
      if (!output) {
        setError(`Scene ${index + 1} has no finished clip to upscale yet.`);
        return;
      }
      try {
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
        const promptId = await jobs.submit(
          upscaleWorkflow,
          {
            ...defaultValuesFor(upscaleWorkflow),
            source_video: ref,
            shorter_side: current.upscaleSize ?? size,
            frame_rate: String(current.upscaleFrameRate ?? 1),
          },
          { derivedFrom: scene.promptId, musicVideo: tagFor(current, "upscale", index) },
        );
        if (!promptId) return;
        current = {
          ...current,
          upscaledStitchPromptId: undefined,
          scenes: current.scenes.map((s, i) =>
            i === index ? { ...s, upscalePromptId: promptId } : s,
          ),
        };
        setProject(current);
      } catch (cause) {
        setError(cause instanceof ApiError ? cause.message : `Scene ${index + 1} could not be sent to the upscale.`);
        return;
      }
    }
  }, [project, upscaleWorkflow, byId, jobFor, jobs]);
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
      const earlier = {
        promptId: project.upscaledStitchPromptId,
        size: project.upscaleSize,
        frameRate: project.upscaleFrameRate ?? 1,
      };
      await sendUpscales(size, frameRate, undefined, {
        ...project,
        upscaleSize: size,
        upscaleFrameRate: frameRate,
        upscalesSince: Date.now(),
        upscaledStitchPromptId: undefined,
        upscaledJoinTried: undefined,
        upscaleResumed: undefined,
        earlierUpscaled: [earlier, ...(project.earlierUpscaled ?? [])],
        scenes: project.scenes.map((scene) => ({ ...scene, upscalePromptId: undefined })),
      });
    },
    [project, sendUpscales],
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
  const joiningUpscaled = useRef(false);
  const upscaleJobs = project?.scenes.map(upscaleFor) ?? [];
  const upscalesDone = upscaleJobs.filter((job) => job?.phase === "done").length;
  const allUpscaled =
    project !== null && upscaleJobs.length > 0 && upscalesDone === upscaleJobs.length;
  const upscaleSet = upscaleJobs.map((job) => job?.promptId ?? "").join(",");
  const joinUpscaledNow = useCallback(
    async (current: MusicVideoProject) => {
      if (joiningUpscaled.current) return;
      joiningUpscaled.current = true;
      setProject((previous) => (previous ? { ...previous, upscaledJoinTried: upscaleSet } : previous));
      try {
        const promptId = await join(current, upscaleFor, "upscaled-join");
        if (promptId) {
          setProject((previous) => (previous ? { ...previous, upscaledStitchPromptId: promptId } : previous));
        }
      } finally {
        joiningUpscaled.current = false;
      }
    },
    [join, upscaleFor, upscaleSet],
  );
  useEffect(() => {
    if (!project?.upscaleRequested || !allUpscaled || project.upscaledStitchPromptId) return;
    if (project.upscaledJoinTried === upscaleSet) return;
    void joinUpscaledNow(project);
  }, [project, allUpscaled, upscaleSet, joinUpscaledNow]);
  const joinUpscaled = useCallback(async () => {
    if (!project || !allUpscaled || project.upscaledStitchPromptId) return;
    setError(null);
    await joinUpscaledNow(project);
  }, [project, allUpscaled, joinUpscaledNow]);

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
        const forgotten = jobs.jobs
          .map((job) => applyRecheck(job, statuses[job.promptId]))
          .filter((job) => statuses[job.promptId]?.state === "unknown" && lostTrackOf(job));
        const { found, unchecked } = await recoverUpscales(project, forgotten);
        recoverJobs(found);
        if (unchecked.length > 0 || lostIds.some((id) => !statuses[id])) lookAgain();

        // As the project is now: a scene redone, or a video started over,
        // while the answers were coming is no longer this upscale's.
        const now = latest.current;
        if (now?.id !== project.id) return;
        const absent = new Set(
          forgotten.map((job) => job.promptId).filter((id) => !found[id] && !unchecked.includes(id)),
        );
        const resend = lost.filter((index) => {
          const promptId = now.scenes[index]?.upscalePromptId;
          return promptId !== undefined && absent.has(promptId);
        });
        if (resend.length > 0 && project.upscaleSize) {
          await sendUpscales(project.upscaleSize, project.upscaleFrameRate ?? 1, resend, now);
        }
      } finally {
        resuming.current = false;
      }
    })();
  }, [online, project, upscaling, upscaleFor, jobs.jobs, recheckLost, recoverJobs, sendUpscales, resumeRetry]);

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
        ...lostScenes(project, lookup(jobs.jobs)),
        ...lostUpscales(project, lookup(jobs.jobs)),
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
      const current = jobs.jobs.map((job) => applyRecheck(job, statuses[job.promptId]));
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
  }, [project, jobs.jobs, recheckLost, recoverJobs]);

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
        if (job && (job.phase === "queued" || job.phase === "running")) void jobs.cancel(job.promptId);
      }
    }
    setProject(null);
    setError(null);
    setRecoveryNote(null);
  }, [project, byId, jobs]);

  return {
    kind,
    project,
    step,
    error,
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
