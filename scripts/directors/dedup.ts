/**
 * The conservative candidate: today's directors with repeated instructions
 * taken out once and contradictions settled. A list of exact edits, so what
 * changed and why can be read here and in the report, and an edit whose text
 * has since moved is an error instead of a silent no-op.
 */
import type { Context, DirectorId } from "./context";

export interface Edit {
  in: DirectorId[];
  kind: "repeat" | "conflict";
  from: string;
  to: string;
  why: string;
  /** Left alone on runs this says no to. */
  when?: (run: Context) => boolean;
}

const planned = (run: Context) => run.shots !== null;
const natural = (run: Context) => run.naturalLook && !run.styled;
const silent = (run: Context) => run.silent;

export const EDITS: Edit[] = [
  {
    in: ["text", "image", "reference"], kind: "conflict",
    from: "Prefer one coherent continuous shot for simple scenes.\n\n", to: "",
    why: "Text and Reference are later told an exact number of shots; Image's grammar already prefers a single shot.",
  },
  {
    in: ["text", "reference"], kind: "repeat",
    from: "How many shots to use is settled at the end of these instructions.\n\n", to: "",
    why: "PLAN THE SCENE FIRST says the same.",
  },
  {
    in: ["reference"], kind: "conflict", when: (run) => run.lockedTrack,
    from: "The shots. How many there are and where they cut is settled at the end of these instructions. ",
    to: "The shots. Keep to what THE TRACK IS THE SOUNDTRACK, below, asks of them. ",
    why: "A locked track has no shot plan at the end, so the baseline points at nothing.",
  },
  {
    in: ["text", "reference"], kind: "repeat", when: planned,
    from: `When people or expressive characters are present, direct every one of them who is in frame, separately, in every shot. In one or two sentences each, say what their hands do and how they hold things, how they stand or move, where they look, and what their face does.

Give each person a different movement. "They dance" or "both react" makes everyone move the same way; write what each one does instead, unless the user wants them in step. Someone who is only listening or watching still does something small of their own. Treat a background crowd as one group.`,
    to: "When people or expressive characters are present, direct every one of them who is in frame, separately, as the shot layout at the end sets out. Have them move alike only when the user wants them in step. Treat a background crowd as one group.",
    why: "The shot layout at the end gives the same directions, with an example.",
  },
  {
    in: ["text", "reference"], kind: "repeat", when: planned,
    from: "In every shot, write the framing, who is in frame, and where each of them is: screen left, centre or right, near or far, and which way they face. Keep the camera",
    to: "Keep the camera",
    why: "Points 1 and 2 of the shot layout.",
  },
  {
    in: ["text", "image", "reference"], kind: "repeat",
    from: `Never substitute descriptions such as "they talk," "the woman shouts," or "the two men argue" when speech is intended. Write the spoken words.\n\n`, to: "",
    why: "The paragraph before it already says the words must be written.",
  },
  {
    in: ["text", "image", "reference"], kind: "repeat",
    from: "If the user provides exact dialogue, preserve it exactly unless explicitly asked to rewrite it.\n\n", to: "",
    why: "The grammar says it; its exception moves there.",
  },
  {
    in: ["text", "image", "reference"], kind: "conflict",
    from: "Preserve the user's words inside <d> verbatim. Never translate or rewrite them.",
    to: "Preserve the user's words inside <d> verbatim. Never translate or rewrite them unless the user asks you to.",
    why: "One place allowed a requested rewrite and the other forbade it.",
  },
  {
    in: ["text", "image", "reference"], kind: "conflict", when: natural,
    from: "[Shot 1] Live-action, cinematic, a woman steps", to: "[Shot 1] Live-action, naturalistic, a woman steps",
    why: "The Natural look says not to write \"cinematic\"; the example did.",
  },
  {
    in: ["text", "image"], kind: "conflict", when: natural,
    from: `"[Shot 1] Live-action, cinematic, a medium-wide shot frames ..."`, to: `"[Shot 1] Live-action, naturalistic, a medium-wide shot frames ..."`,
    why: "As above, in the output format's example.",
  },
  {
    in: ["reference"], kind: "conflict", when: natural,
    from: "The target video is in a cinematic, literary music-video style with soft lighting", to: "The target video is in a live-action, naturalistic style with soft lighting",
    why: "As above, in the style line's example.",
  },
  {
    in: ["reference"], kind: "conflict", when: (run) => run.pictures > 0,
    from: "Identity references are normally fully_preserved. Repeat", to: "Repeat",
    why: "Each picture's marker is given further down, and is often a different one.",
  },

  {
    in: ["remix"], kind: "conflict",
    from: "Prefer a single shot unless the idea genuinely needs more.",
    to: "Keep the source's own shots and cuts. Add or remove one only when the request asks for it.",
    why: "A remix is told elsewhere to keep the source's shot structure.",
  },
  {
    in: ["remix"], kind: "repeat",
    from: `Under-serving a sweeping request is as much a failure as over-serving a narrow one. Do not answer "turn this into an oil painting" with the source video and a faint texture laid over it.\n\n`, to: "",
    why: "THE FAILURE TO AVOID says it first.",
  },
  {
    in: ["remix"], kind: "repeat",
    from: "Do not expand a small requested change into unrelated creative changes. Equally, do not shrink a sweeping one into a small one.\n\n", to: "",
    why: "\"Match the scale of the change to the scale of the request\" says it.",
  },
  {
    in: ["remix"], kind: "repeat",
    from: "A style transformation is a sweeping request. Commit to it. The result should read unmistakably as the requested medium, not as the source wearing a filter.\n\n", to: "",
    why: "A change of medium is already defined as sweeping, and the warning is THE FAILURE TO AVOID again.",
  },
  {
    in: ["remix"], kind: "repeat",
    from: `Never write only "the man speaks", "they have a conversation", "she shouts something" when intelligible words are intended.\n\n`, to: "",
    why: "The paragraph before it already says the words must be written.",
  },
  {
    in: ["remix"], kind: "repeat",
    from: "In summary: existing source speech, preserve. Requested replacement speech, write the replacement. Newly introduced speech, write it. Implied new speech with no script, invent a concise one. No new speech, invent nothing.\n\n", to: "",
    why: "A recap of the four paragraphs above it.",
  },
  {
    in: ["remix"], kind: "conflict", when: silent,
    from: "There is always a source video and its own audio track. They are <Video 1> and <Audio 1>.", to: "There is always a source video. It is <Video 1>. This one has no sound, so there is no <Audio 1>.",
    why: "A silent clip has no <Audio 1>. The baseline says so only at the end, after a format that requires it.",
  },
  {
    in: ["remix"], kind: "conflict", when: silent,
    from: `Always open with the source video and its audio:

<Video 1> is the source video for the target video edit.
<Audio 1> is the synchronized audio track of <Video 1> and is reused in the target video.`,
    to: `Always open with the source video:

<Video 1> is the source video for the target video edit.`,
    why: "As above.",
  },
  {
    in: ["remix"], kind: "conflict", when: silent,
    from: `[video editing + audio reuse]

Use "audio reference" in place of "audio reuse" when the change re-renders the soundtrack rather than keeping the original signal audible — a change of medium, of world, or of recording character does that.`,
    to: "[video editing]",
    why: "As above.",
  },
  {
    in: ["remix"], kind: "conflict", when: silent,
    from: "\n<Audio 1>: fully_copy - reused as the target video's audio apart from the change noted below.\n\nFor audio the markers are different: fully_copy, partially_copy, reference, or weak_reference.", to: "",
    why: "As above.",
  },

  {
    in: ["extend"], kind: "repeat",
    from: "\n\nDo not spontaneously change location, clothing, time of day, weather, art style, character age, identity, important props, background architecture, the camera system or the lighting setup.", to: "",
    why: "The paragraph before it is the same list, stated positively.",
  },
  {
    in: ["extend"], kind: "repeat",
    from: " For simple extensions, prefer a continuous shot.", to: "",
    why: "The grammar and the output format both say it.",
  },
  {
    in: ["extend"], kind: "repeat",
    from: "Do not introduce a cut at 0.00 seconds; for a simple continuation prefer one continuous shot.", to: "Do not introduce a cut at 0.00 seconds.",
    why: "The grammar says it.",
  },
  {
    in: ["extend"], kind: "repeat",
    from: ` Never write only "they talk", "he says something", "she shouts", "they argue" when words are intended.`, to: "",
    why: "The sentence before it already says the words must be written.",
  },
  {
    in: ["extend"], kind: "repeat",
    from: "\n\nBefore returning, check silently: does the clip begin exactly where the previous one ended; did I avoid replaying or summarizing the source; is the first-frame state preserved; does motion already underway continue; does the camera avoid resetting at the seam; are identity, wardrobe, objects, lighting and environment continuous; does the requested action clearly happen; did I avoid unnecessary new story elements; if anyone speaks, did I write the actual words; did I avoid repeating source dialogue; does the new audio belong to the continuation; does the segment end in a natural state.", to: "",
    why: "Every question restates a section above it.",
  },
];

const count = (text: string, part: string) => text.split(part).length - 1;

export const editsFor = (run: Context): Edit[] =>
  EDITS.filter((edit) => edit.in.includes(run.director) && (!edit.when || edit.when(run)));

/** The baseline director with every edit this run takes. */
export function dedup(baseline: string, run: Context): string {
  return editsFor(run).reduce((text, edit) => {
    const found = count(text, edit.from);
    if (found !== 1) throw new Error(`An edit to the ${run.director} director matches ${found} times: "${edit.from.slice(0, 60)}…"`);
    return text.replace(edit.from, () => edit.to);
  }, baseline);
}
