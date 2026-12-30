// h3-shot-plan 2777706359392a82
/**
 * The last thing a scene-building H3 director reads about its shots: how many,
 * where the cuts go, and how each one is laid out.
 *
 * The same rules inside the long instruction were mostly missed by the local
 * director (Qwen3.8-27B, 2026-12-29): 2 shots where 4 were wanted, twice out of
 * two. At the very end, with an exact number and a worked example, it wrote all
 * 4 or 5, four times out of four. It still cut a clip the user had asked for as
 * "one continuous take", so that choice is made here, by code, from the user's
 * own words.
 *
 * The same file in gmbot (image-workflows/h3-shot-plan.ts) and Soran't (workflows/shot-plan.ts): gmbot's `npm run h3:sync`.
 */

const ONE_TAKE =
  /\b(?:one|single)[ -](?:long |continuous |unbroken |uninterrupted )*take\b|\b(?:continuous|unbroken|uninterrupted|uncut)(?: long)? (?:take|shot)\b|\bin (?:one|a single) shot\b|\b(?:no|without(?: any)?) cuts\b|\b(?:fixed|static|locked[- ]off|security|surveillance|doorbell|dash) ?cam(?:era)?\b|\b(?:phone|cell ?phone|smartphone|cctv|security) (?:footage|video|clip)\b|\bfilmed on (?:a|an|my|his|her|their) (?:i?phone|smartphone)\b/i;

/** The user (or a scene planner) already wrote the shots. */
const OWN_SHOTS = /\bshot (?:\d|one|two|three)\b|\bcuts? (?:back )?to\b(?! (?:pieces|shreds|size|ribbons))/i;

export type ShotMode = "one" | "own" | "planned";

export function shotMode(prompt: string): ShotMode {
  if (ONE_TAKE.test(prompt)) return "one";
  if (OWN_SHOTS.test(prompt)) return "own";
  return "planned";
}

/** Shots of roughly two to three seconds. Under 6 s there is room for one. */
export const shotCount = (seconds: number): number => (seconds < 6 ? 1 : seconds < 8 ? 3 : seconds < 11 ? 4 : 5);

const clock = (seconds: number) => `00:${seconds.toFixed(3).padStart(6, "0")}`;

const LAYOUT = `What the user says is fixed. If somebody does not notice something, they do not notice it in any shot. Do not add a reaction, a reveal or an ending that changes the idea, and check the last shot for one.

Lay out every shot like this, in full sentences:

1. The framing, and what is behind the people from this side. Everyone who matters to the shot has their whole head in the frame, so with three or more standing people use a wide or full shot. Only a close shot of a thing or of hands leaves faces out, and then it shows nothing else.
2. Who is in frame and where: screen left, centre or right, and who or what they face.
3. Then one or two sentences for each person in frame, one person at a time: what each hand does, how they stand or move, where they look, what their face does. No two people do the same thing. Nobody is only "watching".
4. The camera move, or that it holds.

A thing no picture shows has no label: write "the purple ball", never a <Picture> number for it.`;

const EXAMPLE = `Two shots from a different video, to show the layout and the amount of detail:

[Shot 2] At 00:02.400, the camera cuts to a medium two-shot across the café table, the rainy window behind them. The waiter stands on screen left, facing the woman, who sits on screen right. The waiter bends at the waist and lowers the full cup with his right hand, his left hand flat behind his back, his eyes on the rim and his lips pressed tight. The woman keeps typing with her left hand and reaches out blindly with her right, her eyes still on her laptop. The camera holds a static shot.
[Shot 3] At 00:04.700, the camera cuts to a close shot from beside the laptop, the counter and its lamps behind them. The woman is on screen right, the waiter's apron on screen left. Her knuckles catch the cup and tip it; she snatches both hands up to her shoulders and her mouth falls open. The waiter drops to one knee and throws his cloth over the keyboard with both hands, his eyes squeezed shut. The camera pushes in with small amplitude at fast speed.`;

const CHECK_ONE = `Before you return it, check that every person in frame has their own description of movement.`;
const CHECK_MANY = `Before you return it, count the shots, and check that every person has their own description of movement in every shot they are in.`;

export function shotPlanBlock(seconds: number, prompt: string): string {
  const mode = shotMode(prompt);
  const head = "THE SHOTS OF THIS VIDEO";
  if (mode === "one")
    return [head, "The user asked for one unbroken shot. Write exactly one shot, [Shot 1], with no cut anywhere. Time what happens inside it instead.", LAYOUT, CHECK_ONE].join("\n\n");
  if (mode === "own")
    return [head, "The user has laid out the shots. Keep theirs: the same number, order and content, with cut times that fit the length.", LAYOUT, EXAMPLE, CHECK_MANY].join("\n\n");
  const n = shotCount(seconds);
  if (n === 1)
    return [head, "This video is short: write one shot, or two when the ending needs a view the first shot cannot give.", LAYOUT, CHECK_ONE].join("\n\n");
  const cuts = Array.from({ length: n - 1 }, (_, i) => clock(Math.round(((seconds * (i + 1)) / n) * 10) / 10));
  return [
    head,
    `Write exactly ${n} shots, [Shot 1] to [Shot ${n}]. Cut at about ${cuts.join(", ")}; move a cut by up to a second to land on the action. Use one shot instead only when the idea is a single view or mood in which nothing happens.`,
    "Split the user's idea over the shots before you write: the first shows everyone and the place, the middle ones each carry one step of what happens, the last shows how it ends. The step the idea turns on gets a shot of its own.",
    "Keep the steps in the order they happen. A cause is seen, finished, before anyone reacts to it: the vase breaks in one shot, and only a later shot, or a later sentence, shows somebody laughing or clapping at it. Nothing the idea turns on happens in the first shot beside the introductions, and whoever does it is in frame, with the thing in their hands, while they do it.",
    LAYOUT,
    EXAMPLE,
    CHECK_MANY,
  ].join("\n\n");
}
