import { entry, FakeComfy, file, item } from "./support/comfy";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { GET, type StatusPayload } from "@/app/api/status/route";

const saveGraph = { save: { class_type: "SaveVideo", inputs: {} } };
const batchGraph = {
  a: { class_type: "VHS_BatchManager", inputs: {} },
  b: { class_type: "VHS_VideoCombine", inputs: { filename_prefix: "video/upscale_1", save_output: true } },
};
const loader = { load: { images: [file("source.mp4", "input")], animated: [true] } };
const director = { "9:brief": { class_type: "PreviewAny", inputs: {}, _meta: { title: "Speakers" } } };
const wrote = { "9:brief": { text: ["the words"] } };

describe("GET /api/status", () => {
  let comfy: FakeComfy;
  beforeEach(() => { comfy = new FakeComfy().install(); });
  const ask = async (query: string) => {
    const response = await GET(new Request(`http://app.test/api/status?${query}`));
    return { status: response.status, body: await response.json() };
  };
  const statusOf = async (id: string) => (await ask(`promptId=${id}`)).body as StatusPayload;

  test("an interrupted run whose loader reported its input is stopped, not done", async () => {
    comfy.history.a = entry({ graph: saveGraph, outputs: loader, ended: "interrupted" });
    const status = await statusOf("a");
    assert.equal(status.state, "error");
    assert.equal(status.interrupted, true);
    assert.deepEqual(status.outputs, []);
  });

  test("an interrupted run is stopped even with something saved, or nothing at all", async () => {
    comfy.history.a = entry({ graph: saveGraph, outputs: { save: { images: [file("a.mp4")] } }, ended: "interrupted" });
    comfy.history.b = entry({ graph: saveGraph, ended: "interrupted" });
    assert.equal((await statusOf("a")).interrupted, true);
    assert.equal((await statusOf("b")).interrupted, true);
  });

  test("a failure is a failure, and not an interruption", async () => {
    comfy.history.a = entry({ graph: saveGraph, outputs: loader, ended: "error" });
    const status = await statusOf("a");
    assert.equal(status.state, "error");
    assert.equal(status.interrupted, undefined);
    assert.match(status.error ?? "", /Out of memory in KSampler/);
  });

  test("a failure ComfyUI recorded without a message is still a failure", async () => {
    comfy.history.a = {
      ...entry({ graph: saveGraph, outputs: loader }),
      status: { status_str: "error", completed: false, messages: [] },
    };
    assert.equal((await statusOf("a")).state, "error");
  });

  test("only what the run saved comes back: no inputs, previews or latent tails", async () => {
    comfy.history.a = entry({
      graph: saveGraph,
      outputs: {
        ...loader,
        trim: { images: [file("trim.mp4", "temp")] },
        "tail:save_video": { latents: [file("h3_tail_00001_.latent")] },
        save: { images: [{ ...file("a_00001_.mp4"), metadata: { duration: 5 } }], animated: [true] },
      },
    });
    const status = await statusOf("a");
    assert.equal(status.state, "done");
    assert.deepEqual(status.outputs.map((output) => output.filename), ["a_00001_.mp4"]);
    assert.deepEqual((status.outputs[0] as { metadata?: unknown }).metadata, { duration: 5 });
  });

  test("a finished run that saves files but has only its input or tail to show failed", async () => {
    comfy.history.a = entry({ graph: saveGraph, outputs: loader });
    comfy.history.b = entry({ graph: saveGraph, outputs: { t: { latents: [file("t.latent")] } } });
    assert.match((await statusOf("a")).error ?? "", /produced no file/);
    assert.match((await statusOf("b")).error ?? "", /produced no file/);
  });

  test("a text-only planner is done with its text, with or without a loader", async () => {
    comfy.history.a = entry({ graph: director, outputs: wrote });
    comfy.history.b = entry({ graph: director, outputs: { ...wrote, ...loader } });
    for (const id of ["a", "b"]) {
      const status = await statusOf(id);
      assert.equal(status.state, "done");
      assert.deepEqual(status.briefs, { Speakers: "the words" });
      assert.deepEqual(status.outputs, []);
    }
  });

  test("a voice part keeps its raw take, after its preview", async () => {
    comfy.history.a = entry({
      graph: { s: { class_type: "SaveAudio", inputs: {} } },
      outputs: {
        raw: { audio: [file("voice_part_raw_00001_.flac")] },
        preview: { audio: [file("voice_part_00001_.flac")] },
      },
    });
    assert.deepEqual(
      (await statusOf("a")).outputs.map((output) => output.filename),
      ["voice_part_00001_.flac", "voice_part_raw_00001_.flac"],
    );
  });

  test("a tool that only previews is done with its preview", async () => {
    comfy.history.a = entry({
      graph: { p: { class_type: "PreviewImage", inputs: {} } },
      outputs: { ...loader, p: { images: [file("p.png", "temp")] } },
    });
    comfy.history.b = entry({
      graph: { p: { class_type: "VHS_VideoCombine", inputs: { save_output: false } } },
      outputs: { p: { gifs: [file("p.mp4", "temp")] } },
    });
    assert.deepEqual((await statusOf("a")).outputs.map((o) => o.filename), ["p.png"]);
    assert.deepEqual((await statusOf("b")).outputs.map((o) => o.filename), ["p.mp4"]);
  });

  test("a batched run is running between passes, and done with its last pass's file", async () => {
    const slice = entry({ graph: batchGraph, outputs: { ...loader, b: { unfinished_batch: [true] } } });
    comfy.history.first = slice;
    comfy.running = [item("second", 0, batchGraph)];
    assert.equal((await statusOf("first")).state, "running");
    comfy.running = [];
    comfy.history.second = entry({ graph: batchGraph, outputs: { ...loader, b: { gifs: [file("upscale_1_00001-audio.mp4")] } } });
    const status = await statusOf("first");
    assert.equal(status.state, "done");
    assert.deepEqual(status.outputs.map((output) => output.filename), ["upscale_1_00001-audio.mp4"]);
  });

  test("a batched run stopped partway says so, whether its pass was running or queued", async () => {
    comfy.history.first = entry({ graph: batchGraph, outputs: { b: { unfinished_batch: [true] } } });
    assert.equal((await statusOf("first")).interrupted, true);
    comfy.history.second = entry({ graph: batchGraph, outputs: loader, ended: "interrupted" });
    assert.equal((await statusOf("first")).interrupted, true);
  });

  test("25 ids are answered; 26 are refused out loud rather than cut short", async () => {
    const ids = Array.from({ length: 26 }, (_, i) => `id-${i}`);
    const most = await ask(`promptIds=${ids.slice(0, 25).join(",")}`);
    assert.equal(Object.keys(most.body.statuses).length, 25);
    const over = await ask(`promptIds=${ids.join(",")}`);
    assert.equal(over.status, 400);
    assert.match(over.body.error, /25/);
    assert.equal((await ask(`promptIds=${[...ids.slice(0, 25), "id-0"].join(",")}`)).status, 200);
  });

  test("one id that cannot be looked up is left unanswered, and the rest are answered", async () => {
    comfy.running = [item("good")];
    comfy.intercept = (call) => (call === "GET /history/bad" ? new Response("", { status: 500 }) : undefined);
    const { status, body } = await ask("promptIds=good,bad");
    assert.equal(status, 200);
    assert.equal(body.statuses.good.state, "running");
    assert.ok(!("bad" in body.statuses));
    assert.deepEqual(body.unanswered, ["bad"]);
    assert.equal((await ask("promptIds=bad")).status, 502);
  });

  const history = () => comfy.calls.filter((call) => call.startsWith("GET /history")).length;

  test("runs in the queue cost one request between them, and keep their order", async () => {
    comfy.running = [item("r", 0, saveGraph)];
    comfy.pending = [item("c", 30), item("a", 10), item("b", 20)];
    const { body } = await ask("promptIds=b,r,c,a");
    assert.deepEqual(comfy.calls, ["GET /queue"]);
    assert.equal(body.statuses.r.state, "running");
    assert.deepEqual(["a", "b", "c"].map((id) => body.statuses[id].queuePosition), [0, 1, 2]);
  });

  test("a run that ended just after the queue was read is running now and done on the next poll", async () => {
    const finished = entry({ graph: saveGraph, outputs: { save: { images: [file("a.mp4")] } } });
    comfy.running = [item("a", 0, saveGraph)];
    comfy.intercept = (call) => {
      if (call !== "GET /queue" || !comfy.running.length) return undefined;
      const seen = Response.json({ queue_running: comfy.running, queue_pending: [] });
      comfy.running = [];
      comfy.history.a = finished;
      return seen;
    };
    assert.equal((await statusOf("a")).state, "running");
    assert.equal((await statusOf("a")).state, "done");
  });

  test("a run missing from the queue is looked up after it, never before", async () => {
    comfy.history.a = entry({ graph: saveGraph, outputs: { save: { images: [file("a.mp4")] } } });
    assert.equal((await statusOf("a")).state, "done");
    assert.deepEqual(comfy.calls, ["GET /queue", "GET /history/a"]);
  });

  const slice = () => entry({ graph: batchGraph, outputs: { b: { unfinished_batch: [true] } } });

  test("a batched run between passes does not read the recent history", async () => {
    comfy.history.first = slice();
    comfy.running = [item("second", 0, batchGraph)];
    assert.equal((await statusOf("first")).state, "running");
    assert.deepEqual(comfy.calls, ["GET /queue", "GET /history/first"]);
  });

  test("batched runs that need the recent history share one read of it, and only within a request", async () => {
    const graph = (n: number) => ({ ...batchGraph, b: { class_type: "VHS_VideoCombine", inputs: { filename_prefix: `video/upscale_${n}` } } });
    for (const n of [1, 2, 3]) {
      comfy.history[`run-${n}`] = entry({ graph: graph(n), outputs: { b: { unfinished_batch: [true] } } });
      comfy.history[`last-${n}`] = entry({ graph: graph(n), outputs: { b: { gifs: [file(`up-${n}.mp4`)] } } });
    }
    const { body } = await ask("promptIds=run-1,run-2,run-3");
    assert.deepEqual([1, 2, 3].map((n) => body.statuses[`run-${n}`].outputs[0].filename), ["up-1.mp4", "up-2.mp4", "up-3.mp4"]);
    assert.equal(comfy.calls.filter((call) => call === "GET /history").length, 1);

    // The same ids on another machine, or a moment later, are asked about anew.
    comfy = new FakeComfy().install();
    assert.equal((await ask("promptIds=run-1")).body.statuses["run-1"].state, "unknown");
  });

  test("a failed read of the recent history costs only the runs that needed it", async () => {
    comfy.history.first = slice();
    comfy.history.plain = entry({ graph: saveGraph, outputs: { save: { images: [file("p.mp4")] } } });
    comfy.running = [item("live")];
    comfy.intercept = (call) => (call === "GET /history" ? new Response("", { status: 500 }) : undefined);
    const { body } = await ask("promptIds=first,plain,live");
    assert.deepEqual(body.unanswered, ["first"]);
    assert.equal(body.statuses.plain.state, "done");
    assert.equal(body.statuses.live.state, "running");
  });

  test("lookups are bounded, and every id is still answered", async () => {
    let open = 0;
    let most = 0;
    comfy.intercept = async (call) => {
      if (!call.startsWith("GET /history/")) return undefined as never;
      most = Math.max(most, (open += 1));
      await new Promise((resolve) => setTimeout(resolve, 2));
      open -= 1;
      return Response.json({});
    };
    const ids = Array.from({ length: 25 }, (_, i) => `id-${i}`);
    const { body } = await ask(`promptIds=${ids.join(",")}`);
    assert.deepEqual(Object.keys(body.statuses).sort(), [...ids].sort());
    assert.equal(history(), 25);
    assert.ok(most <= 8, `${most} at once`);
  });

  test("when ComfyUI is too slow for them all, the rest are unanswered and not unknown", async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 0 });
    comfy.intercept = (call) => {
      if (call.startsWith("GET /history/")) context.mock.timers.setTime(Date.now() + 4000);
      return undefined;
    };
    const ids = Array.from({ length: 25 }, (_, i) => `id-${i}`);
    const { status, body } = await ask(`promptIds=${ids.join(",")}`);
    assert.equal(status, 200);
    assert.ok(body.unanswered.length > 0);
    assert.deepEqual([...Object.keys(body.statuses), ...body.unanswered].sort(), [...ids].sort());
  });
});
