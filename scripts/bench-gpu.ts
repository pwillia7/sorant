/**
 * Times real renders on the ComfyUI machine: Windows, one NVIDIA card.
 *
 *   pnpm bench:gpu                  # says what it would do; contacts nothing
 *   pnpm bench:gpu --preflight      # asks whether it could run now; changes nothing
 *   pnpm bench:gpu --yes            # renders, on your GPU
 *
 *   --ssh <alias>       the ComfyUI machine, when this is not it
 *   --cases a,b         of baseline, reference, handoff, voice; baseline always runs first
 *   --repeats 4         runs of each case
 *   --max-jobs 20       and --minutes 60: it stops at whichever comes first
 *   --save-baseline     keep this session as what later ones are compared with
 *
 * It will not start, and stops, when Plex is streaming, Qwen or anything else
 * is using the card, someone has a run queued, or it cannot find out. It
 * cancels only its own runs, and never restarts, unloads, clears or changes
 * anything. No director runs, so nothing is billed. Needs COMFY_URL, and
 * PLEX_TOKEN if Plex is running there.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { version } from "../package.json";
import { CASES } from "./gpu/cases";
import { systemStats } from "../src/lib/comfy";
import { comfyProgram, probeMachine, type ComfyProgram } from "./gpu/probe";
import { gpuPage } from "./gpu/report";
import { describeMachine, LIMITS, preflight, runCases } from "./gpu/run";
import { graphHashes, type Session } from "./gpu/session";
import { loadEnvFiles } from "./lib/env";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => (flag(name) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const fail = (why: string): never => {
  console.error(why);
  process.exit(2);
};
const KNOWN = ["yes", "preflight", "ssh", "cases", "repeats", "max-jobs", "minutes", "save-baseline"];
const count = (name: string, fallback: number, most: number) => {
  const value = Number(option(name) ?? fallback);
  return Number.isInteger(value) && value >= 1 && value <= most ? value : fail(`--${name} takes 1 to ${most}.`);
};
const GPU_DIR = resolve("bench-results/gpu");

async function main() {
  const unknown = args.filter((one) => one.startsWith("--") && !KNOWN.includes(one.slice(2)));
  if (unknown.length > 0) fail(`Unknown: ${unknown.join(", ")}`);
  const wanted = option("cases")?.split(",") ?? CASES.map((one) => one.id);
  const strange = wanted.filter((id) => !CASES.some((one) => one.id === id));
  if (strange.length > 0) fail(`No case ${strange.join(", ")}. There are: ${CASES.map((one) => one.id).join(", ")}`);
  const cases = CASES.filter((one) => one.id === "baseline" || wanted.includes(one.id));
  const repeats = count("repeats", 4, 10);
  const limits = { ...LIMITS, maxJobs: count("max-jobs", LIMITS.maxJobs, 60), totalMinutes: count("minutes", LIMITS.totalMinutes, 240) };
  const ssh = option("ssh");

  const jobs = cases.reduce((sum, one) => sum + one.steps.length, 0) * repeats;
  console.log(`${jobs} renders, one at a time: ${cases.map((one) => one.name).join("; ")}; ${repeats} of each.`);
  console.log(`Stops after ${limits.maxJobs} renders, ${limits.totalMinutes} minutes, or ${limits.jobMinutes} minutes on one. Leaves its clips in ComfyUI's output folder. Nothing is billed.`);
  if (!flag("yes") && !flag("preflight")) return console.log("\nNothing was contacted. --preflight asks whether it could run now; --yes runs it.");

  if (!ssh && process.platform !== "win32") fail("Run this on the ComfyUI machine (Windows), or name it with --ssh <alias>.");
  loadEnvFiles();
  if (!process.env.COMFY_URL) fail("COMFY_URL is not set.");
  // Asked until it says, and then kept: it is slow to answer while it renders.
  let comfy: ComfyProgram | null = null;
  const probe = async () => {
    comfy ??= comfyProgram(await systemStats().catch(() => null));
    return probeMachine({ ssh, plexToken: process.env.PLEX_TOKEN, comfy });
  };
  const { probe: seen, refused } = await preflight(probe);
  if (seen?.gpu) console.log(`\n${seen.gpu.name}: ${seen.gpu.usedMb} of ${seen.gpu.totalMb} MB used, ${seen.gpu.percent}% busy.${seen.qwen ? " Qwen is running; if it wakes, the benchmark stops." : ""}`);
  if (refused.length > 0) {
    console.log(`\nSKIPPED. Not run because:\n${refused.map((one) => `- ${one}`).join("\n")}`);
    process.exitCode = 3;
    return;
  }
  if (!flag("yes")) return console.log("\nIt could run now. Nothing was queued.");

  const stop = new AbortController();
  process.on("SIGINT", () => {
    console.log("\nStopping, and cancelling the run in progress…");
    stop.abort();
  });
  const made = new Date().toISOString();
  const session: Session = {
    made, app: { version, commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim() },
    machine: await describeMachine(seen), limits, repeats, command: `pnpm bench:gpu ${args.join(" ")}`, graphs: graphHashes(cases.map((one) => one.id)), results: [],
  };
  mkdirSync(GPU_DIR, { recursive: true });
  const kept = resolve(GPU_DIR, "baseline.json");
  const baseline = existsSync(kept) ? (JSON.parse(readFileSync(kept, "utf8")) as Session) : null;
  const file = resolve(GPU_DIR, `session-${made.replace(/[:.]/g, "-")}.json`);
  const save = () => {
    for (const path of [file, resolve(GPU_DIR, "latest.json")]) writeFileSync(path, JSON.stringify(session, null, 1));
    writeFileSync(resolve(GPU_DIR, "report.html"), gpuPage(session, baseline));
  };
  await runCases({ cases, repeats, limits, probe, signal: stop.signal }, (sofar, stopped) => {
    Object.assign(session, { results: sofar, stopped });
    save();
    const last = sofar[sofar.length - 1];
    if (last.promptId) console.log(`${last.name}, seed ${last.seed}: ${last.outcome}${last.renderSeconds ? `, ${last.renderSeconds.toFixed(1)} s (${last.start})` : ""}${last.why ? `. ${last.why}` : ""}`);
  });
  if (session.stopped) console.log(`\nStopped: ${session.stopped}`);
  if (flag("save-baseline")) {
    if (session.results.every((one) => one.outcome === "passed")) writeFileSync(kept, JSON.stringify(session, null, 1));
    else console.log("Not kept as the baseline: not every run passed.");
  }
  console.log(`\nReport: ${resolve(GPU_DIR, "report.html")}\nResults: ${file}`);
  if (session.results.some((one) => one.outcome === "failed" || one.outcome === "stopped")) process.exitCode = 1;
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
