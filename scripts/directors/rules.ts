import type { Context, DirectorId } from "./context";
import { ALIGNMENT, type Run } from "./variants";

/**
 * What a director has to be told, whichever way it is worded. A rule is
 * covered when the wording H3 or the app depends on is in the request. That
 * shows an instruction was not dropped, not that a model will follow it.
 */
export interface Rule {
  id: string;
  what: string;
  only?: DirectorId[];
  when?: (run: Context) => boolean;
  needs: RegExp[];
}

const CREATIVE: DirectorId[] = ["text", "image", "reference"];
const SECTIONS: DirectorId[] = ["reference", "remix"];
const FIELDS: DirectorId[] = ["text", "image", "extend"];

export const CAMERA_MOTIONS = [
  "Zoom In", "Zoom Out", "Push In", "Pull Out", "Pan Left", "Pan Right", "Truck Left", "Truck Right", "Tilt Up", "Tilt Down",
  "Pedestal Up", "Pedestal Down", "Arc Shot", "Tracking Shot", "Static Shot", "Shake Slightly", "Shake Strongly", "POV",
  "Roll Clockwise", "Roll Counterclockwise",
];
const all = (...parts: string[]) => parts.map((part) => new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

export const RULES: Rule[] = [
  { id: "only-the-prompt", what: "Return only the prompt", needs: [/return only the final/i] },
  { id: "shot-marks", what: "[Shot 1] has no time, later shots open with theirs", needs: [/\[Shot 1\]/, /\[Shot 2\] At 00:03\.500, the camera cuts to/, /strictly increas/i] },
  { id: "cut-words", what: "The five ways to write a cut", needs: all("the camera cuts to", "the shot cuts to", "the shot transitions to", "the shot changes to", "the shot switches to") },
  { id: "cut-continuity", what: "A cut inside one moment carries on from the last state", needs: [/posture, facing/i, /reset a pose/i] },
  { id: "beat-times", what: "A beat is timed inside its shot", needs: [/At 00:08\.000/, /never add (?:\[Shot 2\]|a shot)/i] },
  { id: "camera-list", what: "The closed list of camera motions", needs: all(...CAMERA_MOTIONS, "closed list") },
  { id: "camera-size", what: "Amplitude and speed words", needs: all("with small amplitude", "with large amplitude", "at slow speed", "at fast speed") },
  { id: "speaker-ids", what: "Speaker IDs, kept for the whole video", needs: [/\(S1\), ?\(S2\)/, /\(S1,S2\)/, /(?:order they first make a sound)/i] },
  { id: "speech-tags", what: "Words in <d> with a language tag", needs: [/<d>\[English\]/, /language/i, /script/i] },
  { id: "verbatim", what: "The user's words are kept verbatim", needs: [/verbatim/i, /never translate/i] },
  { id: "one-sentence", what: "One sentence per <d> block, about ten words", needs: [/one sentence per <d> block/i, /(?:about|past about) ten words/i, /followed immediately by/i] },
  { id: "voiceover", what: "The voiceover phrase and closed lips", needs: [/says in an off-screen voiceover/, /lips remain completely closed/] },
  { id: "scenetrans", what: "Speech across a cut or the end", needs: [/<scenetrans>/, /<cutoff>/] },
  { id: "screen-text", what: "On-screen text only when asked for", needs: [/double quotation marks/i, /did not ask for/i, /watermark/i] },
  { id: "styles", what: "H3's style words", needs: all("live-action", "2D-animated", "3D CG", "claymation", "watercolor", "vintage film") },
  { id: "two-audio-fields", what: "What each audio field holds", needs: [/overall_soundscape is/, /non_diegetic_music is/, /N\/A/, /instrumentation, tempo/i] },
  { id: "filler", what: "No quality filler", only: ["text", "image", "reference", "extend"], needs: [/masterpiece/, /8K/] },
  { id: "three-fields", what: "The three fields, in order", only: FIELDS, needs: [/integrated_multimodal_description:[\s\S]*overall_soundscape:[\s\S]*non_diegetic_music:/] },
  { id: "six-sections", what: "The six sections, in order", only: SECTIONS, needs: [/subject_definitions:\nsummary:\nretention_analysis:\ndetailed_description:\noverall_soundscape:\nnon_diegetic_music:/] },
  { id: "markers", what: "The four markers", only: SECTIONS, needs: all("fully_preserved", "partially_preserved", "attribute_transfer", "weak_reference") },
  { id: "facets", what: "The facets of a reference", only: SECTIONS, needs: all("identity", "proportions", "costume", "accessories", "markings", "subject style") },
  { id: "no-id-in-retention", what: "No speaker ID in retention_analysis", only: SECTIONS, needs: [/never (?:write )?a speaker ID/i] },
  { id: "keep-the-idea", what: "Keep the user's idea and contradict nothing", only: CREATIVE, needs: [/never contradict an explicit instruction/i, /reference labels/i] },
  { id: "everyone-moves", what: "Everyone in frame is directed separately", only: CREATIVE, needs: [/separately/i, /crowd as one group/i, /in step/i] },
  { id: "new-speech", what: "New speech is written out", when: (run) => !run.script, needs: [/actual words/i, /merely because people are visible|merely because people are speaking|add none/i] },
  { id: "script", what: "The user's typed lines, as placeholders", when: (run) => run.script, needs: [/\{\{LINE_1\}\}/, /Nobody says anything that is not in the script/] },
  { id: "place-and-beats", what: "The place, the beats and who holds what", only: ["text", "reference"], needs: [/never output the plan/i, /beats/i, /changes hands/i] },
  { id: "shot-plan", what: "The number of shots", when: (run) => run.shots !== null, needs: [/THE SHOTS OF THIS VIDEO/, /same side|one side/i] },
  { id: "first-frame", what: "The picture is the first frame", only: ["image", "extend"], needs: [/0\.00 seconds/, /<Picture 1>/, /\(?from \[Shot 1\]/] },
  { id: "frame-carries", what: "What the picture fixes", only: ["image"], needs: [/carry forward/i, /unchanged/i] },
  { id: "picture-order", what: "Pictures keep their upload order", only: ["reference"], when: (run) => run.pictures > 0, needs: [/upload order/i, /<Picture 2>/] },
  { id: "picture-roles", what: "What each picture is for", only: ["reference"], when: (run) => run.pictures > 0, needs: [/WHAT EACH REFERENCE IS FOR/, /Its marker in retention_analysis/] },
  { id: "audio-lines", what: "Recordings get a line and a marker, and no invented description", only: ["reference"], when: (run) => run.audio, needs: [/<Audio 1>/, /You have not heard/i, /fully_copy|audio marker/] },
  { id: "locked-track", what: "A locked track is the whole soundtrack", when: (run) => run.lockedTrack, needs: [/reused 1:1/] },
  { id: "remix-reach", what: "How far a change reaches", only: ["remix"], needs: [/narrow/i, /moderate/i, /sweeping/i, /video editing/] },
  { id: "remix-holds", what: "Staging, camera and timing survive", only: ["remix"], needs: [/shot structure/i, /editing rhythm/i, /pixel-exact/i] },
  { id: "remix-sound", what: "The source's own sound", only: ["remix"], when: (run) => !run.silent, needs: [/<Audio 1> is the synchronized audio track/, /fully_copy/, /partially_copy/, /\[unclear\]/] },
  { id: "remix-silent", what: "A silent source has no <Audio 1>", only: ["remix"], when: (run) => run.silent, needs: [/THE SOURCE IS SILENT/] },
  { id: "remix-part", what: "A part of a longer clip", when: (run) => run.part, needs: [/ONE PART OF A LONGER CLIP/] },
  { id: "seam", what: "The seam: no restart, no new angle, motion carries on", only: ["extend"], needs: [/establishing shot/i, /neutral pose/i, /falling object/i, /moving camera/i] },
  { id: "no-replay", what: "Nothing already shown is replayed", only: ["extend"], needs: [/replay/i, /summari[sz]e/i] },
  { id: "length", what: "The length, and speech that fits it", when: (run) => run.seconds > 0, needs: [/THE LENGTH OF THIS VIDEO/, /words/, /three seconds/] },
];

/** Contradictions the baseline carries: two instructions of which a prompt can only follow one. */
export const CONFLICTS: Rule[] = [
  { id: "shots-vs-one", what: "\"Prefer one continuous shot\" beside an exact number of shots", only: ["text", "reference"], when: (run) => typeof run.shots === "number" && run.shots > 1, needs: [/Prefer one coherent continuous shot/] },
  { id: "plan-that-is-not-there", what: "Points at a shot count at the end that this run does not have", only: ["reference"], when: (run) => run.lockedTrack, needs: [/settled at the end of these instructions/] },
  { id: "natural-vs-cinematic", what: "Told not to write \"cinematic\" by the look, and shown it as the example", when: (run) => run.naturalLook && !run.styled, needs: [/Live-action, cinematic|in a cinematic, literary/] },
  { id: "marker-default", what: "\"Normally fully_preserved\" beside a marker given per picture", only: ["reference"], when: (run) => run.pictures > 0, needs: [/normally fully_preserved/] },
  { id: "remix-single-shot", what: "\"Prefer a single shot\" on a clip whose cuts are to be kept", only: ["remix"], needs: [/Prefer a single shot unless/] },
  { id: "silent-audio", what: "Describes <Audio 1> as reused on a clip with no sound", only: ["remix"], when: (run) => run.silent, needs: [/<Audio 1> is the synchronized audio track/] },
  { id: "rewrite-exception", what: "One line allows a requested rewrite of dialogue, another forbids it", only: CREATIVE, needs: [/unless explicitly asked to rewrite it/, /Never translate or rewrite them\./] },
];

const applies = (rule: Rule, run: Context) => (!rule.only || rule.only.includes(run.director)) && (!rule.when || rule.when(run));

/** Everything the request tells the model, and the line the graph writes itself. */
export function coverage(run: Run): { rule: Rule; covered: boolean }[] {
  const text = run.graph["format:alignment"] ? `${run.system}\n${ALIGNMENT}` : run.system ?? "";
  return RULES.filter((rule) => applies(rule, run.context)).map((rule) => ({ rule, covered: rule.needs.every((need) => need.test(text)) }));
}

export const conflicts = (run: Run): Rule[] =>
  CONFLICTS.filter((rule) => applies(rule, run.context) && rule.needs.every((need) => need.test(run.system ?? "")));
