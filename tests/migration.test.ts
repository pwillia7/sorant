import { mount, NOW, openTab, restoreClock, store as leaveHistory, storedJob, theDisk, useFakeClock, type Mounted, type Tab } from "./support/hooks";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, test } from "node:test";
import { box, seed, usePage } from "./support/projects";

type Page = Mounted<ReturnType<typeof usePage>>;
const CHAIN = "sorant-clip-chain";
const windows = [0, 1, 2].map((i) => ({ start: i * 120, frames: 120 }));
const oldChain = (extra: object = {}) =>
  localStorage.setItem(CHAIN, JSON.stringify({
    id: "p", workflowId: "remix", createdAt: NOW, title: "a boat", seconds: 15, modes: {},
    values: { source_video: "clip.mp4", seed: 1, prompt: "a boat" }, windows, ...extra,
  }));
const take = (scene: number, extra: object = {}) =>
  storedJob(`take-${scene}`, {
    phase: "done", outputs: [{ filename: `take-${scene}.mp4`, subfolder: "", type: "output", url: "u" }],
    musicVideo: { projectId: "p", part: "scene", scene, kind: "remix" }, ...extra,
  });
const meta = async () => {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = theDisk().open("sorant");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const rows = await new Promise<Array<{ key: string; raw?: Record<string, string> }>>((resolve) => {
    const request = db.transaction("meta").objectStore("meta").getAll();
    request.onsuccess = () => resolve(request.result);
  });
  db.close();
  return rows;
};
const ids = (tab: Tab) => tab.getJobs().map((job) => job.promptId).sort();

describe("bringing over what localStorage held", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  test("jobs, stars and lineage arrive, the original is kept, and the old keys go", async () => {
    leaveHistory([storedJob("a", { phase: "done", favorite: true }), storedJob("b", { phase: "done", derivedFrom: "a" })]);
    const raw = localStorage.getItem("sorant-jobs");
    const tab = await openTab();
    assert.deepEqual(ids(tab), ["a", "b"]);
    assert.equal(tab.getJobs().find((job) => job.promptId === "a")?.favorite, true);
    assert.equal(tab.getJobs().find((job) => job.promptId === "b")?.derivedFrom, "a");
    assert.equal(localStorage.getItem("sorant-jobs"), null);
    tab.close();
    assert.equal((await meta()).find((row) => row.key.startsWith("backup:"))?.raw?.["sorant-jobs"], raw);
  });

  test("opened by several tabs at once, it happens once", async () => {
    leaveHistory([storedJob("a", { phase: "done" })]);
    oldChain({ paused: true });
    const tabs = await Promise.all([openTab(), openTab(), openTab()]);
    for (const tab of tabs) {
      await tab.refresh();
      assert.deepEqual(ids(tab), ["a"]);
      assert.equal(tab.getProject(CHAIN)?.id, "p");
      assert.equal(tab.getProblem(), null);
    }
  });

  test("a tab still on the old version, writing back, undoes nothing", async () => {
    leaveHistory([storedJob("a", { phase: "done" }), storedJob("b", { phase: "done" })]);
    oldChain();
    const raw = localStorage.getItem("sorant-jobs")!;
    const chain = localStorage.getItem(CHAIN)!;
    const tab = await openTab();
    tab.updateJobs((jobs) => jobs.filter((job) => job.promptId !== "a").map((job) => ({ ...job, favorite: true })));
    tab.updateProject(CHAIN, () => null);
    await tab.saved();
    // The old tab writes its whole history again, with one new run in it.
    localStorage.setItem("sorant-jobs", JSON.stringify([...(JSON.parse(raw) as object[]), storedJob("new", { phase: "done" })]));
    localStorage.setItem(CHAIN, chain);
    const next = await openTab();
    assert.deepEqual(ids(next), ["b", "new"]);
    assert.equal(next.getJobs().find((job) => job.promptId === "b")?.favorite, true);
    assert.equal(next.getProject(CHAIN), null);
  });

  test("what does not read back the same is not retired", async () => {
    leaveHistory([storedJob("a", { phase: "done" })]);
    oldChain();
    const raw = localStorage.getItem("sorant-jobs");
    const other = new IDBFactory().open("x");
    const proto = await new Promise<IDBObjectStore>((resolve) => {
      other.onupgradeneeded = () => resolve(Object.getPrototypeOf(other.result.createObjectStore("x")));
    });
    const put = proto.put;
    // Says it wrote, and did not.
    proto.put = function (this: IDBObjectStore, value: { promptId?: string }) {
      return value.promptId === "a" ? this.get("a") : put.call(this as never, value);
    } as never;
    const comfy = box();
    try {
      const page = await mount(usePage);
      assert.match(page.current.jobs.storageProblem ?? "", /not letting/);
      assert.equal(page.current.jobs.jobs.length, 1, "still shown");
      await page.advance(5000);
      assert.equal(comfy.posts(), 0, "and nothing sent on the strength of it");
      assert.equal(localStorage.getItem("sorant-jobs"), raw);
      assert.ok(localStorage.getItem(CHAIN));
      await page.unmount();
    } finally {
      proto.put = put;
    }
    const tab = await openTab();
    assert.deepEqual(ids(tab), ["a"]);
    assert.equal(tab.getProblem(), null);
    assert.equal(localStorage.getItem("sorant-jobs"), null);
  });

  test("a chain whose history was cleared before the update waits for someone", async () => {
    const comfy = box();
    oldChain();
    leaveHistory([take(0)]);
    const page: Page = await mount(usePage);
    await page.advance(5000);
    assert.equal(comfy.posts(), 0);
    assert.deepEqual(page.current.chain.states, ["done", "uncertain", "uncertain"]);
    await page.act(() => page.current.chain.resume());
    await page.advance(2000);
    assert.equal(comfy.posts(), 2);
    await page.unmount();
  });

  test("a continuous chain half way through carries on by itself", async () => {
    const comfy = box();
    oldChain({ continuous: true });
    leaveHistory([take(0, { phase: "running", outputs: [] })]);
    const page: Page = await mount(usePage);
    comfy.states.set("take-0", { state: "running" });
    await page.advance(2000);
    assert.equal(comfy.posts(), 0);
    comfy.finish("take-0");
    await page.advance(3000);
    assert.equal(comfy.posts(), 1);
    await page.unmount();
  });

  test("a redone part's takes keep their order", async () => {
    box();
    oldChain({ windows: windows.slice(0, 1), redoneAt: { 0: NOW - 1000 } });
    leaveHistory([take(0, { submittedAt: NOW - 5000 }), { ...take(0, { submittedAt: NOW - 500 }), promptId: "second" }]);
    const page: Page = await mount(usePage);
    assert.equal(page.current.chain.windowJobs[0]?.promptId, "second");
    await page.unmount();
  });

  test("a music video whose jobs were cleared keeps its scenes and sends nothing", async () => {
    const comfy = box();
    localStorage.setItem("sorant-music-video", JSON.stringify({
      id: "v", createdAt: NOW, song: "s", songSeconds: 5, modes: {}, values: {}, stitchPromptId: "j",
      scenes: [{ start: 0, end: 5, seconds: 5, shot: "x", energy: 1, promptId: "s0", upscalePromptId: "u0" }], upscaleRequested: true, upscaleSize: 1080,
    }));
    const page: Page = await mount(usePage);
    await page.advance(30_000);
    assert.equal(comfy.posts(), 0);
    assert.equal(page.current.video.project?.scenes[0].promptId, "s0");
    await page.unmount();
  });
});

describe("going back to the version before", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  test("rollBack writes the old keys, with chains held, and forward again takes the old version's word", async () => {
    box();
    const tab = await openTab();
    await seed(tab, "remix", 3, 2);
    tab.updateJobs((jobs) => jobs.map((job) => (job.promptId === "take-1" ? { ...job, removed: true, favorite: true } : job)));
    await tab.saved();
    await tab.rollBack();
    assert.match(tab.getProblem() ?? "", /Rolled back/);
    const jobs = JSON.parse(localStorage.getItem("sorant-jobs")!) as Array<{ promptId: string; removed?: boolean; favorite?: boolean }>;
    assert.deepEqual(jobs.map((job) => job.promptId).sort(), ["take-0", "take-1"]);
    assert.equal(jobs.find((job) => job.promptId === "take-1")?.favorite, true);
    assert.ok(jobs.every((job) => job.removed === undefined));
    const chain = JSON.parse(localStorage.getItem(CHAIN)!) as Record<string, unknown>;
    assert.equal(chain.paused, true, "that version sends what has no job");
    assert.equal(chain.ledger, undefined);

    // The old version runs a while, then the new one again.
    localStorage.setItem("sorant-jobs", JSON.stringify(jobs.filter((job) => job.promptId !== "take-0")));
    const again = await openTab();
    assert.deepEqual(ids(again), ["take-1"]);
    assert.equal(again.getProject(CHAIN)?.ledger, 1);
  });

  test("a redone part still counts as redone there", async () => {
    box();
    const tab = await openTab();
    await seed(tab, "remix", 1, 1, { attempts: { "scene:0": 1 } });
    tab.updateJobs((jobs) => [
      storedJob("again", { phase: "done", submittedAt: NOW - 100, musicVideo: { projectId: "p", part: "scene", scene: 0, kind: "remix", attempt: 1 } }) as never, ...jobs]);
    await tab.saved();
    await tab.rollBack();
    const chain = JSON.parse(localStorage.getItem(CHAIN)!) as { redoneAt: Record<number, number> };
    assert.equal(chain.redoneAt[0], NOW - 100);
  });
});
