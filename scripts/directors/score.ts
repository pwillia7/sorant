import { countWords } from "../../src/lib/workflows/script-lines";
import { ALIGNMENT, promptForH3, type Run } from "./variants";

export type Group = "format" | "adherence" | "additions";
export interface Check {
  id: string;
  group: Group;
  pass: boolean;
  detail?: string;
}

const FIELDS = ["integrated_multimodal_description", "overall_soundscape", "non_diegetic_music"];
const SECTIONS = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];
const VISUAL_MARKERS = ["fully_preserved", "partially_preserved", "attribute_transfer", "weak_reference"];
const AUDIO_MARKERS = ["fully_copy", "partially_copy", "reference", "weak_reference"];
/** Common camera words outside H3's closed list. */
const FOREIGN_CAMERA = /\b(?:camera|shot) (?:\w+ )?(?:dollies|dolly|cranes|orbits|whips|glides|swoops|drifts)\b/i;

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const clock = (minutes: string, seconds: string) => Number(minutes) * 60 + Number(seconds);

/** The output cut into its labelled parts; null where the labels are wrong. */
function sections(text: string, names: string[]): Record<string, string> | null {
  const found = [...text.matchAll(/^[ \t]*([a-z_]+):/gm)].filter((match) => [...FIELDS, ...SECTIONS].includes(match[1]));
  if (found.map((match) => match[1]).join() !== names.join()) return null;
  return Object.fromEntries(found.map((match, i) => [match[1], text.slice(match.index + match[0].length, found[i + 1]?.index).trim()]));
}

/**
 * What can be told about a director's reply by reading it. Whether the video
 * looks right, or like the person, is not among them.
 */
export function scoreOutput(run: Run, written: string): Check[] {
  const { context, fixture: { expect } } = run;
  const checks: Check[] = [];
  const check = (group: Group, id: string, pass: boolean, detail = "") => checks.push({ id, group, pass, ...(pass || !detail ? {} : { detail }) });
  const full = context.director === "reference" || context.director === "remix";
  const names = full ? SECTIONS : FIELDS;
  const text = promptForH3(run, written).trim();
  const parts = sections(text, names);

  check("format", "fields in order", parts !== null, `expected ${names.join(", ")}`);
  const opening = context.director === "image" || context.director === "extend" ? ALIGNMENT : "";
  // The app puts a LoRA's trigger in front of everything.
  const trigger = run.graph["style-prompt"] ? `${run.graph["style-prompt"].inputs.string_a},` : "";
  const before = text.slice(0, Math.max(0, text.search(new RegExp(`${names[0]}:`)))).replace(trigger, "").trim();
  check("format", opening ? "alignment line first" : "nothing before the first field", before === opening, before.slice(0, 120));
  check("format", "no markdown", !/```|^\s*#{1,4} |\*\*/m.test(text));

  const body = parts ? parts[full ? "detailed_description" : "integrated_multimodal_description"] : text;
  const marks = [...new Set([...body.matchAll(/\[Shot (\d+)\]/g)].map((match) => Number(match[1])))];
  check("format", "shots numbered from 1", marks.length > 0 && marks.every((n, i) => n === i + 1), marks.join(", ") || "no [Shot 1]");
  check("format", "[Shot 1] has no time", !/\[Shot 1\],? At \d/i.test(body));
  const cuts = [...body.matchAll(/\[Shot (?!1\])\d+\],? At (\d\d):(\d\d\.\d+)/g)].map((match) => clock(match[1], match[2]));
  const timed = [...body.matchAll(/\bAt (\d\d):(\d\d\.\d+)/g)].map((match) => clock(match[1], match[2]));
  if (context.seconds > 0) {
    check("format", "every later shot is timed", cuts.length === Math.max(0, marks.length - 1));
    check("format", "times increase, inside the length", timed.every((at, i) => at > (timed[i - 1] ?? 0) && at < context.seconds), `${timed.join(", ")} in ${context.seconds.toFixed(2)} s`);
  } else check("format", "no times on an unmeasured clip", timed.length === 0);

  const speech = [...body.matchAll(/<d>([\s\S]*?)<\/d>/g)].map((match) => ({ at: match.index, tag: match[1].match(/^\s*\[([^\]]+)\]/)?.[1], words: match[1].replace(/^\s*\[[^\]]+\]\s*/, "").trim() }));
  check("format", "every <d> is closed and tagged", (text.match(/<d>/g)?.length ?? 0) === (text.match(/<\/d>/g)?.length ?? 0) && speech.every((line) => line.tag));
  const given = (expect.lines ?? []).map(plain);
  const users = (words: string) => given.some((line) => line.includes(plain(words)));
  // A line the user typed out is put in whole, however long they made it.
  const loose = speech.filter((line) => !(context.script && users(line.words)) && (/[.?!]\s+\S/.test(line.words) || !/[.?!,]$/.test(line.words) || countWords(line.words) > 14));
  check("format", "one short, finished sentence per <d>", loose.length === 0, loose.map((line) => line.words).join(" / "));
  // Only the first: a line carried on by the same person may just be "adds".
  check("format", "speakers have IDs", speech.length === 0 || /\(S1\)/.test(body.slice(0, speech[0].at)));
  check("format", "camera words from H3's list", !FOREIGN_CAMERA.test(body), body.match(FOREIGN_CAMERA)?.[0]);

  if (full && parts) {
    const label = /<((?:Subject|Picture|Video|Audio) \d+)>/g;
    const defined = new Set([...parts.subject_definitions.matchAll(/^\s*[-*]?\s*<((?:Subject|Picture|Video|Audio) \d+)>/gm)].map((match) => match[1]));
    const used = new Set([...`${parts.summary}\n${parts.detailed_description}`.matchAll(label)].map((match) => match[1]));
    const loose = [...used].filter((name) => !defined.has(name) && !name.startsWith("Picture"));
    check("format", "every label used is defined", defined.size > 0 && loose.length === 0, loose.join(", "));
    const kept = Object.fromEntries([...parts.retention_analysis.matchAll(/^\s*[-*]?\s*<((?:Subject|Picture|Video|Audio) \d+)>[^:]*:\s*\**(\w+)/gm)].map((match) => [match[1], match[2]]));
    const wrong = [...defined].filter((name) => !(name.startsWith("Audio") ? AUDIO_MARKERS : VISUAL_MARKERS).includes(kept[name]));
    check("format", "every definition has a marker", wrong.length === 0, wrong.join(", "));
    check("format", "no speaker ID in retention_analysis", !/\(S\d/.test(parts.retention_analysis));
    for (const [name, marker] of Object.entries(expect.markers ?? {}))
      check("adherence", `${name} is ${marker}`, kept[name] === marker, kept[name] ?? "no line");
  }

  for (const [name, pattern] of expect.mentions) check("adherence", `mentions ${name}`, pattern.test(text));
  if (expect.shots) check("adherence", `${expect.shots} shot${expect.shots > 1 ? "s" : ""}`, marks.length === expect.shots, `${marks.length}`);
  if (expect.cuts) check("adherence", "the user's cut times", cuts.length === expect.cuts.length && expect.cuts.every((at, i) => Math.abs(cuts[i] - at) <= 0.5), cuts.join(", "));
  const spoken = plain(speech.map((line) => line.words).join(" "));
  for (const line of expect.lines ?? []) check("adherence", `says "${line}"`, spoken.includes(plain(line)));
  if (expect.onlyLines) {
    const extra = speech.filter((line) => !users(line.words));
    check("additions", expect.lines?.length ? "nobody says anything else" : "nobody speaks", extra.length === 0, extra.map((line) => line.words).join(" / "));
  }
  for (const [name, pattern] of expect.absent ?? []) check("additions", `no ${name.replace(/^an? /, "")}`, !pattern.test(text), text.match(pattern)?.[0]);
  for (const name of expect.noLabel ?? []) check("additions", `no <${name}>`, !text.includes(`<${name}>`));
  if (context.director === "extend" && parts) check("additions", "no invented music", /^N\/A/i.test(parts.non_diegetic_music), parts.non_diegetic_music.slice(0, 80));
  check("additions", "no quality filler", !/\bmasterpiece\b|\b8K\b|award-winning|best quality/i.test(text));
  return checks;
}

export const malformed = (checks: Check[]) => checks.some((one) => one.group === "format" && !one.pass);
