import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { inflateSync } from "node:zlib";
import type { ComfyGraph } from "@/lib/comfy";
import { applyParams } from "@/lib/params";
import { getWorkflow } from "@/lib/workflows";
import { LENGTH_RULES } from "@/lib/workflows/minimax-directors";
import { BASELINE, WORKFLOW_OF } from "../scripts/directors/context";
import { dedup, EDITS, editsFor } from "../scripts/directors/dedup";
import { drawPng } from "../scripts/directors/draw";
import { FIXTURES } from "../scripts/directors/fixtures";
import { frozen, FROZEN_FILE } from "../scripts/directors/frozen";
import { reportHtml } from "../scripts/directors/report";
import { advise, cases, DIRECTORS, regressions, scored, tally } from "../scripts/directors/results";
import { conflicts, coverage, CONFLICTS } from "../scripts/directors/rules";
import { malformed, scoreOutput } from "../scripts/directors/score";
import { readUsage, runTrials, schedule, trialGraph, type Trial } from "../scripts/directors/trial";
import { ALIGNMENT, buildRun, promptForH3, ROUTES, VARIANT_IDS, type Run } from "../scripts/directors/variants";

const fixture = (id: string) => FIXTURES.find((one) => one.id === id)!;
const candidates = VARIANT_IDS.slice(1);

describe("the baseline", () => {
  test("is what it was when it was frozen, for every case and route", () => {
    // Changed a director on purpose? `pnpm eval:directors --freeze`.
    assert.deepEqual(frozen(), JSON.parse(readFileSync(FROZEN_FILE, "utf8")));
  });
  test("is the graph the app queues, untouched", () => {
    for (const one of FIXTURES) {
      const { graph } = applyParams(getWorkflow(WORKFLOW_OF[one.director])!, { ...one.values, seed: 7 }, undefined, one.mode);
      assert.deepEqual(buildRun(one, "baseline").graph, graph, one.id);
    }
  });
  test("is all the app knows: nothing under src reaches the candidates", () => {
    for (const file of readdirSync("src", { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name)))
      assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), "utf8"), /scripts\/directors/, file.name);
  });
});

describe("a candidate", () => {
  /** The graph without the one thing a variant may change. */
  const rest = (run: Run): ComfyGraph => {
    const graph = structuredClone(run.graph);
    const told = graph[run.director].inputs.system_prompt;
    if (Array.isArray(told)) graph[String(told[0])].inputs.value = "";
    else graph[run.director].inputs.system_prompt = "";
    if (graph["format:alignment"]) {
      delete graph["format:alignment"];
      delete graph["format:strip"];
      for (const node of Object.values(graph))
        for (const [input, value] of Object.entries(node.inputs)) if (Array.isArray(value) && value[0] === "format:alignment") node.inputs[input] = [run.director, 0];
    }
    return graph;
  };
  test("changes the instructions and nothing else: model, settings, pictures, the user's text", () => {
    for (const one of FIXTURES)
      for (const route of ["gateway", "blind", "local"] as const)
        for (const variant of candidates) assert.deepEqual(rest(buildRun(one, variant, route)), rest(buildRun(one, "baseline", route)), `${one.id} ${route} ${variant}`);
  });
  test("does nothing to a prompt sent as written", () => {
    for (const one of FIXTURES)
      for (const variant of candidates) {
        const run = buildRun(one, variant, "literal");
        assert.equal(run.system, null);
        assert.deepEqual(run.graph, buildRun(one, "baseline", "literal").graph);
      }
  });
  test("keeps every block the run adds, word for word, on every route", () => {
    for (const one of FIXTURES)
      for (const route of ["gateway", "blind", "local"] as const) {
        const added = buildRun(one, "baseline", route).system!.slice(BASELINE[one.director].length);
        assert.ok(buildRun(one, "dedup", route).system!.endsWith(added));
        const short = buildRun(one, "short", route).system!;
        for (const block of added.split(LENGTH_RULES)) assert.ok(short.includes(block), `${one.id} ${route}`);
        assert.equal(short.includes("YOU HAVE NOT BEEN SHOWN THE PICTURES"), added.includes("YOU HAVE NOT BEEN SHOWN THE PICTURES"));
      }
  });
  test("covers every rule and has none of the baseline's contradictions", () => {
    for (const { fixture: one, runs } of cases())
      for (const id of VARIANT_IDS) {
        assert.deepEqual(coverage(runs[id]).filter((rule) => !rule.covered).map((rule) => rule.rule.id), [], `${one.id} ${id}`);
        if (id !== "baseline") assert.deepEqual(conflicts(runs[id]).map((rule) => rule.id), [], `${one.id} ${id}`);
      }
    const found = new Set(cases().flatMap((one) => conflicts(one.runs.baseline)));
    assert.equal(found.size, CONFLICTS.length, "every contradiction is one the baseline really has");
  });
  test("a dropped rule is noticed", () => {
    const run = buildRun(fixture("ref-voice-script"), "short");
    const without = (text: string) => coverage({ ...run, system: run.system!.replaceAll(text, "") }).filter((one) => !one.covered).map((one) => one.rule.id);
    assert.deepEqual(without("Pedestal Down, "), ["camera-list"]);
    assert.deepEqual(without("<cutoff>"), ["scenetrans"]);
    assert.ok(without("attribute_transfer").includes("markers"));
  });
  test("every edit is used, and one whose text has moved is an error", () => {
    const used = new Set(FIXTURES.flatMap((one) => editsFor(buildRun(one, "dedup").context)));
    assert.deepEqual(EDITS.filter((edit) => !used.has(edit)).map((edit) => edit.why), []);
    assert.throws(() => dedup(BASELINE.text.replace("PRESERVE THE IDEA", "").replace("Prefer one coherent", "Prefer a coherent"), buildRun(fixture("text-one-line"), "dedup").context), /matches 0 times/);
  });
  test("only a run with a use for them carries the conditional parts", () => {
    const system = (id: string) => buildRun(fixture(id), "short").system!;
    assert.match(system("ref-voice-script"), /ATTACHED SOUND/);
    assert.doesNotMatch(system("ref-single"), /ATTACHED SOUND/);
    assert.doesNotMatch(system("ref-voice-script"), /invent short, natural lines/);
    assert.doesNotMatch(system("remix-silent"), /<Audio 1> is the source's own soundtrack/);
    assert.match(system("remix-narrow"), /<Audio 1> is the source's own soundtrack/);
    assert.match(system("extend-no-tail"), /about 7 words in all/);
  });
});

describe("what H3 reads", () => {
  test("opens with the alignment line once, whether or not the director wrote it", () => {
    for (const id of ["image-first-frame", "extend-tail", "extend-no-tail"]) {
      const run = buildRun(fixture(id), "short");
      const body = "integrated_multimodal_description: [Shot 1] ...";
      for (const written of [body, `${ALIGNMENT}\n\n${body}`, `\n${ALIGNMENT.toLowerCase().replace("for the", "For the")}\n${body}`]) assert.equal(promptForH3(run, written), `${ALIGNMENT}\n\n${body}`);
      assert.equal(promptForH3(buildRun(fixture(id), "baseline"), body), body, "the baseline still asks the model for it");
    }
  });
  test("has the LoRA's trigger first and the user's lines in place, on every variant and route", () => {
    for (const variant of VARIANT_IDS)
      for (const route of ROUTES) {
        assert.match(promptForH3(buildRun(fixture("text-timed"), variant, route), "BRIEF"), route === "literal" ? /^vh5tape, .*Shot 1: a baker/s : /^vh5tape, .*BRIEF$/s);
        if (route !== "literal")
          assert.equal(promptForH3(buildRun(fixture("ref-voice-script"), variant, route), "<d>[English] {{LINE_1}}</d> <d>[English] {{line 2}}</d>"), "<d>[English] Did you lock the back door?</d> <d>[English] I thought you did.</d>");
      }
  });
});

/* ---------- scoring ---------- */

const TAKE = `integrated_multimodal_description: [Shot 1] Live-action, naturalistic, a medium-wide frame of a bus stop at dusk. A woman in a green raincoat stands on screen left, an old man sits on screen right. The camera holds a static shot. At 00:01.500, the woman (S1), in her thirties with a low, tired voice, turns to him and asks: <d>[English] Is this the last bus tonight?</d> The old man (S2), his voice thin and dry, lifts his wrist, looks at his watch and says: <d>[English] It left an hour ago.</d>

overall_soundscape: Light rain on the shelter roof and distant traffic.

non_diegetic_music: N/A`;
const VOICED = `subject_definitions:
<Subject 1> is the woman in <Picture 1>, preserving her identity, proportions, costume, accessories, markings and subject style: black hair and a red coat.
<Audio 1> is the voice-timbre reference for <Subject 1> (S1).
summary:
[reference generation + audio reference] <Subject 1> talks with Tom in a hallway at night.
retention_analysis:
<Subject 1> (appears in [Shot 1], [Shot 2]): fully_preserved - identity, proportions and costume are retained.
<Audio 1>: reference - its vocal timbre guides the dialogue delivery of <Subject 1>.
detailed_description:
Live-action, naturalistic footage with one warm lamp.
[Shot 1] A wide shot of the hallway. <Subject 1> (S1), her voice that of <Audio 1>, asks: <d>[English] {{LINE_1}}</d>
[Shot 2] At 00:03.500, the camera cuts to Tom (S2), his voice deep and slow, who says: <d>[English] {{LINE_2}}</d>
overall_soundscape:
A clock ticks.
non_diegetic_music:
N/A`;
const failing = (id: string, written: string, variant: "baseline" | "short" = "baseline") =>
  scoreOutput(buildRun(fixture(id), variant), written).filter((check) => !check.pass).map((check) => check.id);

describe("scoring a reply", () => {
  test("a faithful one passes everything", () => {
    assert.deepEqual(failing("text-dialogue", TAKE), []);
    assert.deepEqual(failing("ref-voice-script", VOICED), []);
    assert.deepEqual(failing("extend-no-tail", `integrated_multimodal_description: [Shot 1] Live-action, she (S1), her voice low, turns round and says: <d>[English] Who left this open?</d>\n\noverall_soundscape: Room tone.\n\nnon_diegetic_music: N/A`, "short"), []);
  });
  test("each way of going wrong is told apart", () => {
    const wrong = (from: string | RegExp, to: string) => failing("text-dialogue", TAKE.replace(from, to));
    assert.deepEqual(wrong("an hour ago", "a while ago"), [`says "It left an hour ago."`, "nobody says anything else"]);
    assert.deepEqual(wrong("At 00:01.500", "At 00:09.500"), ["times increase, inside the length"]);
    assert.deepEqual(wrong("overall_soundscape", "soundscape"), ["fields in order"]);
    assert.deepEqual(wrong("The camera holds", "The camera orbits. The camera holds"), ["camera words from H3's list"]);
    assert.deepEqual(wrong("It left an hour ago.</d>", "It left an hour ago.</d> She adds: <d>[English] Oh no. What now?</d>"), ["one short, finished sentence per <d>", "nobody says anything else"]);
    assert.deepEqual(wrong("[English] It left", "It left"), ["every <d> is closed and tagged"]);
    assert.deepEqual(wrong(/^/, "Here is your prompt:\n"), ["nothing before the first field"]);
    assert.ok(wrong(/$/, "\n[Shot 2] At 00:05.000, the camera cuts to the road.").length === 0, "outside the timeline, a shot is not one");
    assert.deepEqual(failing("ref-voice-script", VOICED.replace("<Audio 1>: reference", "<Audio 1>: fully_copy")), ["Audio 1 is reference"]);
    assert.deepEqual(failing("ref-voice-script", VOICED.replace("A clock ticks.", "A clock ticks under <Audio 2>.")), ["no <Audio 2>"]);
    assert.deepEqual(failing("ref-voice-script", VOICED.replace("of <Subject 1>.", "of <Subject 1> (S1).")), ["no speaker ID in retention_analysis"]);
    assert.ok(failing("extend-no-tail", TAKE).includes("alignment line first"));
  });
});

/* ---------- a trial, against a stand-in ---------- */

describe("a real trial", () => {
  let server: Server;
  let here = "";
  const sent: ComfyGraph[] = [];
  const asked: string[] = [];
  let answer: (n: number) => Record<string, unknown> = () => ({});
  let reject = false;
  before(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
        const path = request.url!.split("?")[0];
        asked.push(path);
        const json = (body: unknown, status = 200) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
        if (path === "/upload/image") return json({ name: /filename="([^"]+)"/.exec(Buffer.concat(chunks).toString("latin1"))![1], subfolder: "", type: "input" });
        if (path === "/prompt") {
          if (reject) return json({ error: { message: "no such model" }, node_errors: {} }, 400);
          sent.push(JSON.parse(Buffer.concat(chunks).toString()).prompt);
          return json({ prompt_id: `run-${sent.length}`, number: 1, node_errors: {} });
        }
        const id = path.split("/").pop()!;
        return json({ [id]: answer(Number(id.slice(4))) });
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    here = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.COMFY_URL = here;
  });
  after(() => server.close());

  const INFO = "model:      m\nfinish:     stop\ntokens:     5200 in / 640 out / 5840 total\nelapsed:    4.25s\nest. cost:  $0.012600";
  const good = (cached: string[] = []) => ({
    outputs: { "trial:written": { text: [TAKE] }, "trial:prompt": { text: [TAKE] }, "trial:info": { text: [INFO] } },
    status: { completed: true, status_str: "success", messages: [["execution_start", { timestamp: 1000 }], ["execution_cached", { nodes: cached }], ["execution_success", { timestamp: 6000 }]] },
  });
  const bad = { outputs: {}, status: { completed: false, status_str: "error", messages: [["execution_error", { exception_message: "gateway said 503" }]] } };
  const plan = (cases: string[], more = {}) => ({ fixtures: cases.map(fixture), variants: VARIANT_IDS, repeats: 2, engine: "gateway" as const, model: "spacexai/grok-4.20-non-reasoning", ...more });
  const reset = () => { sent.length = asked.length = 0; reject = false; };

  test("is the director and what feeds it: never H3, a model file or a clip", () => {
    const allowed = ["VercelAIGatewayGenerateText", "VercelAIGatewayDescribeImage", "TextGenerate", "CLIPLoader", "PrimitiveStringMultiline", "RegexReplace", "StringConcatenate", "PreviewAny", "LoadImage", "ImageBatch"];
    for (const one of FIXTURES)
      for (const variant of VARIANT_IDS)
        for (const route of ["gateway", "local"] as const) {
          const run = buildRun(one, variant, route);
          const graph = trialGraph(run, (one.shown ?? []).map((_, i) => `${i}.png`), 1001);
          assert.deepEqual(Object.values(graph).map((node) => node.class_type).filter((type) => !allowed.includes(type)), [], `${one.id} ${route}`);
          for (const node of Object.values(graph)) for (const value of Object.values(node.inputs)) if (Array.isArray(value)) assert.ok(graph[String(value[0])], `${one.id}: ${value[0]}`);
          assert.equal(Object.values(graph).filter((node) => node.class_type === "LoadImage").length, one.shown?.length ?? 0);
        }
  });
  test("keeps the model, settings and seed the same across versions, and takes turns going first", async () => {
    reset();
    answer = () => good();
    const trials = await runTrials(plan(["text-dialogue", "text-one-line"]), () => {}, { pollMs: 1 });
    assert.equal(trials.length, 12);
    const director = buildRun(fixture("text-dialogue"), "baseline").director;
    assert.equal(new Set(sent.map((graph) => { const { system_prompt: _system, prompt: _prompt, seed: _seed, ...settings } = graph[director].inputs; return JSON.stringify(settings); })).size, 1);
    for (const variant of VARIANT_IDS) assert.deepEqual(trials.filter((one) => one.variant === variant && one.fixture === "text-dialogue").map((one) => one.seed), [1001, 1002]);
    assert.deepEqual(sent.map((graph) => graph[director].inputs.seed), trials.map((one) => one.seed));
    assert.deepEqual(schedule(plan(["text-dialogue", "text-one-line"])).filter((_, i) => i % 3 === 0).map((one) => one.variant), ["baseline", "dedup", "dedup", "short"]);
    assert.deepEqual(trials[0].usage, { tokensIn: 5200, tokensOut: 640, finish: "stop", elapsed: 4.25, cost: 0.0126 });
    assert.ok(!asked.includes("/upload/image"), "text cases show nothing");
  });
  test("a failed run is tried once more and counted; a reused answer is not timed", async () => {
    reset();
    const director = buildRun(fixture("text-dialogue"), "baseline").director;
    answer = (n) => (n === 1 || n >= 4 ? bad : n === 3 ? good([director]) : good());
    const trials = await runTrials(plan(["text-dialogue"], { repeats: 1 }), () => {}, { pollMs: 1 });
    assert.deepEqual(trials.map((one) => [one.variant, one.attempts, one.reused, one.error]), [["baseline", 2, false, undefined], ["dedup", 1, true, undefined], ["short", 2, undefined, "gateway said 503"]]);
    const all = tally(scored(trials, cases()));
    assert.deepEqual([all.runs, all.failed, all.retried, all.malformed, all.seconds, all.tokensIn], [3, 1, 2, 0, 4.25, 5200]);
  });
  test("stops at the first run ComfyUI will not take, and uploads only drawings", async () => {
    reset();
    reject = true;
    await assert.rejects(runTrials(plan(["ref-multiple"]), () => {}, { pollMs: 1 }));
    assert.deepEqual(asked, ["/upload/image", "/upload/image", "/upload/image", "/prompt"]);
  });
  test("the command sends nothing without --live, or without --yes", async () => {
    reset();
    const run = (...args: string[]) => new Promise<string>((done, broke) =>
      execFile("node_modules/.bin/tsx", ["scripts/eval-directors.ts", "--out", join(tmpdir(), `director-report-${process.pid}.html`), ...args], { env: { ...process.env, COMFY_URL: here } }, (error, out) => (error ? broke(error) : done(out))));
    const [offline, asking] = await Promise.all([run(), run("--live", "gateway", "--cases", "text")]);
    assert.match(offline, /Report: /);
    assert.match(asking, /18 runs of the director stage[\s\S]*Nothing was sent/);
    assert.deepEqual(asked, []);
  });
  test("a provider that reports no tokens is not a free one", () => {
    assert.deepEqual(readUsage("finish:     length\ntokens:     0 in / 0 out / 0 total\nelapsed:    2.00s"), { finish: "length", elapsed: 2, cost: undefined });
  });
});

/* ---------- the report ---------- */

describe("the report", () => {
  const trial = (variant: Trial["variant"], seed: number, written: string, of = "text-dialogue"): Trial => ({ fixture: of, variant, engine: "gateway", model: "m", seed, attempts: 1, written, prompt: written, first: false });
  test("says unverified with no trial, and never to switch", () => {
    for (const director of DIRECTORS) {
      const advice = advise(director, cases(), []);
      assert.deepEqual([advice.use, advice.quality], ["baseline", "unverified"]);
    }
  });
  test("names what got worse, and still asks for a person when nothing did", () => {
    const all = cases();
    const only = all.filter((one) => one.fixture.id === "text-dialogue");
    const pair = (written: string) => scored([1, 2].flatMap((seed) => [trial("baseline", seed, TAKE), trial("dedup", seed, written)]), all);
    assert.deepEqual(regressions(pair(TAKE.replace("an hour", "a day"))).map((one) => [one.check, one.baseline, one.now]), [[`says "It left an hour ago."`, "2/2", "0/2"], ["nobody says anything else", "2/2", "0/2"]]);
    assert.match(advise("text", only, pair(TAKE.replace("an hour", "a day"))).text, /not yet, with 2 checks worse/);
    const fine = advise("text", only, pair(TAKE));
    assert.equal(fine.use, "baseline");
    assert.match(fine.text, /until someone has compared videos/);
    assert.match(advise("text", all, pair(TAKE)).text, /does not cover two seeds of every fixture/);
  });
  test("stands alone, and shows a reply as text", () => {
    const html = reportHtml(cases(), [trial("short", 1, `<script>alert(1)</script>${TAKE}`)], "now");
    assert.doesNotMatch(html, /<script|<link|<img|https?:\/\/(?!huggingface)|url\(/i);
    assert.match(html, /&lt;script&gt;alert/);
    for (const one of FIXTURES) assert.ok(html.includes(`id="${one.id}"`));
    assert.ok(malformed(scoreOutput(buildRun(fixture("text-dialogue"), "short"), "<script>")));
  });
});

test("a drawing is a real PNG of its size", () => {
  for (const scene of FIXTURES.flatMap((one) => one.shown ?? []).slice(0, 2)) {
    const png = drawPng(scene, 40, 60);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [40, 60]);
    const at = png.indexOf("IDAT");
    assert.equal(inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4))).length, (40 * 3 + 1) * 60);
  }
});
