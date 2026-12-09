import { ParamError } from "@/lib/params";
import { LITERAL_PROMPT } from "./minimax-common";
import {
  MAX_SCRIPT_LINES,
  parseScript,
  SCRIPT_WORDS_PER_15S,
  SCRIPT_WORDS_PER_LINE,
  SCRIPT_PARAM,
  scriptTargets,
} from "./script-lines";
import { isSet, type ParamDef, type ParamTarget, type ParamValue } from "./types";

/**
 * The Lines box, for every graph that has the script's swaps (script-lines.ts).
 *
 * One definition because a multi-scene video sends a scene's lines to whichever
 * of these graphs renders it — Reference to Video, Text to Video for a scene
 * with nothing to build from, Extend for one that carries on — and its shot
 * names them only by placeholder. A graph without the box would hand H3 the
 * placeholder itself: the golf run of 2026-12-09 had a carried-on scene shout
 * `"{{LINE_2}} Sit!"`.
 */
export { SCRIPT_PARAM };

export function scriptParam(director: ParamTarget, group = "Prompt"): ParamDef {
  return {
    id: SCRIPT_PARAM,
    label: "Lines",
    type: "textarea",
    default: "",
    placeholder: "Gordon: Hey, it's me, Gordon Ramsay.\nGordon: Wishing you both the very best.",
    rows: 3,
    maxLength: 1200,
    hint: "Optional. What is said, one line per row — spoken exactly as written.",
    help: `Optional. What is said, one line per row — spoken exactly as written. Put a name and a colon first to say who says it. The rewrite stages the lines but cannot change a word of them. Short, complete sentences come out cleanest: about ${SCRIPT_WORDS_PER_LINE} words a line and ${SCRIPT_WORDS_PER_15S} for a 15 s clip. Longer gets slurred. Up to ${MAX_SCRIPT_LINES} lines.`,
    group,
    // Only the rewrite knows where the placeholders go. Written as typed, the
    // prompt is the script.
    hiddenBy: LITERAL_PROMPT,
    wordBudget: {
      secondsParam: "duration",
      perFifteen: SCRIPT_WORDS_PER_15S,
      perLine: SCRIPT_WORDS_PER_LINE,
      maxLines: MAX_SCRIPT_LINES,
    },
    targets: [director, ...scriptTargets(SCRIPT_PARAM)],
  };
}

/**
 * More lines than there are swaps. Refused rather than cut, because the ones
 * past the last swap would reach the model as bare placeholders.
 */
export function checkScriptLines(values: Record<string, ParamValue>): void {
  if (!isSet(values[LITERAL_PROMPT]) && parseScript(String(values[SCRIPT_PARAM] ?? "")).length > MAX_SCRIPT_LINES) {
    throw new ParamError(
      `Lines holds ${MAX_SCRIPT_LINES} lines at most — and a clip this long has room for far fewer.`,
      SCRIPT_PARAM,
    );
  }
}
