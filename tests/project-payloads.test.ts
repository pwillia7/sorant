import { mount, NOW, openTab, restoreClock, storedJob, useFakeClock, type Tab } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { useClipChain } from "@/hooks/use-clip-chain";
import { useJobs } from "@/hooks/use-jobs";
import type { WorkflowSummary } from "@/lib/workflows/types";
import { box, REMIX, seed, tagged, usePage, type Kind } from "./support/projects";

/**
 * Which files, lengths and seeds each project hands on, from runs that report
 * what ComfyUI's do: the clip a loader read before the one that was saved, and
 * an upscale's silent file beside the one with sound.
 */

const file = (filename: string, extra: object = {}) => ({ filename, subfolder: "video", type: "output", url: "/x", ...extra });
const input = file("source.mp4", { type: "input", subfolder: "" });
const take = (i: number) => [
  input, file(`shown_${i}.mp4`, { type: "temp" }), file(`frame_${i}.png`),
  file(`take_${i}.mp4`, { metadata: { duration: 4.9 } }), file(`other_${i}.mp4`),
];
const upscale = (i: number) => [input, file(`up_${i}_00001.mp4`), file(`up_${i}_00001-audio.mp4`)];

describe("what a project hands on", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  const start = async (kind: Kind, extra: object = {}, more: object[] = []) => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, kind, 2, 2, extra, false, take);
    tab.updateJobs((jobs) => [...jobs, ...(more as never[])]);
    await tab.saved();
    return { comfy, page: await mount(usePage, tab) };
  };
  const params = (run: { body: Record<string, unknown> } | undefined) => run?.body.params as Record<string, unknown>;
  const scenes = (run: { body: Record<string, unknown> } | undefined) => JSON.parse(String(params(run).scenes)) as unknown[];
  const upscales = (kind: Kind) => [0, 1].map((i) =>
    storedJob(`up-${i}`, { phase: "done", outputs: upscale(i), derivedFrom: `take-${i}`, submittedAt: NOW - 1000 + i, ...tagged(kind, "upscale", i) }));

  test("a remix joins the saved takes, no longer than they are", async () => {
    const { comfy, page } = await start("remix");
    await page.advance(3000);
    assert.equal(comfy.sent.length, 1);
    assert.deepEqual(scenes(comfy.sent[0]), [
      { file: "video/take_0.mp4 [output]", seconds: 4.9 },
      { file: "video/take_1.mp4 [output]", seconds: 4.9 },
    ]);
    assert.equal(params(comfy.sent[0]).soundtrack, "");
    await page.unmount();
  });

  test("a swap joins the saved takes at their measured length, under the clip's sound", async () => {
    const { comfy, page } = await start("swap");
    await page.advance(3000);
    assert.equal(comfy.sent.length, 1);
    assert.deepEqual(scenes(comfy.sent[0]), [
      { file: "video/take_0.mp4 [output]", seconds: 4.9, from: 0 },
      { file: "video/take_1.mp4 [output]", seconds: 4.9, from: 5 },
    ]);
    assert.equal(params(comfy.sent[0]).soundtrack, "clip.mp4");
    await page.unmount();
  });

  test("an upscaled swap joins the copies with sound, laid under the takes' own", async () => {
    const { comfy, page } = await start("swap", {
      values: { source_video: "noaudio--clip.mp4", seed: 1 }, joinTried: "take-0,take-1", upscaleRequested: true, upscaleSize: 1080,
    }, upscales("swap"));
    await page.advance(3000);
    assert.equal(comfy.sent.length, 1);
    assert.deepEqual(scenes(comfy.sent[0]), [0, 1].map((i) => ({
      file: `video/up_${i}_00001-audio.mp4 [output]`, seconds: 4.9, sound: `video/take_${i}.mp4 [output]`,
    })));
    await page.unmount();
  });

  const video = (extra: object) => ({
    scenes: [0, 1].map((i) => ({ start: i * 5, end: i * 5 + 5, seconds: 5, shot: "x", energy: 0.5, promptId: `take-${i}`, upscalePromptId: `up-${i}` })),
    ...extra,
  });
  test("a music video joins the silent copies under the song", async () => {
    const { comfy, page } = await start("video", video({ upscaleRequested: true, upscaleSize: 1080 }), upscales("video"));
    await page.advance(3000);
    assert.equal(comfy.sent.length, 1);
    assert.deepEqual(scenes(comfy.sent[0]).map((scene) => (scene as { file: string }).file), [0, 1].map((i) => `video/up_${i}_00001.mp4 [output]`));
    assert.equal(params(comfy.sent[0]).song, "song.mp3");
    await page.unmount();
  });

  test("the takes go to the upscale by the name they were saved under", async () => {
    for (const kind of ["swap", "video"] as const) {
      const { comfy, page } = await start(kind, kind === "swap" ? { joinTried: "take-0,take-1" } : {});
      await page.act(() => (kind === "swap" ? page.current.swap : page.current.video).upscaleAll(1080, 1));
      await page.advance(3000);
      assert.deepEqual(comfy.api.to("/api/remix").map((call) => call.body.filename), ["take_0.mp4", "take_1.mp4"], kind);
      await page.unmount();
      await restoreClock();
      useFakeClock();
    }
  });

  test("a voice chain joins the raw parts and not their previews", async () => {
    const comfy = box();
    const tab: Tab = await openTab();
    tab.updateProject("sorant-voice-chain", () => ({
      id: "p", ledger: 1, workflowId: "remix", kind: "voice", createdAt: NOW, title: "x", modes: {}, seconds: 10,
      values: { source_video: "clip.mp4", seed: 1 }, windows: [{ start: 0, frames: 120 }, { start: 96, frames: 120 }],
    }) as never);
    tab.updateJobs(() => [0, 1].map((i) => storedJob(`take-${i}`, {
      phase: "done", submittedAt: NOW - 100 + i, outputs: [input, file(`voice_part_0000${i}_.flac`, { subfolder: "audio" }), file(`voice_part_raw_0000${i}_.flac`, { subfolder: "audio" })],
      musicVideo: { projectId: "p", part: "scene", scene: i, kind: "voice" },
    })) as never);
    await tab.saved();
    const summary = (id: string, extra: object = {}) => ({ id, name: id, description: "", params: [], patches: [], ...extra }) as unknown as WorkflowSummary;
    const page = await mount((at) => useClipChain({
      workflow: summary("remix", { chain: { ...REMIX.chain, kind: "voice" } }), stitchWorkflow: summary("join"),
      jobs: useJobs(at), storageKey: "sorant-voice-chain",
    }), tab);
    await page.advance(3000);
    assert.deepEqual(JSON.parse(String(params(comfy.sent[0]).windows)), [
      { file: "audio/voice_part_raw_00000_.flac [output]", start: 0 }, { file: "audio/voice_part_raw_00001_.flac [output]", start: 4 },
    ]);
    await page.unmount();
  });

  test("a seed given is kept, and one not given is chosen once for every part", async () => {
    for (const [seedValue, check] of [[42, (n: number) => n === 42], [0, (n: number) => n === 0], [-1, (n: number) => n >= 0]] as const) {
      const comfy = box();
      const page = await mount(usePage, await openTab());
      await page.act(() => page.current.chain.start({ source_video: "clip.mp4", clip_seconds: 60, seed: seedValue }, {} as never));
      await page.advance(3000);
      const seeds = new Set(comfy.sent.map((run) => params(run).seed as number));
      assert.ok(comfy.sent.length > 1 && seeds.size === 1 && check([...seeds][0]), `${seedValue}: ${[...seeds]}`);
      await page.unmount();
      await restoreClock();
      useFakeClock();
    }
  });
});
