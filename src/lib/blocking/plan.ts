// blocking/plan 38f3272810aede0f
// 3D blocking, part 1: the scene plan. A language model chooses in words (who,
// where on the stage, what happens, which view); every number is worked out in
// place.ts. The same files in gmbot (agent/lib/blocking) and Soran't
// (src/lib/blocking), copied and stamped by gmbot's `npm run h3:sync`.
// No imports from outside this folder: it also runs in a browser.

export const COLOURS: Record<string, string> = {
  red: "#c8202a", orange: "#e8761e", yellow: "#f0c419", green: "#2f8f46", teal: "#1f8f8f", blue: "#3264c8", navy: "#1f2a55", purple: "#6a2f96",
  lavender: "#b49adf", pink: "#eb78aa", brown: "#784b2d", black: "#1a1a1d", white: "#f5f5f2", grey: "#85888e", beige: "#dcc8a5", blonde: "#ebcd6e",
};
const HAIR_COLOURS = ["black", "brown", "blonde", "red", "grey", "white"];

/** Furniture and fixtures, as [width, height, depth] in metres. Anything else is a "block" with a size word. */
export const KINDS: Record<string, [number, number, number]> = {
  table: [1.5, 0.75, 0.9], "low table": [1.2, 0.45, 0.7], counter: [2.6, 1.05, 0.7], desk: [1.5, 0.75, 0.75], chair: [0.5, 0.9, 0.5], sofa: [2, 0.85, 0.9], bench: [1.8, 0.45, 0.5], booth: [2.2, 1.1, 1.9], bed: [1.6, 0.55, 2],
  shelf: [1.6, 1.9, 0.4], fridge: [0.8, 1.85, 0.7], stove: [0.8, 0.95, 0.7], grill: [1.1, 0.95, 0.6], bin: [0.4, 0.65, 0.4], door: [1, 2.1, 0.12], window: [1.6, 1.2, 0.08], sign: [1.8, 0.6, 0.08], stage: [4, 0.3, 2], car: [4.2, 1.45, 1.8], tree: [0.5, 4, 0.5], pillar: [0.6, 3.2, 0.6], lane: [1.2, 0.03, 5], rack: [0.8, 0.7, 0.8], block: [1, 1, 1],
};
export const SHAPES = ["ball", "box", "flat", "stick", "bottle"] as const;
const PROP_SIZES: Record<string, number> = { tiny: 0.07, small: 0.15, medium: 0.26, large: 0.45 };
export const COLUMNS = ["far left", "left", "centre", "right", "far right"] as const;
export const ROWS = ["front", "middle", "back"] as const;
export const SIDES = ["left of", "right of", "in front of", "behind", "at"] as const;
export const VIEWS = ["wide", "full", "medium", "close"] as const;
export const ANGLES = ["front", "from the left", "from the right", "low", "high"] as const;
export const CAMERA_MOVES = ["hold", "push in", "pull back", "follow"] as const;
export const PACES = ["creep", "walk", "run"] as const;

/** A place in words: beside something or someone, a square of the stage, or out of the picture. */
export type Spot = { side: (typeof SIDES)[number]; of: string } | { column: (typeof COLUMNS)[number]; row: (typeof ROWS)[number] } | { off: "left" | "right" };
export type SetPiece = { id: string; name: string; kind: string; colour: string; at: Spot };
export type Person = { id: string; name: string; look: string; hair: "short" | "long" | "curly" | "bun" | "bald" | "cap"; hairColour: string; top: string; bottom: string; height: "short" | "average" | "tall" | "child"; at: Spot; sits: boolean };
export type Prop = { id: string; name: string; shape: (typeof SHAPES)[number]; size: string; colour: string; heldBy?: string; on?: string };
export type Beat = {
  /** A new view starts here; absent, the shot goes on. */
  view?: { size: (typeof VIEWS)[number]; angle: (typeof ANGLES)[number]; of: string[]; camera: (typeof CAMERA_MOVES)[number] };
  moves: { who: string; to: Spot; pace: (typeof PACES)[number]; sits?: boolean }[];
  /** A prop changing hands or being picked up or put down: `to` is a person or a set piece. */
  gives: { prop: string; to: string }[];
  looks: { who: string; at: string }[];
  acting: { who: string; does: string }[];
  lines: { who: string; words: string; how: string }[];
};
export type ScenePlan = { place: string; style: string; outdoors: boolean; set: SetPiece[]; people: Person[]; props: Prop[]; beats: Beat[] };

export const propSize = (p: Prop): [number, number, number] => {
  const s = PROP_SIZES[p.size] ?? PROP_SIZES.small;
  return p.shape === "flat" ? [s * 1.3, s * 0.3, s * 1.3] : p.shape === "stick" ? [s * 0.25, s * 3, s * 0.25] : p.shape === "bottle" ? [s * 0.5, s * 1.4, s * 0.5] : [s, s, s];
};

export type Cast = { name: string; look: string }[];
export type PlanRequest = {
  idea: string;
  seconds: number;
  /** Who is in it, in <Picture N> order: they keep their name and look. */
  cast: Cast;
  /** Views to cut between; 1 is one unbroken shot. */
  shots: number;
  /** The exact words, in order. */
  lines: { who: string; words: string }[];
};

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24) || "x";
/** The ids the cast goes by in the plan, in order. */
export function castIds(cast: Cast): string[] {
  const seen = new Set<string>();
  return cast.map((c) => { let id = slug(c.name); while (seen.has(id)) id += "2"; seen.add(id); return id; });
}

const str = { type: "string" };
const oneOf = (values: readonly string[]) => ({ type: "string", enum: [...values] });
const list = (items: object, minItems = 0, maxItems = 12) => ({ type: "array", items, minItems, maxItems });
const obj = (properties: Record<string, object>, optional: string[] = []) => ({ type: "object", properties, required: Object.keys(properties).filter((k) => !optional.includes(k)), additionalProperties: false });
const SPOT = { anyOf: [obj({ side: oneOf(SIDES), of: str }), obj({ column: oneOf(COLUMNS), row: oneOf(ROWS) }), obj({ off: oneOf(["left", "right"]) })] };

/**
 * JSON schema for a server that can hold the model to it (llama.cpp's
 * response_format). The number of views is the request's: left to itself, the
 * local model wrote one view for a clip that needed four. A single take has one
 * view, for the whole scene.
 */
export function planSchema(r: PlanRequest) {
  const view = obj({ size: oneOf(VIEWS), angle: oneOf(ANGLES), of: list(str, 1, 6), camera: oneOf(CAMERA_MOVES) });
  const one = r.shots === 1;
  return obj({
    place: str, style: str, outdoors: { type: "boolean" },
    set: list(obj({ id: str, name: str, kind: oneOf(Object.keys(KINDS)), colour: oneOf(Object.keys(COLOURS)), at: SPOT }), 1, 6),
    people: list(obj({ id: str, name: str, look: str, hair: oneOf(["short", "long", "curly", "bun", "bald", "cap"]), hairColour: oneOf(HAIR_COLOURS), top: oneOf(Object.keys(COLOURS)), bottom: oneOf(Object.keys(COLOURS)), height: oneOf(["short", "average", "tall", "child"]), at: SPOT, sits: { type: "boolean" } }), Math.max(1, r.cast.length), 6),
    props: list(obj({ id: str, name: str, shape: oneOf(SHAPES), size: oneOf(Object.keys(PROP_SIZES)), colour: oneOf(Object.keys(COLOURS)), heldBy: str, on: str }, ["heldBy", "on"]), 0, 5),
    ...(one ? { view } : {}),
    beats: list(obj({
      ...(one ? {} : { view }),
      moves: list(obj({ who: str, to: SPOT, pace: oneOf(PACES), sits: { type: "boolean" } }, ["sits"]), 0, 5),
      gives: list(obj({ prop: str, to: str }), 0, 3),
      looks: list(obj({ who: str, at: str }), 0, 6),
      acting: list(obj({ who: str, does: str }), 1, 6),
      lines: list(obj({ who: str, words: str, how: str }), 0, r.lines.length),
    }), one ? 2 : r.shots, one ? 4 : r.shots),
  });
}

export const PLANNER_SYSTEM = `You plan how a short video scene is staged. You choose in words; a program works out every coordinate, path, camera position and cut time from your choices. Never write numbers for positions.

Think of a theatre stage seen from the front. The camera is always on the front side. "left" and "right" are screen left and screen right. "front" is near the camera, "back" is by the back wall.

Return one JSON object:

place: one sentence on the real place, its light and time of day.
style: one short sentence on the kind of footage.
outdoors: true or false.
set: the 2 to 6 fixed things that make the place readable. "kind" sets the size and shape; a "booth" is a table with a seat on both sides, in one piece; the floor, a wall or an area is not a thing. Things nobody uses go in the back row. Leave the middle free for people.
people: everybody in the video, the given people first, with the ids you are given. "look": what they look like and wear; copy a given look word for word. "hair", "hairColour", "top" and "bottom" match the look. Two people never share a "top" colour. "at": where they are when the video starts; someone who comes in later starts "off". "sits": only when their spot is a chair, sofa, bench, booth or bed: {"side":"at","of":"<its id>"}.
props: only things that are held or change hands. Give exactly one of "heldBy" (a person) and "on" (a set piece, or another prop it sits on, like a cherry on a cake).
beats: what happens, in order. Each beat is one step of the story:
  view: the camera for a new shot. Leave it out and the shot before goes on. "of": everyone who must be seen. "size": wide shows the place and whole people, full whole people, medium from the waist, close head and shoulders. "camera": hold, push in, pull back, or follow someone who walks.
  moves: who goes where, and how fast. People who stay put are not listed. Going "off" leaves the picture.
  gives: a prop passing to a person or put on a set piece. The person who has it brings it: the program walks them close enough. To take a prop from a table, give it "to" the person who takes it.
  looks: who looks at whom or what, when it matters.
  acting: one entry for EVERY person in the view: one or two sentences on what each hand does, how they stand or move, where they look and what their face does. Everybody does something different. It must agree with moves, gives and looks. Name people, never "he" alone. No camera words here.
  lines: who says what, word for word, and how.

Places: {"side":"left of","of":"table"}, {"column":"right","row":"middle"} or {"off":"left"}. "of" is an id from set or people.

Rules:
- The idea is fixed. If somebody does not notice something, they never look at it. Do not add a reaction, a reveal or an ending of your own.
- First view: everyone who is there and the place. Middle views: one step of the story each. Last view: how it ends. The step the idea turns on gets a view of its own.
- Two views in a row differ in size or angle.
- A prop that changes hands is seen by the camera in that beat, with both people in "of".`;

/** The request, with an example the first time: small models copy a shape better than they follow a rule. */
export function plannerPrompt(r: PlanRequest): string {
  const ids = castIds(r.cast);
  return [
    `THE IDEA\n${r.idea}`,
    r.cast.length ? `THE GIVEN PEOPLE, by id\n${r.cast.map((c, i) => `${ids[i]}: ${c.name}, ${c.look}`).join("\n")}` : "Nobody is given: invent the people the idea needs.",
    r.lines.length ? `SPOKEN LINES, word for word, in this order, and no others\n${r.lines.map((l) => `${l.who}: ${l.words}`).join("\n")}` : `Nobody speaks: every "lines" is empty.`,
    r.shots === 1
      ? `LENGTH\n${r.seconds.toFixed(1)} seconds, ONE unbroken shot: one "view" for the whole scene, beside "beats", and no view in a beat. Use 2 to 4 beats.`
      : `LENGTH\n${r.seconds.toFixed(1)} seconds, exactly ${r.shots} views: ${r.shots} beats, each with a "view".`,
    "Return only the JSON object.",
  ].join("\n\n");
}

/** What only the model can put right. Everything else is repaired here or worked out in place.ts. */
export function readPlan(text: string, r: PlanRequest): { plan: ScenePlan; repairs: string[] } | { errors: string[] } {
  let raw: any;
  try {
    raw = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return { errors: ["The answer was not one complete JSON object."] };
  }
  const errors: string[] = [];
  const repairs: string[] = [];
  const arr = (v: unknown): any[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
  const pick = <T extends string>(v: unknown, from: readonly T[], or: T): T => (from.includes(v as T) ? (v as T) : or);
  const ids = castIds(r.cast);

  const set: SetPiece[] = arr(raw.set).slice(0, 9).map((s) => ({ id: slug(String(s.id ?? s.name)), name: String(s.name ?? s.id), kind: s.kind in KINDS ? s.kind : "block", colour: pick(s.colour, Object.keys(COLOURS), "grey"), at: s.at }));
  const given = arr(raw.people);
  const people: Person[] = given.slice(0, 6).map((p) => {
    const id = slug(String(p.id ?? p.name));
    const i = ids.includes(id) ? ids.indexOf(id) : r.cast.findIndex((c) => slug(c.name) === slug(String(p.name)));
    return { id: i >= 0 ? ids[i] : id, name: i >= 0 ? r.cast[i].name : String(p.name ?? p.id), look: i >= 0 ? r.cast[i].look : String(p.look ?? "a person"), hair: pick(p.hair, ["short", "long", "curly", "bun", "bald", "cap"] as const, "short"), hairColour: pick(p.hairColour, HAIR_COLOURS, "brown"), top: pick(p.top, Object.keys(COLOURS), "grey"), bottom: pick(p.bottom, Object.keys(COLOURS), "navy"), height: pick(p.height, ["short", "average", "tall", "child"] as const, "average"), at: p.at, sits: Boolean(p.sits) };
  });
  ids.forEach((id, i) => { if (!people.some((p) => p.id === id)) errors.push(`${r.cast[i].name} (id "${id}") is missing from people.`); });
  // The cast comes first and in order: their place in the list is their <Picture N>.
  people.sort((a, b) => (ids.indexOf(a.id) + 1 || 99) - (ids.indexOf(b.id) + 1 || 99));
  // Colours are only labels on the dolls, so a clash is ours to solve.
  const free = ["yellow", "green", "red", "blue", "orange", "purple", "teal", "pink", "lavender", "beige", "white", "brown"];
  people.forEach((p, i) => {
    if (!people.slice(0, i).some((q) => q.top === p.top)) return;
    const next = free.find((c) => !people.some((q) => q.top === c));
    if (next) { repairs.push(`${p.id}: label colour ${p.top} was taken, ${next} instead`); p.top = next; }
  });

  // A booth is one piece with its table: a second booth, or a table beside it, is the same one.
  const booth = set.find((o) => o.kind === "booth"), same = new Map<string, string>();
  if (booth) for (const o of [...set]) if (o !== booth && (o.kind === "booth" || (o.kind === "table" && set.filter((x) => x.kind === "booth" || x.kind === "table").length < 4))) { same.set(o.id, booth.id); same.set(slug(o.name), booth.id); set.splice(set.indexOf(o), 1); repairs.push(`set: ${o.id} is part of ${booth.id}`); }
  if (booth && same.has(slug(String((booth.at as any)?.of)))) booth.at = { column: "centre", row: "middle" };
  const whoIs = (v: unknown) => { const s = slug(String(v)); return people.find((p) => p.id === s || slug(p.name) === s)?.id; };
  const setIs = (v: unknown) => { const s = same.get(slug(String(v))) ?? slug(String(v)); return set.find((o) => o.id === s || slug(o.name) === s)?.id; };
  const spot = (v: any, at: string, self?: string): Spot => {
    if (v?.off === "left" || v?.off === "right") return { off: v.off };
    if (v?.of !== undefined) {
      const of = whoIs(v.of) ?? setIs(v.of);
      if (of && of !== self) return { side: pick(v.side, SIDES, "in front of"), of };
      errors.push(`${at}: "${v.of}" is not an id from set or people.`);
    }
    return { column: pick(v?.column, COLUMNS, "centre"), row: pick(v?.row, ROWS, "middle") };
  };
  // Furniture beside something that isn't there ("the room") just goes to the back.
  for (const s of set) s.at = (s.at as any)?.of !== undefined && !whoIs((s.at as any).of) && !setIs((s.at as any).of) ? { column: (s.at as any).side === "right of" ? "right" : "left", row: "back" } : spot(s.at, `set ${s.id}`, s.id);
  for (const p of people) p.at = spot(p.at, `people ${p.id}`, p.id);

  const rawProps = arr(raw.props).slice(0, 5);
  const props: Prop[] = rawProps.map((p) => {
    const heldBy = p.heldBy !== undefined ? whoIs(p.heldBy) : undefined;
    const under = heldBy ? undefined : rawProps.find((q) => q !== p && [slug(String(q.id)), slug(String(q.name))].includes(slug(String(p.on))));
    const on = p.on !== undefined ? (setIs(p.on) ?? (under && slug(String(under.id ?? under.name)))) : undefined;
    if (!heldBy && !on) errors.push(`prop ${p.id}: needs "heldBy" (a person's id) or "on" (an id from set or props).`);
    return { id: slug(String(p.id ?? p.name)), name: String(p.name ?? p.id), shape: /\bball\b/i.test(String(p.name)) ? "ball" : pick(p.shape, SHAPES, "box"), size: p.size in PROP_SIZES ? p.size : "small", colour: pick(p.colour, Object.keys(COLOURS), "white"), ...(heldBy ? { heldBy } : { on }) };
  });
  // What lies on another prop is small next to it, whatever size the plan gave it: a "medium" cherry came out as a red football beside the cake.
  const sizes = Object.keys(PROP_SIZES);
  for (const p of props) {
    if (/\b(?:cherry|grape|olive|coin|ring|button|pill|key|marble)\b/i.test(p.name) && p.size !== "tiny") { repairs.push(`${p.id} is tiny, not ${p.size}`); p.size = "tiny"; }
    const under = props.find((q) => q.id === p.on);
    if (under && sizes.indexOf(p.size) >= sizes.indexOf(under.size)) { p.size = sizes[Math.max(0, sizes.indexOf(under.size) - 1)]; if (p.size === under.size) under.size = "small"; repairs.push(`${p.id} is smaller than ${under.id}`); }
  }
  // A ring of props resting on each other would never land anywhere.
  for (const p of props) { const seen = new Set([p.id]); for (let q = props.find((x) => x.id === p.on); q; q = props.find((x) => x.id === q!.on)) if (seen.has(q.id)) { errors.push(`prop ${p.id}: it can't rest on itself.`); break; } else seen.add(q.id); }
  const propIs = (v: unknown) => { const s = slug(String(v)); return props.find((o) => o.id === s || slug(o.name) === s)?.id; };

  // A single take's view stands beside the beats (planSchema).
  if (raw.view && Array.isArray(raw.beats) && raw.beats[0] && !raw.beats[0].view) raw.beats[0].view = raw.view;
  const beats: Beat[] = arr(raw.beats).slice(0, 8).map((b, i) => {
    const n = `beat ${i + 1}`;
    const known = <T>(rows: any[], key: string, make: (row: any, id: string) => T): T[] => rows.flatMap((row) => { const id = whoIs(row[key]); if (!id) errors.push(`${n}: "${row[key]}" is not a person's id.`); return id ? [make(row, id)] : []; });
    return {
      ...(b.view ? { view: { size: pick(b.view.size, VIEWS, "medium"), angle: pick(b.view.angle, ANGLES, "front"), of: [...new Set((Array.isArray(b.view.of) ? b.view.of : []).map(whoIs).filter(Boolean) as string[])], camera: pick(b.view.camera, CAMERA_MOVES, "hold") } } : {}),
      moves: known(arr(b.moves), "who", (m, who) => ({ who, to: spot(m.to, `${n}, ${who}`, who), pace: pick(m.pace, PACES, "walk"), sits: Boolean(m.sits) })),
      gives: arr(b.gives).flatMap((g) => { const prop = propIs(g.prop); const to = whoIs(g.to) ?? setIs(g.to); if (!prop) errors.push(`${n}: "${g.prop}" is not a prop's id.`); if (!to) errors.push(`${n}: "${g.to}" is not an id from people or set.`); return prop && to ? [{ prop, to }] : []; }),
      looks: arr(b.looks).flatMap((l) => { const who = whoIs(l.who); const at = whoIs(l.at) ?? setIs(l.at) ?? propIs(l.at); return who && at && who !== at ? [{ who, at }] : []; }),
      acting: known(arr(b.acting), "who", (a, who) => ({ who, does: String(a.does ?? "").trim() })),
      lines: known(arr(b.lines), "who", (l, who) => ({ who, words: String(l.words ?? "").trim(), how: String(l.how ?? "").trim() })),
    };
  });
  if (!beats.length) return { errors: [...errors, "beats is empty."] };
  // Furniture nobody uses stands at the back, out of everyone's way.
  const used = new Set([...people.map((p) => p.at), ...beats.flatMap((b) => b.moves.map((m) => m.to))].flatMap((at) => ("of" in at ? [at.of] : [])).concat(props.flatMap((p) => (p.on ? [p.on] : [])), beats.flatMap((b) => b.gives.map((g) => g.to))));
  for (const o of set) if (!used.has(o.id) && !("column" in o.at && o.at.row === "back")) o.at = { column: "column" in o.at ? o.at.column : "side" in o.at && o.at.side === "right of" ? "far right" : "off" in o.at ? (o.at.off === "left" ? "far left" : "far right") : "far left", row: "back" };
  if (!beats[0].view) { beats[0].view = { size: "wide", angle: "front", of: people.map((p) => p.id), camera: "hold" }; repairs.push("the first beat had no view: a wide one of everybody"); }

  // One unbroken shot is the user's word, not the model's.
  if (r.shots === 1 && beats.some((b, i) => i && b.view)) {
    beats[0].view.of = [...new Set(beats.flatMap((b) => b.view?.of ?? []))];
    beats.slice(1).forEach((b) => delete b.view);
    if (beats.some((b) => b.moves.length)) beats[0].view.camera = "follow";
    repairs.push("one unbroken shot: later views dropped");
  }
  // Beats enough but views missing: the usual run of sizes, showing whoever acts.
  if (r.shots > 1 && beats.length >= r.shots - 1 && beats.length <= r.shots + 1 && beats.some((b) => !b.view)) {
    beats.forEach((b, i) => (b.view ??= { size: (["wide", "medium", "full", "medium"] as const)[i % 4], angle: (["front", "from the left", "front", "from the right"] as const)[i % 4], of: [...new Set(b.acting.map((a) => a.who))], camera: "hold" }));
    repairs.push("beats without a view got one");
  }
  const views = beats.filter((b) => b.view).length;
  if (r.shots > 1 && (views < Math.max(2, r.shots - 1) || views > r.shots + 1)) errors.push(`There are ${views} views; plan exactly ${r.shots}.`);

  // Who has what, followed beat by beat. A prop put where it already is, is nothing.
  const has = new Map(props.map((p) => [p.id, p.heldBy ?? p.on]));
  let view = beats[0].view!;
  beats.forEach((b, i) => {
    if (b.view) view = b.view;
    b.gives = b.gives.filter((g) => has.get(g.prop) !== g.to);
    // Things don't move by themselves: from one table to another with nobody carrying it is dropped.
    const personal = (id?: string): boolean => people.some((p) => p.id === id) || (props.some((p) => p.id === id) && personal(has.get(id!)));
    b.gives = b.gives.filter((g) => personal(has.get(g.prop)) || personal(g.to) || (repairs.push(`beat ${i + 1}: nobody moves ${g.prop}, so it stays`), false));
    for (const g of b.gives) {
      for (const id of [has.get(g.prop), g.to]) if (id && people.some((p) => p.id === id) && !view.of.includes(id)) { view.of.push(id); repairs.push(`beat ${i + 1}: ${id} joins the view, a prop changes hands there`); }
      has.set(g.prop, g.to);
    }
    for (const l of b.lines) if (!view.of.includes(l.who)) { view.of.push(l.who); repairs.push(`beat ${i + 1}: ${l.who} joins the view, to speak`); }
    if (!view.of.length) view.of.push(...b.acting.map((a) => a.who));
    if (!view.of.length) errors.push(`beat ${i + 1}: the view shows nobody.`);
    // In a beat that goes on with the last view, whoever isn't mentioned carries on.
    if (b.view)
      for (const id of [...view.of]) {
        if (b.acting.some((a) => a.who === id && a.does.length > 8)) continue;
        // Somebody nobody directed isn't needed in the view, unless they do something in it.
        if (view.of.length > 1 && !b.lines.some((l) => l.who === id) && !b.gives.some((g) => g.to === id || has.get(g.prop) === id) && !b.moves.some((m) => m.who === id)) { view.of.splice(view.of.indexOf(id), 1); repairs.push(`beat ${i + 1}: ${id} leaves the view, nobody directed them`); }
        else errors.push(`beat ${i + 1}: no acting for ${id}, who is in the view.`);
      }
  });

  const said = beats.flatMap((b) => b.lines);
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!r.lines.length && said.length) { beats.forEach((b) => (b.lines = [])); repairs.push("invented lines dropped"); }
  else if (r.lines.length) {
    if (said.length !== r.lines.length || said.some((l, i) => plain(l.words) !== plain(r.lines[i].words))) errors.push(`The lines must be exactly these, once each, in this order: ${r.lines.map((l) => `${l.who}: "${l.words}"`).join(" ")}`);
    else said.forEach((l, i) => (l.words = r.lines[i].words));
  }
  if (errors.length) return { errors: [...new Set(errors)] };
  return { plan: { place: String(raw.place ?? "").trim(), style: String(raw.style ?? "").trim(), outdoors: Boolean(raw.outdoors), set, people, props, beats }, repairs };
}

export const repairPrompt = (errors: string[]) => `Your plan can't be used yet:\n- ${errors.slice(0, 12).join("\n- ")}\n\nReturn the whole corrected JSON object. Change only what these ask for.`;
