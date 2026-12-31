/**
 * Everything to check before a release that needs no GPU, no key and no
 * network, and one report of it.
 *
 *   pnpm check:release                # types, workflows, tests, a build, a browser
 *   pnpm check:release --no-browser   # without the build and the browser
 *   pnpm check:release --only browser # one or more of: types workflows tests build browser
 *
 * Each check runs under scripts/lib/no-egress.cjs, which refuses any connection
 * off this machine, and with no address or key of yours in its environment. The
 * report is bench-results/release/report.html, with results.json beside it. It
 * shows the last `pnpm bench:gpu` session if there is one, and never starts one.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { version } from "../package.json";
import { gpuSection } from "./gpu/report";
import type { Session } from "./gpu/session";
import { badge, esc, page, table, type Outcome } from "./release/page";

interface Check {
  id: string;
  name: string;
  /** What someone types to run it alone. */
  command: string;
  run: string[];
  after?: string;
}
const tsx = "node_modules/tsx/dist/cli.mjs";
const next = "node_modules/next/dist/bin/next";
const CHECKS: Check[] = [
  { id: "types", name: "Types", command: "pnpm typecheck", run: ["node_modules/typescript/bin/tsc", "--noEmit"] },
  { id: "workflows", name: "Workflow graphs", command: "pnpm check:workflows", run: [tsx, "scripts/check-workflows.ts"] },
  { id: "tests", name: "Offline tests", command: "pnpm test", run: [tsx, "--test", "--test-reporter=tap", "tests/*.test.ts"] },
  // `next build` itself: `pnpm build` first fetches the live model list and rewrites a file.
  { id: "build", name: "Production build", command: "pnpm exec next build", run: [next, "build"] },
  { id: "browser", name: "Browser tests", command: "pnpm test:browser", run: [tsx, "--test", "--test-reporter=tap", "tests/browser/*.test.ts"], after: "build" },
];

interface Result extends Omit<Check, "run" | "after"> {
  outcome: Outcome;
  why?: string;
  seconds?: number;
  tests?: { passed: number; failed: number; skipped: number; names: Array<{ name: string; ok: boolean }> };
  /** Addresses it tried to reach and was refused. */
  refused?: string[];
  output?: string;
}

/** What is known not to be covered. Read before a release, not after. */
const RISKS = [
  "The ComfyUI in these tests is a stand-in. It cannot show that a real one accepts a graph, or that a render looks or sounds right. pnpm check:nodes and pnpm smoke ask a real one.",
  "Sending a run is not exactly-once. If ComfyUI takes a run and restarts before the app hears back, Resume can render that part again.",
  "The browser tests cover single runs, long Remix, and stopping, resuming and replacing in Character swap, Music video and Multi-scene. Planning a video and joining those are covered below the page only.",
  "One browser is tested, Chromium. Safari and phones are not.",
  "Uploads over 4.5 MB go through Vercel Blob, which is tested against a stand-in only.",
];

const OUT = resolve("bench-results/release");
const args = process.argv.slice(2);
const only = args.includes("--only") ? args.slice(args.indexOf("--only") + 1) : undefined;

/** Your environment without anything that is an address, a key or a setting of the app's. */
function cleanEnv(log: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(COMFY|APP_|BLOB_|VERCEL|AI_GATEWAY|SORANT|PLEX|NODE_OPTIONS|GITHUB_TOKEN|GH_TOKEN)/.test(name)));
  return {
    ...env, NEXT_TELEMETRY_DISABLED: "1", SORANT_UPDATE_CHECK: "off", SORANT_EGRESS_LOG: log,
    NODE_OPTIONS: `--require ${JSON.stringify(resolve("scripts/lib/no-egress.cjs"))}`,
  } as unknown as NodeJS.ProcessEnv;
}

function runCheck(check: Check): Promise<Result> {
  const { id, name, command } = check;
  const log = resolve(OUT, `refused-${id}.log`);
  rmSync(log, { force: true });
  const startedAt = Date.now();
  return new Promise((done) => {
    const child = spawn(process.execPath, check.run, { env: cleanEnv(log), stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("close", (code) => {
      const total = (what: string) => Number(new RegExp(`^# ${what} (\\d+)$`, "m").exec(output)?.[1] ?? 0);
      const tests = check.run.includes("--test")
        ? {
            passed: total("pass"), failed: total("fail"), skipped: total("skipped"),
            names: [...output.matchAll(/^ *(not ok|ok) \d+ - (.+)$/gm)].map(([, how, what]) => ({ name: what, ok: how === "ok" })).filter(({ name: what }) => !/\.test\.ts$/.test(what)),
          }
        : undefined;
      const none = tests && tests.passed + tests.failed === 0;
      const failed = code !== 0 || none;
      done({
        id, name, command, outcome: failed ? "failed" : "passed", seconds: (Date.now() - startedAt) / 1000, tests,
        ...(none ? { why: "It ran no tests." } : {}),
        ...(existsSync(log) ? { refused: [...new Set(readFileSync(log, "utf8").trim().split("\n"))] } : {}),
        ...(failed ? { output: output.split("\n").slice(-120).join("\n").replaceAll(process.env.HOME ?? "\0", "~") } : {}),
      });
      rmSync(log, { force: true });
    });
  });
}

async function main() {
  const strange = (only ?? []).filter((id) => !CHECKS.some((check) => check.id === id));
  if (strange.length > 0 || (only && only.length === 0)) throw new Error(`--only takes ${CHECKS.map((check) => check.id).join(", ")}.`);
  mkdirSync(OUT, { recursive: true });
  // Part of the checks does not replace the report of all of them.
  const part = only || args.includes("--no-browser") ? "partial-" : "";
  const wanted = (check: Check) => (only ? only.includes(check.id) : !(args.includes("--no-browser") && ["build", "browser"].includes(check.id)));

  // Those that need nothing from each other at once, then the browser on what was built.
  const running = new Map<string, Promise<Result>>();
  for (const check of CHECKS) {
    const { id, name, command } = check;
    running.set(id, !wanted(check)
      ? Promise.resolve({ id, name, command, outcome: "skipped", why: "Not asked for." })
      : (async () => {
          const before = check.after ? await running.get(check.after) : undefined;
          if (before?.outcome === "failed") return { id, name, command, outcome: "skipped" as const, why: `${before.name} failed.` };
          return runCheck(check);
        })());
  }
  const results: Result[] = [];
  for (const each of running.values()) {
    const one = await each;
    results.push(one);
    console.log(`${one.outcome.padEnd(8)}${one.name}${one.tests ? `: ${one.tests.passed} passed, ${one.tests.failed} failed` : ""}${one.seconds ? ` (${one.seconds.toFixed(0)} s)` : ""}${one.why ? `. ${one.why}` : ""}`);
    if (one.output) console.log(one.output.split("\n").slice(-40).join("\n"));
  }

  const read = (path: string) => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Session) : null);
  const [gpu, baseline] = [read("bench-results/gpu/latest.json"), read("bench-results/gpu/baseline.json")];
  const git = (...what: string[]) => execFileSync("git", what, { encoding: "utf8" }).trim();
  const commit = `${git("rev-parse", "--short", "HEAD")}${git("status", "--porcelain") ? " with uncommitted changes" : ""}`;
  const made = new Date().toISOString();
  const failed = results.some((one) => one.outcome === "failed");
  const complete = results.every((one) => one.outcome === "passed");
  writeFileSync(resolve(OUT, `${part}results.json`), JSON.stringify({ made, version, commit, node: process.version, platform: process.platform, outcome: failed ? "failed" : complete ? "passed" : "incomplete", checks: results, gpu: gpu ? { outcome: gpu.stopped ? "stopped" : gpu.results.every((one) => one.outcome === "passed") ? "passed" : "failed", made: gpu.made, commit: gpu.app.commit } : { outcome: "pending" }, risks: RISKS }, null, 1));
  const refused = results.flatMap((one) => (one.refused ?? []).map((address) => [esc(one.name), esc(address)]));
  writeFileSync(resolve(OUT, `${part}report.html`), page("Release check", `<h1>Release check</h1>
<p class="dim">Version ${esc(version)}, ${esc(commit)}. Made ${made} on ${process.platform}, Node ${process.version}.</p>
<p>${failed ? `<span class="failed">Failed.</span> Do not release this.` : complete ? `<span class="passed">Every offline check passed.</span> A real GPU is a separate question, below.` : `<span class="skipped">Incomplete.</span> Some checks were not run.`}</p>
<h2>Checks</h2>${table(["Check", "Result", "Tests", "Took", "Run it alone", "Note"], results.map((one) => [esc(one.name), badge(one.outcome), one.tests ? `${one.tests.passed} passed, ${one.tests.failed} failed, ${one.tests.skipped} skipped` : "–", one.seconds ? `${one.seconds.toFixed(0)} s` : "–", `<code>${esc(one.command)}</code>`, esc(one.why ?? "")]))}
${results.filter((one) => one.output).map((one) => `<h3>${esc(one.name)}: the end of what it said</h3><pre>${esc(one.output)}</pre>`).join("")}
<h3>Kept on this machine</h3><p>Every check ran with connections off this machine refused. ${refused.length === 0 ? "Nothing tried to make one." : "These were tried, and refused:"}</p>${refused.length > 0 ? table(["Check", "Address"], refused) : ""}
<h2>GPU benchmark</h2>${gpuSection(gpu, baseline)}
<h2>Risks that remain</h2><ul>${RISKS.map((risk) => `<li>${esc(risk)}</li>`).join("")}</ul>
<h2>Every test</h2>${results.filter((one) => one.tests).map((one) => `<details><summary>${esc(one.name)}</summary>${table(["Test", "Result"], one.tests!.names.map((each) => [esc(each.name), badge(each.ok ? "passed" : "failed")]))}</details>`).join("")}`));
  console.log(`\nGPU benchmark: ${gpu ? `last run ${gpu.made}` : "pending. See pnpm bench:gpu"}\nReport: ${resolve(OUT, `${part}report.html`)}\nResults: ${resolve(OUT, `${part}results.json`)}`);
  if (failed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
});
