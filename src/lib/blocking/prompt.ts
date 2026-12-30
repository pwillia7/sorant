// blocking/prompt eec5663a717ef4d7
// 3D blocking, part 5: the prompt H3 gets with the clip, written from the same
// scene as the clip, so the two can't disagree. The wording is the one the
// 2026-12-29 renders followed (docs/h3-blocking-findings.md).
import { type Blocking, cameraAt, headAt, positionAt, project, STAGE_X } from "./place";
import type { ScenePlan } from "./plan";

const ANIMAL = /\b(?:raccoon|dog|puppy|cat|kitten|horse|bird|parrot|duck|goose|bear|monkey|gorilla|fox|wolf|lion|tiger|cow|pig|goat|sheep|rabbit|squirrel|mouse|rat|frog|dinosaur|penguin|animal|creature)\b/i;
const clock = (t: number) => `00:${t.toFixed(3).padStart(6, "0")}`;
const an = (s: string) => (/^[aeiou]/i.test(s) ? "an" : "a");
const SIZE = { wide: "wide shot", full: "full shot", medium: "medium shot", close: "close shot" } as Record<string, string>;
const GROUP = ["", "", "two-shot", "three-shot"];
const MOVE = { hold: "The camera holds.", "push in": "The camera pushes in slowly.", "pull back": "The camera pulls back slowly.", follow: "The camera moves along with them." } as Record<string, string>;
const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * `pictures`: how many of the people, from the first, have a <Picture N>.
 * `clip` false leaves the 3D clip out: the same plan in words only.
 */
export function blockingPrompt(plan: ScenePlan, b: Blocking, o: { pictures: number; clip?: boolean }): string {
  const clip = o.clip ?? true;
  const who = (id: string) => { const i = plan.people.findIndex((p) => p.id === id); return i < o.pictures ? `${plan.people[i].name} of <Picture ${i + 1}>` : plan.people[i].name; };
  const defs = plan.people.map((p, i) => i < o.pictures ? `<Picture ${i + 1}> is ${p.name}, ${p.look}. Keep the face, hair, build and outfit exactly as in <Picture ${i + 1}>.` : `${p.name} is ${p.look.replace(/\.$/, "")}.`);
  if (clip) {
    const dolls = plan.people.map((p) => `the stand-in with ${p.hair === "bald" ? "no hair" : `${p.hairColour} hair`}, ${an(p.top)} ${p.top} upper body and ${p.bottom} legs is ${who(p.id)}`);
    const things = plan.props.map((p) => `the ${p.colour} ${p.shape === "ball" ? "sphere" : p.shape === "flat" ? "disc" : p.shape === "box" ? "block" : "cylinder"} is the ${p.name}`);
    const set = [...new Map(plan.set.map((s) => [s.name, `the ${s.colour} ${s.kind === "sign" || s.kind === "window" ? "panel" : "shape"} is the ${s.name}`])).values()];
    defs.push(`<Video 1> is a simple 3D planning video made to plan the camera work of this video. It provides only the camera movement, the angles, the cut times, where everybody is, which way they face and who has what. The white tip of a nose shows which way that person faces. Its flat colours are only labels: ${[...dolls, ...things, ...set].join("; ")}. ${plan.people.some((p) => ANIMAL.test(p.look + " " + p.name)) ? "Every stand-in is replaced by the whole real person or animal described above, with its real body and limbs, moving naturally; an animal has its own size and shape, not the stand-in's." : "Every stand-in is replaced by the whole real person, with a real face, two arms with hands and two legs with feet, moving naturally."} Whatever floats next to a stand-in is held in that person's real hands. The room and everything in it are real, detailed and textured.`);
  }
  const has = new Map(plan.props.map((p) => [p.id, p.heldBy ?? p.on]));
  const shots = b.shots.map((s, i) => {
    const cam = cameraAt(s, s.from + (s.to - s.from) / 2), mid = s.from + (s.to - s.from) / 2;
    // Left to right as the camera really sees them.
    const row = s.of.map((id) => ({ id, x: project(cam, b.aspect, headAt(b.actors.find((a) => a.id === id)!, mid)).x })).sort((p, q) => p.x - q.x);
    const on = row.filter((r) => Math.abs(r.x) <= 1.05).map((r) => who(r.id));
    const places = on.length > 1 ? `From screen left to right: ${listed(on)}.` : `In frame: ${on[0] ?? listed(s.of.map(who))}.`;
    const enters = s.of.flatMap((id) => { const a = b.actors.find((x) => x.id === id)!, side = positionAt(a, s.from + 0.01)[0]; return Math.abs(side) > STAGE_X && a.moves.some((m) => m.from < s.to && m.to > s.from) ? [`${who(id)} enters from screen ${side < 0 ? "left" : "right"}.`] : []; });
    const leaves = s.of.flatMap((id) => { const a = b.actors.find((x) => x.id === id)!, m = a.moves.find((q) => q.from >= s.from && q.from < s.to && Math.abs(q.points.at(-1)![0]) > STAGE_X); return m ? [`${who(id)} walks out of frame at screen ${m.points.at(-1)![0] < 0 ? "left" : "right"}.`] : []; });
    const framing = `${an(SIZE[s.size])} ${s.size === "medium" || s.size === "full" ? (GROUP[s.of.length] ? SIZE[s.size].replace("shot", GROUP[s.of.length]) : s.of.length > 3 ? "medium-wide group shot" : SIZE[s.size]) : SIZE[s.size]}`;
    const acts = s.beats.map((j) => {
      const beat = plan.beats[j], said = b.lines.filter((l) => l.beat === j);
      const passes = b.gives.filter((g) => g.at >= b.beats[j].from && g.at < b.beats[j].to).map((g) => {
        const name = plan.props.find((p) => p.id === g.prop)!.name, person = (id: string) => plan.people.some((p) => p.id === id), thing = (id: string) => plan.props.find((x) => x.id === id)?.name ?? plan.set.find((x) => x.id === id)?.name ?? id, off = has.get(g.prop) ?? g.from;
        has.set(g.prop, g.to);
        return person(g.from) && person(g.to) ? `The ${name} passes from the hands of ${who(g.from)} into the hands of ${who(g.to)}, who has it from then on.` : person(g.to) ? `${who(g.to)} takes the ${name} from the ${thing(off)}.` : `${who(g.from)} puts the ${name} on the ${thing(g.to)} and lets go of it.`;
      });
      return [
        ...(s.beats.length > 1 && j !== s.beats[0] ? [`From ${b.beats[j].from.toFixed(1)} s:`] : []),
        ...beat.acting.filter((a) => s.of.includes(a.who)).map((a) => `${who(a.who)}: ${a.does.replace(/\s+$/, "").replace(/([^.!?])$/, "$1.")}`),
        ...passes,
        ...said.map((l) => `${who(l.who)} says from ${l.from.toFixed(1)} s to ${l.to.toFixed(1)} s${l.how ? `, ${l.how}` : ""}: <d>[English] ${l.words}</d>`),
      ].join(" ");
    });
    const held = [...has].filter(([, by]) => s.of.includes(by ?? "") && b.gives.every((g) => g.at < s.from || g.at >= s.to || g.prop !== [...has].find(([, x]) => x === by)?.[0]));
    const holding = held.length ? `${listed(held.map(([prop, by]) => `${who(by!)} has the ${plan.props.find((p) => p.id === prop)!.name}`))}.` : "";
    return `[Shot ${i + 1}] ${i ? `At ${clock(s.from)}, the camera cuts to ` : "The video opens on "}${framing}. ${[places, ...enters, clip ? "The camera is exactly as in <Video 1>." : MOVE[s.camera], ...acts, ...leaves, holding].filter(Boolean).join(" ")}`;
  });
  const end = (s: string) => s.replace(/([^.!?])$/, "$1.");
  return [
    `subject_definitions:\n${defs.join("\n")}`,
    `integrated_multimodal_description:\n${end(plan.style)} ${end(plan.place)} ${b.shots.length > 1 ? "One continuous moment; each cut only changes the camera angle." : "One continuous take with no cut."}\n${shots.join("\n")}${b.lines.length ? "" : "\nNobody speaks; mouths stay closed or react without words."}`,
    "overall_soundscape:\nOnly the natural sounds of the place and of what happens on screen.",
    "non_diegetic_music:\nN/A",
  ].join("\n\n");
}
