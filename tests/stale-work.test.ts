import { mount, openTab, restoreClock, storedJob, useFakeClock, type Mounted } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { MusicVideoProject } from "@/lib/music-video/project";
import { box, deferred, seed, usePage } from "./support/projects";

type Page = Mounted<ReturnType<typeof usePage>>;
const open = async (...args: [Parameters<typeof seed>[1], number, number, object?, boolean?]) => {
  const tab = await openTab();
  await seed(tab, ...args);
  return (await mount(usePage, tab)) as Page;
};
const GATEWAY = "AI Gateway request failed (HTTP 503)";
const failedScene = (page: Page, promptId: string) =>
  page.act(() => page.tab.updateJobs((jobs) => [
    storedJob(promptId, { phase: "error", error: GATEWAY, musicVideo: { projectId: "p", part: "scene", scene: 0 } }) as never, ...jobs]));

describe("work overtaken while it waited", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  for (const kind of ["continuous", "swap"] as const) {
    const ctl = (page: Page) => (kind === "swap" ? page.current.swap : page.current.chain);
    test(`${kind}: Stop during /api/generate cancels the run accepted late`, async () => {
      const comfy = box();
      const answer = deferred<void>();
      comfy.hold.generate = answer.promise;
      const page = await open(kind, 2, 1);
      await page.advance(500);
      await page.act(() => ctl(page).stop());
      await page.act(() => answer.resolve());
      await page.advance(5000);
      assert.equal(comfy.sent.length, 1);
      assert.deepEqual(comfy.cancels(), [comfy.sent[0].id]);
      assert.equal(ctl(page).states[1], "failed");
      assert.equal(ctl(page).project?.paused, true);
      comfy.hold.generate = undefined;
      await page.act(() => ctl(page).resume());
      await page.advance(2000);
      assert.equal(comfy.sent.length, 2);
      await page.unmount();
    });
  }

  test("Stop during /api/remix sends nothing, and Resume sends it once", async () => {
    const comfy = box();
    const copied = deferred<void>();
    comfy.hold.remix = copied.promise;
    const page = await open("continuous", 2, 1);
    await page.advance(500);
    await page.act(() => page.current.chain.stop());
    await page.act(() => copied.resolve());
    await page.advance(5000);
    assert.equal(comfy.posts(), 0);
    assert.equal(page.current.chain.states[1], "waiting");
    await page.act(() => page.current.chain.resume());
    await page.advance(2000);
    assert.equal(comfy.posts(), 1);
    await page.unmount();
  });

  test("Clear, and a new project, during /api/remix: nothing goes, nothing lands", async () => {
    const comfy = box();
    const copied = deferred<void>();
    comfy.hold.remix = copied.promise;
    const page = await open("continuous", 2, 1);
    await page.advance(500);
    await page.act(() => page.current.chain.clear());
    await page.act(() => page.tab.updateProject("sorant-clip-chain", () => ({ id: "B", ledger: 1, windows: [{ start: 0, frames: 120 }], seconds: 5, values: {}, modes: {}, title: "B", paused: true }) as never));
    const before = JSON.stringify(page.current.chain.project);
    await page.act(() => copied.resolve());
    await page.advance(5000);
    assert.equal(comfy.posts(), 0);
    assert.equal(JSON.stringify(page.current.chain.project), before);
    await page.unmount();
  });

  test("Redo during /api/generate: the late run is cancelled and does not count as the new take", async () => {
    const comfy = box();
    const answer = deferred<void>();
    comfy.hold.generate = answer.promise;
    const page = await open("remix", 1, 1, {}, true);
    await page.act(() => page.current.chain.redo(0));
    await page.advance(200);
    comfy.hold.generate = undefined;
    await page.act(() => void page.current.chain.redo(0));
    await page.advance(2000);
    assert.equal(comfy.posts(), 1, "not before the late one is known to have ended");
    await page.act(() => answer.resolve());
    await page.advance(3000);
    assert.equal(comfy.sent.length, 2);
    const kept = page.current.chain.windowJobs[0]?.promptId;
    assert.deepEqual(comfy.cancels(), comfy.sent.map((run) => run.id).filter((id) => id !== kept));
    assert.equal(page.current.chain.windowJobs[0]?.musicVideo?.attempt, 2);
    await page.unmount();
  });

  for (const kind of ["remix", "swap"] as const) {
    test(`${kind}: nothing is joined on its own while stopped; Resume joins`, async () => {
      const comfy = box();
      const page = await open(kind, 2, 2, { paused: true }, false);
      const before = comfy.joins();
      await page.advance(5000);
      assert.equal(comfy.joins(), before);
      await page.act(() => (kind === "swap" ? page.current.swap : page.current.chain).resume());
      await page.advance(2000);
      assert.equal(comfy.joins(), before + 1);
      await page.unmount();
    });
  }

  test("an answer that was lost is asked about, and the run taken if ComfyUI has it", async () => {
    const comfy = box();
    comfy.next.push("lose answer");
    const taken = await open("remix", 1, 0);
    await taken.advance(2000);
    assert.equal(taken.current.chain.states[0], "running");
    assert.equal(comfy.posts(), 1);
    await taken.unmount();
  });

  test("a request that may not have arrived is held, and goes again when asked", async () => {
    const comfy = box();
    comfy.next.push("never arrives");
    const held = await open("remix", 1, 0);
    await held.advance(5000);
    assert.equal(held.current.chain.states[0], "sending");
    // Asked for again while still open: goes as soon as the answer is no.
    await held.act(() => held.current.chain.resume());
    assert.equal(comfy.posts(), 1);
    await held.advance(30_000);
    assert.equal(comfy.posts(), 2);
    assert.equal(held.current.chain.states[0], "running");
    await held.unmount();
  });

  test("a refusal pauses rather than asking over and over", async () => {
    const comfy = box();
    comfy.next.push("refuse", "refuse");
    const page = await open("remix", 2, 0);
    await page.advance(10_000);
    assert.equal(comfy.posts(), 1);
    assert.equal(page.current.chain.project?.paused, true);
    assert.equal(page.current.chain.states[0], "waiting");
    await page.unmount();
  });

  test("a gateway retry for project A, answered after B took over, leaves B alone", async () => {
    const comfy = box();
    const page = await open("video", 1, 0);
    const answer = deferred<void>();
    comfy.hold.generate = answer.promise;
    await page.act(() => page.tab.updateProject("sorant-music-video", (p) => ({ ...(p as MusicVideoProject), scenes: [{ ...(p as MusicVideoProject).scenes[0], promptId: "bad" }] })));
    await failedScene(page, "bad");
    await page.advance(200);
    assert.equal(comfy.posts(), 1, "the retry is on its way");
    const b = { ...(page.current.video.project as MusicVideoProject), id: "B", sending: undefined, runs: undefined, attempts: undefined, scenes: [{ start: 0, end: 5, seconds: 5, energy: 0.5, shot: "B's own", promptId: undefined }] };
    await page.act(() => page.tab.updateProject("sorant-music-video", () => b as never));
    await page.act(() => answer.resolve());
    await page.advance(5000);
    assert.equal(page.current.video.project?.id, "B");
    assert.equal(page.current.video.project?.scenes[0].promptId, undefined);
    assert.equal(page.current.video.project?.scenes[0].retries, undefined);
    assert.equal(comfy.posts(), 1);
    await page.unmount();
  });

  test("a gateway failure is retried twice, across reloads, and then said", async () => {
    const comfy = box();
    let page = await open("video", 1, 0);
    await page.act(() => page.tab.updateProject("sorant-music-video", (p) => ({ ...(p as MusicVideoProject), scenes: [{ ...(p as MusicVideoProject).scenes[0], promptId: "bad" }] })));
    await failedScene(page, "bad");
    for (let i = 0; i < 5; i += 1) {
      await page.advance(2000);
      for (const { id } of comfy.sent) comfy.states.set(id, { state: "error", error: GATEWAY });
      await page.advance(2000);
      if (i === 0) {
        await page.unmount();
        page = await mount(usePage);
      }
    }
    assert.equal(comfy.posts(), 2);
    assert.match(page.current.video.error ?? "", /both times/);
    await page.unmount();
  });

  test("Stop during a render of many scenes: the rest are not sent, the late one is cancelled", async () => {
    const comfy = box();
    const page = await open("video", 4, 0);
    const answer = deferred<void>();
    comfy.hold.generate = answer.promise;
    await page.act(() => void page.current.video.renderAll());
    await page.act(() => page.current.video.stopAll());
    await page.act(() => answer.resolve());
    await page.advance(3000);
    assert.equal(comfy.sent.length, 1);
    assert.deepEqual(comfy.cancels(), [comfy.sent[0].id]);
    await page.unmount();
  });

  test("a scene waiting on one that finishes is sent once", async () => {
    const comfy = box();
    const page = await open("video", 3, 0);
    await page.act(() => page.current.video.renderAll());
    await page.advance(1000);
    assert.equal(comfy.posts(), 3);
    comfy.finishAll();
    await page.advance(3000);
    assert.equal(page.current.video.step, "rendered");
    await page.act(() => page.current.video.stitch());
    await page.advance(1000);
    assert.equal(comfy.joins(), 1);
    await page.unmount();
  });
});
