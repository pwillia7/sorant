import type { ComfyGraph } from "@/lib/comfy";
import { ParamError } from "@/lib/params";
import type { ParamDef, ParamValue, WorkflowDef } from "./types";
import { finalizeVoice, H3_ENGINE, parseVoicePlan, VOICE_ENGINE_PARAM, VOICE_PLAN_PARAM, VOICE_REFERENCE_PARAM, voiceNodes, voiceParams } from "./voice";
import {
  finalizeRevoice,
  H3_STRENGTH_DEFAULT,
  H3_STRENGTH_PARAM,
  removeRevoice,
  REVOICE_NODE_IDS,
  REVOICE_PREVIEW,
  revoiceNodes,
} from "./voice-h3";
import { PART_PREVIEW_PREFIX, PART_RAW_PREFIX, parseWindowValue } from "./voice-windows";

/**
 * Voice swap: a clip or a sound file with the speech given another voice.
 * See voice.ts for the nodes and the engines.
 *
 * A video comes back as a video — the picture untouched, the sound replaced —
 * and a sound file as a sound file. One voice at a time: the planner chooses
 * which stretches change, everything else keeps its own voice, and a second
 * speaker is a second run on the result.
 *
 * `audio_only` makes a video's run return the sound alone. The Character
 * swap's long clips use it: their join already cuts the clip's sound by time
 * under every segment, so it is handed the converted sound instead.
 */

export const VOICE_SWAP_ID = "voice-swap";
export const VOICE_SPEAKERS_ID = "voice-speakers";
const VIDEO_PARAM = "source_video";
const AUDIO_PARAM = "source_audio";
export const AUDIO_ONLY_PARAM = "audio_only";
/** The clip's running time, measured by the browser: how many windows H3 cuts it into. */
export const CLIP_SECONDS_PARAM = "clip_seconds";
/**
 * The window a chained H3 run re-voices, as voice-windows.ts writes it
 * ("part/parts:start:frames"); empty for a run of the whole clip. Written by
 * the page (use-clip-chain.ts), never shown.
 */
export const VOICE_WINDOW_PARAM = "voice_window";

/**
 * The source half of the graph, both ways in; finalize keeps one. A clip's
 * sound is read by Load Audio straight from the file: Get Video Components
 * would decode every frame first, 25 MB each at 1080p, and a four-minute clip
 * ran out of memory before a word was heard.
 */
const sourceNodes: ComfyGraph = {
  video_sound: {
    class_type: "LoadAudio",
    inputs: { audio: "" },
    _meta: { title: "Load Audio (the clip's sound)" },
  },
  audio: {
    class_type: "LoadAudio",
    inputs: { audio: "" },
    _meta: { title: "Load Audio (the sound file)" },
  },
};

const graph: ComfyGraph = {
  video: {
    class_type: "LoadVideo",
    inputs: { file: "" },
    _meta: { title: "Load Video (the clip)" },
  },
  ...sourceNodes,
  ...voiceNodes(["video_sound", 0]),
  // The H3 choice: the sound regenerated with the picture frozen. See voice-h3.ts.
  ...revoiceNodes(["video_sound", 0], ["voice_sep", 0], ["voice_ref_clean", 0]),
  // The picture's packets copied as they are, with the new sound: no frame is
  // decoded, so a clip of any length fits.
  soundtrack: {
    class_type: "SorantVoiceSoundtrack",
    inputs: { video: ["video", 0], audio: ["voice_remix", 0] },
    _meta: { title: "Replace Sound (the picture, with the new sound)" },
  },
  save_video: {
    class_type: "SaveVideo",
    inputs: { video: ["soundtrack", 0], filename_prefix: "video/voice_swap", format: "auto", codec: "auto" },
    _meta: { title: "Save Video" },
  },
  save_audio: {
    class_type: "SaveAudio",
    inputs: { audio: ["voice_remix", 0], filename_prefix: "audio/voice_swap" },
    _meta: { title: "Save Audio" },
  },
};

/** The clip and the sound file. `withPicture` when the graph loads the clip's picture too. */
const sourceParams = (withPicture: boolean): ParamDef[] => [
  {
    id: VIDEO_PARAM,
    label: "Clip",
    type: "video",
    default: "",
    help: "The video whose voices change. The picture is kept as it is.",
    group: "Source",
    maxSeconds: 600,
    // Only the sound is worked on; the picture is copied as it is.
    maxShortEdge: 2160,
    maxLongEdge: 3840,
    measures: CLIP_SECONDS_PARAM,
    targets: [
      ...(withPicture ? [{ node: "video", input: "file" }] : []),
      { node: "video_sound", input: "audio" },
    ],
  },
  {
    id: AUDIO_PARAM,
    label: "Or a sound file",
    type: "audio",
    default: "",
    compact: true,
    noun: "sound file",
    limitNote: "Speech, a podcast, a voice note. Used only when there is no clip.",
    group: "Source",
    hiddenBy: VIDEO_PARAM,
    targets: [{ node: "audio", input: "audio" }],
  },
  {
    id: CLIP_SECONDS_PARAM,
    label: "Clip length",
    type: "measured",
    default: 0,
    group: "Source",
    readBy: "finalize",
    targets: [],
  },
];

/** Which source the run reads, and the file the planner's plan has to match. */
function sourceOf(values: Record<string, ParamValue>): { kind: "video" | "audio"; file: string } {
  const video = String(values[VIDEO_PARAM] ?? "");
  if (video) return { kind: "video", file: video };
  const audio = String(values[AUDIO_PARAM] ?? "");
  if (audio) return { kind: "audio", file: audio };
  throw new ParamError("Add a clip or a sound file to change the voice in.", VIDEO_PARAM);
}

/** Keep the source nodes of one kind; return where its sound comes from. */
function keepSource(graph: ComfyGraph, kind: "video" | "audio"): [string, number] {
  if (kind === "video") {
    delete graph.audio;
    return ["video_sound", 0];
  }
  delete graph.video;
  delete graph.video_sound;
  return ["audio", 0];
}

export const voiceSwap: WorkflowDef = {
  id: VOICE_SWAP_ID,
  name: "Voice swap",
  description: "Gives the speech in a clip or sound file someone else's voice, keeping the words and their timing.",
  /** Separation, the model load and conversion of about 15 s on a 3090. */
  estimatedSeconds: 90,
  /** H3: transcription, the model loads and about 75 s a 13 s window. */
  estimateBy: { param: VOICE_ENGINE_PARAM, seconds: { [H3_ENGINE]: 200 } },
  hasAudio: true,
  graph,
  params: [
    ...sourceParams(true),
    ...voiceParams({ group: "New voice", on: [VIDEO_PARAM, AUDIO_PARAM], h3: true }),
    {
      id: H3_STRENGTH_PARAM,
      label: "Strength",
      type: "slider",
      default: H3_STRENGTH_DEFAULT,
      min: 0.2,
      max: 1,
      step: 0.05,
      help: "How much of the sound H3 redraws. 0.5 kept the original's words and timing and gave the new voice; lower keeps more of the old voice (a face of the other sex can hold its own voice up to about 0.5), higher follows the timing less, and 1.0 is a dub that may change the words.",
      group: "New voice",
      revealedBy: { param: VOICE_ENGINE_PARAM, is: H3_ENGINE },
      targets: [{ node: "h3_schedule", input: "denoise" }],
    },
    {
      id: VOICE_WINDOW_PARAM,
      label: "Window",
      type: "written",
      default: "",
      maxLength: 40,
      targets: [],
      readBy: "finalize",
    },
    {
      id: AUDIO_ONLY_PARAM,
      label: "Sound only",
      type: "written",
      default: "",
      maxLength: 1,
      targets: [],
      readBy: "finalize",
    },
  ],
  /**
   * With H3, a clip past one window goes as a chain of runs, one window each,
   * joined by the Voice join. See voice-windows.ts.
   */
  chain: {
    kind: "voice",
    when: { param: VOICE_ENGINE_PARAM, is: H3_ENGINE },
    lengthParam: CLIP_SECONDS_PARAM,
    segmentParam: VOICE_WINDOW_PARAM,
    clipParam: VIDEO_PARAM,
    seedParam: "voice_seed",
  },
  optionalNodes: REVOICE_NODE_IDS,
  optionalNodesFor: "MiniMax H3 as the voice model",
  clipTarget: {
    action: "voice",
    accepts: "video",
    sourceParam: VIDEO_PARAM,
  },
  finalize(graph, values) {
    const source = sourceOf(values);
    const audio = keepSource(graph, source.kind);
    finalizeVoice(graph, values, { enabled: true, audio, source: source.file });
    if (values[VOICE_ENGINE_PARAM] === H3_ENGINE) {
      if (source.kind !== "video") {
        throw new ParamError("H3 regenerates the sound with the picture in view, so it needs a clip. Choose another voice model for a sound file.", VOICE_ENGINE_PARAM);
      }
      const plan = parseVoicePlan(values[VOICE_PLAN_PARAM]);
      const seconds = Number(values[CLIP_SECONDS_PARAM]) || plan?.duration || 0;
      const window = parseWindowValue(values[VOICE_WINDOW_PARAM]);
      if (String(values[VOICE_WINDOW_PARAM] ?? "") && !window) {
        throw new ParamError("That window of the clip is not one H3 can make.", VOICE_WINDOW_PARAM);
      }
      if (!(seconds > 0) && !window) {
        throw new ParamError("The clip's length isn't known yet. Wait for its preview to load, then try again.", VIDEO_PARAM);
      }
      // H3 reads the reference as the clean-up left it, and starts from the clip's own sound.
      graph.h3_reference.inputs.audio = graph.voice_convert.inputs.reference;
      const sound = finalizeRevoice(graph, {
        clip: source.file,
        seconds,
        plan: plan?.source === source.file ? plan : null,
        spans: String(graph.voice_convert.inputs.spans ?? ""),
        seed: graph.voice_convert.inputs.seed,
        strength: Number(graph.h3_schedule.inputs.denoise),
        window,
      });
      delete graph.voice_convert;
      delete graph.voice_remix;
      graph.soundtrack.inputs.audio = sound;
      graph.save_audio.inputs.audio = sound;
      if (window) {
        // A chained window: its raw take for the Voice join, and a preview
        // of what the join will make of it. See PART_RAW_PREFIX.
        graph.save_audio.inputs.filename_prefix = PART_RAW_PREFIX;
        graph.save_preview = {
          class_type: "SaveAudio",
          inputs: { audio: REVOICE_PREVIEW, filename_prefix: PART_PREVIEW_PREFIX },
          _meta: { title: "Save Audio (the part, as the join will lay it)" },
        };
        delete graph.video;
        delete graph.soundtrack;
        delete graph.save_video;
        return;
      }
    } else {
      removeRevoice(graph);
    }
    if (source.kind === "audio" || values[AUDIO_ONLY_PARAM] === "1") {
      delete graph.video;
      delete graph.soundtrack;
      delete graph.save_video;
    } else {
      delete graph.save_audio;
    }
  },
  finalizeCases: [
    { name: "a clip", values: { [VIDEO_PARAM]: "clip.mp4", [VOICE_REFERENCE_PARAM]: "freeman.wav" } },
    { name: "a sound file", values: { [AUDIO_PARAM]: "talk.mp3", [VOICE_REFERENCE_PARAM]: "freeman.wav", voice_engine: "vevo2" } },
    {
      name: "a clip's sound only, for a long swap's join",
      values: { [VIDEO_PARAM]: "clip.mp4", [VOICE_REFERENCE_PARAM]: "freeman.wav", [AUDIO_ONLY_PARAM]: "1" },
    },
    {
      name: "one speaker chosen, the voice clip used as it is",
      values: {
        [VIDEO_PARAM]: "clip.mp4",
        [VOICE_REFERENCE_PARAM]: "freeman.wav",
        voice_clean_up: "off",
        [VOICE_PLAN_PARAM]: JSON.stringify({
          source: "clip.mp4",
          duration: 13,
          segments: [
            { start: 0, end: 3.75, speaker: "A", on: true },
            { start: 3.75, end: 6.75, speaker: "B", on: false },
          ],
        }),
      },
    },
    {
      name: "a plan made on another clip",
      values: {
        [VIDEO_PARAM]: "clip.mp4",
        [VOICE_REFERENCE_PARAM]: "freeman.wav",
        [VOICE_PLAN_PARAM]: JSON.stringify({ source: "other.mp4", duration: 13, segments: [{ start: 0, end: 1, speaker: "A", on: true }] }),
      },
      rejects: "different clip",
    },
    { name: "a phone clip of the new voice, repaired", values: { [VIDEO_PARAM]: "clip.mp4", [VOICE_REFERENCE_PARAM]: "message.m4a", voice_clean_up: "repair" } },
    { name: "the voice clip's music taken out, nothing more", values: { [AUDIO_PARAM]: "talk.mp3", [VOICE_REFERENCE_PARAM]: "freeman.wav", voice_clean_up: "separate" } },
    {
      name: "H3, a 13 s clip, every voice",
      values: { [VIDEO_PARAM]: "clip.mp4", [VOICE_REFERENCE_PARAM]: "freeman.wav", [VOICE_ENGINE_PARAM]: H3_ENGINE, [CLIP_SECONDS_PARAM]: 13 },
    },
    {
      name: "H3, a 70 s clip's third window, one speaker chosen, at strength 0.65",
      values: {
        [VIDEO_PARAM]: "clip.mp4",
        [VOICE_REFERENCE_PARAM]: "freeman.wav",
        [VOICE_ENGINE_PARAM]: H3_ENGINE,
        [H3_STRENGTH_PARAM]: 0.65,
        [CLIP_SECONDS_PARAM]: 70,
        [VOICE_WINDOW_PARAM]: "2/3:574:311",
        [VOICE_PLAN_PARAM]: JSON.stringify({
          source: "clip.mp4",
          duration: 70,
          segments: [
            { start: 2.8, end: 3.66, speaker: "A", on: true },
            { start: 23.75, end: 31.84, speaker: "A", on: true },
            { start: 52, end: 53, speaker: "B", on: false },
          ],
        }),
      },
    },
    {
      name: "H3, a 12.5 s clip, the last frames padded",
      values: { [VIDEO_PARAM]: "clip.mp4", [VOICE_REFERENCE_PARAM]: "freeman.wav", [VOICE_ENGINE_PARAM]: H3_ENGINE, [CLIP_SECONDS_PARAM]: 12.5 },
    },
    {
      name: "H3, a 31 s clip sent whole",
      values: { [VIDEO_PARAM]: "clip.mp4", [VOICE_REFERENCE_PARAM]: "freeman.wav", [VOICE_ENGINE_PARAM]: H3_ENGINE, [CLIP_SECONDS_PARAM]: 31 },
      rejects: "in parts",
    },
    {
      name: "H3, a window that is not on the grid",
      values: { [VIDEO_PARAM]: "clip.mp4", [VOICE_REFERENCE_PARAM]: "freeman.wav", [VOICE_ENGINE_PARAM]: H3_ENGINE, [VOICE_WINDOW_PARAM]: "1/2:0:300" },
      rejects: "not one H3 can make",
    },
    {
      name: "H3 on a sound file",
      values: { [AUDIO_PARAM]: "talk.mp3", [VOICE_REFERENCE_PARAM]: "freeman.wav", [VOICE_ENGINE_PARAM]: H3_ENGINE },
      rejects: "needs a clip",
    },
    {
      name: "H3 before the clip's length is known",
      values: { [VIDEO_PARAM]: "clip.mp4", [VOICE_REFERENCE_PARAM]: "freeman.wav", [VOICE_ENGINE_PARAM]: H3_ENGINE },
      rejects: "length isn't known",
    },
    { name: "nothing to change", values: { [VOICE_REFERENCE_PARAM]: "freeman.wav" }, rejects: "Add a clip or a sound file" },
    { name: "no new voice", values: { [VIDEO_PARAM]: "clip.mp4" }, rejects: "clip of the new voice" },
  ],
};

/**
 * Who talks when: the clip's voice separated, then Find Speakers. Its only
 * product is the JSON Find Speakers writes, which lands in the run's history
 * as a brief (`speakers:brief`), so the status route reports it like a
 * planner's text. Run by the voice planner, not picked.
 */
const speakersGraph: ComfyGraph = {
  ...sourceNodes,
  voice_sep: voiceNodes(["video_sound", 0]).voice_sep,
  "speakers:brief": {
    class_type: "SorantVoiceFindSpeakers",
    // `video`: the clip, for its faces; left empty for a sound file.
    inputs: { voice: ["voice_sep", 0], expected_speakers: 0, threshold: 0.55, video: "" },
    _meta: { title: "Speakers" },
  },
};

export const voiceSpeakers: WorkflowDef = {
  id: VOICE_SPEAKERS_ID,
  name: "Find the voices",
  description: "Finds who talks when in a clip, for the voice planner.",
  /** A minute of video: separation, then the faces (about 30 s a minute) and the voices. */
  estimatedSeconds: 60,
  tool: true,
  graph: speakersGraph,
  params: [
    ...sourceParams(false),
    {
      id: "expected_speakers",
      label: "How many people talk",
      type: "number",
      default: 0,
      min: 0,
      max: 12,
      help: "0 lets it decide.",
      targets: [{ node: "speakers:brief", input: "expected_speakers" }],
    },
    {
      id: "speaker_threshold",
      label: "How readily voices are split",
      help: "Two groups of speech more alike than this count as one speaker. Higher finds more speakers.",
      type: "slider",
      default: 0.55,
      min: 0.3,
      max: 0.8,
      step: 0.05,
      targets: [{ node: "speakers:brief", input: "threshold" }],
    },
  ],
  finalize(graph, values) {
    const source = sourceOf(values);
    graph.voice_sep.inputs.audio = keepSource(graph, source.kind);
    // A clip's faces say whose lips move with each line, and give each speaker a picture.
    graph["speakers:brief"].inputs.video = source.kind === "video" ? source.file : "";
  },
  finalizeCases: [
    { name: "a clip", values: { [VIDEO_PARAM]: "clip.mp4" } },
    { name: "a sound file", values: { [AUDIO_PARAM]: "talk.mp3", expected_speakers: 2 } },
  ],
};
