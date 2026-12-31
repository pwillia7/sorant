import type { ComfyGraph } from "@/lib/comfy";
import { ParamError } from "@/lib/params";
import type { ParamCondition, ParamDef, ParamValue } from "./types";

/**
 * Voice swap: the speech in a clip given another voice, copied from a short
 * clip of that voice, with the words and their timing kept — so the lips on
 * the untouched picture still match.
 *
 * The work is the Sorant voice pack's (`comfyui-sorant-voice`): Separate splits
 * the soundtrack into the voice and everything else (BS-RoFormer), Convert gives
 * the chosen stretches of the voice the new one, and Remix lays it back over the
 * background. Find Speakers says who talks when, for the planner, and Replace
 * Sound puts the result on the clip with its picture copied, never decoded, so
 * a clip of any length fits in memory. Each runs its
 * models in a worker process of its own, so they never share the card with a
 * video model, and its weights download on first use into `models/sorant_voice`.
 *
 * Three engines, chosen in a bake-off on 2026-11-30 (six models, three clips):
 *
 * - **Seed-VC v1** — the default (2026-11-30): the speech model, the lightest
 *   (1.7 GB of VRAM), and what sounded best when the user tried all three on
 *   real clips, though the bake-off's listening had favoured v2 and Vevo2.
 * - **Seed-VC v2** — about 3 GB of VRAM. GPL-3, repo archived upstream.
 * - **Vevo2** (Amphion) — the closest likeness, flow-matching only. Its weights
 *   are CC BY-NC-ND 4.0: non-commercial use only.
 *
 * Shared by the Voice swap workflow and the Character swap's "new voice"
 * option, which splices the same nodes into its own sound path.
 */

/** The workflow that finds who speaks when. In voice-swap.ts; named here for the page. */
export const VOICE_SPEAKERS_ID = "voice-speakers";
/** "1" for a video's run to return its sound alone. Written by the page. */
export const AUDIO_ONLY_PARAM = "audio_only";

export const VOICE_PLAN_PARAM = "voice_plan";
export const VOICE_REFERENCE_PARAM = "voice_reference";
export const VOICE_ENGINE_PARAM = "voice_engine";
export const VOICE_CLEAN_UP_PARAM = "voice_clean_up";
/** Room for a long clip's stretches and a face picture (about 4 KB) per speaker. */
const PLAN_MAX_LENGTH = 120_000;

export const VOICE_ENGINES = [
  {
    value: "seedvc1",
    label: "Seed-VC v1",
    hint: "The default: sounded best in use, and the lightest",
  },
  {
    value: "seedvc2",
    label: "Seed-VC v2",
    hint: "A close likeness, light on the card",
  },
  {
    value: "vevo2",
    label: "Vevo2",
    hint: "The closest likeness by the scores, slower. Non-commercial licence",
  },
] as const;

/**
 * Voice swap's extra choice, which regenerates the sound rather than
 * converting it. See voice-h3.ts. Not offered on the Character swap, whose
 * voice runs on the clip's sound alone.
 */
export const H3_ENGINE = "h3";
export const H3_ENGINE_OPTION = {
  value: H3_ENGINE,
  label: "MiniMax H3 (regenerate with the picture)",
  hint: "Redraws the sound with the video in view, so delivery follows the faces. Best on shouting and crosstalk; slower, about 75 s per 13 s",
} as const;

/**
 * What is done to the new voice's clip before it is copied, chosen in a test
 * on 2026-11-30 (voice-swap likeness from simulated and real phone clips, both
 * engines, three seeds): the light clean-up averaged 0.46 against 0.40 with
 * none; the repair matched it on average and was the only one that held on
 * the worst clip (0.42 against 0.10). See the pack's sorant_voice/enhance.py.
 */
export const VOICE_CLEAN_UPS = [
  { value: "light", label: "Take out music and noise", hint: "The default: the background separated off, then a denoiser that only filters" },
  { value: "repair", label: "Repair a phone recording", hint: "Also rebuilds the voice at studio quality (Sidon). Best for a poor phone clip or voice message" },
  { value: "separate", label: "Take out music only", hint: "Separates the voice from music or a room, nothing more" },
  { value: "off", label: "Use it as it is", hint: "For a clip that is already one clean voice" },
] as const;

/** One stretch the planner shows: who it is and whether it gets the new voice. */
export interface VoiceSegment {
  start: number;
  end: number;
  /** "A", "B"… as Find Speakers named them, or "+" for one added by hand. */
  speaker: string;
  on: boolean;
}

/**
 * What the planner keeps: the clip it looked at, how long that is, and every
 * stretch with its choice. Kept whole rather than as the spans alone, so the
 * planner comes back as it was left, and so a plan for one clip cannot be run
 * on another.
 */
export interface VoicePlan {
  source: string;
  duration: number;
  segments: VoiceSegment[];
  /** A small JPEG data URL per speaker seen saying their lines, when the clip's faces were read. */
  faces?: Record<string, string>;
}

const FACE_URL = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/;
const FACE_MAX_LENGTH = 16_000;

/** Keeps only face pictures that are what Find Speakers sends: small inline JPEGs. */
export function cleanFaces(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [id, url] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof url === "string" && url.length <= FACE_MAX_LENGTH && FACE_URL.test(url) && /^[A-Z]{1,2}\d*$/.test(id)) out[id] = url;
  }
  return Object.keys(out).length ? out : undefined;
}

export function parseVoicePlan(raw: ParamValue | undefined): VoicePlan | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const plan = JSON.parse(raw) as VoicePlan;
    if (typeof plan?.source !== "string" || typeof plan.duration !== "number" || !Array.isArray(plan.segments)) return null;
    for (const s of plan.segments) {
      if (typeof s.start !== "number" || typeof s.end !== "number" || !(s.end > s.start)) return null;
      if (typeof s.speaker !== "string" || typeof s.on !== "boolean") return null;
    }
    const faces = cleanFaces(plan.faces);
    return { source: plan.source, duration: plan.duration, segments: plan.segments, ...(faces ? { faces } : {}) };
  } catch {
    return null;
  }
}

/** Coerces the planner's value as it arrives over the wire. */
export function coerceVoicePlan(raw: unknown, label: string, id: string): string {
  if (raw == null || raw === "") return "";
  if (typeof raw !== "string" || raw.length > PLAN_MAX_LENGTH || !parseVoicePlan(raw)) {
    throw new ParamError(`${label} is not a plan this can read. Find the voices again.`, id);
  }
  return raw;
}

/**
 * The spans Convert is given: "" to change every stretch of speech (no plan
 * yet), or the chosen stretches as JSON. A plan made on another clip is
 * refused rather than applied to this one's timings.
 */
export function voiceSpans(values: Record<string, ParamValue>, source: string): string {
  const plan = parseVoicePlan(values[VOICE_PLAN_PARAM]);
  if (!plan) return "";
  if (plan.source !== source) {
    throw new ParamError("The voices were found on a different clip. Find them again on this one.", VOICE_PLAN_PARAM);
  }
  const chosen = plan.segments.filter((s) => s.on).map((s) => [round(s.start), round(s.end)]);
  if (chosen.length === 0) {
    throw new ParamError("Nothing is chosen to change. Tick a speaker or a stretch in the planner.", VOICE_PLAN_PARAM);
  }
  return JSON.stringify(chosen);
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * The voice nodes, reading their soundtrack from `audio`. The reference is
 * separated and then cleaned up by default — a clip of someone talking over
 * music or a room gives the model the room as part of the voice, and a phone's
 * thin, noisy sound as part of it too. See VOICE_CLEAN_UPS.
 */
export function voiceNodes(audio: [string, number]): ComfyGraph {
  return {
    voice_sep: {
      class_type: "SorantVoiceSeparate",
      inputs: { audio },
      _meta: { title: "Separate Voice (the clip)" },
    },
    voice_ref: {
      class_type: "LoadAudio",
      inputs: { audio: "" },
      _meta: { title: "Load Audio (the new voice)" },
    },
    voice_ref_sep: {
      class_type: "SorantVoiceSeparate",
      inputs: { audio: ["voice_ref", 0] },
      _meta: { title: "Separate Voice (the new voice's clip)" },
    },
    voice_ref_clean: {
      class_type: "SorantVoiceCleanUp",
      inputs: { voice: ["voice_ref_sep", 0], mode: "light" },
      _meta: { title: "Clean Up Voice (the new voice's clip)" },
    },
    voice_convert: {
      class_type: "SorantVoiceConvert",
      inputs: {
        voice: ["voice_sep", 0],
        reference: ["voice_ref_clean", 0],
        engine: "seedvc1",
        spans: "",
        steps: 30,
        likeness: 0.7,
        clarity: 0.7,
        match_pitch: true,
        polish: "repair",
        seed: 0,
        trim_reference: true,
      },
      _meta: { title: "Convert Voice" },
    },
    voice_remix: {
      class_type: "SorantVoiceRemix",
      inputs: { voice: ["voice_convert", 0], background: ["voice_sep", 1], voice_gain_db: 0 },
      _meta: { title: "Remix Voice" },
    },
  };
}

export const VOICE_NODE_IDS = Object.keys(voiceNodes(["x", 0]));

/**
 * The controls, for whichever group the workflow puts them in. `revealedBy`
 * hides them behind a switch on the Character swap; the Voice swap shows them
 * always.
 */
export function voiceParams({
  group,
  on,
  revealedBy,
  h3 = false,
}: {
  group: string;
  /** The source params the planner can find voices in, video first. */
  on: string[];
  revealedBy?: string;
  /** Offer H3 as a voice model; the controls only the voice models read stand down while it is chosen. */
  h3?: boolean;
}): ParamDef[] {
  const shown = revealedBy ? { revealedBy } : {};
  const notH3: { hiddenBy?: ParamCondition } = h3 ? { hiddenBy: { param: VOICE_ENGINE_PARAM, is: H3_ENGINE } } : {};
  const engines = h3 ? [...VOICE_ENGINES, H3_ENGINE_OPTION] : VOICE_ENGINES;
  return [
    {
      id: VOICE_REFERENCE_PARAM,
      label: "The new voice",
      type: "audio",
      default: "",
      noun: "voice clip",
      limitNote: "5–25 seconds of one person talking works best. A clip with music or noise under it is cleaned up first.",
      help: "A clip of the voice to use. Only the first 25 seconds are listened to.",
      group,
      ...shown,
      targets: [{ node: "voice_ref", input: "audio" }],
    },
    {
      id: VOICE_ENGINE_PARAM,
      label: "Voice model",
      type: "select",
      default: "seedvc1",
      options: engines.map(({ value, label, hint }) => ({ value, label, help: hint })),
      help: h3
        ? "Seed-VC v1 sounded best in use; Seed-VC v2 and Vevo2 scored best in testing. H3 regenerates the sound with the picture in view rather than converting it, and needs a clip. Vevo2's weights are for non-commercial use only; H3 is under MiniMax's community licence (see the README)."
        : "Seed-VC v1 sounded best in use; Seed-VC v2 and Vevo2 scored best in testing. Vevo2's weights are for non-commercial use only.",
      group,
      ...shown,
      targets: [{ node: "voice_convert", input: "engine" }],
    },
    {
      id: VOICE_PLAN_PARAM,
      label: "Whose voice changes",
      type: "speakers",
      default: "",
      on,
      help: "Find the voices to see who talks when, then choose who gets the new voice. Without it, every voice in the clip changes.",
      group,
      ...shown,
      readBy: "finalize",
      targets: [],
    },
    {
      id: VOICE_CLEAN_UP_PARAM,
      label: "Clean up the voice clip",
      type: "select",
      default: "light",
      options: VOICE_CLEAN_UPS.map(({ value, label, hint }) => ({ value, label, help: hint })),
      help: "How much to fix the new voice's clip before it is copied. A phone recording or voice message does best with one of the clean-ups; a studio-clean clip can be used as it is.",
      group,
      advanced: true,
      ...shown,
      readBy: "finalize",
      targets: [],
    },
    {
      id: "voice_polish",
      label: "Polish the new voice",
      type: "select",
      default: "repair",
      options: [
        { value: "repair", label: "Rebuild it at studio quality", help: "The default: takes out the voice models' roughness (Sidon)" },
        { value: "light", label: "Take out noise only", help: "A denoiser that only filters" },
        { value: "off", label: "Leave it as the model made it", help: "Closest likeness with Seed-VC v1, rougher sound" },
      ],
      help: "Cleans up only the lines that were given the new voice, before they go back in. Tested 2026-11-30: the rebuild took listener-quality scores from 2.35 to 2.65 with Seed-VC v1 and 2.7 to 3.2 with v2.",
      group,
      advanced: true,
      ...shown,
      ...notH3,
      targets: [{ node: "voice_convert", input: "polish" }],
    },
    {
      id: "voice_seed",
      label: "Voice seed",
      type: "seed",
      default: -1,
      help: "The voice models start from random noise, so each run comes out a little different. Reuse a seed to get the same voice again from the same clip and settings.",
      group,
      advanced: true,
      ...shown,
      targets: [{ node: "voice_convert", input: "seed" }],
    },
    {
      id: "voice_steps",
      label: "Voice steps",
      type: "slider",
      default: 30,
      min: 10,
      max: 60,
      step: 1,
      help: "More is a little cleaner and slower. Vevo2 was tested at 32, Seed-VC at 30.",
      group,
      advanced: true,
      ...shown,
      ...notH3,
      targets: [{ node: "voice_convert", input: "steps" }],
    },
    {
      id: "voice_likeness",
      label: "Likeness",
      type: "slider",
      default: 0.7,
      min: 0,
      max: 1,
      step: 0.05,
      help: "Seed-VC: how hard it pulls toward the new voice. Higher sounds more like them and can blur words.",
      group,
      advanced: true,
      ...shown,
      ...notH3,
      targets: [{ node: "voice_convert", input: "likeness" }],
    },
    {
      id: "voice_gain",
      label: "Voice level",
      type: "slider",
      default: 0,
      min: -12,
      max: 12,
      step: 0.5,
      unit: "dB",
      help: "The new voice is matched to the old one's loudness first; this moves it from there.",
      group,
      advanced: true,
      ...shown,
      targets: [{ node: "voice_remix", input: "voice_gain_db" }],
    },
  ];
}

/**
 * Wire the voice nodes in, or take them out. Returns the link the sound now
 * comes from, or null when they were removed.
 */
export function finalizeVoice(
  graph: ComfyGraph,
  values: Record<string, ParamValue>,
  { enabled, audio, source }: { enabled: boolean; audio: [string, number]; source: string },
): [string, number] | null {
  if (!enabled) {
    for (const id of VOICE_NODE_IDS) delete graph[id];
    return null;
  }
  if (!String(values[VOICE_REFERENCE_PARAM] ?? "")) {
    throw new ParamError("Add a clip of the new voice.", VOICE_REFERENCE_PARAM);
  }
  graph.voice_sep.inputs.audio = audio;
  graph.voice_convert.inputs.spans = voiceSpans(values, source);
  const cleanUp = String(values[VOICE_CLEAN_UP_PARAM] ?? "light");
  if (cleanUp === "off") {
    delete graph.voice_ref_sep;
    delete graph.voice_ref_clean;
    graph.voice_convert.inputs.reference = ["voice_ref", 0];
  } else if (cleanUp === "separate") {
    delete graph.voice_ref_clean;
    graph.voice_convert.inputs.reference = ["voice_ref_sep", 0];
  } else if (cleanUp === "light" || cleanUp === "repair") {
    graph.voice_ref_clean.inputs.mode = cleanUp;
  } else {
    throw new ParamError("That clean-up is not one this offers.", VOICE_CLEAN_UP_PARAM);
  }
  return ["voice_remix", 0];
}
