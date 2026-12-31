import { createHash } from "node:crypto";
import { CASES, graphFor } from "./cases";
import type { Limits, Machine, Measured } from "./run";

export interface Session {
  made: string;
  app: { version: string; commit: string };
  machine: Machine;
  limits: Limits;
  repeats: number;
  command: string;
  /** Each step's graph at the first seed, so a changed graph is not compared with. */
  graphs: Record<string, string>;
  results: Measured[];
  stopped?: string;
}

export function graphHashes(ids: string[]): Record<string, string> {
  const made = { clip: "clip.mp4", clipSeconds: 124 / 24, tail: "tail.latent" };
  return Object.fromEntries(CASES.filter((one) => ids.includes(one.id)).flatMap((one) => one.steps.map((step) =>
    [step.id, createHash("sha256").update(JSON.stringify(graphFor(step, 0, made))).digest("hex").slice(0, 16)])));
}

/** What has to be the same for two sessions' times to mean the same thing. */
const SAME = ["gpu", "driver", "vramMb", "powerLimitWatts", "ramMb", "comfyui", "pytorch", "flags"] as const;
const LABEL: Record<(typeof SAME)[number], string> = {
  gpu: "graphics card", driver: "driver", vramMb: "video memory", powerLimitWatts: "power limit", ramMb: "RAM", comfyui: "ComfyUI version", pytorch: "PyTorch version", flags: "ComfyUI switches",
};

/** Why these two may not be compared. Something unknown on either side is a reason. */
export const differences = (a: Session, b: Session): string[] =>
  SAME.filter((key) => a.machine[key] === undefined || JSON.stringify(a.machine[key]) !== JSON.stringify(b.machine[key])).map((key) => LABEL[key]);

export const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** Times that count: finished, and not out of ComfyUI's cache. */
export const timesOf = (session: Session, step: string, start: Measured["start"]) =>
  session.results.filter((one) => one.step === step && one.start === start && one.outcome === "passed" && !one.reused && one.renderSeconds !== undefined).map((one) => one.renderSeconds!);

export interface Compared {
  step: string;
  start: NonNullable<Measured["start"]>;
  before: { median: number; count: number };
  now: { median: number; count: number };
  percent: number;
  verdict: "slower" | "faster" | "no clear change" | "too few runs to say";
}
/** At least this many each side, and this much, before a difference is called one. */
const ENOUGH = 3;
const CLEAR_PERCENT = 10;

export function compare(baseline: Session, session: Session): Compared[] {
  const found: Compared[] = [];
  for (const [step, hash] of Object.entries(session.graphs)) {
    if (baseline.graphs[step] !== hash) continue;
    for (const start of ["cold", "warm", "switched"] as const) {
      const [before, now] = [timesOf(baseline, step, start), timesOf(session, step, start)];
      if (before.length === 0 || now.length === 0) continue;
      const percent = 100 * (median(now) / median(before) - 1);
      const verdict = Math.min(before.length, now.length) < ENOUGH ? "too few runs to say" : percent > CLEAR_PERCENT ? "slower" : percent < -CLEAR_PERCENT ? "faster" : "no clear change";
      found.push({ step, start, before: { median: median(before), count: before.length }, now: { median: median(now), count: now.length }, percent, verdict });
    }
  }
  return found;
}
