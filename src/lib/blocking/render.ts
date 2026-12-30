// blocking/render 8b6f9794d2743494
// 3D blocking, part 3: draws the scene. A small z-buffer renderer in plain
// TypeScript, so the same clip comes out on a server, in a browser and in a
// test, with no GPU and nothing to install. Crude on purpose: H3 copies what it
// sees, so the dolls have no arms, face or walk (docs/h3-blocking-findings.md).
import { axes, type Blocking, type Camera, cameraAt, facingAt, positionAt, propAt, sitsAt, type V3 } from "./place";
import { COLOURS, type ScenePlan } from "./plan";

type Mesh = { points: Float64Array; normals: Float64Array; faces: Uint16Array };
const mesh = (points: number[], normals: number[], faces: number[]): Mesh => ({ points: Float64Array.from(points), normals: Float64Array.from(normals), faces: Uint16Array.from(faces) });

/** All of these fill -0.5..0.5 across and 0..1 up. */
const BOX = (() => {
  const p: number[] = [], n: number[] = [], f: number[] = [];
  for (const [a, s] of [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]]) {
    const [u, v] = [(a + 1) % 3, (a + 2) % 3], i = p.length / 3;
    for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { const q = [0, 0, 0]; q[a] = s * 0.5; q[u] = x * 0.5; q[v] = y * 0.5; q[1] += 0.5; p.push(...q); const m = [0, 0, 0]; m[a] = s; n.push(...m); }
    f.push(i, i + 1, i + 2, i, i + 2, i + 3);
  }
  return mesh(p, n, f);
})();
const lathe = (profile: [r: number, y: number, nr: number, ny: number][], round = 18): Mesh => {
  const p: number[] = [], n: number[] = [], f: number[] = [], w = round + 1;
  for (const [r, y, nr, ny] of profile) for (let i = 0; i <= round; i++) { const a = (i / round) * 2 * Math.PI; p.push(Math.sin(a) * r, y, Math.cos(a) * r); n.push(Math.sin(a) * nr, ny, Math.cos(a) * nr); }
  for (let j = 0; j < profile.length - 1; j++) for (let i = 0; i < round; i++) { const a = j * w + i; f.push(a, a + 1, a + w, a + 1, a + w + 1, a + w); }
  return mesh(p, n, f);
};
const SPHERE = lathe(Array.from({ length: 11 }, (_, i) => { const a = (i / 10) * Math.PI; return [Math.sin(a) / 2, 0.5 - Math.cos(a) / 2, Math.sin(a), -Math.cos(a)]; }));
const cone = (top: number, bottom: number) => lathe([[0, 0, 0, -1], [bottom, 0, 0, -1], [bottom, 0, 1, 0], [top, 1, 1, 0], [top, 1, 0, 1], [0, 1, 0, 1]]);
const CYLINDER = cone(0.5, 0.5), LEGS = cone(0.5, 0.36), TORSO = cone(0.5, 0.41);

const rgb = (hex: string): V3 => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as V3;
const SKIN = "#d9a47c";

export class Picture {
  readonly colour: Uint8Array;
  /** What each pixel shows: an index into `names`. */
  readonly ids: Uint16Array;
  readonly names: string[] = [""];
  private depth: Float32Array;
  constructor(readonly width: number, readonly height: number) {
    this.colour = new Uint8Array(width * height * 3);
    this.ids = new Uint16Array(width * height);
    this.depth = new Float32Array(width * height);
  }
  clear(top: V3, bottom: V3) {
    for (let y = 0, i = 0; y < this.height; y++) { const u = y / this.height; for (let x = 0; x < this.width; x++) { this.colour[i++] = top[0] + (bottom[0] - top[0]) * u; this.colour[i++] = top[1] + (bottom[1] - top[1]) * u; this.colour[i++] = top[2] + (bottom[2] - top[2]) * u; } }
    this.ids.fill(0);
    this.depth.fill(0);
  }
  id(name: string) { const i = this.names.indexOf(name); return i >= 0 ? i : this.names.push(name) - 1; }
  /** Draws a mesh: scaled by `size`, turned `yaw` degrees, moved to `at`. */
  draw(m: Mesh, size: V3, yaw: number, at: V3, hex: string, name: string, view: View) {
    const id = this.id(name), base = rgb(hex), n = m.points.length / 3, sy = Math.sin((yaw * Math.PI) / 180), cy = Math.cos((yaw * Math.PI) / 180), { r, u, k, pos, fx, fy } = view;
    const cam = new Float64Array(n * 3), shade = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const x = m.points[i * 3] * size[0], y = m.points[i * 3 + 1] * size[1], z = m.points[i * 3 + 2] * size[2];
      const wx = x * cy + z * sy + at[0] - pos[0], wy = y + at[1] - pos[1], wz = -x * sy + z * cy + at[2] - pos[2];
      cam[i * 3] = wx * r[0] + wy * r[1] + wz * r[2]; cam[i * 3 + 1] = wx * u[0] + wy * u[1] + wz * u[2]; cam[i * 3 + 2] = -(wx * k[0] + wy * k[1] + wz * k[2]);
      const a = m.normals[i * 3], b = m.normals[i * 3 + 1], c = m.normals[i * 3 + 2];
      shade[i] = 0.74 + 0.16 * b + 0.12 * Math.max(0, (a * cy + c * sy) * 0.35 + (-a * sy + c * cy) * 0.8);
    }
    for (let f = 0; f < m.faces.length; f += 3) this.face(cam, shade, m.faces[f], m.faces[f + 1], m.faces[f + 2], base, id, fx, fy);
  }
  private face(cam: Float64Array, shade: Float64Array, a: number, b: number, c: number, base: V3, id: number, fx: number, fy: number) {
    const near = 0.08;
    let poly = [a, b, c].map((i) => [cam[i * 3], cam[i * 3 + 1], cam[i * 3 + 2], shade[i]]);
    if (poly.every((p) => p[2] < near)) return;
    if (poly.some((p) => p[2] < near)) {
      const cut: number[][] = [];
      poly.forEach((p, i) => { const q = poly[(i + 1) % 3]; if (p[2] >= near) cut.push(p); if (p[2] >= near !== q[2] >= near) { const t = (near - p[2]) / (q[2] - p[2]); cut.push(p.map((v, j) => v + (q[j] - v) * t)); } });
      poly = cut;
    }
    const W = this.width, H = this.height;
    const s = poly.map(([x, y, z, l]) => [((x * fx) / z + 1) * 0.5 * W, (1 - (y * fy) / z) * 0.5 * H, 1 / z, l]);
    for (let i = 1; i + 1 < s.length; i++) {
      const [p, q, t] = [s[0], s[i], s[i + 1]], area = (q[0] - p[0]) * (t[1] - p[1]) - (t[0] - p[0]) * (q[1] - p[1]);
      if (Math.abs(area) < 1e-9) continue;
      const x0 = Math.max(0, Math.floor(Math.min(p[0], q[0], t[0]))), x1 = Math.min(W - 1, Math.ceil(Math.max(p[0], q[0], t[0]))), y0 = Math.max(0, Math.floor(Math.min(p[1], q[1], t[1]))), y1 = Math.min(H - 1, Math.ceil(Math.max(p[1], q[1], t[1])));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const X = x + 0.5, Y = y + 0.5;
        const w0 = ((q[0] - X) * (t[1] - Y) - (t[0] - X) * (q[1] - Y)) / area, w1 = ((t[0] - X) * (p[1] - Y) - (p[0] - X) * (t[1] - Y)) / area, w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const d = w0 * p[2] + w1 * q[2] + w2 * t[2], j = y * W + x;
        if (d <= this.depth[j]) continue;
        this.depth[j] = d; this.ids[j] = id;
        const l = w0 * p[3] + w1 * q[3] + w2 * t[3];
        this.colour[j * 3] = Math.min(255, base[0] * l); this.colour[j * 3 + 1] = Math.min(255, base[1] * l); this.colour[j * 3 + 2] = Math.min(255, base[2] * l);
      }
    }
  }
}
type View = { r: V3; u: V3; k: V3; pos: V3; fx: number; fy: number };

/** A little handheld sway: H3 copies a perfectly smooth camera too. */
function sway(cam: Camera, amount: number, t: number, seed: number): Camera {
  const n = (f: number, o: number) => Math.sin(t * f * 6.283 + o + seed) * 0.6 + Math.sin(t * f * 14.45 + o * 1.7 + seed) * 0.3 + Math.sin(t * f * 25.76 + o * 2.9) * 0.1;
  const [r, u] = axes(cam), far = Math.hypot(...cam.pos.map((v, i) => v - cam.target[i])), k = amount * ((cam.fov * Math.PI) / 180) * 0.035 * far;
  const by = (i: number) => r[i] * n(0.31, 1) * k + u[i] * n(0.27, 2.4) * k * 0.8;
  return { ...cam, target: cam.target.map((v, i) => v + by(i)) as V3 };
}

/** One frame. `still`: without the sway, for the checks. */
export function drawFrame(p: Picture, plan: ScenePlan, b: Blocking, t: number, still = false): void {
  const i = Math.max(0, b.shots.findLastIndex((s) => s.from <= t + 1e-6)), shot = b.shots[i];
  const cam = still ? cameraAt(shot, t) : sway(cameraAt(shot, t), shot.sway, t, i * 7.3);
  const [r, u, k] = axes(cam), f = 1 / Math.tan((cam.fov * Math.PI) / 360), view: View = { r, u, k, pos: cam.pos, fx: f / (p.width / p.height), fy: f };
  const { width: w, back, height: h, outdoors } = b.room, front = 9;
  p.clear(outdoors ? [150, 195, 235] : [207, 214, 218], outdoors ? [215, 232, 245] : [207, 214, 218]);
  p.draw(BOX, [outdoors ? 60 : w, 0.02, outdoors ? 60 : front - back], 0, [0, -0.02, outdoors ? 0 : (front + back) / 2], outdoors ? "#8fae6d" : "#c9b28c", "floor", view);
  if (!outdoors) {
    p.draw(BOX, [w, h, 0.05], 0, [0, 0, back - 0.03], "#9db4c4", "wall", view);
    // A side wall the camera stands beyond is left out.
    if (cam.pos[0] < w / 2 - 0.1) p.draw(BOX, [0.05, h, front - back], 0, [w / 2 + 0.03, 0, (front + back) / 2], "#b8a48e", "wall", view);
    if (cam.pos[0] > -w / 2 + 0.1) p.draw(BOX, [0.05, h, front - back], 0, [-w / 2 - 0.03, 0, (front + back) / 2], "#a9b59a", "wall", view);
  }
  for (const o of b.boxes) p.draw(o.shape === "cylinder" ? CYLINDER : o.shape === "sphere" ? SPHERE : BOX, o.max.map((v, j) => v - o.min[j]) as V3, 0, [(o.min[0] + o.max[0]) / 2, o.min[1], (o.min[2] + o.max[2]) / 2], o.set.startsWith("floor") ? "#c9b28c" : COLOURS[o.colour], `set:${o.set}`, view);
  for (const a of b.actors) {
    const who = plan.people.find((q) => q.id === a.id)!, [x, z] = positionAt(a, t), yaw = facingAt(a, t), s = a.height / 1.75, seated = sitsAt(a, t), drop = seated ? -0.42 : 0, name = `who:${a.id}`;
    const sn = Math.sin((yaw * Math.PI) / 180), cs = Math.cos((yaw * Math.PI) / 180);
    const part = (m: Mesh, size: V3, at: V3, hex: string, tag = name) => p.draw(m, size.map((v) => v * s) as V3, yaw, [x + (at[0] * cs + at[2] * sn) * s, at[1] * s + drop, z + (-at[0] * sn + at[2] * cs) * s], hex, tag, view);
    const legs = COLOURS[who.bottom], top = COLOURS[who.top], hair = COLOURS[who.hairColour];
    if (seated) { part(BOX, [0.34, 0.17, 0.5], [0, 0.84, 0.25], legs); part(BOX, [0.3, 0.46, 0.14], [0, 0.42, 0.44], legs); part(SPHERE, [0.3, 0.12, 0.38], [0, 0.42, 0.5], "#3a2a22"); }
    else { part(LEGS, [0.34, 0.84, 0.24], [0, 0.05, 0], legs); part(SPHERE, [0.3, 0.12, 0.38], [0, 0, 0.04], "#3a2a22"); }
    part(TORSO, [0.42, 0.56, 0.29], [0, 0.86, 0], top); part(SPHERE, [0.42, 0.15, 0.29], [0, 1.345, 0], top);
    part(CYLINDER, [0.115, 0.13, 0.115], [0, 1.43, 0], SKIN);
    part(SPHERE, [0.212, 0.265, 0.23], [0, 1.498, 0], SKIN, `head:${a.id}`);
    // A white nose shows which way they face.
    p.draw(SPHERE, [0.05 * s, 0.05 * s, 0.05 * s], yaw, [x + sn * 0.135 * s, 1.6 * s + drop, z + cs * 0.135 * s], "#ffffff", `head:${a.id}`, view);
    const lock = (size: V3, at: V3) => part(SPHERE, size, at, hair, `head:${a.id}`);
    if (who.hair === "curly") lock([0.33, 0.33, 0.33], [0, 1.525, -0.055]);
    else if (who.hair !== "bald") { lock([0.262, 0.262, 0.262], [0, 1.55, -0.032]); if (who.hair === "long") lock([0.275, 0.4, 0.14], [0, 1.3, -0.075]); if (who.hair === "bun") lock([0.12, 0.12, 0.12], [0, 1.76, -0.06]); if (who.hair === "cap") part(BOX, [0.17, 0.02, 0.13], [0, 1.7, 0.14], hair, `head:${a.id}`); }
  }
  b.props.forEach((o, j) => { const q = plan.props[j]; p.draw(q.shape === "ball" ? SPHERE : q.shape === "box" ? BOX : CYLINDER, o.size, 0, propAt(b, o, t), COLOURS[q.colour], `prop:${o.id}`, view); });
}


/** Shrinks a picture drawn at twice the size: smooth edges. In steps of 8, which nobody sees on flat colours and which makes the clip several times smaller. */
function halve(p: Picture): Uint8Array {
  const w = p.width / 2, h = p.height / 2, out = new Uint8Array(w * h * 3), c = p.colour, row = p.width * 3;
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++) { const j = y * 2 * row + x * 6; for (let k = 0; k < 3; k++) out[i++] = Math.min(255, ((c[j + k] + c[j + 3 + k] + c[j + row + k] + c[j + row + 3 + k] + 16) >> 5) << 3); }
  return out;
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const join = (parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export async function png(width: number, height: number, pixels: Uint8Array): Promise<Uint8Array> {
  const row = width * 3, raw = new Uint8Array((row + 1) * height);
  for (let y = 0; y < height; y++) { const o = y * (row + 1), s = y * row; raw[o] = y ? 2 : 0; for (let x = 0; x < row; x++) raw[o + 1 + x] = y ? pixels[s + x] - pixels[s - row + x] : pixels[s + x]; }
  const chunk = (type: string, data: Uint8Array) => { const body = join([ascii(type), data]), out = new Uint8Array(body.length + 8), v = new DataView(out.buffer); v.setUint32(0, data.length); out.set(body, 4); let c = 0xffffffff; for (const b of body) c = CRC[(c ^ b) & 255] ^ (c >>> 8); v.setUint32(4 + body.length, (c ^ 0xffffffff) >>> 0); return out; };
  const head = new Uint8Array(13), v = new DataView(head.buffer);
  v.setUint32(0, width); v.setUint32(4, height); head.set([8, 2, 0, 0, 0], 8);
  return join([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk("IHDR", head), chunk("IDAT", await deflate(raw)), chunk("IEND", new Uint8Array(0))]);
}

/** An AVI whose frames are PNGs: lossless, small for flat colours, and every ffmpeg reads it. */
export function avi(frames: Uint8Array[], width: number, height: number, fps: number): Uint8Array {
  const u32 = (...n: number[]) => { const out = new Uint8Array(n.length * 4), v = new DataView(out.buffer); n.forEach((x, i) => v.setUint32(i * 4, x >>> 0, true)); return out; };
  const chunk = (id: string, data: Uint8Array) => join([ascii(id), u32(data.length), data, new Uint8Array(data.length % 2)]);
  const listOf = (type: string, parts: Uint8Array[]) => chunk("LIST", join([ascii(type), ...parts]));
  const largest = Math.max(...frames.map((f) => f.length));
  const header = listOf("hdrl", [
    chunk("avih", u32(Math.round(1e6 / fps), largest * fps, 0, 0x10, frames.length, 0, 1, largest, width, height, 0, 0, 0, 0)),
    listOf("strl", [chunk("strh", join([ascii("vidsMPNG"), u32(0, 0, 0, 1, fps, 0, frames.length, largest, 0xffffffff, 0, 0, 0)])), chunk("strf", join([u32(40, width, height, 1 | (24 << 16)), ascii("MPNG"), u32(width * height * 3, 0, 0, 0, 0)]))]),
  ]);
  let at = 4;
  const index = frames.map((f) => { const entry = join([ascii("00dc"), u32(0x10, at, f.length)]); at += 8 + f.length + (f.length % 2); return entry; });
  return chunk("RIFF", join([ascii("AVI "), header, listOf("movi", frames.map((f) => chunk("00dc", f))), chunk("idx1", join(index))]));
}

/** The clip's frame size: small, in the video's shape. */
export function clipSize(aspect: number): [number, number] {
  const even = (n: number) => Math.round(n / 32) * 32;
  const long = 640;
  return aspect >= 1 ? [long, even(long / aspect)] : [even(long * aspect), long];
}

/** The whole clip, exactly `frames` long. `pause` lets a browser breathe between frames. */
export async function renderClip(plan: ScenePlan, b: Blocking, frames: number, fps: number, pause?: (done: number) => Promise<void>): Promise<Uint8Array> {
  const [w, h] = clipSize(b.aspect), big = new Picture(w * 2, h * 2), out: Uint8Array[] = [];
  for (let i = 0; i < frames; i++) { drawFrame(big, plan, b, Math.min(i / fps, b.seconds - 1e-3)); out.push(await png(w, h, halve(big))); await pause?.(i + 1); }
  return avi(out, w, h, fps);
}

/** A row of stills per view: start, middle and end. For a person to look at. */
export async function contactSheet(plan: ScenePlan, b: Blocking): Promise<Uint8Array> {
  const [w, h] = clipSize(b.aspect).map((n) => n / 2), p = new Picture(w * 2, h * 2), row = w * 3 * 3, out = new Uint8Array(row * h * b.shots.length);
  b.shots.forEach((s, i) => [0.02, 0.5, 0.98].forEach((u, j) => { drawFrame(p, plan, b, s.from + (s.to - s.from) * u, true); const px = halve(p); for (let y = 0; y < h; y++) out.set(px.subarray(y * w * 3, (y + 1) * w * 3), (i * h + y) * row + j * w * 3); }));
  return png(w * 3, h * b.shots.length, out);
}
