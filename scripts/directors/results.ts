import type { DirectorId } from "./context";
import { CONFLICTS, conflicts, coverage } from "./rules";
import { FIXTURES, type Fixture } from "./fixtures";
import { malformed, scoreOutput, type Check, type Group } from "./score";
import type { Trial } from "./trial";
import { buildRun, chars, VARIANT_IDS, words, type Run, type VariantId } from "./variants";

export const DIRECTORS: DirectorId[] = ["text", "image", "reference", "remix", "extend"];

export interface Case {
  fixture: Fixture;
  runs: Record<VariantId, Run>;
}
export const cases = (): Case[] =>
  FIXTURES.map((fixture) => ({ fixture, runs: Object.fromEntries(VARIANT_IDS.map((id) => [id, buildRun(fixture, id)])) as Record<VariantId, Run> }));

/** The whole request: the instructions and the user's own text. */
export const size = (run: Run) => ({ chars: chars(run.system!) + chars(run.user), words: words(run.system!) + words(run.user) });
export const cut = (from: number, to: number) => Math.round(100 * (1 - to / from));

/** How much of the instructions every fixture of a director shares from the first character on. */
export function sharedPrefix(director: DirectorId, variant: VariantId, all: Case[]): number {
  const texts = all.filter((one) => one.fixture.director === director).map((one) => one.runs[variant].system!);
  let at = 0;
  while (at < texts[0].length && texts.every((text) => text[at] === texts[0][at])) at++;
  return at;
}

export interface Scored extends Trial {
  checks: Check[];
}
/** Each reply scored; one that failed has no checks. */
export function scored(trials: Trial[], all: Case[]): Scored[] {
  return trials.map((trial) => {
    const run = all.find((one) => one.fixture.id === trial.fixture)?.runs[trial.variant];
    return { ...trial, checks: run && trial.written ? scoreOutput(run, trial.written) : [] };
  });
}

const mean = (numbers: (number | undefined)[]) => {
  const known = numbers.filter((one): one is number => one !== undefined);
  return known.length > 0 ? known.reduce((sum, one) => sum + one, 0) / known.length : undefined;
};

export interface Tally {
  runs: number;
  failed: number;
  retried: number;
  malformed: number;
  /** Checks passed, of those asked. */
  passed: Record<Group, [number, number]>;
  seconds?: number;
  tokensIn?: number;
  tokensOut?: number;
  cost?: number;
}

export function tally(trials: Scored[]): Tally {
  const passed = (group: Group): [number, number] => {
    const asked = trials.flatMap((trial) => trial.checks.filter((check) => check.group === group));
    return [asked.filter((check) => check.pass).length, asked.length];
  };
  // A reply out of ComfyUI's cache cost nothing and took no time, and the first
  // run of a local model includes loading it. Neither says anything about a variant.
  const timed = trials.filter((trial) => !trial.error && !trial.reused && !(trial.engine === "local" && trial.first));
  return {
    runs: trials.length,
    failed: trials.filter((trial) => trial.error).length,
    retried: trials.filter((trial) => trial.attempts > 1).length,
    malformed: trials.filter((trial) => !trial.error && malformed(trial.checks)).length,
    passed: { format: passed("format"), adherence: passed("adherence"), additions: passed("additions") },
    seconds: mean(timed.map((trial) => trial.usage?.elapsed ?? trial.seconds)),
    tokensIn: mean(timed.map((trial) => trial.usage?.tokensIn)),
    tokensOut: mean(timed.map((trial) => trial.usage?.tokensOut)),
    cost: mean(timed.map((trial) => trial.usage?.cost)),
  };
}

export interface Regression {
  fixture: string;
  variant: VariantId;
  check: string;
  baseline: string;
  now: string;
  detail?: string;
}
/** Checks a candidate passes less often than the baseline did, over the seeds both ran. */
export function regressions(trials: Scored[]): Regression[] {
  const found: Regression[] = [];
  const key = (trial: Scored) => `${trial.fixture} ${trial.engine} ${trial.model} ${trial.seed}`;
  for (const fixture of new Set(trials.map((trial) => trial.fixture)))
    for (const variant of VARIANT_IDS.slice(1)) {
      const mine = trials.filter((trial) => trial.fixture === fixture && trial.variant === variant);
      const base = trials.filter((trial) => trial.fixture === fixture && trial.variant === "baseline" && mine.some((one) => key(one) === key(trial)));
      const both = mine.filter((trial) => base.some((one) => key(one) === key(trial)));
      if (both.length === 0) continue;
      const passes = (of: Scored[], id: string) => of.filter((trial) => trial.checks.find((check) => check.id === id)?.pass).length;
      for (const id of new Set([...base, ...both].flatMap((trial) => trial.checks.map((check) => check.id)))) {
        const [before, now] = [passes(base, id), passes(both, id)];
        if (now < before)
          found.push({
            fixture, variant, check: id, baseline: `${before}/${base.length}`, now: `${now}/${both.length}`,
            detail: both.flatMap((trial) => trial.checks.filter((check) => check.id === id && !check.pass).map((check) => check.detail ?? "")).find(Boolean),
          });
      }
    }
  return found;
}

export interface Advice {
  director: DirectorId;
  /** Always the baseline: nothing here can show how a video looks. */
  use: "baseline";
  quality: "unverified" | "text checked, video unverified";
  text: string;
}

/** What to do about one director. Never "promote": that takes a person looking at videos. */
export function advise(director: DirectorId, all: Case[], trials: Scored[]): Advice {
  const mine = all.filter((one) => one.fixture.director === director);
  const ran = trials.filter((trial) => mine.some((one) => one.fixture.id === trial.fixture));
  const complete = (variant: VariantId) => mine.every((one) => {
    const seeds = (of: VariantId) => ran.filter((trial) => trial.fixture === one.fixture.id && trial.variant === of).map((trial) => trial.seed);
    return seeds(variant).filter((seed) => seeds("baseline").includes(seed)).length >= 2;
  });
  const candidates = VARIANT_IDS.slice(1).filter(complete);
  if (candidates.length === 0) {
    const settled = CONFLICTS.filter((rule) => mine.some((one) => conflicts(one.runs.baseline).includes(rule))).length;
    return {
      director, use: "baseline", quality: "unverified",
      text: `Keep the baseline. ${ran.length > 0 ? "The trial does not cover two seeds of every fixture for any candidate." : "Nothing has been written by a model yet."} ${
        settled > 0 ? `Try "repeats and conflicts removed" first: it settles ${settled} contradiction${settled > 1 ? "s" : ""} and changes little else.` : `There are no contradictions to settle here, so a candidate can only win on cost and speed.`}`,
    };
  }
  const worse = regressions(ran);
  const verdicts = candidates.map((variant) => {
    const lost = worse.filter((one) => one.variant === variant).length;
    const failed = ran.filter((trial) => trial.variant === variant && trial.error).length;
    const name = variant === "dedup" ? "Repeats and conflicts removed" : "Shorter, conditional";
    return lost + failed > 0
      ? `${name}: not yet, with ${lost} check${lost === 1 ? "" : "s"} worse than the baseline and ${failed} failed run${failed === 1 ? "" : "s"}.`
      : `${name}: no check got worse. Worth rendering beside the baseline and comparing by eye.`;
  });
  return { director, use: "baseline", quality: "text checked, video unverified", text: `Keep the baseline until someone has compared videos. ${verdicts.join(" ")}` };
}

export const missing = (run: Run) => coverage(run).filter((one) => !one.covered).map((one) => one.rule);
