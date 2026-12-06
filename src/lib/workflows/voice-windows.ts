import type { VoicePlan } from "./voice";

/**
 * How Voice swap's H3 choice cuts a clip into windows, shared by the graph
 * (voice-h3.ts), the chain that sends a long clip one window per run
 * (use-clip-chain.ts) and its join. Imports types only, so the browser can use
 * it.
 *
 * H3 makes at most about 15 s, so a clip is cut into windows of up to
 * WINDOW_FRAMES. A clip that fits one window is one run. A longer one goes as
 * a chain, one window per run — each run holds one window's frames and sound,
 * not the whole clip's, a failure costs one window, and Resume carries on —
 * and Join Windows lays their sound together at the end.
 *
 * Neighbouring windows overlap by OVERLAP_FRAMES, so both have made the sound
 * there and the seam can be put at the point in it where the two sound most
 * alike, usually a pause (the pack's sorant_voice/windows.py). With a voice
 * plan, the windows are also cut so each overlap lands on a gap between the
 * plan's stretches of speech where there is one near the end of a window:
 * a seam in a pause is inaudible, one inside a word is not.
 */

/** The rate everything is counted at: H3's. */
export const REVOICE_FPS = 24;
/** A full window: 12.96 s, the length every test ran at, on H3's 17k + 5 grid. */
export const WINDOW_FRAMES = 311;
/** The trained range's floor, for the last window of a long clip. */
export const MIN_WINDOW_FRAMES = 124;
/** H3's shortest length on its grid. */
export const SHORTEST_FRAMES = 22;
/** How much neighbouring windows share: a second, where the seam is chosen. */
export const OVERLAP_FRAMES = 24;
/**
 * The shortest a window is cut to so its overlap can land on a pause: 209
 * frames, 8.7 s. Below that the extra windows cost more than the seam saves.
 */
const SHORTEST_FOR_A_PAUSE = 209;
/**
 * Frames a clip may run past one window and still go as one: its last few
 * keep their own sound. A clip measured at 13.0 s is 312 frames, and two
 * windows for the last one would be absurd.
 */
const ONE_WINDOW_SLACK = 4;
/** A pause has to cover this much of an overlap to count: 150 ms. */
const PAUSE_SECONDS = 0.15;

/** One window: its first frame and how many, at 24 fps. Past the clip's end it is padded. */
export interface RevoiceWindow {
  start: number;
  frames: number;
}

/** H3's lengths run 5, 22, 39 … (17k + 5): `frames` rounded up onto it. */
export function onGridUp(frames: number): number {
  return 17 * Math.max(1, Math.ceil((frames - 5) / 17)) + 5;
}

/** The clip's length in frames, as the windows count it. */
export const clipFrames = (seconds: number) => Math.round(seconds * REVOICE_FPS);

/**
 * The pauses in a voice plan: where no stretch of anyone's speech is, in
 * seconds, from the start of the clip to its end.
 */
export function planPauses(plan: VoicePlan | null): Array<[number, number]> {
  if (!plan) return [];
  const speech = plan.segments
    .map((s) => [s.start, s.end] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  const pauses: Array<[number, number]> = [];
  let reach = 0;
  for (const [start, end] of speech) {
    if (start > reach) pauses.push([reach, start]);
    reach = Math.max(reach, end);
  }
  if (plan.duration > reach) pauses.push([reach, plan.duration]);
  return pauses;
}

/** Whether a pause covers at least PAUSE_SECONDS of [from, to) frames. */
function pauseIn(pauses: Array<[number, number]>, from: number, to: number): boolean {
  const a = from / REVOICE_FPS;
  const b = to / REVOICE_FPS;
  return pauses.some(([start, end]) => Math.min(end, b) - Math.max(start, a) >= PAUSE_SECONDS);
}

/**
 * The windows a clip of `seconds` is cut into: one when it fits (give or take
 * ONE_WINDOW_SLACK), rounded up onto H3's grid, the last few frames padded;
 * otherwise windows overlapping
 * by OVERLAP_FRAMES, each as long as the tested length or — when that puts the
 * overlap inside speech and a shorter one on the grid puts it in one of
 * `pauses` — that shorter one. The last is cut to what is left, rounded up,
 * and never shorter than the trained floor: a short tail is laid against the
 * clip's end, overlapping the window before by more. Empty for a clip shorter
 * than H3 can make.
 */
export function revoiceWindows(seconds: number, pauses: Array<[number, number]> = []): RevoiceWindow[] {
  const total = clipFrames(seconds);
  if (total < SHORTEST_FRAMES) return [];
  if (total <= WINDOW_FRAMES + ONE_WINDOW_SLACK) return [{ start: 0, frames: onGridUp(Math.min(total, WINDOW_FRAMES)) }];
  const windows: RevoiceWindow[] = [];
  let start = 0;
  for (;;) {
    const left = total - start;
    if (left <= WINDOW_FRAMES) {
      const frames = onGridUp(Math.max(left, MIN_WINDOW_FRAMES));
      windows.push({ start: left < MIN_WINDOW_FRAMES ? Math.max(0, total - frames) : start, frames });
      return windows;
    }
    let frames = WINDOW_FRAMES;
    if (!pauseIn(pauses, start + frames - OVERLAP_FRAMES, start + frames)) {
      for (let shorter = WINDOW_FRAMES - 17; shorter >= SHORTEST_FOR_A_PAUSE; shorter -= 17) {
        if (pauseIn(pauses, start + shorter - OVERLAP_FRAMES, start + shorter)) {
          frames = shorter;
          break;
        }
      }
    }
    windows.push({ start, frames });
    start += frames - OVERLAP_FRAMES;
  }
}

/**
 * What a chained window's run saves. The raw take is H3's sound for the whole
 * window — every voice, the music, the room, all redrawn — which is what the
 * join needs, since it keeps only the chosen lines. It is no preview of the
 * result, so the run also saves one: the take spliced over the window's own
 * sound inside the chosen lines, as the join will. The raw take's name ends
 * in "raw", which ranks it after the preview wherever a run's first output is
 * shown (see `collectOutputs`).
 */
export const PART_RAW_PREFIX = "audio/voice_part_raw";
export const PART_PREVIEW_PREFIX = "audio/voice_part";

/** Whether a saved file is a part's raw take: "voice_part_raw_…", or "voice_window_…" from 0.39.0 and 0.39.1, which saved nothing else. */
export function isRawPart(filename: string): boolean {
  return /^voice_part_raw_|^voice_window_/.test(filename);
}

/** A window's stretch of the clip, in seconds. */
export function windowRange(window: RevoiceWindow): [number, number] {
  return [window.start / REVOICE_FPS, (window.start + window.frames) / REVOICE_FPS];
}

/**
 * The chosen stretches that fall in [from, to), clipped to it and rounded to
 * the millisecond. `chosen` null means every stretch: then [from, to) itself.
 */
export function spansIn(chosen: number[][] | null, [from, to]: [number, number]): number[][] {
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return (chosen ?? [[from, to]])
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)])
    .filter(([a, b]) => b - a > 0.02)
    .map(([a, b]) => [round(a), round(b)]);
}

/**
 * A window as the param a chained run carries: "part/parts:start:frames".
 * `part` counts the windows run, which skip the ones with nothing chosen.
 */
export function windowValue(window: RevoiceWindow, part: number, parts: number): string {
  return `${part}/${parts}:${window.start}:${window.frames}`;
}

/** A window param read back, or null for a run of the whole clip. */
export function parseWindowValue(value: unknown): (RevoiceWindow & { part: number; parts: number }) | null {
  const match = /^(\d+)\/(\d+):(\d+):(\d+)$/.exec(String(value ?? ""));
  if (!match) return null;
  const [part, parts, start, frames] = match.slice(1).map(Number);
  if (part < 1 || part > parts || frames < SHORTEST_FRAMES || frames > WINDOW_FRAMES) return null;
  if ((frames - 5) % 17 !== 0) return null;
  return { part, parts, start, frames };
}
