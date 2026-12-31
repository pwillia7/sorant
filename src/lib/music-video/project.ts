import {
  leadingReferences,
  referenceKeep,
  referencesIn,
  referenceValues,
} from "@/lib/workflows/minimax-common";
import { MAX_SCRIPT_LINES, parseScript, SCRIPT_PARAM, scriptToken } from "@/lib/workflows/script-lines";
import type { ProjectLedger } from "@/lib/project-ledger";
import type { ParamValue } from "@/lib/workflows/types";
import {
  clock,
  vocalNote,
  MAX_SHOTS_PER_SCENE,
  MAX_STORY_SCENES,
  MUSIC_VIDEO_PICTURES,
  renderSeconds,
  SCENES_HEADING,
  shotBrief,
  STORY_SCENE_SECONDS,
  storySceneRange,
  type OutlineScene,
  type PlannedKind,
  type PlanRevision,
  type SceneLengths,
  type SceneWindow,
  type ShotRequest,
} from "./scenes";

/**
 * One music video in progress, as the browser keeps it.
 *
 * The scenes and the stitch are ordinary jobs — submitted, polled, kept in the
 * history and retried like any other run — so this holds only what ties them
 * together: where each scene sits in the song, what it was asked to show, and
 * which job made it. Kept beside the jobs (app-store.ts), so a reload in the
 * middle of a forty-scene render picks up where it was. What it has sent is its
 * own record, not the history's: see project-ledger.ts.
 */
export interface MusicVideoProject extends ProjectLedger {
  id: string;
  createdAt: number;
  /** How many times rendering was stopped, so a render still sending scenes, in any tab, sends no more. */
  stops?: number;
  /** Absent on a music video, which every project was before there was a second kind. */
  kind?: PlannedKind;
  /** The song as ComfyUI's input directory names it. Empty for a multi-scene video. */
  song: string;
  /** The song's length; for a multi-scene video, its scenes' together. */
  songSeconds: number;
  /** The form values the plan was made from. Every scene run starts from them. */
  values: Record<string, ParamValue>;
  /** The planning run, while it is running and after. */
  planPromptId?: string;
  /**
   * The run that writes each scene's shot from the outline, once the plan is
   * in. Absent on a project planned before shots were written separately.
   */
  shotsPromptId?: string;
  /** The planner's few sentences on the whole video, which every shot is written against. */
  concept?: string;
  scenes: ProjectScene[];
  /**
   * How the referenced subjects look, fixed once for the whole video: the
   * planner's, until someone edits it. Empty without pictures, and absent on a
   * project planned before there was one. See `sceneValues`.
   */
  look?: string;
  /**
   * Who each picture of a person is in a multi-scene story, by picture number
   * from 1: {"1": "the mayor"}. The planner's, until someone edits it. See
   * `picturesOf` and `voiceIsFor`, which are what it is for.
   */
  cast?: Cast;
  /**
   * The planner revising the whole plan to an ask, while it runs. The ask
   * waits in `revising` for the shots to be written to it once it is in.
   */
  revisePromptId?: string;
  revising?: string;
  /**
   * What has been asked of the director, oldest first: of the whole video,
   * or of one scene. Shown back, so asking is a conversation rather than a
   * box that forgets.
   */
  asks?: DirectorAsk[];
  /**
   * The outline, look and shots as they were before the last ask changed
   * them, for putting back. One step: an ask is a small thing to redo.
   */
  beforeAsk?: AskSnapshot;
  /** The run that joins the scenes, once every one of them has a clip. */
  stitchPromptId?: string;
  /** Set once someone asks for the upscaled video; the join of it follows. */
  upscaleRequested?: boolean;
  /** The run that joins the upscaled scenes. */
  upscaledStitchPromptId?: string;
  /**
   * The upscales the join last went ahead with on its own, as their prompt ids
   * in scene order. It goes ahead once per set: a join that fails is offered
   * again rather than sent again, since one that took ComfyUI down with it
   * would do so every time the box came back.
   */
  upscaledJoinTried?: string;
  /**
   * The scenes whose upscale was sent again on its own after ComfyUI forgot
   * it. Once each: a scene whose upscale is what brings the box down is left
   * for someone to look at.
   */
  upscaleResumed?: number[];
  /**
   * The shorter side the scenes are upscaled to. Fixed when the first one is
   * sent, so a scene upscaled later — a redo, or one that failed — comes out
   * the same size as the rest and the join has one size to work with.
   */
  upscaleSize?: number;
  /**
   * The frame-rate multiplier the scenes are upscaled with — 1 keeps H3's 24
   * fps, 2 makes 48 with RIFE in-betweens. Fixed with the size, for the same
   * reason: one scene at a different rate would stutter against the rest.
   */
  upscaleFrameRate?: number;
  /**
   * When the scenes were last sent to be upscaled again at another size or
   * rate. An upscale from before it is of the earlier size, so picking a take
   * back up does not bring one of those along.
   */
  upscalesSince?: number;
  /**
   * The upscaled joins made before the newest, newest first, with what each
   * was made at — kept to download after "Upscale again".
   */
  earlierUpscaled?: Array<{ promptId: string; size: number; frameRate: number }>;
}

/**
 * The sizes a music video can be upscaled to, and roughly what each costs:
 * seconds of work per second of song on the 3090 with RTX Video Super
 * Resolution, the upscale and the join of the upscaled scenes together. From
 * 5-second scenes: 1080 px about 15 s to upscale; 4K about 49 s, and a 4K
 * join of two of them took under 30 s more (2026-10-23).
 *
 * The first is the default. A 4K song is a big file — about 5 MB a second, so
 * nearly a gigabyte for three minutes.
 */
export const MUSIC_VIDEO_UPSCALE_SIZES = [
  { px: 1080, secondsPerSecond: 4 },
  { px: 2160, secondsPerSecond: 13 },
] as const;

/**
 * The frame rates a music video can be upscaled to: H3's own 24 fps, or 48
 * with a RIFE frame made between every pair. `timeFactor` is what the
 * in-betweens add to the upscale's time; RIFE's cost grows with the picture,
 * so it is measured per size.
 */
export const MUSIC_VIDEO_FRAME_RATES = [
  { multiplier: 1, label: "24 fps", timeFactor: { 1080: 1, 2160: 1 } },
  { multiplier: 2, label: "48 fps", timeFactor: { 1080: 1.7, 2160: 1.6 } },
] as const;

export interface ProjectScene extends SceneWindow, Partial<OutlineScene> {
  /**
   * A key for a scene put in by hand, which has no place in the plan to be
   * told apart by. See `addScene`.
   */
  id?: string;
  /** What happens in it: written from the outline, until someone edits it. */
  shot: string;
  /** The job that rendered it, if it has been submitted. */
  promptId?: string;
  /** The run rewriting its shot from its outline line, while it runs. */
  rewritePromptId?: string;
  /** How many times it has been put back after a transient gateway failure. */
  retries?: number;
  /** The job that upscaled its clip, if the video has been upscaled. */
  upscalePromptId?: string;
  /**
   * The pictures this scene renders from instead of the video's, once someone
   * gives it its own: someone who appears only here, a place, a prop. Absent
   * means the video's, so a change to those still reaches it.
   */
  references?: SceneReference[];
  /** A multi-scene video's: the voices this scene speaks with instead of the video's. */
  voices?: SceneVoice[];
  /**
   * Which voice's speaker has this scene's first line, where it has two. Absent,
   * it is read off the scene's lines. See `openerOf`.
   */
  opener?: VoiceOpener;
  /**
   * For a scene that carries on from the one before: the run of that scene it
   * was rendered from. A new take of the scene before leaves this one carrying
   * on from a clip that is no longer in the video. See `chainStale`.
   */
  continuedFrom?: string;
  /**
   * Asked to render, and waiting for the scene before it to finish first: it
   * starts from that scene's last frames, so it cannot be sent until they exist.
   */
  waiting?: boolean;
  /**
   * What the scene was sent with, as `sceneInputs` read it then. A queued
   * scene whose inputs now read differently has been changed since, and can
   * be sent again with the change before it starts.
   */
  sentInputs?: string;
}

/**
 * Everything of a scene's own that its render is made from, as one string to
 * compare: its words, its length, whether it carries on, and the pictures and
 * voices it would be given now — the video's where it has none of its own, so
 * a change to those shows on every queued scene they reach.
 */
export function sceneInputs(project: MusicVideoProject, index: number): string {
  const scene = project.scenes[index];
  if (!scene) return "";
  const story = project.kind === "story";
  // One that carries on is drawn from the scene before, not its pictures or voices.
  const continues = carriesOn(project, index);
  const voices = story && !continues ? voicesOf(project, scene) : [];
  return JSON.stringify({
    shot: scene.shot,
    lines: scene.lines ?? "",
    place: scene.place ?? "",
    seconds: renderSeconds(scene),
    continues,
    references: continues
      ? []
      : (scene.references ?? (story ? picturesOf(project, scene).references : videoReferences(project))).map(
          (reference) => [reference.image, reference.keep],
        ),
    voices: voices.map((voice) => [voice.audio, voice.owner, voice.start, voice.seconds, voice.length]),
    opener: story ? openerOf(scene, voices, project.cast) : "",
  });
}

/** One thing asked of the director. */
export interface DirectorAsk {
  ask: string;
  /** The scene it was asked of, from 0; absent for the whole video. */
  scene?: number;
  at: number;
}

/** What an ask can change, kept to put back. */
export interface AskSnapshot {
  concept?: string;
  look?: string;
  cast?: Cast;
  scenes: Array<Pick<ProjectScene, "place" | "happens" | "lines" | "sings" | "part" | "shot">>;
}

/** The outline, look and shots as they stand, for undoing an ask. */
export function askSnapshot(project: MusicVideoProject): AskSnapshot {
  return {
    concept: project.concept,
    look: project.look,
    cast: project.cast,
    scenes: project.scenes.map(({ place, happens, lines, sings, part, shot }) => ({
      place,
      happens,
      lines,
      sings,
      part,
      shot,
    })),
  };
}

/**
 * A project with an ask undone: each scene's outline and shot as they were,
 * where the scene is still there. Its renders are left alone — a scene
 * rendered from the revised shot keeps that take until it is rendered again.
 */
export function restoreSnapshot(project: MusicVideoProject, snapshot: AskSnapshot): MusicVideoProject {
  return {
    ...project,
    concept: snapshot.concept,
    look: snapshot.look,
    cast: snapshot.cast,
    beforeAsk: undefined,
    scenes: project.scenes.map((scene, index) =>
      snapshot.scenes[index] ? { ...scene, ...snapshot.scenes[index] } : scene,
    ),
  };
}

/**
 * The plan as it stands, in the shape the planner writes it, with the ask:
 * what a revision of the whole video is handed. A story's carries its look,
 * which its planner writes; a music video's look is the describer's, from the
 * pictures, and is left as it is.
 */
export function planRevision(project: MusicVideoProject, ask: string): string {
  const story = project.kind === "story";
  const revision: PlanRevision = {
    ask: ask.trim(),
    plan: {
      concept: project.concept ?? "",
      scenes: project.scenes.map((scene, index) =>
        story
          ? {
              scene: index + 1,
              place: scene.place ?? "",
              happens: scene.happens ?? "",
              lines: scene.lines ?? "",
              seconds: Math.round(scene.end - scene.start),
              ...(carriesOn(project, index) ? { continues: true } : {}),
            }
          : {
              scene: index + 1,
              part: scene.part ?? "",
              sings: scene.sings === true,
              place: scene.place ?? "",
              happens: scene.happens ?? "",
            },
      ),
      ...(story ? { look: project.look ?? "", cast: project.cast ?? {} } : {}),
    },
  };
  return JSON.stringify(revision);
}

/**
 * A story's look after a revision: the paragraphs about pictures as they
 * were — the describer wrote those from the pictures, and the planner is told
 * not to touch them — and everything else as the revision has it. A revision
 * that came back with no look keeps the old one whole.
 */
export function revisedLook(current: string | undefined, revised: string): string {
  const paragraphs = (text: string | undefined) =>
    (text ?? "")
      .split(/\n+/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);
  const pictured = (paragraph: string) => /<\s*picture\s+\d+\s*>|^the style of\b/i.test(paragraph);
  const fresh = paragraphs(revised).filter((paragraph) => !pictured(paragraph));
  if (fresh.length === 0) return current ?? "";
  return [...paragraphs(current).filter(pictured), ...fresh].join("\n\n");
}

/**
 * A recording of how someone sounds, as a scene is handed it: up to two, the
 * Reference to Video slots a scene runs with.
 */
export interface SceneVoice {
  audio: string;
  /** Who speaks with it, in the scene's own words: "Mara", "the old man". */
  owner: string;
  /** Where in the recording its few seconds are taken from. */
  start: number;
  /** How many seconds of it the model hears. */
  seconds: number;
  /** The recording's whole length, as the player measured it; 0 if not yet. */
  length: number;
}

export type VoiceOpener = "first" | "second";

/** How many voices a scene takes: Reference to Video's two slots. */
export const SCENE_VOICES = 2;

/** The form's ids for each voice slot, as Reference to Video names them. */
const VOICE_IDS = [
  {
    audio: "reference_voice",
    owner: "reference_voice_owner",
    start: "reference_voice_start",
    seconds: "reference_voice_seconds",
    length: "reference_voice_length",
  },
  {
    audio: "reference_voice_2",
    owner: "reference_voice_2_owner",
    start: "reference_voice_2_start",
    seconds: "reference_voice_2_seconds",
    length: "reference_voice_2_length",
  },
] as const;
const OPENER_ID = "reference_voice_opener";
/** What Reference to Video takes from a voice when nothing says: 5 seconds. */
const VOICE_SECONDS = 5;

/** The voices every scene speaks with unless it has its own. A second only beside a first. */
export function videoVoices(project: MusicVideoProject): SceneVoice[] {
  const voices: SceneVoice[] = [];
  for (const ids of VOICE_IDS) {
    const audio = String(project.values[ids.audio] ?? "").trim();
    if (!audio) break;
    voices.push({
      audio,
      owner: String(project.values[ids.owner] ?? "").trim(),
      start: Number(project.values[ids.start] ?? 0) || 0,
      seconds: Number(project.values[ids.seconds] ?? VOICE_SECONDS) || VOICE_SECONDS,
      length: Number(project.values[ids.length] ?? 0) || 0,
    });
  }
  return voices;
}

/** Who has a line in a scene, by the names its lines use, "(off-screen)" taken off. */
export function sceneSpeakers(lines: string | undefined): string[] {
  return parseScript(lines ?? "")
    .map((line) => line.speaker?.replace(/\(\s*off[\s-]*screen\s*\)/i, "").trim())
    .filter((speaker): speaker is string => Boolean(speaker));
}

/**
 * Whether a voice is the one a speaker's lines are written for: either name
 * inside the other, as whole words — "Mara" for "Mara Jones", "the fisherman"
 * for "the old fisherman" — so "Al" is never "Alice".
 *
 * A voice may be said to be whoever is in a picture — "the man in
 * <Picture 1>", the way Reference to Video asks for it — and the lines are
 * never written under a picture label: the teleport story's planner, told to
 * give him lines "under that name" and to put no picture label in a line,
 * wrote them as "The mayor", and the voice reached no scene at all. So a
 * picture's owner is also whoever the cast says that picture is.
 */
function voiceIsFor(voice: SceneVoice, speaker: string, cast?: Cast): boolean {
  const words = (text: string) =>
    ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/^\s*(the|a|an)\s+/, "").trim()} `;
  const name = words(speaker);
  if (name.trim() === "") return false;
  return ownerNames(voice.owner, cast).some((owner) => {
    const said = words(owner);
    return said.trim() !== "" && (said.includes(name) || name.includes(said));
  });
}

/** The names a voice's owner goes by: as written, and as the cast names a picture it points at. */
function ownerNames(owner: string, cast?: Cast): string[] {
  const picture = owner.match(/picture\s*(\d+)/i)?.[1];
  const named = picture ? cast?.[picture]?.trim() : "";
  // "The man in <Picture 1>" is not a name to match lines by: "man" is in
  // too many of them. Once the cast says who he is, that is his name.
  return named ? [named] : [owner];
}

/**
 * Who each picture of a person is in a multi-scene story, by picture number
 * from 1, as the planner cast it: {"1": "the mayor"}.
 *
 * Without it nothing said who the picture was. The teleport story's idea
 * named "the mayor" and the user gave his photo; the scenes called him the
 * mayor, the look called him "the man in <Picture 1>", and each scene's
 * director guessed — one right, one putting him into a scene he was not in.
 */
export type Cast = Record<string, string>;

/**
 * Whether a scene has someone in it, by the name the cast gives them: in its
 * place, what happens, who speaks, or its shot outside the quoted words —
 * "You're a delusional old man, Mr. Mayor" is said to the mayor, not by him,
 * and the scene it closes has only the official in it. The last word of the
 * name is enough, as in `lookForScene`: "the old mayor" is the mayor.
 */
function sceneNames(scene: ProjectScene, name: string): boolean {
  const flat = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const text = ` ${flat(
    [
      scene.place ?? "",
      scene.happens ?? "",
      sceneSpeakers(scene.lines).join(" "),
      (scene.shot ?? "").replace(/"[^"]*"|“[^”]*”/g, " "),
    ].join(" "),
  )} `;
  const words = flat(name).replace(/^(the|a|an) /, "");
  if (!words) return true;
  const last = words.split(" ").at(-1) ?? "";
  return text.includes(` ${words} `) || (last !== "" && text.includes(` ${last} `));
}

/**
 * The video's pictures a scene of a story is given: all of them, but for a
 * picture of someone the cast names who is not in the scene.
 *
 * Handed to every scene, a picture of the mayor reached the scenes of the
 * official alone, and H3 drew the official with the mayor's build and face,
 * or put the mayor beside him. A picture kept for its clothes or its style,
 * or one the cast gives no one, goes to every scene as before.
 *
 * `numbers` maps each video picture's number to the one it has in the scene,
 * and a dropped one to 0, so the look's and the shot's labels can follow.
 */
export function picturesOf(
  project: MusicVideoProject,
  scene: ProjectScene,
): { references: SceneReference[]; numbers: Map<number, number>; absent: string[] } {
  const shared = videoReferences(project);
  const numbers = new Map<number, number>();
  const absent: string[] = [];
  const references: SceneReference[] = [];
  shared.forEach((reference, index) => {
    const name = project.cast?.[String(index + 1)]?.trim();
    const person = reference.keep === "everything" || reference.keep === "identity";
    if (project.kind === "story" && person && name && !sceneNames(scene, name)) {
      numbers.set(index + 1, 0);
      absent.push(name);
      return;
    }
    references.push(reference);
    numbers.set(index + 1, references.length);
  });
  return { references, numbers, absent };
}

/**
 * Whether a scene brings in someone the cast has a picture of who was not in
 * the scene before. Such a scene cannot carry on from it: a scene that
 * carries on is drawn from the last second of the one before, with no
 * pictures, so the teleport story's mayor, walking onto the pad in a scene
 * carried on from the official's arrival, would have been drawn from nothing.
 */
export function bringsInPictured(
  cast: Cast | undefined,
  before: Pick<ProjectScene, "place" | "happens" | "lines" | "shot"> | undefined,
  scene: Pick<ProjectScene, "place" | "happens" | "lines" | "shot">,
): boolean {
  if (!before) return false;
  return Object.values(cast ?? {}).some(
    (name) => name.trim() && sceneNames(scene as ProjectScene, name) && !sceneNames(before as ProjectScene, name),
  );
}

/**
 * Text with each <Picture n> renumbered to the scene's own pictures. A label
 * for a picture the scene does not have is left past the end, for
 * `withoutMissingPictures` to take out.
 */
function renumberPictures(text: string, numbers: Map<number, number>, missing: number): string {
  return text.replace(/<\s*picture\s+(\d+)\s*>/gi, (all, n: string) => {
    const to = numbers.get(Number(n));
    if (to === undefined) return all;
    return `<Picture ${to === 0 ? missing : to}>`;
  });
}

/**
 * A voice's owner as a scene's director is told it. "The man in <Picture 1>"
 * becomes "the mayor, the one in <Picture 1>" once the cast says who he is,
 * with the picture's number in this scene — or just "the mayor" where his
 * picture is not in it.
 */
function castOwner(owner: string, cast: Cast | undefined, numbers: Map<number, number> | undefined): string {
  const picture = owner.match(/picture\s*(\d+)/i)?.[1];
  const name = picture ? cast?.[picture]?.trim() : "";
  if (!picture || !name) return numbers ? renumberPictures(owner, numbers, 0).replace(/\s*(?:in|from|of)\s+<Picture 0>/gi, "") : owner;
  const here = numbers ? (numbers.get(Number(picture)) ?? Number(picture)) : Number(picture);
  return here ? `${name}, the one in <Picture ${here}>` : name;
}

/**
 * A story's look for one scene's pictures: the paragraphs about pictures it
 * does not have taken out, the rest renumbered to its own, and each pictured
 * person's paragraph opened with who they are in the story — "The mayor is the
 * one in <Picture 1>." — so the scene's director binds the name the shot uses
 * to the picture instead of guessing.
 */
function lookForPictures(look: string, numbers: Map<number, number>, cast: Cast | undefined): string {
  const named = new Set<number>();
  return lookParagraphs(look)
    .filter((paragraph) =>
      [...paragraph.matchAll(/<\s*picture\s+(\d+)\s*>/gi)].every((match) => numbers.get(Number(match[1])) !== 0),
    )
    .map((paragraph) => {
      const picture = Number(paragraph.match(/<\s*picture\s+(\d+)\s*>/i)?.[1] ?? 0);
      const name = cast?.[String(picture)]?.trim();
      const renumbered = renumberPictures(paragraph, numbers, 0);
      if (!picture || !name || named.has(picture)) return renumbered;
      named.add(picture);
      const who = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
      return `${who} is the one in <Picture ${numbers.get(picture) ?? picture}>. ${renumbered}`;
    })
    .join("\n\n")
    .trim();
}

/**
 * A scene's voices: its own where it has them, otherwise those of the video's
 * whose speaker has a line in it.
 *
 * Not every one of the video's. H3 gives a lone voice recording to whoever
 * speaks, so a scene of the landlord talking, handed Mara's voice because
 * Mara speaks elsewhere in the video, comes back with the landlord in Mara's
 * voice — and a scene nobody speaks in reads the recording as speech to carry
 * on. A voice nobody has named stays wherever there are lines, since there is
 * no telling whose they are.
 */
export function voicesOf(project: MusicVideoProject, scene: ProjectScene): SceneVoice[] {
  if (scene.voices) return scene.voices;
  const speakers = sceneSpeakers(scene.lines);
  if (!scene.lines?.trim()) return [];
  // Lines with no names on them: no telling whose, so every voice stays.
  if (speakers.length === 0) return videoVoices(project);
  return videoVoices(project).filter(
    (voice) => !voice.owner || speakers.some((speaker) => voiceIsFor(voice, speaker, project.cast)),
  );
}

/**
 * Which voice's speaker has the scene's first line. Reference to Video gives
 * the opening line to whichever recording is wired last, and wires the
 * opener's last — so getting this wrong swaps the two voices. Set on the scene
 * when someone has said; otherwise the first line's speaker, matched against
 * whose each voice is.
 */
export function openerOf(scene: ProjectScene, voices: SceneVoice[], cast?: Cast): VoiceOpener {
  if (scene.opener) return scene.opener;
  if (voices.length < 2) return "first";
  const name = sceneSpeakers(scene.lines)[0];
  if (!name) return "first";
  return voiceIsFor(voices[1], name, cast) && !voiceIsFor(voices[0], name, cast) ? "second" : "first";
}

/**
 * Whether a scene has anything for Reference to Video to build from. One
 * that does not — a multi-scene video with no pictures and no voices — is a
 * Text to Video run, since Reference to Video refuses a run with nothing.
 */
export function sceneHasReferences(project: MusicVideoProject, scene: ProjectScene): boolean {
  if (project.kind !== "story") return true;
  return (
    (scene.references ?? picturesOf(project, scene).references).length > 0 ||
    voicesOf(project, scene).length > 0
  );
}

/** One of a scene's own pictures, as ComfyUI's input directory names it. */
export interface SceneReference {
  image: string;
  keep: string;
}

/** The pictures every scene renders from unless it has its own. */
export function videoReferences(project: MusicVideoProject): SceneReference[] {
  return referencesIn(project.values, MUSIC_VIDEO_PICTURES);
}

/**
 * Whether the video's look is still true of a scene's pictures.
 *
 * The look is written from the video's pictures and names them by slot —
 * "the man in <Picture 1>" — so it holds for a scene whose own pictures
 * still start with the video's, in the same slots and keeping the same
 * things, whatever is added after them. Swap or drop one and the look would
 * describe a picture the scene does not have, so that scene's director is
 * left to describe its own.
 */
export function keepsVideoLook(project: MusicVideoProject, scene: ProjectScene): boolean {
  if (!scene.references) return true;
  return videoReferences(project).every(
    (reference, index) =>
      scene.references?.[index]?.image === reference.image &&
      scene.references[index].keep === reference.keep,
  );
}

/**
 * The scenes the planner has to fill, with each one's place in the song and
 * how loud it is.
 *
 * Its own param on the plan graph rather than written under the idea: a song
 * of forty scenes is two thousand characters of list, and appended to the idea
 * it counted against the idea's limit, so an idea well under it was refused.
 */
export function sceneList(scenes: SceneWindow[]): string {
  const lines = scenes.map((scene, index) => `${index + 1}. ${sceneLine(scene)}`);
  return `${SCENES_HEADING}

The song is cut into ${scenes.length} scenes:

${lines.join("\n")}`;
}

/**
 * A multi-scene video's scene list: how many there are — or, with the planner
 * choosing, that the number is its own — and the range the user allows each
 * one. The planner chooses each one's length within it.
 */
export function storySceneList(
  count: number,
  lengths: SceneLengths,
  chooseCount = false,
  oneTake = false,
  /** About how long the whole video runs (see storyTargetSeconds), for a planner choosing the count. */
  target: number | null = null,
): string {
  // How big the story is. With no target the planner used to make every idea
  // three to six scenes and half a minute, a whole life story included.
  const scale = !chooseCount
    ? ""
    : target !== null
      ? ` The user chose its length: about ${target} seconds in all, which is ${target <= STORY_SCENE_SECONDS.max ? "one or two scenes" : `about ${storySceneCount(target, lengths)} scenes`} at the lengths below, so plan that many — the last scene's number is about ${storySceneCount(target, lengths)}, and the scenes' seconds add up to about ${target}. Write every one of them in full: do not stop early or summarise the rest. Tell the story at that size. When the idea names fewer places and times than that, a longer telling shows more of it: what happens before, between and after the parts the idea names, each a moment of its own — never the same moments held longer, since time with nothing in it comes out as people frozen in place. When the idea is small for the length, grow it the way a writer turns a sketch into a short film: new complications, new people and new places that follow from it, building to an ending. Never repeat a beat with small variations, loop the same exchange, or hold on an empty place to fill the time. When it names more than fits, keep the moments it cannot do without and leave the rest out.`
      : ` Tell the idea at the size it is. A single joke or one moment is a few seconds; a story that moves through several places, or across days or years, needs a moment for each part of it — the planning, the break-in and the getaway; the childhood, the leaving and the coming back. Never drop or squeeze together a part the idea names to keep the video short, and never add a scene that only repeats another or fills time.`;
  const moments = `Work the number out before you write any scene. In "moments", list each place and time the ${target !== null ? "telling" : "story"} happens in, in order, as a short phrase: "the garage, at dusk", "the museum gallery, that night", "the garage, the next morning". A new place, or a jump in time, is a new moment. The same place a minute later is the same moment, and so is a reveal, a reaction or a turn to someone else there: those are "Cut to:" shots inside its scene, and a scene can hold up to ${MAX_SHOTS_PER_SCENE} of them. Then each moment is one scene, unless what happens in it needs longer than the longest a scene may be: then it is as many scenes as it takes, each carrying on from the one before. Split a moment for no other reason, and never put two moments in one scene. A story that stays in one place and moment is one scene — a single take with its cuts — and that is the best way to tell it, since a single take keeps the room, the light and the people exactly the same.`;
  const scenes = chooseCount && oneTake
    ? `The video has as many scenes as its story needs: one, or more, up to ${MAX_STORY_SCENES} at the very most. The whole video is one take, with no cuts, split into scenes only because one render holds no more than the longest a scene may be: a scene is as much of the take as fits in one.${scale} Number the scenes from 1 with none skipped.`
    : chooseCount
    ? `The video has as many scenes as its story needs: one, or more, up to ${MAX_STORY_SCENES} at the very most.${scale}

${moments} Number the scenes from 1 with none skipped.`
    : count === 1
      ? `The video is one scene long: a single take, with up to ${MAX_SHOTS_PER_SCENE} shots inside it. Return exactly one entry.`
      : `The video is ${count} scenes long. Return exactly ${count} entries.`;
  // The planner choosing may land on one scene, which may be a longer take.
  const singleTake =
    chooseCount && lengths.max < STORY_SCENE_SECONDS.max
      ? ` A video told in one scene is the exception: that one scene may run up to ${STORY_SCENE_SECONDS.max} seconds when its shots fill it.`
      : "";
  const lengthRule =
    lengths.min === lengths.max
      ? `Every scene is ${lengths.min} seconds long: give each one exactly that, and plan only what fits in it.`
      : `Each scene is from ${lengths.min} to ${lengths.max} seconds long — no shorter and no longer. Plan only what fits in that.${singleTake}`;
  // The local planner twice wrote "concept" and then "look", with no scenes
  // at all, under a long prompt (2026-11-16); this is the last thing it reads.
  const order = chooseCount && !oneTake
    ? `Return "concept", then "moments" as a list of strings, then "scenes" with every scene in it, then "look" last.`
    : `Return "concept", then "scenes" with every scene in it, then "look" last.`;
  return `${SCENES_HEADING}

${scenes}

${lengthRule}

${order}`;
}

/**
 * The idea as the planner of a multi-scene video is handed it: with the
 * length the user chose said first, in the idea's own words, when there is
 * one (see storyTargetSeconds).
 *
 * The scene list says it too, and on its own was not heard: on a 2026-12-10
 * run, eight ideas planned for "about 120 seconds, 12 to 24 scenes" came back
 * at 1 to 6 scenes, just as with no length at all. With the same words at the
 * head of the idea they came back at 5 to 12 — the planner weighs the user's
 * ask over the last lines of its instructions.
 */
export function storyIdea(idea: string, target: number | null, lengths: SceneLengths): string {
  if (target === null) return idea;
  const minutes = Math.floor(target / 60);
  const seconds = target % 60;
  const length =
    minutes === 0
      ? `${seconds}-second`
      : seconds === 0
        ? `${minutes}-minute`
        : `${minutes}-minute ${seconds}-second`;
  // One number, at scenes of middling length. Given a range, the planner took
  // its bottom and made each scene eight seconds or so, not the longest:
  // "about 60 seconds, 6 to 12 scenes" came back at six scenes and 37 to 53
  // seconds, every time.
  const scenes = storySceneCount(target, lengths);
  // And for many, the last one's number: asked for "about 80 scenes", five
  // plans in eight stopped at 11 to 20, each a whole, closed reply. Naming the
  // last scene's number is what held the music video's count (ba383a3).
  const told =
    target <= STORY_SCENE_SECONDS.max
      ? "in one or two scenes"
      : scenes > 12
        ? `in about ${scenes} scenes, numbered 1 to about ${scenes}`
        : `in about ${scenes} scenes`;
  return `A ${length} video, ${told}. ${idea}`;
}

/** About how many scenes a video of about `seconds` is, at scenes of middling length, inside storySceneRange. */
export function storySceneCount(seconds: number, lengths: SceneLengths): number {
  const range = storySceneRange(seconds, lengths);
  const count = Math.round(seconds / ((lengths.min + lengths.max) / 2));
  return Math.min(range.max, Math.max(range.min, count));
}

function describeEnergy(energy: number): string {
  if (energy < 0.35) return "quiet";
  if (energy < 0.6) return "medium";
  if (energy < 0.8) return "loud";
  return "very loud";
}

/** One scene's line of the scene list. */
export function sceneLine(scene: SceneWindow): string {
  const seconds = (scene.end - scene.start).toFixed(1);
  const vocal = vocalNote(scene);
  return `${clock(scene.start)}–${clock(scene.end)} (${seconds} s), loudness ${describeEnergy(scene.energy)}${vocal ? `, ${vocal}` : ""}`;
}

export interface Plan {
  look: string;
  concept: string;
  /** Who each picture of a person is, for a story. Empty where the planner said nothing. */
  cast: Cast;
  /** One per scene, in order; blank where the reply had nothing for it. */
  outline: OutlineScene[];
  /**
   * Finished shots, from a reply in the shape the planner used to write — a
   * `shot` per scene. A plan with these needs no shots written.
   */
  shots: string[];
}

/**
 * The outline out of the planner's reply.
 *
 * Forgiving about everything but the count: a fence around the JSON, a
 * sentence before it, a trailing comma — all things a model does — are got
 * past. So is JSON broken partway: the local director once wrote a stray quote
 * after one shot of twenty-seven (`.","},{"shot":`), and one bad scene threw
 * away the other twenty-six. When the whole will not parse, each entry is read
 * out of the reply on its own.
 *
 * Each entry is placed by its own `scene` number where it has one, so a reply
 * that skipped or doubled a scene puts the rest where they belong rather than
 * one along. Before the planner numbered them it got the count wrong on four
 * plans in six, and every scene after the slip was planned for the wrong
 * stretch of the song. A reply with too few is padded and one with too many is
 * cut, since every scene is editable before anything renders and an empty one
 * says plainly what is missing.
 */
export function parsePlan(reply: string, count: number): Plan {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  let entries: Record<string, unknown>[] = [];
  let look = "";
  let concept = "";
  let cast: Cast = {};
  if (start !== -1 && end > start) {
    const body = reply.slice(start, end + 1).replace(/,\s*([}\]])/g, "$1");
    try {
      const parsed = JSON.parse(body) as {
        look?: unknown;
        concept?: unknown;
        cast?: unknown;
        scenes?: Array<Record<string, unknown> | string>;
      };
      cast = readCast(parsed.cast);
      entries = (parsed.scenes ?? []).map((scene) =>
        typeof scene === "string" ? { shot: scene } : (scene ?? {}),
      );
      look = typeof parsed.look === "string" ? parsed.look.trim() : "";
      concept = typeof parsed.concept === "string" ? parsed.concept.trim() : "";
    } catch {
      entries = readEntries(body);
      look = stringField(body, "look");
      concept = stringField(body, "concept");
      const object = body.match(/"cast"\s*:\s*(\{[^{}]*\}|\[[^\[\]]*\])/)?.[1];
      if (object) {
        try {
          cast = readCast(JSON.parse(object));
        } catch {
          cast = readCast(
            Object.fromEntries(
              [...object.matchAll(/"([^"]*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((pair) => [pair[1], unescapeJson(pair[2])]),
            ),
          );
        }
      }
    }
  }
  if (entries.length === 0) {
    // Not JSON at all: one scene per numbered line, if it numbered them.
    entries = reply
      .split("\n")
      .map((line) => line.match(/^\s*\d+[.)]\s*(.+)$/)?.[1] ?? "")
      .filter(Boolean)
      .map((shot) => ({ shot }));
  }

  const placed: Array<Record<string, unknown> | undefined> = new Array(count);
  const numbered = entries.every((entry) => Number.isInteger(entry.scene));
  entries.forEach((entry, index) => {
    const at = numbered ? Number(entry.scene) - 1 : index;
    if (at >= 0 && at < count && !placed[at]) placed[at] = entry;
  });

  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  return {
    look,
    concept,
    cast,
    outline: Array.from(placed, (entry) => ({
      part: text(entry?.part),
      sings: entry?.sings === true,
      place: standalonePlace(text(entry?.place)),
      happens: text(entry?.happens),
      ...(Number(entry?.seconds) > 0 ? { seconds: Number(entry?.seconds) } : {}),
      lines: text(entry?.lines),
      continues: entry?.continues === true,
    })),
    shots: Array.from(placed, (entry) => text(entry?.shot)),
  };
}

/**
 * The planner's "cast", in whichever shape it came: {"1": "the mayor"} as
 * asked, keyed "<Picture 1>" or "Picture 1", or a list of {picture, name}.
 * A name that is only a picture label, or says nobody, is no name.
 */
export function readCast(raw: unknown): Cast {
  const cast: Cast = {};
  const put = (key: unknown, value: unknown) => {
    const picture = String(key ?? "").match(/\d+/)?.[0];
    const name = typeof value === "string" ? value.replace(/<[^>]*>/g, "").trim().replace(/[.,;:]+$/, "") : "";
    if (!picture || Number(picture) < 1 || !name || /^(none|nobody|no one|n\/a|null|-)$/i.test(name)) return;
    cast[String(Number(picture))] = name;
  };
  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => {
      if (typeof entry === "string") put(index + 1, entry);
      else if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        put(record.picture ?? index + 1, record.name ?? record.who ?? record.is);
      }
    });
  } else if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) put(key, value);
  }
  return cast;
}

/**
 * A place sentence with its pointers to other scenes taken out.
 *
 * Each scene sees only its own place, word for word, and the planner is told
 * so — and still wrote "the same concrete floor and yellow grid markings" for
 * a garage it returned to, which the writer turned into "as before". The
 * things are named; the "same" only points at a scene this one cannot see.
 */
export function standalonePlace(place: string): string {
  return place
    .replace(/,?\s*(?:just\s+)?(?:as|like)\s+(?:before|earlier|in (?:the )?(?:scene|shot) \d+|in the (?:first|last|previous|earlier) (?:scene|shot))\b/gi, "")
    .replace(/\b(the|its|their|his|her)\s+same\s+/gi, "$1 ")
    .replace(/\bthe same\s+/gi, "the ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Each scene entry of a reply whose JSON is broken, read field by field.
 * An entry runs from one `"scene":` (or `"shot":`, in the older shape) to the
 * next.
 */
function readEntries(body: string): Record<string, unknown>[] {
  const marker = /"scene"\s*:\s*\d+/.test(body) ? /"scene"\s*:\s*\d+/g : /"shot"\s*:/g;
  const starts = [...body.matchAll(marker)].map((match) => match.index ?? 0);
  return starts.map((at, index) => {
    const chunk = body.slice(at, starts[index + 1] ?? body.length);
    const scene = chunk.match(/"scene"\s*:\s*(\d+)/);
    const seconds = chunk.match(/"seconds"\s*:\s*(\d+(?:\.\d+)?)/);
    return {
      ...(scene ? { scene: Number(scene[1]) } : {}),
      ...(seconds ? { seconds: Number(seconds[1]) } : {}),
      lines: stringField(chunk, "lines"),
      part: stringField(chunk, "part"),
      sings: /"sings"\s*:\s*true/.test(chunk),
      continues: /"continues"\s*:\s*true/.test(chunk),
      place: stringField(chunk, "place"),
      happens: stringField(chunk, "happens"),
      shot: stringField(chunk, "shot"),
    };
  });
}

function stringField(body: string, name: string): string {
  const found = body.match(new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  return found ? unescapeJson(found[1]).trim() : "";
}

/** Whether the outline has anything to write a shot from. */
export const outlined = (scene: Partial<OutlineScene>) => Boolean(scene.place || scene.happens);

/** What a scene says when no shot was written for it: its outline line. */
export function outlineShot(scene: Partial<OutlineScene>): string {
  return [scene.place, scene.happens]
    .map((part) => part?.trim().replace(/[.\s]+$/, ""))
    .filter(Boolean)
    .map((part) => `${part!.charAt(0).toUpperCase()}${part!.slice(1)}.`)
    .join(" ");
}

/** The outline as the plan graph takes it back, to write the shots from. */
export function shotRequest(
  project: MusicVideoProject,
  rewrite?: { scenes: number[]; take: number; ask?: string },
): string {
  const ask = rewrite?.ask?.trim();
  const request: ShotRequest = {
    ...(rewrite ? { only: rewrite.scenes, take: rewrite.take } : {}),
    ...(rewrite && ask
      ? {
          ask,
          current: Object.fromEntries(
            rewrite.scenes
              .map((index) => [index, project.scenes[index]?.shot?.trim() ?? ""] as const)
              .filter(([, shot]) => shot),
          ),
        }
      : {}),
    concept: project.concept ?? "",
    ...(project.kind === "story" && project.look?.trim() ? { look: project.look.trim() } : {}),
    ...(project.kind === "story" && project.cast && Object.keys(project.cast).length > 0 ? { cast: project.cast } : {}),
    scenes: project.scenes.map((scene, index) => ({
      part: scene.part ?? "",
      sings: scene.sings === true,
      place: scene.place ?? "",
      happens: scene.happens ?? "",
      ...(project.kind === "story"
        ? {
            lines: scene.lines ?? "",
            timing: `${(scene.end - scene.start).toFixed(1)} s`,
            ...(carriesOn(project, index) ? { continues: true } : {}),
          }
        : { timing: sceneLine(scene) }),
    })),
  };
  return JSON.stringify(request);
}

/** Each scene's shot, out of the writing run's briefs; blank where it wrote none. */
export function readShots(briefs: Record<string, string>, count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const shot = (briefs[shotBrief(index)] ?? "").trim();
    // A shot the model put in quotes, and only that: a story's shot can end
    // on a line of dialogue, whose closing quote is its own.
    return /^"[^"]*"$/.test(shot) ? shot.slice(1, -1) : shot;
  });
}

/** The scene workflows' prompt limit (promptParam in minimax-common.ts). */
const SCENE_PROMPT_LIMIT = 8000;

/**
 * One scene's Reference to Video submission.
 *
 * Starts from the form's own values — every one of them scoped to the scenes
 * shares its id with the scene workflow's control, so it lands on the right
 * one — and sets what is the scene's own: its stretch of the song, locked in;
 * its length; its shot; its seed; its pictures, where it has its own.
 *
 * The prompt carries the whole video's idea as well as the scene, marked as
 * background, so each scene's director knows what it is a part of without
 * writing the whole video into one shot.
 *
 * And the look, word for word, ahead of that. Each scene's director describes
 * the people in the pictures for itself, and given the pictures and an idea
 * that described them differently, it settled the conflict a different way in
 * nearly every scene: of one video's 41, 23 dressed the singer as the idea
 * said, 6 as the picture showed, and 11 in both hats at once. One description
 * for all of them is what holds the costume across the cuts.
 */
export function sceneValues(
  project: MusicVideoProject,
  scene: ProjectScene,
  index: number,
  scoped: string[],
  /**
   * Whether the workflow this goes to has a Lines box. Without one the shot
   * keeps its lines as quoted words: a placeholder nothing fills in reaches
   * H3 as "{{LINE_2}}", and comes back as gibberish.
   */
  linesBox = true,
): Record<string, ParamValue> {
  const values: Record<string, ParamValue> = {};
  for (const id of scoped) {
    if (id in project.values) values[id] = project.values[id];
  }

  const seed = Number(project.values.seed ?? -1);
  const idea = String(project.values.prompt ?? "").trim();
  const whole = keepsVideoLook(project, scene) ? (project.look?.trim() ?? "") : "";
  // A story's scene without pictures of its own is given only the video's
  // pictures of the people in it, renumbered. See picturesOf.
  const cast =
    project.kind === "story" && !scene.references ? picturesOf(project, scene) : undefined;
  const look =
    project.kind === "story"
      ? lookForPictures(
          lookForScene(whole, [scene.place, scene.happens, scene.lines, scene.shot].join(" ")),
          cast?.numbers ?? new Map(),
          cast ? project.cast : undefined,
        )
      : whole;
  const lookNote = look
    ? `\n\n(How ${project.kind === "story" ? "the people and things in this scene look, the same in every scene of the video" : "they look, in this scene and every other one in the video"}: ${look} — use these words as the observed detail in each subject's definition, and describe them no other way. They outrank anything below about anyone's appearance or how the video is rendered.)`
    : "";
  const own = scene.references
    ? referenceValues(scene.references, MUSIC_VIDEO_PICTURES)
    : cast
      ? referenceValues(cast.references, MUSIC_VIDEO_PICTURES)
      : {};
  const pictures = leadingReferences({ ...values, ...own }, MUSIC_VIDEO_PICTURES);
  // A story's lines go through the Lines box, and the shot points at them
  // rather than quoting them. See withLineTokens.
  const script = project.kind === "story" && linesBox ? sceneScript(scene.lines) : "";
  const renumbered = cast ? renumberPictures(scene.shot ?? "", cast.numbers, MUSIC_VIDEO_PICTURES + 1) : (scene.shot ?? "");
  const shot = `${withLineTokens(withoutMissingPictures(renumbered, pictures), script)}${lookNote}`;
  const background = (noun: string, note = "") => {
    if (!idea) return `${shot}${note ? `\n\n(${note.trim()})` : ""}`;
    const framed = (about: string) =>
      `${shot}\n\n(This is scene ${index + 1} of ${project.scenes.length} in a ${noun}. The video as a whole: ${about} — background only; this scene shows only what is described above${look ? ", and its people look only as described above" : ""}.${note})`;
    // The idea is background, so it is what gives way when a long look and a
    // long idea together would pass the scene's prompt limit.
    const over = framed(idea).length - SCENE_PROMPT_LIMIT;
    return over > 0 ? framed(`${idea.slice(0, Math.max(0, idea.length - over - 1)).trimEnd()}…`) : framed(idea);
  };
  // A fixed offset per scene from one base, so a whole video can be made
  // again exactly; a random base stays random per scene.
  const sceneSeed = seed >= 0 ? seed + index : -1;

  if (project.kind === "story") {
    // Each voice's owner as the scene's director is told it: by the cast's
    // name where it points at a picture, with that picture's number here.
    const voices = voicesOf(project, scene).map((voice) => ({
      ...voice,
      owner: castOwner(voice.owner, project.cast, cast?.numbers),
    }));
    // The outline's place, word for word, after the shot: each scene's
    // writer and director re-lit it for themselves, and one interview area
    // came back under four different lights in four scenes.
    const place = scene.place?.trim()
      ? ` Where it happens, exactly as every scene set there shows it: ${scene.place.trim().replace(/\.?$/, ".")}`
      : "";
    return {
      ...values,
      ...own,
      ...voiceValues(voices, openerOf(scene, voices, project.cast)),
      [SCRIPT_PARAM]: script,
      // Its own length, made whole: the join keeps every frame of it.
      duration: renderSeconds(scene),
      // Without lines the scene's director is free to write some, and a
      // silent video would come back talking.
      prompt: background("video", `${place}${scene.lines?.trim() ? "" : " Nobody speaks in this scene, but it has the sound of its place and action, not silence."}`),
      seed: sceneSeed,
    };
  }

  return {
    ...values,
    ...own,
    reference_audio: project.song,
    reference_track_seconds: project.songSeconds,
    reference_track_lock: true,
    reference_trim: "match",
    reference_trim_start: scene.start,
    duration: renderSeconds(scene),
    prompt: background("music video"),
    seed: sceneSeed,
  };
}

/**
 * A story's look, cut to the paragraphs one scene has a use for: the footage,
 * whatever a picture's describer wrote, and each named person or thing the
 * scene's own words mention.
 *
 * Handed every paragraph, the scene's director put everyone in: a pit-lane
 * scene of the driver alone came back with the engineer from the garage
 * standing beside the cockpit, because he was in the list of how people look
 * "in this scene and every other one". A name is found by its last word as
 * well as whole — "the engineer" for "The race engineer", "the car" for "The
 * McLaren car" — so a scene that shortens it still gets its description.
 */
export function lookForScene(look: string, sceneText: string): string {
  const text = ` ${sceneText.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  const has = (words: string) => words !== "" && text.includes(` ${words} `);
  return lookParagraphs(look)
    .filter((paragraph) => {
      const label = paragraph.match(/^\s*([^:<\n]{1,60}):/)?.[1];
      if (!label) return true;
      const words = label
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()
        .replace(/^(the|a|an) /, "");
      if (words === "footage" || words.startsWith("style")) return true;
      return has(words) || has(words.split(" ").at(-1) ?? "");
    })
    .join("\n\n")
    .trim();
}

/**
 * A shot with every mention of a picture the scene does not have taken out.
 *
 * The writers are told to write no picture labels at all, and the local one
 * writes them anyway — harmlessly for a picture that is there, but given two
 * pictures and a third person in the story it called him "the man from
 * Picture 3". H3 has no third picture to bind that to, and drew the man from
 * the first one twice, with the second sat where the third should have been.
 * "the man from Picture 3" becomes "the man"; a bare label, "someone".
 */
export function withoutMissingPictures(shot: string, pictures: number): string {
  const missing = (n: string) => Number(n) > pictures;
  return shot
    .replace(/\s+(?:from|in|of|shown in)\s+(?:the\s+)?<?\s*picture\s+(\d+)(?:\s*>)?/gi, (all, n: string) =>
      missing(n) ? "" : all,
    )
    .replace(/(^|[.!?]\s+)?(?:<\s*)?\bpicture\s+(\d+)(?:\s*>)?/gi, (all, start: string | undefined, n: string) =>
      missing(n) ? `${start ?? ""}${start !== undefined ? "Someone" : "someone"}` : all,
    );
}

/** The Lines box's own limit. Over it the scene's lines stay in the shot alone. */
const SCRIPT_LIMIT = 1200;

/**
 * A scene's lines as Reference to Video's Lines box, so the words H3 speaks
 * are the outline's, exactly.
 *
 * Without it they reach the model only as quotes inside the shot, after the
 * writer and then the scene's own director have each rewritten the shot
 * around them — and the local director, given a long line, cut it in half
 * across two speech tags and dropped words, which came back as gibberish at
 * the join (see script-lines.ts). Through the box the director writes a
 * placeholder and the graph puts the words in.
 *
 * One row a sentence, under the turn's speaker. A row is one placeholder and
 * so one speech tag, and two sentences in one tag is where H3 runs them
 * together: "This risotto is completely bland! It's like eating wallpaper
 * paste!", one turn from the planner, came back slurred (2026-12-09). Without
 * the box the director could split it; with it, only the rows can.
 *
 * Empty — the box unused — when the lines would not fit it whole: a line the
 * box cannot hold would be a line the director is told nobody says.
 */
export function sceneScript(lines: string | undefined): string {
  const text = (lines ?? "").trim();
  if (!text) return "";
  const rows = parseScript(text).flatMap((line) =>
    sentences(line.words).map((words) => (line.speaker ? `${line.speaker}: ${words}` : words)),
  );
  // Too many sentences to split: the turns whole, as the planner wrote them.
  const script = (rows.length <= MAX_SCRIPT_LINES ? rows : parseScript(text).map((line) =>
    line.speaker ? `${line.speaker}: ${line.words}` : line.words,
  )).join("\n");
  if (script.length > SCRIPT_LIMIT) return "";
  return parseScript(script).length <= MAX_SCRIPT_LINES ? script : "";
}

/**
 * A shot with each line the Lines box carries swapped for its placeholder.
 *
 * The writer quotes every line in the shot, word for word, and given the
 * words there a director copies them rather than writing the placeholder:
 * the local 27B did on 2026-11-23, and the gateway's Grok did on 2026-12-09,
 * writing a two-sentence turn into one speech tag after the box had split it
 * in two — the slur the split was for. With only placeholders in the shot,
 * the words are nowhere but the script's own list. A line the writer
 * reworded is not found and stays as written.
 */
export function withLineTokens(shot: string, script: string): string {
  if (!script) return shot;
  const flexible = (words: string) =>
    words
      .replace(/[.!?…,;:]+$/u, "")
      .split(/\s+/)
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/['’]/g, "['’]"))
      .join("\\s+");
  let out = shot;
  parseScript(script).forEach((line, index) => {
    // Only where a quote opens, or the line before it ended: a short line
    // like "No." is a word somewhere else in the shot too.
    const pattern = new RegExp(`(?<=["“‘]\\s*|\\}\\}\\s+)${flexible(line.words)}[.!?…,;:]*`, "iu");
    out = out.replace(pattern, scriptToken(index + 1));
  });
  // Two sentences that sat in one quote are two lines: said one after the
  // other, never run together in one tag.
  return out.replace(/(\{\{LINE_\d+\}\})\s+(?=\{\{LINE_)/g, '$1", then "');
}

/**
 * A turn cut at its sentence ends: after . ! ? or … (and any closing quote)
 * where a capital, digit or quote starts the next. "Mr. Smith" stays whole,
 * since the director-side rule is that a short fragment is worse than a join.
 */
function sentences(words: string): string[] {
  const parts = words
    .split(/(?<=[.!?…]["”’']?)\s+(?=["“‘']?[\p{Lu}\p{N}])/u)
    .map((part) => part.trim())
    .filter(Boolean);
  // A piece too short to be a sentence of its own ("Mr.", "Dr.") goes back on.
  const merged: string[] = [];
  for (const part of parts) {
    const last = merged.at(-1);
    if (last && /\b(?:mr|mrs|ms|dr|st|jr|sr|prof|mt)\.$/i.test(last)) merged[merged.length - 1] = `${last} ${part}`;
    else merged.push(part);
  }
  return merged;
}

/** A scene's voices as Reference to Video's controls, emptying a slot it leaves free. */
function voiceValues(voices: SceneVoice[], opener: VoiceOpener): Record<string, ParamValue> {
  const values: Record<string, ParamValue> = {};
  VOICE_IDS.forEach((ids, slot) => {
    const voice = voices[slot];
    values[ids.audio] = voice?.audio ?? "";
    values[ids.owner] = voice?.owner ?? "";
    values[ids.start] = voice?.start ?? 0;
    values[ids.seconds] = voice?.seconds ?? VOICE_SECONDS;
    values[ids.length] = voice?.length ?? 0;
  });
  values[OPENER_ID] = opener;
  return values;
}

/**
 * The look every scene is handed: what the describer saw in the pictures,
 * then what the planner chose for anything they release.
 *
 * The planner's half is used only when a picture does release something — is
 * set to keep the person and not their clothes, or the clothes and not the
 * person. Told to leave it empty otherwise, the local model wrote the user's
 * idea's outfit into it anyway, which handed the scenes the very conflict the
 * describer exists to keep out.
 */
export function composeLook(
  cast: string | undefined,
  planned: string,
  values: Record<string, ParamValue>,
  pictures: number,
  story = false,
  who: Cast = {},
): string {
  const filled = leadingReferences(values, pictures);
  let releases = false;
  for (let index = 1; index <= filled; index += 1) {
    const keep = referenceKeep(values, index);
    if (keep === "identity" || keep === "costume") releases = true;
  }
  // Told to write nothing for a picture with nobody in it, the local
  // describer has still written "There is no man in this picture." — which
  // would then be handed to every scene as how someone looks.
  // A style picture's paragraph is about no one, and is kept whatever it says.
  const described = (cast ?? "")
    .split(/\n\s*\n/)
    .filter((paragraph) => /^\s*the style of\b/i.test(paragraph) || !/\b(is|are) no (one|body|person|people|man|woman|character)\b|\bnobody\b/i.test(paragraph))
    .join("\n\n")
    .trim();
  if (!story) return [described, releases ? planned.trim() : ""].filter(Boolean).join("\n\n");
  return [described, withoutPictured(storyLook(planned, values, filled), described, values, who)]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * A multi-scene planner's look, kept whole but for what a picture settles.
 *
 * A story's people are mostly in no picture, and its planner describes each
 * of them once, with the footage, for every scene to be handed: with nothing
 * holding them, the 1985 snooker segment's drunk player was five different
 * men in seven scenes, and its presenter four. A paragraph about someone in a
 * picture is kept only where that picture releases their clothes, for the
 * reason above.
 */
function storyLook(planned: string, values: Record<string, ParamValue>, filled: number): string {
  return lookParagraphs(planned)
    .filter((paragraph) => {
      const named = [...paragraph.matchAll(/<\s*picture\s+(\d+)\s*>/gi)].map((match) => Number(match[1]));
      return named.every((index) => {
        if (index > filled) return false;
        const keep = referenceKeep(values, index);
        return keep === "identity" || keep === "costume";
      });
    })
    .join("\n\n")
    .trim();
}

/**
 * A story planner's look without its own description of someone a picture
 * already shows whole.
 *
 * The planner never sees the pictures, and the outline calls the pictured
 * person by a plain name: a driver given in <Picture 1> was "The McLaren
 * driver" in every scene, and the planner described him too — dark visor
 * where the picture's was clear. Both went to every scene, and its director
 * gave him one visor in one scene and both in the next. The describer's
 * "The driver in <Picture 1>" says who the picture holds; a planner paragraph
 * whose name ends in the same word is the same person, and the picture wins.
 */
function withoutPictured(
  planned: string,
  described: string,
  values: Record<string, ParamValue>,
  cast: Cast,
): string {
  const pictured = new Set<string>();
  // And by the name the cast gives the picture: the planner described "the
  // mayor" as grey-haired and 65, and his picture is of a bearded man with
  // brown hair. See Cast.
  for (const [picture, name] of Object.entries(cast)) {
    const keep = referenceKeep(values, Number(picture));
    if (keep !== "everything" || Number(picture) > leadingReferences(values, MUSIC_VIDEO_PICTURES)) continue;
    const head = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").at(-1);
    if (head) pictured.add(head);
  }
  for (const match of described.matchAll(/(?:^|\n)\s*the\s+([^\n:<]{1,40}?)\s+(?:in|from|of)\s+<\s*picture\s+(\d+)\s*>/gi)) {
    const keep = referenceKeep(values, Number(match[2]));
    if (keep === "identity" || keep === "costume" || keep === "style") continue;
    const head = match[1].toLowerCase().split(/\s+/).at(-1);
    if (head) pictured.add(head);
  }
  if (pictured.size === 0) return planned;
  return lookParagraphs(planned)
    .filter((paragraph) => {
      const label = paragraph.match(/^\s*([^:<\n]{1,60}):/)?.[1];
      const head = label?.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").at(-1);
      return !head || !pictured.has(head);
    })
    .join("\n\n");
}

/**
 * A story look's paragraphs, one per person or thing and one for the footage.
 *
 * A paragraph a line: the local planner separates them with one newline as
 * often as with the blank line it is asked for — and has run them all into
 * one, "...white helmet. The McLaren F1 car: a 2016 ... The footage: ...",
 * which reads as a single paragraph about the first person. So a sentence
 * that opens on a name and a colon starts a new one too.
 */
export function lookParagraphs(look: string): string[] {
  return look
    .split(/\n+|(?<=[.!?])\s+(?=(?:The |A |An )?[\p{Lu}][^.:!?<\n]{0,50}:\s)/u)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
}

/** A JSON string's contents, as written between its quotes. */
function unescapeJson(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

/** Whether a scene is still to be (re)submitted. */
export const needsRender = (scene: ProjectScene): boolean => !scene.promptId;

/**
 * Whether a scene is rendered carrying on from the one before it rather than
 * drawn afresh: a multi-scene video's, marked to, and never the first.
 */
export function carriesOn(project: Pick<MusicVideoProject, "kind" | "scenes">, index: number): boolean {
  return project.kind === "story" && index > 0 && project.scenes[index]?.continues === true;
}

/**
 * Whether a scene that carries on was rendered from a take of the scene
 * before that the video no longer uses — a redo, or another take picked — so
 * its first second no longer matches the end of the scene ahead of it.
 */
export function chainStale(project: Pick<MusicVideoProject, "kind" | "scenes">, index: number): boolean {
  const scene = project.scenes[index];
  if (!carriesOn(project, index) || !scene?.promptId) return false;
  return scene.continuedFrom !== project.scenes[index - 1]?.promptId;
}

/** The Extend control a chained scene's run turns on. See minimax-h3-extend.ts. */
export const SEGMENT_ONLY_PARAM = "segment_only";

/** Extend's "Story so far" limit. */
const STORY_LIMIT = 4000;

/**
 * A scene that carries on, as an Extend run of the scene before it: the same
 * prompt, length and seed its own render would have had, handed the earlier
 * clip and its latent tail to start from, and only the new part saved.
 *
 * The story so far is the shots of the scenes this one continues, back to the
 * start of the take, most recent kept when they run long: Extend's director
 * reads them as what the clip already showed, so it keeps who and where
 * without playing any of it again.
 */
export function chainValues(
  project: MusicVideoProject,
  scene: ProjectScene,
  index: number,
  scoped: string[],
  source: { ref: string; tail: string | null },
  linesBox = true,
): Record<string, ParamValue> {
  const own = sceneValues(project, scene, index, scoped, linesBox);
  const earlier: string[] = [];
  for (let at = index - 1; at >= 0; at -= 1) {
    const shot = project.scenes[at]?.shot?.trim();
    if (shot) earlier.unshift(shot);
    if (!carriesOn(project, at)) break;
  }
  let story = earlier.join("\n\n");
  while (story.length > STORY_LIMIT && earlier.length > 1) {
    earlier.shift();
    story = earlier.join("\n\n");
  }
  return {
    ...own,
    source_video: source.ref,
    // Extend takes the tail only when it is named after the clip; one
    // ComfyUI no longer had (a restart forgets it) starts from the last frame.
    source_tail: source.tail ?? "",
    source_story: story.slice(-STORY_LIMIT),
    [SEGMENT_ONLY_PARAM]: true,
  };
}
