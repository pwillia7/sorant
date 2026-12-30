// blocking/place 8ea880ad299e66b6
// 3D blocking, part 2: code places. Turns a plan in words (plan.ts) into metres,
// seconds and cameras. Deterministic: the same plan always gives the same scene.
// x is screen right, y up, z toward the camera side; the back wall is at -z.
import { type Beat, KINDS, propSize, type ScenePlan, type SetPiece, type Spot } from "./plan";

export type V3 = [number, number, number];
export type Box = { set: string; min: V3; max: V3; colour: string; shape: "box" | "cylinder" | "sphere" };
type Move = { from: number; to: number; points: [number, number][] };
export type Actor = { id: string; height: number; start: [number, number]; moves: Move[]; sits: [number, number][]; /** Facing in degrees (0 = the camera side, 90 = screen right), FACE_HZ a second. */ facing: number[] };
export type Track = { id: string; size: V3; /** Who or what has it from `at` on. */ keys: { at: number; by?: string; rest?: V3; /** On top of another prop. */ on?: string }[] };
export type CameraKey = { at: number; pos: V3; target: V3 };
export type Shot = { from: number; to: number; of: string[]; beats: number[]; size: string; camera: string; /** Vertical, degrees. */ fov: number; keys: CameraKey[]; sway: number };
export type Blocking = { seconds: number; aspect: number; room: { width: number; back: number; height: number; outdoors: boolean }; boxes: Box[]; actors: Actor[]; props: Track[]; shots: Shot[]; beats: { from: number; to: number }[]; lines: { who: string; words: string; how: string; from: number; to: number; beat: number }[]; gives: { at: number; prop: string; from: string; to: string }[] };

export const FACE_HZ = 12;
const HEIGHTS = { short: 1.6, average: 1.72, tall: 1.86, child: 1.25 };
const COLUMN_X = { "far left": -2.7, left: -1.4, centre: 0, right: 1.4, "far right": 2.7 };
const ROW_Z = { front: 0.9, middle: 0, back: -1.3 };
const OFF_X = 4.6;
export const STAGE_X = 3.7;
const BACK_WALL = -3.6;
const SPEED = { creep: 0.75, walk: 1.35, run: 3 };
const HAND_OVER = 0.72;
const SEATS = ["chair", "sofa", "bench", "booth", "bed"];
const ON_WALL = ["window", "sign"];
export const HEAD = 0.13;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const ease = (u: number) => u * u * (3 - 2 * u);
const deg = (r: number) => (r * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;
const turn = (a: number, b: number) => ((b - a + 540) % 360) - 180;
const dist = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);

type Placed = { piece: SetPiece; size: V3; x: number; y: number; z: number; /** Which way a seat faces. */ faces: number };

/** Where the fixed things stand: no two overlap, and what hangs on a wall does. */
function placeSet(plan: ScenePlan): Map<string, Placed> {
  const done = new Map<string, Placed>();
  const place = (s: SetPiece, trail: string[]): Placed => {
    const had = done.get(s.id);
    if (had) return had;
    const size = [...KINDS[s.kind]] as V3;
    let x = 0, y = 0, z = 0, faces = 0;
    const other = "of" in s.at ? plan.set.find((o) => o.id === (s.at as { of: string }).of) : undefined;
    if (other && !trail.includes(other.id)) {
      const o = place(other, [...trail, s.id]);
      const side = (s.at as { side: string }).side;
      if (side === "at" && size[0] <= o.size[0] && size[2] <= o.size[2] && !SEATS.includes(s.kind) && o.size[1] < 1.3) [x, y, z] = [o.x + o.size[0] / 4, o.y + o.size[1], o.z];
      else {
        x = o.x + (side === "left of" ? -1 : side === "right of" ? 1 : 0) * (o.size[0] / 2 + size[0] / 2 + 0.12);
        z = o.z + (side === "behind" ? -1 : side === "in front of" || side === "at" ? 1 : 0) * (o.size[2] / 2 + size[2] / 2 + 0.12);
        if (s.kind === "chair") faces = side === "left of" ? 90 : side === "right of" ? -90 : side === "behind" ? 0 : 180;
      }
    } else if ("column" in s.at) {
      x = COLUMN_X[s.at.column] * 1.15;
      z = s.at.row === "back" ? BACK_WALL + size[2] / 2 + 0.1 : ROW_Z[s.at.row] + (s.at.row === "front" ? 0.3 : -0.2);
    } else if ("off" in s.at) x = s.at.off === "left" ? -3.4 : 3.4;
    if (ON_WALL.includes(s.kind)) [y, z] = [1.55, BACK_WALL + 0.08];
    if (s.kind === "lane") z = BACK_WALL + size[2] / 2;
    const me: Placed = { piece: s, size, x, y, z, faces };
    // Slide along the row to the nearest free place, then one row back.
    const hits = () => [...done.values()].some((o) => o.y < y + size[1] && y < o.y + o.size[1] && size[1] > 0.1 && o.size[1] > 0.1 && Math.abs(o.x - me.x) < (o.size[0] + size[0]) / 2 + 0.05 && Math.abs(o.z - me.z) < (o.size[2] + size[2]) / 2 + 0.05);
    const [x0, z0] = [x, z];
    search: for (const dz of [0, -0.8, 0.8]) for (let i = 0; i < 24; i++) {
      me.x = clamp(x0 + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 0.3, -4.4, 4.4);
      me.z = Math.max(BACK_WALL + size[2] / 2 + 0.05, z0 + dz);
      if (!hits()) break search;
    }
    done.set(s.id, me);
    return me;
  };
  for (const s of plan.set) place(s, []);
  return done;
}

function boxesOf(p: Placed, colour: string): Box[] {
  const [w, h, d] = p.size;
  const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, shape: Box["shape"] = "box"): Box => ({ set: p.piece.id, colour, shape, min: [p.x + x0, p.y + y0, p.z + z0], max: [p.x + x1, p.y + y1, p.z + z1] });
  const seat = 0.45;
  switch (p.piece.kind) {
    case "table": case "low table": case "desk":
      return [box(-w / 2, w / 2, h - 0.07, h, -d / 2, d / 2), box(-w * 0.12, w * 0.12, 0, h - 0.07, -d * 0.12, d * 0.12)];
    case "chair": {
      const back = p.faces === 90 ? box(-w / 2, -w / 2 + 0.07, seat, h, -d / 2, d / 2) : p.faces === -90 ? box(w / 2 - 0.07, w / 2, seat, h, -d / 2, d / 2) : p.faces === 180 ? box(-w / 2, w / 2, seat, h, d / 2 - 0.07, d / 2) : box(-w / 2, w / 2, seat, h, -d / 2, -d / 2 + 0.07);
      return [box(-w / 2, w / 2, 0, seat, -d / 2, d / 2), back];
    }
    case "sofa": return [box(-w / 2, w / 2, 0, seat, -d / 2, d / 2), box(-w / 2, w / 2, seat, h, -d / 2, -d / 2 + 0.2)];
    case "booth": return [box(-w / 2 + 0.72, w / 2 - 0.72, 0.68, 0.75, -d / 2, d / 2), box(-w / 2, -w / 2 + 0.6, 0, seat, -d / 2, d / 2), box(-w / 2, -w / 2 + 0.12, seat, h, -d / 2, d / 2), box(w / 2 - 0.6, w / 2, 0, seat, -d / 2, d / 2), box(w / 2 - 0.12, w / 2, seat, h, -d / 2, d / 2)];
    case "tree": return [box(-0.14, 0.14, 0, 1.9, -0.14, 0.14, "cylinder"), box(-1, 1, 1.8, 3.6, -0.9, 0.9, "sphere")];
    case "pillar": case "bin": return [box(-w / 2, w / 2, 0, h, -d / 2, d / 2, "cylinder")];
    case "car": return [box(-w / 2, w / 2, 0.25, 0.85, -d / 2, d / 2), box(-w * 0.28, w * 0.25, 0.85, h, -d * 0.42, d * 0.42)];
    default: return [box(-w / 2, w / 2, 0, h, -d / 2, d / 2)];
  }
}

export const positionAt = (a: Pick<Actor, "start" | "moves">, t: number): [number, number] => {
  let p = a.start;
  for (const m of a.moves) {
    if (t <= m.from) break;
    if (t >= m.to) { p = m.points[m.points.length - 1]; continue; }
    const lengths = m.points.slice(1).map((q, i) => dist(m.points[i], q));
    let left = lengths.reduce((s, l) => s + l, 0) * ease((t - m.from) / (m.to - m.from));
    for (let i = 0; i < lengths.length; i++) {
      if (left <= lengths[i] || i === lengths.length - 1) { const u = lengths[i] ? Math.min(1, left / lengths[i]) : 1; return [m.points[i][0] + (m.points[i + 1][0] - m.points[i][0]) * u, m.points[i][1] + (m.points[i + 1][1] - m.points[i][1]) * u]; }
      left -= lengths[i];
    }
  }
  return p;
};
export const sitsAt = (a: Actor, t: number) => a.sits.some(([from, to]) => t >= from && t < to);
export const facingAt = (a: Actor, t: number) => { const i = clamp(t * FACE_HZ, 0, a.facing.length - 1), k = Math.floor(i), n = Math.min(a.facing.length - 1, k + 1); return a.facing[k] + turn(a.facing[k], a.facing[n]) * (i - k); };
export const headAt = (a: Actor, t: number): V3 => { const [x, z] = positionAt(a, t); return [x, a.height * 0.93 - (sitsAt(a, t) ? 0.42 : 0), z]; };
/** Where a prop is held: in front of the chest. */
const handAt = (a: Actor, t: number, size: V3, slot: number): V3 => {
  const [x, z] = positionAt(a, t), f = rad(facingAt(a, t)), out = 0.2 + size[2] / 2, side = slot * 0.24;
  return [x + Math.sin(f) * out + Math.cos(f) * side, a.height * 0.62 - (sitsAt(a, t) ? 0.42 : 0) - size[1] / 2, z + Math.cos(f) * out - Math.sin(f) * side];
};
export function propAt(b: Blocking, p: Track, t: number): V3 {
  let i = 0;
  while (i < p.keys.length - 1 && p.keys[i + 1].at <= t) i++;
  const spot = (k: Track["keys"][number]): V3 => { if (k.rest) return k.rest; if (k.on) { const under = b.props.find((x) => x.id === k.on)!, [x, y, z] = propAt(b, under, t); return [x, y + under.size[1], z]; } const a = b.actors.find((x) => x.id === k.by)!; const slot = b.props.filter((q) => q !== p && q.keys.findLast((x) => x.at <= t)?.by === k.by && b.props.indexOf(q) < b.props.indexOf(p)).length; return handAt(a, t, p.size, slot); };
  const here = spot(p.keys[i]);
  const next = p.keys[i + 1];
  if (!next || next.at - t > 0.4) return here;
  const u = ease(1 - (next.at - t) / 0.4), there = spot(next);
  return here.map((v, j) => v + (there[j] - v) * u) as V3;
}

export type Camera = { pos: V3; target: V3; fov: number };
export const cameraAt = (s: Shot, t: number): Camera => {
  let i = 0;
  while (i < s.keys.length - 1 && s.keys[i + 1].at <= t) i++;
  const a = s.keys[i], b = s.keys[i + 1];
  if (!b) return { pos: a.pos, target: a.target, fov: s.fov };
  const raw = clamp((t - a.at) / (b.at - a.at), 0, 1), u = s.keys.length === 2 ? ease(raw) : raw;
  const mix = (p: V3, q: V3) => p.map((v, j) => v + (q[j] - v) * u) as V3;
  return { pos: mix(a.pos, b.pos), target: mix(a.target, b.target), fov: s.fov };
};
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
/** Right, up and back axes of a camera. */
export const axes = (c: Pick<Camera, "pos" | "target">): [V3, V3, V3] => { const k = unit(sub(c.pos, c.target)); const r = unit([k[2], 0, -k[0]]); return [r, [k[1] * r[2] - k[2] * r[1], k[2] * r[0] - k[0] * r[2], k[0] * r[1] - k[1] * r[0]], k]; };
/** Screen place of a point, -1 to 1 each way, and how far in front of the camera it is. */
export const project = (c: Camera, aspect: number, p: V3): { x: number; y: number; depth: number } => {
  const [r, u, k] = axes(c), d = sub(p, c.pos), depth = -dot(d, k), t = Math.tan(rad(c.fov) / 2);
  return { x: dot(d, r) / (depth * t * aspect), y: dot(d, u) / (depth * t), depth };
};

/** The part of 0..1 along a ray from `o` to `p` where it enters a box, or null. */
function entersBox(o: V3, p: V3, min: V3, max: V3): number | null {
  let lo = 0, hi = 1;
  for (let i = 0; i < 3; i++) {
    const d = p[i] - o[i];
    if (Math.abs(d) < 1e-9) { if (o[i] < min[i] || o[i] > max[i]) return null; continue; }
    const a = (min[i] - o[i]) / d, b = (max[i] - o[i]) / d;
    lo = Math.max(lo, Math.min(a, b)); hi = Math.min(hi, Math.max(a, b));
    if (lo > hi) return null;
  }
  return lo;
}

/** How much of someone's head the camera sees, 0 to 1. */
export function seesHead(b: Pick<Blocking, "boxes" | "actors">, cam: Camera, id: string, t: number): number {
  const a = b.actors.find((x) => x.id === id)!, head = headAt(a, t), [r] = axes(cam);
  let seen = 0;
  for (const s of [-0.8, 0, 0.8]) {
    const p = head.map((v, i) => v + r[i] * s * HEAD) as V3;
    const hidden = b.boxes.some((o) => { const u = entersBox(cam.pos, p, o.min, o.max); return u !== null && u < 0.985; }) || b.actors.some((o) => { if (o === a) return false; const [x, z] = positionAt(o, t), top = headAt(o, t)[1] + 0.16, u = entersBox(cam.pos, p, [x - 0.2, 0, z - 0.16], [x + 0.2, top, z + 0.16]); return u !== null && u < 0.97; });
    if (!hidden) seen++;
  }
  return seen / 3;
}

type Fit = { pos: V3; target: V3 };
/** The nearest camera in one direction that has every point inside the frame. */
function fit(points: V3[], az: number, pitch: number, fov: number, aspect: number, least: number): Fit {
  const k: V3 = [Math.sin(rad(az)) * Math.cos(rad(pitch)), Math.sin(rad(pitch)), Math.cos(rad(az)) * Math.cos(rad(pitch))];
  const [r, u] = axes({ pos: k, target: [0, 0, 0] });
  const ty = Math.tan(rad(fov) / 2) * 0.88, tx = Math.tan(rad(fov) / 2) * aspect * 0.82;
  let c = [0, 1, 2].map((i) => (Math.min(...points.map((p) => p[i])) + Math.max(...points.map((p) => p[i]))) / 2) as V3;
  let d = least;
  for (let i = 0; i < 6; i++) {
    const q = points.map((p) => { const v = sub(p, c); return [dot(v, r), dot(v, u), dot(v, k)]; });
    d = Math.max(least, ...q.map(([x, y, z]) => Math.max(Math.abs(x) / tx, Math.abs(y) / ty) + z));
    const xs = q.map(([x, , z]) => x / (d - z)), ys = q.map(([, y, z]) => y / (d - z));
    const mx = ((Math.min(...xs) + Math.max(...xs)) / 2) * d, my = ((Math.min(...ys) + Math.max(...ys)) / 2) * d;
    c = c.map((v, j) => v + r[j] * mx + u[j] * my) as V3;
  }
  return { target: c, pos: c.map((v, j) => v + k[j] * d) as V3 };
}

export type Problem = { shot?: number; who?: string; what: string };
type Options = { seconds: number; aspect: number; fps?: number };

/** One pass with these sideways nudges (metres, by person and beat). place() repeats it until everyone is seen. */
function solve(plan: ScenePlan, o: Options, nudge: Map<string, number>): { blocking: Blocking; problems: Problem[] } {
  const problems: Problem[] = [];
  const set = placeSet(plan);
  const boxes = plan.set.flatMap((s) => boxesOf(set.get(s.id)!, s.colour));
  const solid = [...set.values()].filter((p) => p.size[1] > 0.12 && p.y < 1);
  const people = new Map(plan.people.map((p) => [p.id, p]));

  // Where everyone stands after each beat.
  const where = new Map<string, [number, number]>();
  const seated = new Map<string, string>();
  const outOf = (p: [number, number], free: string[] = []): [number, number] => {
    let [x, z] = p;
    for (let i = 0; i < 4; i++) for (const s of solid) {
      if (free.includes(s.piece.id)) continue;
      const hw = s.size[0] / 2 + 0.3, hd = s.size[2] / 2 + 0.3, dx = x - s.x, dz = z - s.z;
      if (Math.abs(dx) >= hw || Math.abs(dz) >= hd) continue;
      if (hw - Math.abs(dx) < hd - Math.abs(dz) || s.z - hd < BACK_WALL) { if (hw - Math.abs(dx) < hd - Math.abs(dz) + 0.6) x = s.x + (dx < 0 ? -hw : hw); else z = s.z + hd; }
      else z = s.z + (dz < 0 ? -hd : hd);
    }
    return [clamp(x, -OFF_X, OFF_X), clamp(z, BACK_WALL + 0.45, 1.7)];
  };
  const inside = ([x, z]: [number, number], free: string[]) => solid.some((s) => !free.includes(s.piece.id) && Math.abs(x - s.x) < s.size[0] / 2 + 0.24 && Math.abs(z - s.z) < s.size[2] / 2 + 0.24);
  /** The nearest place to `p` that no furniture and nobody else has: sideways first, so screen order is kept. */
  const apart = (id: string, p: [number, number], free: string[] = []): [number, number] => {
    const q = outOf(p, free), near = (at: [number, number]) => [...where].some(([other, o]) => other !== id && dist(o, at) < 0.62 && Math.abs(o[0]) < STAGE_X);
    if (!near(q)) return q;
    let best: { at: [number, number]; cost: number } | undefined;
    for (let dx = -2.4; dx <= 2.41; dx += 0.15) for (const dz of [0, 0.35, -0.35, 0.7, -0.7]) {
      const at: [number, number] = [clamp(q[0] + dx, -3.4, 3.4), clamp(q[1] + dz, BACK_WALL + 0.45, 1.7)], cost = Math.abs(dx) + Math.abs(dz) * 1.4;
      if ((!best || cost < best.cost - 1e-9) && !near(at) && !inside(at, free)) best = { at, cost };
    }
    return best?.at ?? q;
  };
  const mark = (id: string, s: Spot, sit: boolean): [number, number] => {
    if ("off" in s) return [s.off === "left" ? -OFF_X : OFF_X, 0.35];
    if ("column" in s) return apart(id, [COLUMN_X[s.column], ROW_Z[s.row]]);
    const o = set.get(s.of);
    if (o && sit && SEATS.includes(o.piece.kind)) {
      // Sitting down where they already sit is staying put.
      if (seated.get(id) === s.of && where.has(id)) return where.get(id)!;
      const taken = [...seated].filter(([who, on]) => on === s.of && who !== id).length;
      seated.set(id, s.of);
      if (o.piece.kind === "booth") {
        const left = s.side === "left of" ? true : s.side === "right of" ? false : taken % 2 === 0;
        const same = [...seated].filter(([who, on]) => on === s.of && who !== id && Math.sign((where.get(who)?.[0] ?? 0) - o.x) === (left ? -1 : 1)).length;
        return [o.x + (left ? -1 : 1) * (o.size[0] / 2 - 0.36), o.z + 0.35 - same * 0.7];
      }
      const seats = Math.max(1, Math.floor(o.size[0] / 0.62));
      return [o.x + (seats === 1 ? 0 : (((taken + 0.5) / seats) - 0.5) * (o.size[0] - 0.1)), o.z + 0.08];
    }
    const [bx, bz] = o ? [o.x, o.z] : (where.get(s.of) ?? [0, 0]);
    const [hw, hd] = o ? [o.size[0] / 2 + 0.38, o.size[2] / 2 + 0.38] : [0.75, 0.75];
    const flat = o && o.size[1] < 0.12;
    const side = s.side === "at" ? (flat ? "at" : o && o.z - hd > BACK_WALL + 0.5 && o.size[1] < 1.15 ? "behind" : "in front of") : s.side;
    // A person's "in front" is the side they'd be spoken to from, never between them and the camera.
    if (!o && (side === "in front of" || side === "at" || side === "behind")) { const way = (where.get(id)?.[0] ?? -1) <= bx ? -1 : 1; return apart(id, [bx + way * 0.72, bz + (side === "behind" ? -0.45 : 0.12)]); }
    return apart(id, side === "at" ? [bx, bz] : side === "left of" ? [bx - hw, bz + (o ? 0.05 : 0)] : side === "right of" ? [bx + hw, bz + (o ? 0.05 : 0)] : [bx, side === "behind" ? bz - hd : bz + hd]);
  };
  const shifted = (id: string, beat: number, p: [number, number]): [number, number] => { const n = nudge.get(`${id}:${beat}`); return n && !seated.has(id) ? outOf([p[0] + n, p[1]]) : p; };

  for (const p of [...plan.people].sort((a, b) => ("of" in a.at && people.has(a.at.of) ? 1 : 0) - ("of" in b.at && people.has(b.at.of) ? 1 : 0))) where.set(p.id, shifted(p.id, 0, mark(p.id, p.at, p.sits)));
  const start = new Map(where);
  const firstSeat = new Map(seated);

  // Phase by phase: come close enough, hand it over, go on to where the plan says.
  type Step = { who: string; points: [number, number][]; speed: number; phase: 0 | 1; off: boolean; sit: boolean };
  const has = new Map(plan.props.map((p) => [p.id, p.heldBy ?? p.on!]));
  const steps: { steps: Step[]; gives: { prop: string; from: string; to: string }[] }[] = [];
  /** The way there, round furniture and people: straight when it's clear, else the shortest path over a 20 cm grid. */
  const route = (id: string, from: [number, number], to: [number, number]): [number, number][] => {
    const G = 0.2, X0 = -5, Z0 = BACK_WALL + 0.3, W = 51, D = Math.floor((2.4 - Z0) / G) + 1;
    const others = [...where].filter(([o]) => o !== id).map(([, at]) => at), seat = seated.get(id);
    const bad = (x: number, z: number) => others.some((o) => Math.hypot(o[0] - x, o[1] - z) < 0.5 && dist(o, to) > 0.5 && dist(o, from) > 0.5) || solid.some((s) => s.piece.id !== seat && Math.abs(x - s.x) < s.size[0] / 2 + 0.18 && Math.abs(z - s.z) < s.size[2] / 2 + 0.18);
    const near = (q: [number, number], x: number, z: number) => Math.hypot(q[0] - x, q[1] - z) < 0.35;
    const clear = (a: [number, number], b: [number, number]) => { const n = Math.ceil(dist(a, b) / 0.1); for (let i = 1; i < n; i++) { const x = a[0] + ((b[0] - a[0]) * i) / n, z = a[1] + ((b[1] - a[1]) * i) / n; if (bad(x, z) && !near(from, x, z) && !near(to, x, z)) return false; } return true; };
    if (clear(from, to)) return [from, to];
    const cell = ([x, z]: [number, number]) => clamp(Math.round((z - Z0) / G), 0, D - 1) * W + clamp(Math.round((x - X0) / G), 0, W - 1), at = (c: number): [number, number] => [X0 + (c % W) * G, Z0 + Math.floor(c / W) * G];
    const start = cell(from), goal = cell(to), cost = new Float64Array(W * D).fill(Infinity), back = new Int32Array(W * D).fill(-1), open = new Set([start]);
    cost[start] = 0;
    while (open.size) {
      let c = -1;
      for (const o of open) if (c < 0 || cost[o] < cost[c]) c = o;
      open.delete(c);
      if (c === goal) break;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const x = (c % W) + dx, z = Math.floor(c / W) + dz, n = z * W + x;
        if (x < 0 || z < 0 || x >= W || z >= D) continue;
        const p = at(n);
        if (bad(p[0], p[1]) && !near(from, p[0], p[1]) && !near(to, p[0], p[1])) continue;
        const next = cost[c] + Math.hypot(dx, dz);
        if (next < cost[n] - 1e-9) { cost[n] = next; back[n] = c; open.add(n); }
      }
    }
    if (back[goal] < 0) return [from, to];
    const way: [number, number][] = [to];
    for (let c = back[goal]; c >= 0 && c !== start; c = back[c]) way.unshift(at(c));
    way.unshift(from);
    // Keep only the corners it needs.
    const out = [from];
    for (let i = 0; i < way.length - 1; ) { let j = way.length - 1; while (j > i + 1 && !clear(way[i], way[j])) j--; out.push(way[j]); i = j; }
    return out;
  };
  plan.beats.forEach((b, i) => {
    const mine: Step[] = [];
    const go = (who: string, to: [number, number], speed: number, phase: 0 | 1, off = false, sit = false) => {
      const from = where.get(who)!;
      if (dist(from, to) < 0.12) return;
      if (!sit) seated.delete(who);
      // Someone just outside the picture has a short way in, however far the other side is.
      mine.push({ who, points: route(who, from, to), speed, phase, off, sit });
      where.set(who, to);
    };
    // Something lying on another prop is taken from wherever that is.
    const bearer = (id: string): string => (plan.props.some((p) => p.id === id) ? bearer(has.get(id)!) : id);
    const gives = b.gives.map((g) => { const from = bearer(has.get(g.prop)!); has.set(g.prop, g.to); return { prop: g.prop, from, to: g.to }; });
    const giving = new Set(gives.flatMap((g) => [g.from, g.to]));
    const moves = b.moves.map((m) => ({ ...m, sits: m.sits ?? false }));
    const target = (m: (typeof moves)[number]) => shifted(m.who, i, mark(m.who, m.to, m.sits));
    // Walking up to the one you hand it to comes first; walking off comes after.
    const later: typeof moves = [];
    for (const m of moves) {
      if (!giving.has(m.who)) { go(m.who, target(m), SPEED[m.pace], 0, "off" in m.to, m.sits); continue; }
      const partner = gives.map((g) => (g.from === m.who ? g.to : g.to === m.who ? g.from : null)).find(Boolean)!;
      const near = "of" in m.to && m.to.of === partner;
      if (near || (!("off" in m.to) && Math.abs(where.get(m.who)![0]) > STAGE_X)) go(m.who, target(m), SPEED[m.pace], 0, false, m.sits);
      else later.push(m);
    }
    for (const g of gives) {
      const giver = people.has(g.from), taker = people.has(g.to);
      if (giver && taker) {
        const a = where.get(g.from)!, c = where.get(g.to)!;
        if (dist(a, c) <= 0.9) continue;
        const [who, to] = seated.has(g.from) && !seated.has(g.to) ? [g.to, a] : [g.from, c];
        const at = where.get(who)!, way = Math.abs(at[0] - to[0]) < 0.1 ? (to[0] > 0 ? -1 : 1) : Math.sign(at[0] - to[0]);
        go(who, outOf([to[0] + way * HAND_OVER, to[1] + 0.05]), Math.max(SPEED.walk, SPEED[moves.find((m) => m.who === who)?.pace ?? "walk"]), 0);
      } else {
        const who = giver ? g.from : g.to, s = set.get(giver ? g.to : g.from);
        if (!s || !people.has(who) || seated.has(who)) continue;
        const at = where.get(who)!, gap = Math.hypot(Math.max(0, Math.abs(at[0] - s.x) - s.size[0] / 2), Math.max(0, Math.abs(at[1] - s.z) - s.size[2] / 2));
        if (gap <= 0.55) continue;
        // Behind the table when it can be stood behind (they face the camera), else the end they come from.
        const behind: [number, number] = [clamp(at[0], s.x - s.size[0] / 2 + 0.1, s.x + s.size[0] / 2 - 0.1), s.z - s.size[2] / 2 - 0.34], end: [number, number] = [s.x + (at[0] < s.x ? -1 : 1) * (s.size[0] / 2 + 0.36), s.z];
        const spot = behind[1] > BACK_WALL + 0.5 && s.size[1] < 1.15 && ![...where].some(([o, q]) => o !== who && dist(q, behind) < 0.6) ? behind : apart(who, end);
        go(who, spot, SPEED[moves.find((m) => m.who === who)?.pace ?? "walk"], 0);
      }
    }
    for (const m of later) go(m.who, target(m), SPEED[m.pace], 1, "off" in m.to, m.sits);
    steps.push({ steps: mine, gives });
  });

  // Seconds: what each beat needs, then the rest shared out.
  const length = (p: [number, number][]) => p.slice(1).reduce((s, q, i) => s + dist(p[i], q), 0);
  const phaseTime = (i: number, phase: 0 | 1) => Math.max(0, ...steps[i].steps.filter((s) => s.phase === phase).map((s) => (length(s.points) * (s.off ? 0.55 : 1)) / s.speed));
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const talk = (b: Beat) => (b.lines.length ? 0.3 + b.lines.reduce((s, l) => s + Math.max(0.7, words(l.words) / 2.6) + 0.35, 0) : 0);
  const need = plan.beats.map((b, i) => Math.max(b.view ? 1.7 : 1.2, talk(b), 0.25 + phaseTime(i, 0) + (steps[i].gives.length ? 0.65 : 0) + phaseTime(i, 1)));
  const total = need.reduce((s, n) => s + n, 0);
  const squeeze = Math.min(1, o.seconds / total);
  if (squeeze < 0.5) problems.push({ what: `Too much happens for ${o.seconds.toFixed(1)} seconds: about ${total.toFixed(0)} seconds of walking and talking. Use fewer or shorter moves.` });
  const spare = Math.max(0, o.seconds - total) / plan.beats.length;
  const fps = o.fps ?? 24;
  const beats: Blocking["beats"] = [];
  need.forEach((n, i) => { const from = beats[i - 1]?.to ?? 0; beats.push({ from, to: i === need.length - 1 ? o.seconds : Math.round((from + n * squeeze + spare) * fps) / fps }); });

  const actors: Actor[] = plan.people.map((p) => ({ id: p.id, height: HEIGHTS[p.height], start: start.get(p.id)!, moves: [], sits: [], facing: [] }));
  const actor = (id: string) => actors.find((a) => a.id === id)!;
  const gives: Blocking["gives"] = [];
  const lines: Blocking["lines"] = [];
  const sitting = new Map([...firstSeat].map(([id]) => [id, 0]));
  plan.beats.forEach((b, i) => {
    const { from, to } = beats[i];
    const first = phaseTime(i, 0) * squeeze, at = from + 0.2 * squeeze;
    const give = steps[i].gives.length ? Math.min(to - 0.3, at + first + 0.45 * squeeze) : at + first;
    for (const s of steps[i].steps) {
      const a = actor(s.who), begin = Math.max(s.phase ? give + 0.12 : at, a.moves.at(-1)?.to ?? 0), end = begin + Math.max(0.3, (length(s.points) / s.speed) * squeeze);
      a.moves.push({ from: begin, to: s.off ? end : Math.max(begin + 0.3, Math.min(end, s.phase ? to : Math.max(give - 0.1, begin + 0.3))), points: s.points });
      if (sitting.has(s.who)) { a.sits.push([sitting.get(s.who)!, begin]); sitting.delete(s.who); }
      if (s.sit) sitting.set(s.who, end);
    }
    for (const g of steps[i].gives) gives.push({ at: give, ...g });
    let t = from + 0.3;
    const pack = talk(b) > to - from ? (to - from) / talk(b) : 1;
    for (const l of b.lines) { const d = Math.max(0.7, words(l.words) / 2.6) * pack; lines.push({ ...l, from: t, to: t + d, beat: i }); t += d + 0.35 * pack; }
  });
  for (const [id, from] of sitting) actor(id).sits.push([from, o.seconds + 1]);

  // Props rest on top of things, side by side.
  const rests = new Map<string, number>();
  const rest = (id: string, size: V3): V3 => { const s = set.get(id)!, n = rests.get(id) ?? 0; rests.set(id, n + 1); const top = s.piece.kind === "sofa" || s.piece.kind === "chair" ? 0.45 : s.piece.kind === "booth" ? 0.75 : s.size[1]; return [s.x + (n % 2 ? 1 : -1) * Math.ceil(n / 2) * (size[0] + 0.12), s.y + (s.piece.kind === "bin" ? top - size[1] * 0.8 : top), s.z + Math.min(0.12, s.size[2] / 4)]; };
  const holder = (id: string, size: V3) => (people.has(id) ? { by: id } : plan.props.some((p) => p.id === id) ? { on: id } : { rest: rest(id, size) });
  const props: Track[] = plan.props.map((p) => { const size = propSize(p); return { id: p.id, size, keys: [{ at: 0, ...holder(p.heldBy ?? p.on!, size) }, ...gives.filter((g) => g.prop === p.id).map((g) => ({ at: g.at, ...holder(g.to, size) }))] }; });

  // Views.
  const blocking: Blocking = { seconds: o.seconds, aspect: o.aspect, room: { width: 10, back: BACK_WALL, height: 3.4, outdoors: plan.outdoors }, boxes, actors, props, shots: [], beats, lines, gives };
  const views = plan.beats.flatMap((b, i) => (b.view ? [{ view: b.view, i }] : []));
  const spans = views.map((v, k) => ({ ...v, from: beats[v.i].from, to: views[k + 1] ? beats[views[k + 1].i].from : o.seconds, beats: plan.beats.map((_, j) => j).filter((j) => j >= v.i && j < (views[k + 1]?.i ?? Infinity)) }));

  // Facing: where they walk, else whom the plan or the moment has them look at, never fully away from the camera.
  const frames = Math.ceil(o.seconds * FACE_HZ) + 1;
  for (const a of actors) {
    let last: number | undefined, look: string | undefined;
    for (let f = 0; f < frames; f++) {
      const t = Math.min(f / FACE_HZ, o.seconds - 1e-3), i = Math.max(0, beats.findLastIndex((b) => b.from <= t)), [x, z] = positionAt(a, t), [x2, z2] = positionAt(a, t + 0.1), step = Math.hypot(x2 - x, z2 - z) / 0.1;
      const aim = (id: string): [number, number] | null => { const who = actors.find((q) => q.id === id); if (who) return positionAt(who, t); const s = set.get(id); if (s) return [s.x, s.z]; const p = props.find((q) => q.id === id); if (!p) return null; const k = p.keys.findLast((q) => q.at <= t)!; if (k.by) return k.by === a.id ? null : positionAt(actor(k.by), t); return ((v) => [v[0], v[2]] as [number, number])(propAt(blocking, p, t)); };
      let want: number;
      const seat = set.get(seatOf(plan, a.id, i) ?? "");
      if (step > 0.35) want = deg(Math.atan2(x2 - x, z2 - z));
      else {
        const span = spans.findLast((s) => s.from <= t)!;
        look = plan.beats[i].looks.find((l) => l.who === a.id)?.at ?? (plan.beats[i].view ? undefined : look);
        const partner = steps[i].gives.find((g) => g.from === a.id || g.to === a.id);
        const speaker = plan.beats[i].lines.find((l) => l.who !== a.id)?.who;
        const others = span.view.of.filter((id) => id !== a.id && Math.abs(positionAt(actor(id), t)[0]) < STAGE_X);
        const to = (look && aim(look)) || (partner && aim(partner.from === a.id ? partner.to : partner.from)) || (speaker && aim(speaker)) || (others.length ? (others.map((id) => positionAt(actor(id), t)).reduce((s, q) => [s[0] + q[0] / others.length, s[1] + q[1] / others.length], [0, 0]) as [number, number]) : null);
        want = to && dist(to, [x, z]) > 0.05 ? deg(Math.atan2(to[0] - x, to[1] - z)) : 0;
        want = clamp(((want + 540) % 360) - 180, -78, 78);
        if (seat && sitsAt(a, t)) { const base = seat.piece.kind === "booth" ? (x < seat.x ? 70 : -70) : seat.faces === 180 ? 78 : seat.faces * 0.85; want = clamp(want, base - 45, base + 45); }
      }
      last = last === undefined ? want : last + clamp(turn(last, want), -360 / FACE_HZ, 360 / FACE_HZ);
      a.facing.push(Math.round(last * 10) / 10);
    }
  }

  // Cameras: try every direction and height for a view, keep the one that shows it best.
  const lens = (mm: number) => deg(2 * Math.atan((o.aspect >= 1 ? 36 / o.aspect : 36) / 2 / mm));
  const LENS = { wide: 26, full: 32, medium: 40, close: 55 };
  const FLOOR = { wide: 0, full: 0.02, medium: 0.55, close: 0.76 };
  const LEAST = { wide: 4.6, full: 3.2, medium: 1.9, close: 1.25 };
  let before: { az: number; size: string; order: Map<string, number> } | undefined;
  for (const s of spans) {
    const samples = Array.from({ length: 9 }, (_, i) => s.from + ((s.to - s.from - 0.04) * i) / 8);
    // Someone on their way in or out has to be seen for the half of it nearest the scene.
    const due = (id: string, t: number) => Math.abs(positionAt(actor(id), t)[0]) < (actor(id).moves.some((m) => t >= m.from && t <= m.to && [m.points[0], m.points.at(-1)!].some((q) => Math.abs(q[0]) > STAGE_X)) ? 1.9 : STAGE_X);
    const of = s.view.of;
    const pointsAt = (t: number): V3[] => {
      const pts: V3[] = of.filter((id) => due(id, t)).flatMap((id) => { const [x, , z] = headAt(actor(id), t), h = actor(id).height, down = sitsAt(actor(id), t) ? 0.42 : 0, top = h + 0.08 - down, low = Math.max(0, h * FLOOR[s.view.size] - (s.view.size === "medium" ? down * 0.6 : down)); return [[x - 0.26, top, z], [x + 0.26, top, z], [x, low, z]] as V3[]; });
      for (const g of gives) if (g.at > s.from && g.at < s.to && Math.abs(t - g.at) < 0.8) { const p = props.find((q) => q.id === g.prop)!; const c = propAt(blocking, p, t); pts.push(c, [c[0], c[1] + p.size[1], c[2]]); }
      return pts;
    };
    const groups = samples.map(pointsAt);
    const all = groups.flat();
    if (!all.length) { problems.push({ shot: blocking.shots.length + 1, what: `The people in view ${blocking.shots.length + 1} (${of.join(", ")}) are out of the picture for all of it. Bring them in, or show somebody else.` }); blocking.shots.push({ from: s.from, to: s.to, of, beats: s.beats, size: s.view.size, camera: "hold", fov: lens(32), keys: [{ at: s.from, pos: [0, 1.6, 6], target: [0, 1.2, 0] }], sway: 0.5 }); continue; }
    const fov = lens(LENS[s.view.size]);
    const hint = s.view.angle === "from the left" ? -38 : s.view.angle === "from the right" ? 38 : 0;
    const tilt = s.view.angle === "low" ? -9 : s.view.angle === "high" ? 22 : s.view.size === "wide" ? 8 : 3;
    let best: { score: number; shot: Shot; az: number; order: Map<string, number> } | undefined;
    for (const az of [0, -15, 15, -30, 30, -45, 45, -58, 58]) for (const pitch of [tilt, tilt + 9, tilt + 18, tilt - 6]) {
      const whole = fit(all, az, pitch, fov, o.aspect, LEAST[s.view.size]);
      const firstFit = fit(groups.find((g) => g.length)!, az, pitch, fov, o.aspect, LEAST[s.view.size]);
      const far = (f: Fit) => Math.hypot(...sub(f.pos, f.target));
      // A walk across the stage would need a camera far back: go with them instead.
      const follow = s.view.camera === "follow" || (s.view.size !== "wide" && far(whole) > far(firstFit) * 1.7);
      let keys: CameraKey[];
      if (follow) {
        const fits = groups.map((g) => (g.length ? fit(g, az, pitch, fov, o.aspect, LEAST[s.view.size]) : null));
        const reach = Math.max(...fits.filter((f): f is Fit => f !== null).map(far));
        keys = samples.map((at, i) => { const near = fits.map((f, j) => ({ f, d: Math.abs(j - i) })).filter((q) => q.f && q.d <= 1).map((q) => q.f!); const use = near.length ? near : [fits.filter((f): f is Fit => f !== null).sort((p, q) => Math.abs(fits.indexOf(p) - i) - Math.abs(fits.indexOf(q) - i))[0]]; const target = [0, 1, 2].map((j) => use.reduce((sum, f) => sum + f.target[j], 0) / use.length) as V3; const k = unit(sub(use[0].pos, use[0].target)); return { at, target, pos: target.map((v, j) => v + k[j] * reach * 1.06) as V3 }; });
      } else {
        const k = unit(sub(whole.pos, whole.target)), d = far(whole), at = (m: number) => whole.target.map((v, j) => v + k[j] * d * m) as V3;
        keys = s.view.camera === "push in" ? [{ at: s.from, pos: at(1.22), target: whole.target }, { at: s.to, pos: at(1), target: whole.target }] : s.view.camera === "pull back" ? [{ at: s.from, pos: at(1), target: whole.target }, { at: s.to, pos: at(1.25), target: whole.target }] : [{ at: s.from, pos: whole.pos, target: whole.target }];
      }
      // Never under the floor.
      for (const k of keys) k.pos[1] = Math.max(0.35, k.pos[1]);
      const shot: Shot = { from: s.from, to: s.to, of, beats: s.beats, size: s.view.size, camera: follow ? "follow" : s.view.camera, fov, keys, sway: 0.5 };
      let score = -Math.abs(az - hint) * 0.035 - Math.abs(pitch - tilt) * 0.05;
      const order = new Map<string, number>();
      for (const t of samples) {
        const cam = cameraAt(shot, t);
        for (const a of actors) {
          const h = headAt(a, t), p = project(cam, o.aspect, h), inside = p.depth > 0 && Math.abs(p.x) < 0.97 && Math.abs(p.y) < 0.97;
          const wanted = of.includes(a.id) && due(a.id, t);
          if (wanted) {
            const seen = inside ? seesHead(blocking, cam, a.id, t) : 0;
            score -= (1 - seen) * 6;
            const away = Math.abs(turn(facingAt(a, t), deg(Math.atan2(cam.pos[0] - h[0], cam.pos[2] - h[2]))));
            if (away > 75) score -= (away - 75) * (of.length < 3 ? 0.02 : 0.008);
            if (t === samples[0]) order.set(a.id, p.x);
          } else if (inside && Math.abs(h[0]) < STAGE_X && !of.includes(a.id) && seesHead(blocking, cam, a.id, t) > 0.4) score -= 0.5;
          if (Math.hypot(cam.pos[0] - h[0], cam.pos[2] - h[2]) < 0.75) score -= 12;
        }
        for (const b of boxes) if (cam.pos.every((v, i) => v > b.min[i] - 0.12 && v < b.max[i] + 0.12)) score -= 12;
      }
      for (const g of gives) if (g.at > s.from && g.at < s.to) { const cam = cameraAt(shot, g.at), p = propAt(blocking, props.find((q) => q.id === g.prop)!, g.at); if (boxes.some((b) => { const u = entersBox(cam.pos, p, b.min, b.max); return u !== null && u < 0.9; }) || actors.some((a) => { const [x, z] = positionAt(a, g.at), u = entersBox(cam.pos, p, [x - 0.18, 0, z - 0.12], [x + 0.18, 1.6, z + 0.12]); return u !== null && u < 0.9; })) score -= 5; }
      if (before) {
        if (Math.abs(az - before.az) < 25 && s.view.size === before.size) score -= 3;
        for (const [p, x] of order) for (const [q, y] of order) { const px = before.order.get(p), qy = before.order.get(q); if (p < q && px !== undefined && qy !== undefined && Math.sign(px - qy) !== Math.sign(x - y) && Math.abs(px - qy) > 0.15 && Math.abs(x - y) > 0.15 && !actor(p).moves.concat(actor(q).moves).some((m) => m.to > s.from - 3 && m.from < s.from)) score -= 4; }
      }
      if (!best || score > best.score + 1e-9) best = { score, shot, az, order };
    }
    blocking.shots.push(best!.shot);
    before = { az: best!.az, size: s.view.size, order: best!.order };
  }
  return { blocking, problems };
}

const seatOf = (plan: ScenePlan, id: string, beat: number): string | undefined => {
  let seat: string | undefined;
  const p = plan.people.find((q) => q.id === id)!;
  if (p.sits && "of" in p.at) seat = p.at.of;
  for (const b of plan.beats.slice(0, beat + 1)) for (const m of b.moves) if (m.who === id) seat = m.sits && "of" in m.to ? m.to.of : undefined;
  return seat;
};

/** Who should be seen and isn't, by shot: what place() repairs by nudging people apart. */
export function hidden(b: Blocking): Problem[] {
  const out: Problem[] = [];
  b.shots.forEach((s, i) => {
    for (const id of s.of) {
      const a = b.actors.find((x) => x.id === id)!;
      let due = 0, seen = 0;
      for (let k = 0; k < 9; k++) {
        const t = s.from + ((s.to - s.from - 0.04) * k) / 8, h = headAt(a, t);
        const crossing = a.moves.some((m) => t >= m.from && t <= m.to && [m.points[0], m.points.at(-1)!].some((q) => Math.abs(q[0]) > STAGE_X));
        if (Math.abs(h[0]) > (crossing ? 1.9 : STAGE_X)) continue;
        due++;
        const cam = cameraAt(s, t), p = project(cam, b.aspect, h);
        if (p.depth > 0 && Math.abs(p.x) < 0.97 && Math.abs(p.y) < 0.97 && seesHead(b, cam, id, t) > 0.6) seen++;
      }
      if (due && seen / due < 0.7) out.push({ shot: i + 1, who: id, what: `${id} is hidden or out of frame in view ${i + 1}` });
    }
  });
  return out;
}

/** The scene in numbers, with what couldn't be solved (an empty list: ready to film) and the nudges it took. */
export function place(plan: ScenePlan, o: Options): { blocking: Blocking; problems: Problem[]; nudges: number } {
  const nudge = new Map<string, number>();
  let best = solve(plan, o, nudge), bad = hidden(best.blocking), tries = 0;
  for (; bad.length && tries < 10; tries++) {
    const p = bad[tries % bad.length], shot = best.blocking.shots[p.shot! - 1], beat = shot.beats[0];
    // The mark they stand on in that shot was set by their last move, or at the start.
    let set = 0;
    plan.beats.forEach((b, i) => { if (i <= beat && b.moves.some((m) => m.who === p.who)) set = i; });
    const key = `${p.who}:${set}`, next = new Map(nudge);
    let better = false;
    for (const d of [0.35, -0.35, 0.7, -0.7]) {
      next.set(key, (nudge.get(key) ?? 0) + d);
      const got = solve(plan, o, next), still = hidden(got.blocking);
      if (still.length < bad.length) { best = got; bad = still; nudge.set(key, next.get(key)!); better = true; break; }
    }
    if (!better && tries >= bad.length) break;
  }
  return { blocking: best.blocking, problems: [...best.problems, ...bad], nudges: nudge.size };
}
