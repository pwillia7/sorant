import type { ComfyGraph } from "@/lib/comfy";
import { ParamError } from "@/lib/params";
import type { WorkflowDef } from "./types";
import { VOICE_PLAN_PARAM, voiceSpans } from "./voice";

/**
 * The join for a long clip re-voiced by H3 in windows (voice-h3.ts,
 * use-clip-chain.ts): each window's run saved its new sound alone, and this
 * lays them together and over the clip's own sound, then puts that on the
 * clip with its picture copied, never decoded.
 *
 * Join Windows (the voice pack) puts each seam where, in the second it shares
 * with the window before, the two takes sound most alike and are quietest —
 * a pause, usually — and crossfades there. The joined sound replaces the
 * clip's only inside the chosen lines, with short fades, as a one-window run's
 * Splice Sound does; everything else is the clip's own. Run by the page, not
 * picked.
 */

export const VOICE_JOIN_ID = "voice-join";
const WINDOWS_PARAM = "windows";

const graph: ComfyGraph = {
  video: {
    class_type: "LoadVideo",
    inputs: { file: "" },
    _meta: { title: "Load Video (the clip)" },
  },
  sound: {
    class_type: "LoadAudio",
    inputs: { audio: "" },
    _meta: { title: "Load Audio (the clip's sound)" },
  },
  join: {
    class_type: "SorantVoiceJoinWindows",
    // Each window brought to the clip's loudness where it replaces it: H3's
    // sound comes back louder than it went in. And only H3's voice is kept,
    // over the clip's own background: H3 redraws everything in its window,
    // and on a 122 s clip left the background under the lines about 18 dB
    // quieter than the clip's, so it dropped out at every line. H3's voice is
    // then rebuilt at studio quality inside the lines (ClearerVoice + Sidon),
    // which took its warble out: listener scores 2.61 to 3.26 on that clip.
    inputs: { original: ["sound", 0], windows: "[]", spans: "", fade: 0.04, seam_fade: 0.1, match_loudness: true, keep_background: true, polish: "repair" },
    _meta: { title: "Join Windows (the new sound, over the clip's)" },
  },
  soundtrack: {
    class_type: "SorantVoiceSoundtrack",
    inputs: { video: ["video", 0], audio: ["join", 0] },
    _meta: { title: "Replace Sound (the picture, with the new sound)" },
  },
  save_video: {
    class_type: "SaveVideo",
    inputs: { video: ["soundtrack", 0], filename_prefix: "video/voice_swap", format: "auto", codec: "auto" },
    _meta: { title: "Save Video" },
  },
};

/** One window's saved sound as the join reads it: the file, and where in the clip it starts. */
export interface JoinWindow {
  file: string;
  start: number;
}

export const voiceJoin: WorkflowDef = {
  id: VOICE_JOIN_ID,
  name: "Voice swap",
  description: "Joins a long clip's re-voiced windows and puts the sound on the clip.",
  // Separating the clip and every window: about 80 s on a 122 s clip.
  estimatedSeconds: 95,
  hasAudio: true,
  tool: true,
  graph,
  params: [
    {
      id: "source_video",
      label: "Clip",
      type: "video",
      default: "",
      required: true,
      targets: [
        { node: "video", input: "file" },
        { node: "sound", input: "audio" },
      ],
    },
    {
      id: WINDOWS_PARAM,
      label: "Windows",
      type: "written",
      default: "",
      // About 60 characters a window; a ten-minute clip is about 50.
      maxLength: 20_000,
      readBy: "finalize",
      targets: [],
    },
    {
      id: VOICE_PLAN_PARAM,
      label: "Whose voice changes",
      type: "speakers",
      default: "",
      on: ["source_video"],
      readBy: "finalize",
      targets: [],
    },
  ],
  finalize(graph, values) {
    let windows: JoinWindow[];
    try {
      windows = JSON.parse(String(values[WINDOWS_PARAM] || "[]")) as JoinWindow[];
    } catch {
      throw new ParamError("The windows to join are not a list this can read.", WINDOWS_PARAM);
    }
    const valid =
      Array.isArray(windows) &&
      windows.length > 0 &&
      windows.every(
        (w) =>
          typeof w?.file === "string" &&
          /^[\w\-./ ]+ \[output\]$/.test(w.file) &&
          !w.file.includes("..") &&
          typeof w.start === "number" &&
          w.start >= 0,
      );
    if (!valid) throw new ParamError("Every window needs a finished take before they can be joined.", WINDOWS_PARAM);
    graph.join.inputs.windows = JSON.stringify(windows.map(({ file, start }) => ({ file, start })));
    graph.join.inputs.spans = voiceSpans(values, String(values.source_video));
  },
  finalizeCases: [
    {
      name: "three windows, every voice",
      values: {
        source_video: "clip.mp4",
        [WINDOWS_PARAM]: JSON.stringify([
          { file: "audio/voice_window_00001_.flac [output]", start: 0 },
          { file: "audio/voice_window_00002_.flac [output]", start: 11.958 },
          { file: "audio/voice_window_00003_.flac [output]", start: 23.917 },
        ]),
      },
    },
    {
      name: "one speaker chosen",
      values: {
        source_video: "clip.mp4",
        [WINDOWS_PARAM]: JSON.stringify([{ file: "audio/voice_window_00001_.flac [output]", start: 0 }]),
        [VOICE_PLAN_PARAM]: JSON.stringify({
          source: "clip.mp4",
          duration: 30,
          segments: [{ start: 2, end: 5, speaker: "A", on: true }],
        }),
      },
    },
    { name: "nothing to join", values: { source_video: "clip.mp4" }, rejects: "finished take" },
    {
      name: "a window outside the output folder",
      values: { source_video: "clip.mp4", [WINDOWS_PARAM]: JSON.stringify([{ file: "../secret.flac [output]", start: 0 }]) },
      rejects: "finished take",
    },
  ],
};
