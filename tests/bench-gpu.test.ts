/** The GPU benchmark, against a stand-in ComfyUI and a made-up machine. No GPU is used here. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, beforeEach, describe, test } from "node:test";
import { entry } from "./support/comfy";
import { ComfyServer } from "./support/comfy-server";
import { CASES } from "../scripts/gpu/cases";
import { comfyProgram, objections, probeMachine, probeScript, readProbe, type Probe } from "../scripts/gpu/probe";
import { gpuPage, gpuSection } from "../scripts/gpu/report";
import { describeMachine, flagsOf, LIMITS, preflight, runCases, type Limits, type Measured } from "../scripts/gpu/run";
import { compare, differences, graphHashes, type Session } from "../scripts/gpu/session";

const box = (type: string, ...parts: Buffer[]) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + parts.reduce((sum, part) => sum + part.length, 0));
  head.write(type, 4, "latin1");
  return Buffer.concat([head, ...parts]);
};
/** An MP4's headers: so long, with or without sound. */
function mp4(seconds: number, sound = true): Blob {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  const track = (kind: string) => box("trak", box("mdia", box("hdlr", Buffer.alloc(8), Buffer.from(kind), Buffer.alloc(12))));
  return new Blob([new Uint8Array(Buffer.concat([box("ftyp", Buffer.from("isomiso2")), box("moov", box("mvhd", mvhd), track("vide"), ...(sound ? [track("soun")] : []))]))], { type: "video/mp4" });
}

const COMFY_PID = 100;
const quiet = (extra: Partial<Probe> = {}, comfyMb = 500): Probe => ({
  gpu: { name: "NVIDIA GeForce RTX 3090", driver: "999.1", totalMb: 24576, usedMb: comfyMb + 900, percent: 2, watts: 30, limitWatts: 300, celsius: 40 },
  programs: [{ pid: COMFY_PID, name: "python", mb: comfyMb, percent: 0 }, { pid: 7, name: "dwm", mb: 400, percent: 2 }],
  comfy: [COMFY_PID], comfyRamMb: 9000, ram: { totalMb: 65536, freeMb: 40000 }, plex: { running: false, transcoding: false, sessions: null }, qwen: false, ...extra,
});
const using = (name: string, mb: number, percent: number) => ({ programs: [...quiet().programs!, { pid: 9, name, mb, percent }] });

const comfy = new ComfyServer();
before(async () => {
  await comfy.listen();
  process.env.COMFY_URL = comfy.url;
});
after(() => comfy.close());

/** How the stand-in ends the nth run it is given (from 1), once it has been seen running. */
let ending: (nth: number, id: string) => "good" | "hold" | string = () => "good";
let lengths = (nth: number) => [124 / 24, 124 / 24, 56 / 24, 124 / 24 - 56 / 24, 124 / 24][(nth - 1) % 5];
let sound = true;
const FAST: Limits = { ...LIMITS, pollMs: 1, sampleMs: 1, totalMinutes: 1, jobMinutes: 1, settleMs: 40 };
beforeEach(() => {
  comfy.reset();
  ending = () => "good";
  sound = true;
  lengths = (nth) => [124 / 24, 124 / 24, 56 / 24, 124 / 24 - 56 / 24, 124 / 24][(nth - 1) % 5];
  let looks = 0;
  comfy.intercept = (call) => {
    if (call === "GET /system_stats") return Response.json({ system: { comfyui_version: comfy.version, pytorch_version: "2.12", python_version: "3.13.1 (x)", os: "nt", argv: ["C:\\Users\\someone\\main.py", "--listen", "0.0.0.0", "--port", "8443", "--reserve-vram", "1.5"] }, devices: [{ name: "cuda:0 NVIDIA GeForce RTX 3090 : cudaMallocAsync" }] });
    const id = comfy.running[0]?.[1];
    if (call !== "GET /queue" || !id || !comfy.submitted.includes(id) || (looks += 1) % 2) return undefined;
    const nth = comfy.submitted.indexOf(id) + 1;
    const how = ending(nth, id);
    if (how === "good") {
      const name = comfy.finish(id);
      comfy.files.set(`output/video/${name}`, mp4(lengths(nth), sound));
      const { status } = comfy.history[id] as ReturnType<typeof entry>;
      status.messages = [["execution_start", { timestamp: 10_000 }], ["execution_cached", { nodes: [] }], ["execution_success", { timestamp: 10_000 + 1000 * nth }]] as never;
    } else if (how !== "hold") {
      comfy.end(id, {}, "error");
      (comfy.history[id] as ReturnType<typeof entry>).status.messages = [["execution_start", { timestamp: 1 }], ["execution_error", { exception_message: how }]] as never;
    }
    return undefined;
  };
});
const run = (more: Partial<Parameters<typeof runCases>[0]> = {}) =>
  runCases({ cases: CASES, repeats: 1, limits: FAST, probe: async () => quiet(), ...more }, () => {});
const outcomes = (results: Measured[]) => results.map((one) => `${one.step} ${one.outcome}`);
/** What ComfyUI was asked to do, beyond being read. */
const changes = () => comfy.calls.filter((call) => !call.startsWith("GET ") && !call.startsWith("HEAD "));

describe("whether it may run", () => {
  test("a quiet machine with ComfyUI on it, and nothing less", () => {
    assert.deepEqual(objections(quiet()), []);
    const against = (extra: Partial<Probe>) => objections(quiet(extra)).join(" ");
    assert.match(against({ plex: { running: true, transcoding: true, sessions: null } }), /Plex is streaming/);
    assert.match(against({ plex: { running: true, transcoding: false, sessions: 1 } }), /Plex is streaming/);
    assert.match(against({ plex: { running: true, transcoding: false, sessions: null } }), /would not say/);
    assert.equal(against({ plex: { running: true, transcoding: false, sessions: 0 } }), "");
    assert.match(against(using("llama-server", 18_000, 0)), /Qwen \(llama-server\) is using the GPU/);
    assert.match(against(using("game", 200, 60)), /game is using the GPU/);
    assert.equal(against(using("dwm", 2900, 0)), "", "the desktop holds memory doing nothing");
    assert.match(against(using("dwm", 2900, 40)), /dwm is using the GPU/);
    assert.equal(against({ qwen: true }), "", "Qwen asleep, holding nothing, is not busy");
    for (const unknown of [{ gpu: null }, { programs: null }, { comfy: [] }]) assert.notEqual(against(unknown), "");
    assert.equal(objections(null).length, 1);
  });

  test("ComfyUI's own queue counts, and so does its being another machine", async () => {
    assert.deepEqual((await preflight(async () => quiet())).refused, []);
    comfy.pending = [[1, "someone's", {}, {}, []]];
    assert.match((await preflight(async () => quiet())).refused.join(), /1 run\(s\) queued/);
    comfy.pending = [];
    const other = quiet();
    other.gpu!.name = "NVIDIA GeForce RTX 4080";
    assert.match((await preflight(async () => other)).refused.join(), /not the same machine/);
    comfy.fail(/queue/, "drop");
    assert.match((await preflight(async () => quiet())).refused.join(), /did not answer/);
    assert.deepEqual(changes(), []);
  });

  test("an answer that is not the probe's is no answer", async () => {
    assert.equal(readProbe("'powershell' is not recognized"), null);
    assert.equal(readProbe('{"gpu":null}'), null);
    assert.deepEqual(readProbe(`noise ${JSON.stringify(quiet())}\n`), quiet());
    assert.throws(() => probeMachine({ plexToken: "x'; Stop-Process" }), /PLEX_TOKEN/);
    assert.throws(() => probeMachine({ ssh: "-oProxyCommand=x" }), /--ssh/);
  });
});

describe("which program is ComfyUI", () => {
  test("the one on the port ComfyUI says it uses, started by the script it says", () => {
    const stats = (...argv: string[]) => ({ system: { argv } });
    assert.deepEqual(comfyProgram(stats("ComfyUI\\main.py", "--port", "8190")), { port: 8190, script: "ComfyUI\\main.py" });
    assert.deepEqual(comfyProgram(stats("main.py", "--port=8191")), { port: 8191, script: "main.py" });
    assert.deepEqual(comfyProgram(stats("main.py", "--listen")), { port: 8188, script: "main.py" });
    for (const unknown of [null, {}, stats(), stats("main.py", "--port", "x"), stats("it's\\main.py"), stats("a\nb")]) assert.equal(comfyProgram(unknown), null);
    const script = probeScript("", { port: 8190, script: "ComfyUI\\main.py" });
    assert.match(script, /Get-NetTCPConnection -State Listen -LocalPort 8190/);
    assert.match(script, /CommandLine\.Contains\('ComfyUI\\main\.py'\)/);
    // Not known is nobody, so nothing on the card is taken for ComfyUI's.
    assert.doesNotMatch(probeScript("", null), /Win32_Process/);
  });

  test("another Python program on the card is in the way, main.py or not", () => {
    assert.match(objections(quiet(using("python", 9000, 0))).join(), /python is using the GPU/);
    assert.match(objections(quiet(using("python", 300, 80))).join(), /python is using the GPU/);
  });

  test("a card only partly accounted for is not a quiet one", () => {
    assert.match(objections(quiet({ programs: null })).join(), /did not say/);
    const probe = quiet();
    probe.gpu!.usedMb = 14_000;
    assert.match(objections(probe).join(), /no program Windows names/);
    const { gpu, ...rest } = quiet();
    for (const bad of [{ ...gpu, usedMb: null }, { ...gpu, percent: "[N/A]" }]) assert.equal(readProbe(JSON.stringify({ ...rest, gpu: bad }))?.gpu, null);
    assert.equal(readProbe(JSON.stringify({ ...quiet(), programs: [{ pid: 9, name: "x", mb: null, percent: 1 }] }))?.programs, null);
    // Memory without use, or use without memory, is half an answer.
    assert.match(probeScript("", null), /if \(\$sawMemory -and \$sawUse\)/);
  });

  test("the desktop, idle, is not in the way however much it holds", () => {
    for (const name of ["dwm", "explorer", "csrss"]) assert.deepEqual(objections(quiet({ gpu: { ...quiet().gpu!, usedMb: 4400 }, ...using(name, 2900, 1) })), []);
  });
});

describe("a session", () => {
  test("a case this ComfyUI cannot run is skipped, and the others go on", async () => {
    const pass = comfy.intercept!;
    comfy.intercept = (call, ...rest) => (/object_info\/SorantVoice/.test(call) ? Response.json({}) : pass(call, ...rest));
    const { results, stopped } = await run();
    assert.equal(stopped, undefined);
    assert.deepEqual(outcomes(results), ["baseline passed", "reference passed", "handoff-1 passed", "handoff-2 passed", "voice skipped"]);
    assert.match(results[4].why!, /has no SorantVoice\w+ node/);
  });

  test("every case, one at a time, from the first clip; nothing is asked of ComfyUI but its own runs", async () => {
    const [whole, first, second] = [124 / 24, 56 / 24, 68 / 24];
    lengths = (nth) => [whole, whole, whole, whole, first, second, first, second, whole, whole][nth - 1];
    let most = 0;
    const pass = comfy.intercept!;
    comfy.intercept = (...all) => {
      most = Math.max(most, comfy.running.length + comfy.pending.length);
      return pass(...all);
    };
    const { results, stopped } = await run({ repeats: 2 });
    assert.equal(stopped, undefined);
    assert.ok(results.every((one) => one.outcome === "passed" && one.sound === true && one.samples! > 0), JSON.stringify(results.map((one) => one.why)));
    assert.equal(results.length, 10);
    assert.equal(most, 1, "never two at once");
    assert.deepEqual([...new Set(changes())].sort(), ["POST /prompt", "POST /upload/image"], "no /free, no restart, no clearing, no cancel");
    assert.equal(comfy.submitted.length, 10);

    // The first two are the baseline, cold and then warm: the seed moves on, or ComfyUI would answer from its cache.
    assert.deepEqual(results.slice(0, 2).map((one) => [one.step, one.seed, one.start, one.renderSeconds]), [["baseline", 1001, "cold", 1], ["baseline", 1002, "cold", 2]]);
    const seeds = comfy.submitted.map((id) => JSON.stringify(Object.values(comfy.graphOf(id)).flatMap((node) => [node.inputs.noise_seed, node.inputs.seed]).filter((one) => one !== undefined)));
    assert.notEqual(seeds[0], seeds[1]);
    // The hand-off's second part reads the tail its first part left.
    const last = comfy.graphOf(results.find((one) => one.step === "handoff-2")!.promptId!);
    const latents = Object.values(last).flatMap((node) => Object.values(node.inputs)).filter((one) => String(one).endsWith(".latent"));
    assert.equal(latents.length, 2);
    for (const name of latents) assert.equal(await comfy.files.get(`input/${name}`)!.text(), results.find((one) => one.step === "handoff-1")!.promptId);
  });

  test("nothing is billed: no graph has a gateway node or a language model in it", async () => {
    await run();
    const classes = comfy.submitted.flatMap((id) => Object.values(comfy.graphOf(id)).map((node) => node.class_type));
    assert.deepEqual(classes.filter((name) => /Gateway|TextGenerate/.test(name)), []);
  });

  test("warm is the same workflow again with its models held", async () => {
    const { results } = await run({ cases: CASES.slice(0, 2), repeats: 2, probe: async () => quiet({}, 15_000) });
    assert.deepEqual(results.map((one) => one.start), ["switched", "warm", "switched", "warm"]);
    assert.deepEqual([results[0].peakComfyVramMb, results[0].peakVramMb, results[0].peakRamUsedMb], [15_000, 15_900, 25_536]);
  });

  test("out of memory stops everything, and is not tried again", async () => {
    ending = (nth) => (nth === 2 ? "Allocation on device 0 would exceed allowed memory. (out of memory)" : "good");
    const { results, stopped } = await run();
    assert.match(stopped!, /^Out of memory/);
    assert.deepEqual(outcomes(results), ["baseline passed", "reference failed", "handoff-1 skipped", "handoff-2 skipped", "voice skipped"]);
    assert.equal(comfy.submitted.length, 2);
  });

  test("another failure costs its own case only", async () => {
    ending = (nth) => (nth === 3 ? "ValueError: bad shape" : "good");
    lengths = (nth) => (nth === 3 ? 1 : 124 / 24);
    const { results, stopped } = await run();
    assert.equal(stopped, undefined);
    assert.deepEqual(outcomes(results), ["baseline passed", "reference passed", "handoff-1 failed", "handoff-2 skipped", "voice passed"]);
  });

  test("a clip of the wrong length is a failure", async () => {
    lengths = () => 2;
    assert.match((await run({ cases: CASES.slice(0, 1) })).results[0].why!, /runs 2\.00 s and should run 5\.17 s/);
  });
  test("a clip with no sound is one too", async () => {
    sound = false;
    assert.match((await run({ cases: CASES.slice(0, 1) })).results[0].why!, /no sound/);
  });

  for (const [what, busy] of [["Plex starts", { plex: { running: true, transcoding: true, sessions: null } }], ["Qwen wakes", using("llama-server", 18_000, 40)]] as const) {
    test(`${what} during a run: that run is cancelled and nothing follows`, async () => {
      ending = () => "hold";
      const { results, stopped } = await run({ probe: async () => (comfy.submitted.length > 0 ? quiet(busy as Partial<Probe>) : quiet()) });
      assert.match(stopped!, /Plex is streaming|Qwen/);
      assert.deepEqual(outcomes(results).slice(0, 2), ["baseline stopped", "reference skipped"]);
      assert.deepEqual(comfy.interrupted, comfy.submitted);
      assert.equal(comfy.submitted.length, 1);
    });
  }

  test("someone else's run arriving: ours makes way and theirs is not touched", async () => {
    ending = (_nth) => {
      if (comfy.pending.length === 0) comfy.pending.push([99, "theirs", {}, {}, []]);
      return "hold";
    };
    const { stopped } = await run();
    assert.equal(stopped, "Someone else queued a run.");
    assert.deepEqual([comfy.interrupted, comfy.running.map((one) => one[1])], [comfy.submitted, ["theirs"]]);
  });

  test("the limits hold: runs, minutes and by hand", async () => {
    assert.match((await run({ limits: { ...FAST, maxJobs: 2 } })).stopped!, /limit of 2 runs/);
    assert.equal(comfy.submitted.length, 2);
    ending = () => "hold";
    assert.match((await run({ limits: { ...FAST, jobMinutes: 0.0005 } })).stopped!, /for one run/);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    assert.equal((await run({ signal: stop.signal })).stopped, "Stopped by hand.");
    assert.deepEqual([comfy.running, comfy.pending], [[], []], "nothing of ours is left behind");
  });

  test("a restart partway stops it; one that will not be cancelled is said to be running still", async () => {
    ending = () => {
      comfy.restart();
      return "hold";
    };
    assert.match((await run()).stopped!, /may have restarted/);
    ending = () => "hold";
    const stop = new AbortController();
    setTimeout(() => {
      comfy.fail(/cancel$/, 500);
      stop.abort();
    }, 30);
    assert.match((await run({ signal: stop.signal })).stopped!, /may still be running/);
  });

  test("with the app behind a password it still hands clips on, and the password goes nowhere", async () => {
    process.env.APP_ACCESS_TOKEN = "a-password-of-theirs";
    const seen: string[] = [];
    const pass = comfy.intercept!;
    comfy.intercept = (call, body, url) => {
      seen.push(call, String(url), JSON.stringify(body) ?? "");
      return pass(call, body, url);
    };
    const lines: string[] = [];
    const real = { log: console.log, error: console.error };
    console.log = console.error = (...said: unknown[]) => void lines.push(said.join(" "));
    try {
      const { results, stopped } = await run();
      assert.equal(stopped, undefined);
      assert.ok(results.every((one) => one.outcome === "passed"), JSON.stringify(results.map((one) => one.why)));
      assert.doesNotMatch(JSON.stringify([results, seen, lines]), /a-password-of-theirs/);
    } finally {
      Object.assign(console, real);
      delete process.env.APP_ACCESS_TOKEN;
    }
  });

  test("a ComfyUI that queues under ids of its own: those are followed, and those cancelled", async () => {
    comfy.ownIds = true;
    const { results, stopped } = await run();
    assert.equal(stopped, undefined);
    assert.deepEqual(results.map((one) => one.promptId), comfy.submitted);
    ending = () => "hold";
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 40);
    assert.equal((await run({ signal: stop.signal })).stopped, "Stopped by hand.");
    assert.deepEqual(comfy.interrupted, [comfy.submitted.at(-1)]);
    assert.deepEqual([comfy.running, comfy.pending], [[], []]);
  });

  for (const ownIds of [false, true]) {
    test(`the answer to a submission is lost${ownIds ? ", and its id with it" : ""}: ours is found and cancelled, theirs is not`, async () => {
      ending = () => "hold";
      comfy.ownIds = ownIds;
      comfy.losesAnswer = true;
      const pass = comfy.intercept!;
      comfy.intercept = (call, ...rest) => {
        if (call === "POST /prompt") setImmediate(() => comfy.pending.push([99, "theirs", {}, { client_id: "someone" }, []]));
        return pass(call, ...rest);
      };
      const { results, stopped } = await run();
      assert.ok(stopped);
      assert.equal(results[0].outcome, "stopped");
      assert.deepEqual(comfy.interrupted, comfy.submitted);
      assert.deepEqual(comfy.running.map((one) => one[1]), ["theirs"]);
      assert.doesNotMatch(stopped, /may still be/);
    });
  }

  test("a submission nobody can account for is said to be so, and nothing is cancelled", async () => {
    comfy.fail(/^POST \/prompt$/, "drop");
    const { stopped } = await run();
    assert.match(stopped!, /not certain whether ComfyUI queued it/);
    assert.deepEqual(changes(), ["POST /prompt"]);
  });

  for (const [name, set, says] of [
    ["refuses", () => { comfy.refuseCancel = true; }, /still in ComfyUI's queue/],
    ["is too old to stop one run", () => { comfy.jobsApi = false; comfy.version = "0.3.40"; }, /could not be cancelled.*may still be running/],
  ] as const) {
    test(`a cancel ComfyUI ${name} is not called done`, async () => {
      ending = () => "hold";
      set();
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 40);
      const { stopped } = await run({ signal: stop.signal });
      assert.match(stopped!, says);
      assert.deepEqual(comfy.interrupted, []);
      assert.equal(comfy.running.length, 1);
    });
  }

  test("the command contacts nothing without --yes or --preflight", async () => {
    comfy.calls = [];
    const out = await new Promise<string>((done, broke) =>
      execFile("node_modules/.bin/tsx", ["scripts/bench-gpu.ts"], { env: { ...process.env, COMFY_URL: comfy.url } }, (error, said) => (error ? broke(error) : done(said))));
    assert.match(out, /20 renders, one at a time[\s\S]*Nothing was contacted/);
    assert.deepEqual(comfy.calls, []);
  });
});

describe("what it writes down", () => {
  const session = async (more: Partial<Session> = {}): Promise<Session> => ({
    made: "now", app: { version: "1", commit: "abc" }, machine: await describeMachine(quiet()), limits: FAST, repeats: 4, command: "pnpm bench:gpu --yes", graphs: graphHashes(["baseline"]), results: [], ...more,
  });
  const times = (...seconds: number[]): Measured[] => seconds.map((renderSeconds, repeat) => ({ case: "baseline", step: "baseline", name: "x", repeat, seed: 1, outcome: "passed", start: "warm", renderSeconds, reused: false }));

  test("ComfyUI's switches, without a path, an address or a port", () => {
    assert.deepEqual(flagsOf(["C:\\Users\\someone\\main.py", "--listen", "0.0.0.0", "--port", "8443", "--reserve-vram", "1.5", "--output-directory=D:\\me"]), ["--listen", "--output-directory", "--port", "--reserve-vram 1.5"]);
  });

  test("a baseline is used only when the machine is the same, and the graph", async () => {
    const [before, now] = [await session({ results: times(100, 102, 104) }), await session({ results: times(130, 131, 132) })];
    assert.deepEqual(differences(before, now), []);
    assert.deepEqual(compare(before, now).map((one) => [one.verdict, one.before.count, one.now.count]), [["slower", 3, 3]]);
    assert.deepEqual(compare(before, { ...now, results: times(130, 131) }).map((one) => one.verdict), ["too few runs to say"]);
    assert.deepEqual(compare(before, { ...now, graphs: { baseline: "another" } }), []);
    const newer = { ...now, machine: { ...now.machine, pytorch: "2.13", driver: undefined } };
    assert.deepEqual(differences(before, newer), ["driver", "PyTorch version"]);
    assert.match(gpuSection(newer, before), /Not compared\. Different or unknown: driver, PyTorch version/);
  });

  test("a time from ComfyUI's cache is not a time", async () => {
    const [before, now] = [await session({ results: times(100, 100, 100) }), await session({ results: times(1, 1, 1).map((one) => ({ ...one, reused: true })) })];
    assert.deepEqual(compare(before, now), []);
  });

  test("the report says pending without a session, and stands alone with one", async () => {
    assert.match(gpuSection(null, null), /No benchmark has been run on a real GPU/);
    const { results } = await run({ cases: CASES.slice(0, 1) });
    results[0].why = "<script>x</script>";
    const html = gpuPage(await session({ results }), null);
    assert.doesNotMatch(html, /<script|https?:\/\/|someone|0\.0\.0\.0/);
    assert.match(html, /RTX 3090/);
  });
});
