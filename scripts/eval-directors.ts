/**
 * Compare candidate director prompts with the ones the app uses.
 *
 *   pnpm eval:directors                       # sizes, rules and a report; nothing leaves this machine
 *   pnpm eval:directors --live gateway        # what a real trial would do, and stops
 *   pnpm eval:directors --live gateway --yes  # does it: billed to the key on your ComfyUI
 *   pnpm eval:directors --live local --yes    # on the local director, using your GPU
 *
 *   --model <id>        the gateway model, or qwen38-27b / gemma-4-12b-heretic
 *   --cases a,b         only these cases, or directors (text, image, ref, remix, extend)
 *   --variants a,b      of baseline, dedup, short
 *   --repeats 2         seeds per case and version
 *   --trials <file>     put an earlier trial's replies in the report
 *   --out <file>        where the report goes (bench-results/directors/report.html)
 *   --freeze            rewrite the frozen baseline, after changing a director on purpose
 *
 * A trial runs the director stage alone. It never renders a video, and uploads
 * only the flat drawings in directors/draw.ts. Needs COMFY_URL.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadEnvFiles } from "./lib/env";
import { frozen, FROZEN_FILE } from "./directors/frozen";
import { FIXTURES } from "./directors/fixtures";
import { reportHtml } from "./directors/report";
import { advise, cases, cut, DIRECTORS, scored, size } from "./directors/results";
import { runTrials, schedule, type Engine, type Trial } from "./directors/trial";
import { VARIANT_IDS, type VariantId } from "./directors/variants";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => (flag(name) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const fail = (message: string): never => {
  console.error(message);
  process.exit(2);
};
const KNOWN = ["live", "yes", "model", "cases", "variants", "repeats", "trials", "out", "freeze"];

async function live(engine: Engine): Promise<Trial[]> {
  const wanted = option("cases")?.split(",");
  const fixtures = FIXTURES.filter((one) => !wanted || wanted.some((name) => one.id === name || one.id.startsWith(`${name}-`)));
  const variants = (option("variants")?.split(",") ?? VARIANT_IDS) as VariantId[];
  const repeats = Number(option("repeats") ?? 2);
  if (fixtures.length === 0) fail(`No such case. There are: ${FIXTURES.map((one) => one.id).join(", ")}`);
  if (variants.some((one) => !VARIANT_IDS.includes(one))) fail(`--variants takes ${VARIANT_IDS.join(", ")}`);
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) fail("--repeats takes 1 to 10");

  const { REWRITE_MODELS, defaultRewriteModel } = await import("../src/lib/workflows/rewrite-model");
  const { LOCAL_DIRECTOR_MODELS, LOCAL_LOADER_CLASS, findLocalDirectorFile } = await import("../src/lib/workflows/local-director");
  const asked = option("model");
  const model = asked ?? (engine === "gateway" ? defaultRewriteModel(true) : LOCAL_DIRECTOR_MODELS[0].id);
  const offered = engine === "gateway" ? REWRITE_MODELS : LOCAL_DIRECTOR_MODELS;
  if (!offered.some((one) => one.id === model)) fail(`--model ${model} is not offered. There are: ${offered.map((one) => one.id).join(", ")}`);

  const runs = schedule({ fixtures, variants, repeats });
  const pictures = fixtures.reduce((sum, one) => sum + (one.shown?.length ?? 0), 0);
  console.log(`${runs.length} runs of the director stage: ${fixtures.length} cases, ${variants.length} versions, ${repeats} seeds, on ${model} (${engine}).`);
  console.log(`Uploads ${pictures} synthetic drawings to your ComfyUI. Renders no video.`);
  if (engine === "gateway") {
    const price = REWRITE_MODELS.find((one) => one.id === model)!;
    console.log(`Billed to the gateway key on your ComfyUI, at $${price.pricePerMillion} per million tokens written plus what it reads. At most ${(runs.length * 2).toLocaleString("en-US")} runs if every one fails once.`);
  } else console.log("Uses your GPU for each run, and waits its turn behind whatever is queued.");
  if (!flag("yes")) {
    console.log("\nNothing was sent. Add --yes to run it.");
    process.exit(0);
  }

  loadEnvFiles();
  if (!process.env.COMFY_URL) fail("COMFY_URL is not set.");
  let file = model;
  if (engine === "local") {
    const { enumValuesFor, getNodeSchema } = await import("../src/lib/comfy");
    const files = enumValuesFor(await getNodeSchema(LOCAL_LOADER_CLASS), "clip_name") ?? [];
    file = findLocalDirectorFile(LOCAL_DIRECTOR_MODELS.find((one) => one.id === model)!, files) ?? fail(`This ComfyUI does not have ${model}, or did not answer.`);
  }
  const path = resolve(`bench-results/directors/trials-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  mkdirSync(dirname(path), { recursive: true });
  const trials = await runTrials({ fixtures, variants, repeats, engine, model: file }, (sofar) => {
    // After every run, so a trial stopped halfway keeps what it paid for.
    writeFileSync(path, JSON.stringify(sofar, null, 1));
    const last = sofar[sofar.length - 1];
    console.log(`${sofar.length}/${runs.length} ${last.fixture} ${last.variant} seed ${last.seed}: ${last.error ? `failed, ${last.error}` : "ok"}`);
  });
  console.log(`Replies: ${path}`);
  return trials;
}

async function main() {
  const unknown = args.filter((one) => one.startsWith("--") && !KNOWN.includes(one.slice(2)));
  if (unknown.length > 0) fail(`Unknown: ${unknown.join(", ")}. Options: ${KNOWN.map((one) => `--${one}`).join(" ")}`);
  if (flag("freeze")) {
    writeFileSync(FROZEN_FILE, `${JSON.stringify(frozen(), null, 1)}\n`);
    console.log(`Froze the baseline in ${FROZEN_FILE}`);
    return;
  }
  const engine = option("live");
  if (flag("live") && engine !== "gateway" && engine !== "local") fail("--live takes gateway or local");
  const earlier = option("trials");
  const trials: Trial[] = engine ? await live(engine as Engine) : earlier ? JSON.parse(readFileSync(earlier, "utf8")) : [];

  const all = cases();
  const pad = (text: string | number, width: number) => String(text).padStart(width);
  console.log(`\n${"Characters in the whole request".padEnd(34)}${pad("baseline", 10)}${pad("dedup", 16)}${pad("short", 16)}`);
  for (const { fixture, runs } of all) {
    const [base, dedup, short] = VARIANT_IDS.map((id) => size(runs[id]).chars);
    console.log(`${fixture.id.padEnd(34)}${pad(base, 10)}${pad(`${dedup} (-${cut(base, dedup)}%)`, 16)}${pad(`${short} (-${cut(base, short)}%)`, 16)}`);
  }
  console.log("");
  for (const director of DIRECTORS) console.log(`${director}: ${advise(director, all, scored(trials, all)).text}`);
  const out = resolve(option("out") ?? "bench-results/directors/report.html");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, reportHtml(all, trials, `Made ${new Date().toISOString().slice(0, 10)}`));
  console.log(`\nReport: ${out}`);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
