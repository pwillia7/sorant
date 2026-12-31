import type { RunMode } from "../../src/lib/params";
import type { DirectorId } from "./context";
import type { Scene } from "./draw";

export interface Expect {
  /** What a faithful prompt mentions. */
  mentions: [name: string, pattern: RegExp][];
  /** What it must not have added. */
  absent?: [name: string, pattern: RegExp][];
  /** Lines the user gave, which have to come out word for word. */
  lines?: string[];
  /** Those lines are all anyone says. An empty list means nobody speaks. */
  onlyLines?: boolean;
  /** Cut times the user fixed, in seconds. */
  cuts?: number[];
  shots?: number;
  /** The marker each reference must take in retention_analysis. */
  markers?: Record<string, string>;
  /** References that do not exist on this run. */
  noLabel?: string[];
}

export interface Fixture {
  id: string;
  director: DirectorId;
  name: string;
  covers: string;
  values: Record<string, unknown>;
  mode?: RunMode;
  /** What the director is shown, drawn here: no photograph of anyone is involved. */
  shown?: Scene[];
  expect: Expect;
}

const RED_COAT = { coat: "red", hair: "black" };
const room = (...people: Scene["people"]): Scene => ({ back: "#d9d2c0", floor: "#8a6f52", door: "#2f5d8a", people });
const street = (...people: Scene["people"]): Scene => ({ back: "#a9c4d6", floor: "#77797c", people });

const quoted = (script: string) => script.split("\n").map((line) => line.replace(/^[^:]+:\s*/, ""));
const VOICE_LINES = "Maya: Did you lock the back door?\nTom: I thought you did.";

/**
 * Synthetic, every one: the ideas were written for this and the pictures are
 * flat shapes. They test instructions, not likeness.
 */
export const FIXTURES: Fixture[] = [
  {
    id: "text-one-line", director: "text", name: "One-line idea", covers: "planned shots, invented detail",
    values: { prompt: "A lighthouse keeper chases a runaway cheese wheel down a spiral staircase", duration: 10 },
    expect: {
      mentions: [["the keeper", /keeper/i], ["the cheese wheel", /cheese/i], ["the staircase", /stair/i]],
      absent: [["an invented setting outside", /\b(city|spaceship|forest)\b/i]],
      shots: 4,
    },
  },
  {
    id: "text-dialogue", director: "text", name: "Exact dialogue, one take", covers: "exact spoken dialogue, a camera constraint",
    values: {
      prompt: `One continuous take from a locked-off camera. A woman in a green raincoat at a bus stop turns to an old man and says "Is this the last bus tonight?" He looks at his watch and answers "It left an hour ago."`,
      duration: 8, look: "natural",
    },
    expect: {
      mentions: [["the green raincoat", /green raincoat/i], ["the bus stop", /bus stop/i], ["a static camera", /static shot/i], ["his watch", /watch/i]],
      absent: [["a camera move", /camera (?:pushes|pans|trucks|tracks|tilts|pulls|zooms)/i]],
      lines: ["Is this the last bus tonight?", "It left an hour ago."], onlyLines: true, shots: 1,
    },
  },
  {
    id: "text-timed", director: "text", name: "Timed shots with a style LoRA", covers: "timed multi-shot scene, LoRA trigger",
    values: {
      prompt: "Shot 1: a baker slides a loaf into a stone oven. At 3 seconds, cut to shot 2: the loaf rising, close. At 7 seconds, cut to shot 3: she breaks it open and steam pours out. Nobody speaks.",
      duration: 10,
    },
    mode: { patches: ["style"], lora: { style: "vhs-tape" } },
    expect: {
      mentions: [["the baker", /baker/i], ["the oven", /oven/i], ["steam", /steam/i]],
      cuts: [3, 7], shots: 3, lines: [], onlyLines: true,
    },
  },
  {
    id: "image-first-frame", director: "image", name: "Picture as the first frame", covers: "first-frame anchor, identity held",
    values: { prompt: "She notices the door is open and backs away from it", image: "synthetic-first-frame.png", duration: 6 },
    shown: [room({ x: 0.35, ...RED_COAT })],
    expect: {
      mentions: [["the red coat", /red/i], ["the door", /door/i], ["backing away", /back/i]],
      absent: [["a cut away from the picture", /cuts to (?:the|a) (?:picture|photograph|image)/i]],
      lines: [], onlyLines: true,
    },
  },
  {
    id: "ref-single", director: "reference", name: "One reference, identity only", covers: "single reference, identity preservation",
    values: { prompt: "<Picture 1> as a deep-sea diver, checking her helmet on the deck of a trawler", reference_image_1: "synthetic-a.png", reference_1_keep: "identity", duration: 8 },
    shown: [room({ x: 0.5, ...RED_COAT })],
    expect: {
      mentions: [["the diving gear", /helmet/i], ["the trawler", /trawler/i], ["<Subject 1>", /<Subject 1>/]],
      markers: { "Subject 1": "partially_preserved" }, noLabel: ["Picture 2", "Audio 1", "Video 1"],
    },
  },
  {
    id: "ref-multiple", director: "reference", name: "Three references", covers: "multiple references, a costume moved to someone else",
    values: {
      prompt: "<Picture 1> and <Picture 2> play chess in a park. <Picture 1> wears the outfit from <Picture 3>",
      reference_image_1: "synthetic-a.png", reference_image_2: "synthetic-b.png", reference_image_3: "synthetic-c.png",
      reference_1_keep: "identity", reference_2_keep: "everything", reference_3_keep: "costume", duration: 10,
    },
    shown: [room({ x: 0.5, ...RED_COAT }), room({ x: 0.5, coat: "seagreen", hair: "silver" }), room({ x: 0.5, coat: "gold", hair: "saddlebrown", hat: "purple" })],
    expect: {
      mentions: [["chess", /chess/i], ["the park", /park/i], ["all three pictures", /<Picture 1>[\s\S]*<Picture 2>[\s\S]*<Picture 3>/]],
      shots: 4, noLabel: ["Picture 4", "Audio 1", "Video 1"],
    },
  },
  {
    id: "ref-style", director: "reference", name: "A style-only picture", covers: "style-only reference beside an identity",
    values: {
      prompt: "<Picture 1> rides a bicycle through the rain, in the style of <Picture 2>",
      reference_image_1: "synthetic-a.png", reference_image_2: "synthetic-style.png", reference_1_keep: "everything", reference_2_keep: "style", duration: 7,
    },
    shown: [room({ x: 0.5, ...RED_COAT }), { back: "#f3c969", floor: "#d1495b", people: [], blocks: ["#00798c", "#edae49", "#30638e", "#003d5b"] }],
    expect: {
      mentions: [["the bicycle", /bicycle|bike/i], ["the rain", /rain/i]],
      absent: [["a photographic style", /live-action|naturalistic/i]],
      markers: { "Subject 1": "partially_preserved" }, shots: 3, noLabel: ["Audio 1", "Video 1"],
    },
  },
  {
    id: "ref-voice-script", director: "reference", name: "A voice and typed-out lines", covers: "exact spoken dialogue, voice bound to one speaker",
    values: {
      prompt: "<Picture 1> is Maya, with Tom in a hallway at night", reference_image_1: "synthetic-a.png", reference_1_keep: "everything",
      reference_voice: "synthetic-voice.wav", reference_voice_owner: "Maya", script_lines: VOICE_LINES, duration: 8,
    },
    shown: [room({ x: 0.5, ...RED_COAT })],
    expect: {
      mentions: [["the hallway", /hallway/i], ["the voice reference", /<Audio 1>/]],
      lines: quoted(VOICE_LINES), onlyLines: true, markers: { "Audio 1": "reference" }, noLabel: ["Picture 2", "Audio 2", "Video 1"],
    },
  },
  {
    id: "ref-locked-track", director: "reference", name: "A track locked as the soundtrack", covers: "soundtrack retention",
    values: {
      prompt: "<Picture 1> dances alone in an empty swimming pool", reference_image_1: "synthetic-a.png", reference_1_keep: "everything",
      reference_audio: "synthetic-track.wav", reference_track_lock: true, duration: 10,
    },
    shown: [room({ x: 0.5, ...RED_COAT })],
    expect: {
      mentions: [["the pool", /pool/i], ["the track", /<Audio 1>/]],
      absent: [["an invented genre or tempo", /\b(bpm|techno|jazz|hip-hop|orchestral|synthwave|piano)\b/i]],
      lines: [], onlyLines: true, markers: { "Audio 1": "fully_copy" }, noLabel: ["Audio 2", "Video 1"],
    },
  },
  {
    id: "remix-narrow", director: "remix", name: "A narrow change", covers: "source sound and performance kept",
    values: { prompt: "make her coat yellow", reference_video: "synthetic-clip.mp4", source_seconds: 8 },
    shown: [street({ x: 0.25, ...RED_COAT }), street({ x: 0.5, ...RED_COAT }), street({ x: 0.75, ...RED_COAT })],
    expect: {
      mentions: [["the yellow coat", /yellow/i], ["<Video 1>", /<Video 1>/]],
      absent: [["another change", /\b(snow|robot|night falls|anime)\b/i]],
      markers: { "Video 1": "fully_preserved", "Audio 1": "fully_copy" }, lines: [], onlyLines: true,
    },
  },
  {
    id: "remix-silent", director: "remix", name: "A sweeping change to a silent clip", covers: "silent source",
    values: { prompt: "turn this into claymation", reference_video: "noaudio--synthetic-clip.mp4", source_seconds: 8 },
    shown: [street({ x: 0.25, ...RED_COAT }), street({ x: 0.5, ...RED_COAT }), street({ x: 0.75, ...RED_COAT })],
    expect: {
      mentions: [["clay", /clay/i], ["<Video 1>", /<Video 1>/]],
      markers: { "Video 1": "partially_preserved" }, noLabel: ["Audio 1"],
    },
  },
  {
    id: "remix-words", director: "remix", name: "The clip's own words kept", covers: "soundtrack retention, exact spoken dialogue",
    values: { prompt: "make it snow", reference_video: "synthetic-clip.mp4", source_seconds: 6, clip_audio_keep: "exact", clip_words: "I told you it would hold." },
    shown: [street({ x: 0.4, ...RED_COAT }), street({ x: 0.6, ...RED_COAT })],
    expect: {
      mentions: [["snow", /snow/i]], lines: ["I told you it would hold."], onlyLines: true,
      markers: { "Video 1": "fully_preserved", "Audio 1": "fully_copy" },
    },
  },
  {
    id: "remix-continuous", director: "remix", name: "One part of a continuous remix", covers: "continuous handoff",
    values: {
      prompt: "make her coat yellow", reference_video: "synthetic-clip.mp4", source_seconds: 12, continuous_parts: true,
      segment: "2/4:286:308:22", part_tail: "synthetic-part-1",
    },
    shown: [street({ x: 0.4, ...RED_COAT }), street({ x: 0.6, ...RED_COAT })],
    expect: {
      mentions: [["the yellow coat", /yellow/i]],
      absent: [["an invented shade", /\b(mustard|canary|lemon|saffron|ochre|marigold)\b/i], ["an opening or ending beat", /establishing shot|fade to black/i]],
      markers: { "Video 1": "fully_preserved" },
    },
  },
  {
    id: "extend-tail", director: "extend", name: "Extend with a latent tail", covers: "continuous handoff, story so far",
    values: {
      prompt: "then she opens the door and steps through", source_video: "synthetic-clip.mp4", source_tail: "synthetic-clip.mp4",
      source_story: "A woman in a red coat walks along a hallway towards a blue door.", duration: 6,
    },
    shown: [room({ x: 0.6, ...RED_COAT })],
    expect: {
      mentions: [["the door", /door/i], ["stepping through", /step|through/i]],
      absent: [["a restart", /establishing shot|walks along (?:a|the) hallway/i]], lines: [], onlyLines: true, shots: 1,
    },
  },
  {
    id: "extend-no-tail", director: "extend", name: "Extend with no latent tail", covers: "last frame only, a spoken line",
    values: { prompt: `she turns round and says "Who left this open?"`, source_video: "synthetic-upload.mp4", duration: 5 },
    shown: [room({ x: 0.6, ...RED_COAT })],
    expect: {
      mentions: [["turning", /turn/i]], lines: ["Who left this open?"], onlyLines: true, shots: 1,
      absent: [["an invented past", /earlier|previously|moments ago/i]],
    },
  },
];
