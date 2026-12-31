/**
 * The app's own routes, over real HTTP, against a ComfyUI that queues, fails
 * and restarts like one. Each test says how many runs ComfyUI was handed.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { file } from "./support/comfy";
import { ComfyServer } from "./support/comfy-server";
import { POST as cancel } from "@/app/api/cancel/route";
import { POST as generate } from "@/app/api/generate/route";
import { GET as media } from "@/app/api/media/route";
import { GET as outputs } from "@/app/api/outputs/route";
import { GET as status } from "@/app/api/status/route";
import { runKey } from "@/lib/meta-batch";
import { NOT_QUEUED_HEADER } from "@/lib/not-queued";
import { getWorkflow } from "@/lib/workflows";

const comfy = new ComfyServer();
before(async () => {
  await comfy.listen();
  process.env.COMFY_URL = comfy.url;
});
after(() => comfy.close());
beforeEach(() => {
  comfy.reset();
  delete process.env.COMFY_API_TOKEN;
});

const app = "http://app.test";
const post = (path: string, body: object) => new Request(app + path, { method: "POST", body: JSON.stringify(body) });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/* eslint-disable @typescript-eslint/no-explicit-any */
const submit = async (n: number, workflowId = "minimax-h3", params: object = { prompt: "a boat", literal_prompt: true, seed: 1 }) => {
  const response = await generate(post("/api/generate", { promptId: id(n), workflowId, params }));
  return { status: response.status, notQueued: response.headers.has(NOT_QUEUED_HEADER), body: (await response.json()) as any };
};
const states = async (...ns: number[]) => {
  const response = await status(new Request(`${app}/api/status?promptIds=${ns.map(id).join(",")}`));
  return { status: response.status, ...((await response.json()) as any) };
};
const stateOf = async (n: number) => (await states(n)).statuses[id(n)];
const stop = async (n: number) => {
  const response = await cancel(post("/api/cancel", { promptId: id(n) }));
  return { status: response.status, ...((await response.json()) as any) };
};
const nodeOf = (n: number, type: RegExp) => Object.entries(comfy.graphOf(id(n))).find(([, node]) => type.test(node.class_type))![0];

describe("release: the routes and a ComfyUI", () => {
  test("queue, run, finish: places are right, and only what was saved comes back", async () => {
    for (const n of [1, 2, 3]) assert.equal((await submit(n)).body.promptId, id(n));
    let { statuses } = await states(3, 1, 2);
    assert.deepEqual([1, 2, 3].map((n) => [statuses[id(n)].state, statuses[id(n)].queuePosition]), [["running", null], ["queued", 0], ["queued", 1]]);

    comfy.end(id(1), {
      loader: { gifs: [file("source.mp4", "input")] },
      peek: { images: [file("peek.png", "temp")] },
      "tail:save_video": { latents: [file("h3_tail_video_1_.latent", "output", "latents")] },
      [nodeOf(1, /SaveVideo|VideoCombine/)]: { gifs: [file("boat_00001_.mp4", "output", "video")] },
    });
    ({ statuses } = await states(1, 2, 3));
    assert.deepEqual([1, 2, 3].map((n) => statuses[id(n)].state), ["done", "running", "queued"]);
    assert.deepEqual(statuses[id(1)].outputs.map((one: any) => one.filename), ["boat_00001_.mp4"]);
    assert.deepEqual(comfy.submitted, [1, 2, 3].map(id));
  });

  for (const jobsApi of [true, false]) {
    test(`cancel stops the one asked for, running or queued, and no other (${jobsApi ? "jobs API" : "older build"})`, async () => {
      comfy.jobsApi = jobsApi;
      for (const n of [1, 2, 3]) await submit(n);
      assert.equal((await stop(2)).cancelled, true);
      assert.deepEqual([comfy.running[0][1], comfy.pending.map((one) => one[1]), comfy.interrupted], [id(1), [id(3)], []]);
      assert.equal((await stop(1)).cancelled, true);
      assert.deepEqual([comfy.running[0][1], comfy.interrupted], [id(3), [id(1)]]);
      assert.equal((await stateOf(1)).interrupted, true);
      assert.equal((await stop(1)).cancelled, false, "nothing left to cancel");
      assert.equal((await stateOf(3)).state, "running");
      assert.equal(comfy.submitted.length, 3);
    });
  }

  test("a cancel ComfyUI does not act on is not reported as done, and the run goes on", async () => {
    await submit(1);
    comfy.refuseCancel = true;
    assert.equal((await stop(1)).cancelled, false);
    assert.equal((await stateOf(1)).state, "running");
    comfy.finish(id(1));
    assert.equal((await stateOf(1)).state, "done");
  });

  test("a wrong token is our fault and not the visitor's, and nothing is queued", async () => {
    comfy.token = "right";
    process.env.COMFY_API_TOKEN = "wrong";
    const refused = await submit(1);
    assert.deepEqual([refused.status, refused.notQueued], [502, true]);
    assert.doesNotMatch(JSON.stringify(refused.body), /wrong|right/, "no token in the answer");
    assert.equal((await states(1)).status, 502);
    assert.deepEqual(comfy.submitted, []);
    process.env.COMFY_API_TOKEN = "right";
    assert.equal((await submit(1)).status, 200);
    assert.equal(comfy.submitted.length, 1);
  });

  test("a line that drops while sending is not said to be unqueued, and nothing is sent twice", async () => {
    // Taken, and the answer lost.
    comfy.intercept = (call) => (call === "POST /prompt" && comfy.submitted.push("lost") ? new Response("", { status: 502 }) : undefined);
    const lost = await submit(1);
    assert.ok(lost.status >= 500);
    assert.equal(lost.notQueued, false);
    comfy.intercept = undefined;
    comfy.fail(/^POST \/prompt$/, "drop", 1);
    const dropped = await submit(2);
    assert.deepEqual([dropped.status >= 500, dropped.notQueued], [true, false]);
    assert.deepEqual(comfy.submitted, ["lost"], "neither was sent a second time");
  });

  test("one failed lookup costs that run an answer, and only until the next poll", async () => {
    for (const n of [1, 2]) await submit(n);
    comfy.finish(id(1));
    comfy.fail(new RegExp(`^GET /history/${id(1)}$`), 500, 1);
    const first = await states(1, 2);
    assert.deepEqual([first.unanswered, first.statuses[id(2)].state], [[id(1)], "running"]);
    assert.equal((await stateOf(1)).state, "done");
    comfy.fail(/^GET \/queue$/, "drop", 1);
    assert.equal((await states(1, 2)).status, 502);
    assert.equal((await stateOf(2)).state, "running");
  });

  test("after a restart a run is unknown, not failed and not done", async () => {
    await submit(1);
    comfy.restart();
    assert.equal((await stateOf(1)).state, "unknown");
    assert.equal((await stop(1)).cancelled, false);
    assert.equal(comfy.submitted.length, 1);
  });

  test("a run that saved something and then broke, or was stopped, is not a result", async () => {
    for (const n of [1, 2, 3]) await submit(n);
    const partial = { [nodeOf(1, /SaveVideo|VideoCombine/)]: { gifs: [file("half.mp4")] } };
    comfy.end(id(1), partial, "error");
    comfy.end(id(2), partial, "interrupted");
    comfy.end(id(3), { loader: { gifs: [file("source.mp4", "input")] } });
    const { statuses } = await states(1, 2, 3);
    assert.deepEqual([1, 2, 3].map((n) => [statuses[id(n)].state, statuses[id(n)].interrupted ?? false]), [["error", false], ["error", true], ["error", false]]);
    assert.match(statuses[id(1)].error, /Out of memory/);
  });

  test("a file that is gone is a 404, and a lookup for it an empty answer rather than an error", async () => {
    const gone = await media(new Request(`${app}/api/media?filename=gone.mp4&type=output&subfolder=`));
    assert.equal(gone.status, 404);
    const found = await outputs(new Request(`${app}/api/outputs?run=video/upscale_gone`));
    assert.deepEqual([found.status, ((await found.json()) as any).files], [200, []]);
    comfy.fail(/ \/view$/, 500);
    assert.ok((await outputs(new Request(`${app}/api/outputs?run=video/upscale_gone`))).status >= 500, "not being able to look is an error");
  });

  describe("an upscale VHS makes in passes", () => {
    /** What VHS does at the end of a pass: the same graph again, under an id of its own, at the front. */
    const nextPass = (from: string, to: string) => {
      const graph = comfy.graphOf(from);
      comfy.prompts.set(to, graph);
      comfy.pending.unshift([0, to, graph, {}, []]);
      const combine = Object.keys(graph).find((node) => graph[node].class_type === "VHS_VideoCombine")!;
      comfy.end(from, { [combine]: { unfinished_batch: [true] } });
      return combine;
    };

    test("is one run to the last pass, with that pass's file", async () => {
      await submit(1, "upscale", { source_video: "clip.mp4" });
      await submit(2);
      const combine = nextPass(id(1), "pass-2");
      assert.equal((await stateOf(1)).state, "running");
      nextPass("pass-2", "pass-3");
      assert.equal((await stateOf(1)).state, "running");
      const name = `${runKey(comfy.graphOf(id(1)))!.split("/").pop()}_00001-audio.mp4`;
      comfy.end("pass-3", { [combine]: { gifs: [file(name, "output", "video")] } });
      const ended = await stateOf(1);
      assert.deepEqual([ended.state, ended.outputs.map((one: any) => one.filename)], ["done", [name]]);
      assert.equal((await stateOf(2)).state, "running", "the run behind it was never touched");
      assert.deepEqual(comfy.submitted, [id(1), id(2)], "the app sent it once; the passes are VHS's own");
    });

    test("cancelled between passes, it is the live pass that stops", async () => {
      await submit(1, "upscale", { source_video: "clip.mp4" });
      await submit(2);
      nextPass(id(1), "pass-2");
      assert.equal((await stop(1)).cancelled, true);
      assert.deepEqual(comfy.interrupted, ["pass-2"]);
      assert.equal((await stateOf(1)).interrupted, true);
      assert.equal((await stateOf(2)).state, "running");
    });
  });

  test("a plan is done with its text and no file", async () => {
    const plan = getWorkflow("multi-scene")!.finalizeCases![0].values;
    assert.equal((await submit(1, "multi-scene", plan)).status, 200);
    const director = nodeOf(1, /GenerateText/);
    comfy.end(id(1), { [`${director}:brief`]: { text: ["SCENE 1\nA van idles."] } });
    const ended = await stateOf(1);
    assert.deepEqual([ended.state, ended.outputs], ["done", []]);
    assert.deepEqual(Object.values(ended.briefs), ["SCENE 1\nA van idles."]);
    assert.equal(comfy.submitted.length, 1);
  });
});
