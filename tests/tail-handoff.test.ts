import { mount, openTab, restoreClock, useFakeClock } from "./support/hooks";
import { entry, FakeComfy, file } from "./support/comfy";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { POST as cancel } from "@/app/api/cancel/route";
import { POST as generate } from "@/app/api/generate/route";
import { POST as remix } from "@/app/api/remix/route";
import { GET as status } from "@/app/api/status/route";
import { useClipChain } from "@/hooks/use-clip-chain";
import { useJobs } from "@/hooks/use-jobs";
import { WORKFLOWS } from "@/lib/workflows";
import { TAIL_SAVE_AUDIO, TAIL_SAVE_VIDEO } from "@/lib/workflows/latent-tail";
import { defaultValuesFor, type WorkflowSummary } from "@/lib/workflows/types";

const RUN = "0b7e3f0a-52a4-4c1e-9a55-0d6f2c1b7a10";

/** A finished run as ComfyUI has it: its clip, and both halves of its tail, each saying whose it is. */
function finish(comfy: FakeComfy, id: string, n: number, saves: Array<"video" | "audio"> = ["video", "audio"]) {
  const latent = (part: string) => `h3_tail_${part}_${String(n).padStart(5, "0")}_.latent`;
  comfy.files.set(`output/clip_${n}.mp4`, new Blob([`clip of ${id}`], { type: "video/mp4" }));
  for (const part of saves) comfy.files.set(`output/latents/${latent(part)}`, new Blob([`${part} of ${id}`]));
  const running = comfy.running.find((item) => item[1] === id);
  comfy.running = comfy.running.filter((item) => item !== running);
  comfy.history[id] = entry({
    graph: comfy.prompts.get(id) ?? { save: { class_type: "VHS_VideoCombine", inputs: {} } },
    outputs: {
      130: { gifs: [file(`clip_${n}.mp4`)] },
      ...(saves.includes("video") ? { [TAIL_SAVE_VIDEO]: { latents: [file(latent("video"), "output", "latents")] } } : {}),
      ...(saves.includes("audio") ? { [TAIL_SAVE_AUDIO]: { latents: [file(latent("audio"), "output", "latents")] } } : {}),
    },
  });
}
const inputs = (comfy: FakeComfy) => [...comfy.files.keys()].filter((name) => name.startsWith("input/")).sort();

describe("POST /api/remix, handing a run on", () => {
  let comfy: FakeComfy;
  beforeEach(() => { comfy = new FakeComfy().install(); });
  const ask = async (extra: object) => {
    const response = await remix(new Request("http://app.test/api/remix", {
      method: "POST", body: JSON.stringify({ filename: "clip_1.mp4", type: "output", tailOf: RUN, ...extra }),
    }));
    return { status: response.status, body: (await response.json()) as { ref?: string; tail?: string | null; error?: string } };
  };
  const tailOnly = () => ask({ tailOnly: true });

  test("the tail alone: both halves under the run's own name, and the clip never read", async () => {
    finish(comfy, RUN, 1);
    assert.deepEqual((await tailOnly()).body, { tail: `tail_${RUN}` });
    assert.deepEqual(inputs(comfy), [`input/tail_${RUN}.audio.latent`, `input/tail_${RUN}.video.latent`]);
    assert.equal(await comfy.files.get(`input/tail_${RUN}.video.latent`)!.text(), `video of ${RUN}`);
    assert.equal(await comfy.files.get(`input/tail_${RUN}.audio.latent`)!.text(), `audio of ${RUN}`);
    assert.equal(comfy.calls.filter((call) => call === "GET /view").length, 2);
  });

  test("two runs whose clips have one name do not overwrite each other's tail", async () => {
    finish(comfy, RUN, 1);
    await tailOnly();
    const other = RUN.replace("0b7e", "ffff");
    // The output folder was cleared, so ComfyUI counts from one again.
    finish(comfy, other, 1);
    await ask({ tailOnly: true, tailOf: other });
    assert.equal(await comfy.files.get(`input/tail_${RUN}.video.latent`)!.text(), `video of ${RUN}`);
    assert.equal(await comfy.files.get(`input/tail_${other}.video.latent`)!.text(), `video of ${other}`);
  });

  test("Extend and Remix still get the clip, with its tail beside it", async () => {
    finish(comfy, RUN, 1);
    const { body } = await ask({});
    assert.equal(body.ref, "clip_1.mp4");
    assert.equal(body.tail, "clip_1.mp4");
    assert.deepEqual(inputs(comfy), ["input/clip_1.mp4", "input/clip_1.mp4.audio.latent", "input/clip_1.mp4.video.latent"]);
  });

  test("no tail is an answer: half of one, a restart, files cleared away", async () => {
    finish(comfy, RUN, 1, ["video"]);
    assert.deepEqual(await tailOnly(), { status: 200, body: { tail: null } });
    assert.deepEqual(inputs(comfy), []);
    comfy.history = {};
    assert.deepEqual(await tailOnly(), { status: 200, body: { tail: null } });
    finish(comfy, RUN, 1);
    comfy.files.delete("output/latents/h3_tail_audio_00001_.latent");
    assert.deepEqual(await tailOnly(), { status: 200, body: { tail: null } });
  });

  test("one copy failing is a failure, not a missing tail, and trying again finishes it", async () => {
    finish(comfy, RUN, 1);
    comfy.intercept = (call, body) =>
      call === "POST /upload/image" && ((body as FormData).get("image") as File).name.includes("audio")
        ? new Response("disk full", { status: 500 }) : undefined;
    const failed = await tailOnly();
    assert.equal(failed.status, 502);
    assert.equal(failed.body.tail, undefined);
    // Extend has the clip to fall back on.
    assert.equal((await ask({})).body.tail, null);
    comfy.intercept = undefined;
    assert.equal((await tailOnly()).body.tail, `tail_${RUN}`);
  });

  test("ComfyUI out of reach is a failure, not a missing tail", async () => {
    comfy.intercept = (call) => (call.startsWith("GET /history") ? Promise.reject(new TypeError("fetch failed")) : undefined);
    assert.equal((await tailOnly()).status, 502);
  });

  test("a ComfyUI that files the upload under another name has no tail to offer", async () => {
    finish(comfy, RUN, 1);
    comfy.intercept = (call) =>
      call === "POST /upload/image" ? Response.json({ name: "renamed.latent", subfolder: "", type: "input" }) : undefined;
    assert.equal((await tailOnly()).body.tail, null);
    comfy.intercept = (call, body) =>
      call === "POST /upload/image"
        ? Response.json({ name: ((body as FormData).get("image") as File).name, subfolder: "elsewhere", type: "input" }) : undefined;
    assert.equal((await tailOnly()).body.tail, null);
  });

  test("the run's id becomes a filename, so nothing but an id is taken", async () => {
    for (const tailOf of ["../../x", "", "a/b", undefined]) {
      assert.equal((await ask({ tailOnly: true, tailOf })).status, 400);
    }
    assert.deepEqual(comfy.calls, []);
  });
});

describe("a continuous remix, through the real routes", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  const definition = WORKFLOWS.find((workflow) => workflow.id === "minimax-h3-ref2v")!;
  const stitch = WORKFLOWS.find((workflow) => workflow.id === "multi-scene-stitch")!;
  const summary = (workflow: typeof definition) =>
    ({ ...workflow, patches: workflow.patches ?? [] }) as unknown as WorkflowSummary;

  /** The page and its routes against one ComfyUI. */
  const start = async (seconds: number) => {
    const comfy = new FakeComfy().install();
    const toComfy = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://app.test");
      if (url.host !== "app.test") return toComfy(input, init);
      const routes: Record<string, (request: Request) => Promise<Response>> = {
        "/api/generate": generate, "/api/remix": remix, "/api/status": status, "/api/cancel": cancel,
      };
      const route = routes[url.pathname];
      if (!route) throw new Error(`Unexpected call: ${url.pathname}`);
      return route(new Request(url, { method: init?.method, headers: init?.headers, body: init?.body as string }));
    }) as typeof fetch;
    const page = await mount((tab) => {
      const jobs = useJobs(tab);
      return useClipChain({ workflow: summary(definition), stitchWorkflow: summary(stitch), jobs });
    }, await openTab());
    await page.act(() => page.current.start({
      ...defaultValuesFor(definition as never), reference_video: "holiday.mp4", source_seconds: seconds,
      continuous_parts: true, prompt: "make it snow", seed: 7,
    }, {} as never));
    return { comfy, page };
  };
  const isPart = (comfy: FakeComfy, id: string) => Object.values(comfy.prompts.get(id)!).some((node) => node.class_type.startsWith("VHS_LoadVideo"));

  test("every part reads the source clip and both halves of the tail of the part before", async () => {
    const { comfy, page } = await start(60);
    const total = page.current.project!.windows.length;
    assert.ok(total >= 5);
    for (let n = 0; n < total; n += 1) {
      await page.advance(3000);
      const ids = [...comfy.prompts.keys()];
      assert.equal(ids.length, n + 1, page.current.error ?? "one part at a time");
      const graph = comfy.prompts.get(ids[n])!;
      const loader = Object.values(graph).find((node) => node.class_type.startsWith("VHS_LoadVideo"))!;
      assert.equal(loader.inputs.video, "holiday.mp4");
      if (n === 0) assert.equal(graph["170"], undefined);
      else {
        const before = ids[n - 1];
        for (const [node, part] of [["170", "video"], ["171", "audio"]] as const) {
          const name = String(graph[node].inputs.latent);
          assert.equal(name, `tail_${before}.${part}.latent`);
          assert.equal(await comfy.files.get(`input/${name}`)!.text(), `${part} of ${before}`);
        }
      }
      finish(comfy, ids[n], n + 1);
    }
    await page.advance(3000);
    assert.ok(inputs(comfy).every((name) => name.endsWith(".latent")), "no take was copied");
    assert.equal(inputs(comfy).length, 2 * (total - 1));
    assert.equal([...comfy.prompts.keys()].filter((id) => isPart(comfy, id)).length, total);
    await page.unmount();
  });

  test("after a restart the next part runs without a tail, from the same clip", async () => {
    const { comfy, page } = await start(30);
    await page.advance(1000);
    const [first] = comfy.prompts.keys();
    finish(comfy, first, 1);
    // The page hears the part is done, and ComfyUI then forgets it.
    const real = comfy.intercept;
    comfy.intercept = (call) => (call === `GET /history/${first}` && comfy.calls.filter((c) => c === call).length > 1 ? Response.json({}) : undefined);
    await page.advance(4000);
    comfy.intercept = real;
    const [, second] = comfy.prompts.keys();
    const graph = comfy.prompts.get(second)!;
    assert.equal(graph["170"], undefined);
    assert.equal(Object.values(graph).find((node) => node.class_type.startsWith("VHS_LoadVideo"))!.inputs.video, "holiday.mp4");
    await page.unmount();
  });

  test("a tail that could not be copied stops the chain and says so; Resume hands it on", async () => {
    const { comfy, page } = await start(30);
    await page.advance(1000);
    const [first] = comfy.prompts.keys();
    finish(comfy, first, 1);
    comfy.intercept = (call) => (call === "POST /upload/image" ? new Response("", { status: 500 }) : undefined);
    await page.advance(4000);
    assert.equal(comfy.prompts.size, 1);
    assert.match(page.current.error ?? "", /could not be handed on/);
    comfy.intercept = undefined;
    await page.act(() => page.current.resume());
    await page.advance(1000);
    const [, second] = comfy.prompts.keys();
    assert.equal(comfy.prompts.get(second)!["170"].inputs.latent, `tail_${first}.video.latent`);
    await page.unmount();
  });
});
