// blocking/check bf5a8a71b92945c6
// 3D blocking, part 4: does the drawn clip show what was planned? Counts pixels
// in the finished frames, so it doesn't trust the placement's own geometry.
import { type Blocking, headAt, positionAt, STAGE_X } from "./place";
import type { ScenePlan } from "./plan";
import { clipSize, drawFrame, Picture } from "./render";

export type Report = { problems: string[]; notes: string[]; views: { from: number; to: number; heads: Record<string, number>; props: Record<string, number> }[] };

export function check(plan: ScenePlan, b: Blocking): Report {
  const problems: string[] = [], notes: string[] = [], views: Report["views"] = [];
  const [w, h] = clipSize(b.aspect), p = new Picture(w / 2, h / 2);
  const count = (t: number) => { drawFrame(p, plan, b, t, true); const n = new Uint32Array(p.names.length); for (const i of p.ids) n[i]++; return (name: string) => { const i = p.names.indexOf(name); return i < 0 ? 0 : n[i]; }; };
  b.shots.forEach((s, i) => {
    const at = Array.from({ length: 7 }, (_, k) => s.from + ((s.to - s.from - 0.05) * k) / 6), heads: Record<string, number> = {}, props: Record<string, number> = {};
    const shown = at.map((t) => ({ t, px: count(t) }));
    for (const id of s.of) {
      const a = b.actors.find((x) => x.id === id)!, here = shown.filter(({ t }) => Math.abs(headAt(a, t)[0]) < 1.9 || (!a.moves.some((m) => t >= m.from && t <= m.to) && Math.abs(headAt(a, t)[0]) < STAGE_X));
      const good = here.filter(({ px }) => px(`head:${id}`) >= 6).length;
      heads[id] = Math.max(0, ...here.map(({ px }) => px(`head:${id}`)));
      if (!here.length) problems.push(`view ${i + 1}: ${id} is never on stage`);
      else if (good / here.length < 0.6) problems.push(`view ${i + 1}: ${id}'s head shows in ${good} of ${here.length} frames`);
    }
    for (const g of b.gives) if (g.at >= s.from && g.at < s.to) { props[g.prop] = Math.max(...[-0.35, 0, 0.35].map((d) => count(Math.min(s.to - 0.05, Math.max(s.from, g.at + d)))(`prop:${g.prop}`))); if (props[g.prop] < 2) problems.push(`view ${i + 1}: ${g.prop} changes hands out of sight`); }
    for (const a of b.actors) if (!s.of.includes(a.id) && shown.some(({ px }) => px(`head:${a.id}`) > 25)) notes.push(`view ${i + 1}: ${a.id} is visible too`);
    if (s.to - s.from < 1.2) problems.push(`view ${i + 1} lasts ${(s.to - s.from).toFixed(1)} s`);
    views.push({ from: s.from, to: s.to, heads, props });
  });
  const together = new Map<string, number>();
  for (let t = 0; t < b.seconds; t += 0.25) for (let i = 0; i < b.actors.length; i++) {
    const [x, z] = positionAt(b.actors[i], t), [x2, z2] = positionAt(b.actors[i], Math.min(b.seconds, t + 0.25)), v = Math.hypot(x2 - x, z2 - z) / 0.25;
    if (v > 6.5) problems.push(`${b.actors[i].id} moves at ${v.toFixed(1)} m/s around ${t.toFixed(1)} s`);
    for (let j = i + 1; j < b.actors.length; j++) { const [u, q] = positionAt(b.actors[j], t); if (Math.hypot(x - u, z - q) < 0.3 && Math.abs(x) < STAGE_X) { const pair = `${b.actors[i].id} and ${b.actors[j].id}`; together.set(pair, (together.get(pair) ?? 0) + 1); } }
  }
  // Brushing past somebody is a moment; standing in them isn't.
  for (const [pair, n] of together) (n > 2 ? problems : notes).push(`${pair} stand in the same place${n > 2 ? "" : " for a moment"}`);
  for (const g of b.gives) { const spot = (id: string): [number, number] => { const a = b.actors.find((x) => x.id === id); if (a) return positionAt(a, g.at); const o = b.boxes.filter((x) => x.set === id), me = positionAt(b.actors.find((x) => x.id === (id === g.from ? g.to : g.from))!, g.at); const near = (lo: number, hi: number, v: number) => Math.min(hi, Math.max(lo, v)); return [near(Math.min(...o.map((x) => x.min[0])), Math.max(...o.map((x) => x.max[0])), me[0]), near(Math.min(...o.map((x) => x.min[2])), Math.max(...o.map((x) => x.max[2])), me[1])]; }; if (!b.actors.some((a) => a.id === g.from || a.id === g.to)) continue; const [p1, p2] = [spot(g.from), spot(g.to)], d = Math.hypot(p1[0] - p2[0], p1[1] - p2[1]); if (d > 1.15) problems.push(`${g.prop} passes over ${d.toFixed(1)} m from ${g.from} to ${g.to}`); }
  return { problems: [...new Set(problems.map((x) => x.replace(/ around [\d.]+ s$/, "")))], notes: [...new Set(notes)], views };
}
