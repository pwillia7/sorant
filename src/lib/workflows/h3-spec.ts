// h3-spec 64283de5a7b4ddaa

// MiniMax H3's fixed numbers, the same file in gmbot
// (agent/lib/image-workflows/h3-spec.ts) and Soran't (src/lib/workflows/h3-spec.ts).
// Both build H3 graphs, and a clip only extends or joins when they agree.
// Change it in one, then run gmbot's `npm run h3:sync -- <the other checkout>`:
// it copies the file and stamps it. Both repos' checks refuse an unstamped edit.
// No imports: gmbot also runs it inside a workflow body.

/** Frames per second. Every graph encodes at this rate, and the frame maths is written against it. */
export const FPS = 24;

/**
 * Seconds to frames, as ComfyUI's expression: H3 takes 17k + 5 frames (5, 22,
 * 39 ... 124), so the count is snapped up to the next one. Python's `%`
 * takes the divisor's sign, JavaScript's doesn't: frameCountFor isn't a
 * transcription of this string, and must not become one.
 */
export const FRAME_EXPRESSION = (fps: number) =>
  `max(5, round(a * ${fps})) + (5 - (max(5, round(a * ${fps})) % 17)) % 17`;

/** The same count here. */
export function frameCountFor(seconds: number, fps = FPS): number {
  const raw = Math.max(5, Math.round(seconds * fps));
  const gap = 5 - (raw % 17);
  return raw + (gap - Math.floor(gap / 17) * 17);
}

/** The clip's real length, up to two thirds of a second over what was asked for. The director's shot times have to fit it. */
export function effectiveSeconds(seconds: number, fps = FPS): number {
  return frameCountFor(seconds, fps) / fps;
}

/**
 * Video tokens an extension carries over: 7, which is 22 frames (0.92 s). Not
 * free to change: H3's tokens hold 1, 4, 4, 4, 4 frames in groups of five, and a
 * cut has to start on a group. Every latent is 5k + 2 tokens long, so the last
 * 7 always do.
 */
export const TAIL_TOKENS = 7;
/** Frames those tokens decode to. */
export const TAIL_FRAMES = 22;
/** Audio-latent frames carried, at H3's 40 per second: 0.925 s, nearest the video's 0.917. The cut is along LatentCut's "x". */
export const TAIL_AUDIO = 37;
