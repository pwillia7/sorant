import { mount, openTab, restoreClock, storedJob, useFakeClock, type Mounted } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { box, seed, slotOf, usePage, type Kind } from "./support/projects";

type Page = Mounted<ReturnType<typeof usePage>>;
const KINDS: Kind[] = ["remix", "continuous", "swap", "video"];

/** The ways a job leaves the library. */
const TIDY: Record<string, (page: Page) => Promise<void>> = {
  "Clear finished": (page) => page.act(() => page.current.jobs.clearFinished()),
  "removing one": (page) => page.act(() => page.current.jobs.remove("take-0")),
  "deleting the day": (page) =>
    page.act(() => page.current.jobs.removeMany(page.current.jobs.jobs.map((job) => job.promptId))),
  "running out of room": (page) =>
    page.act(() =>
      page.tab.updateJobs((jobs) => [
        ...Array.from({ length: 12 }, (_, i) =>
          storedJob(`big-${i}`, { phase: "done", prompt: "x".repeat(200_000), submittedAt: Date.now() + i }) as never),
        ...jobs,
      ])),
};
const reload = async (page: Page) => {
  await page.unmount();
  return mount(usePage);
};

describe("tidying the library sends nothing again", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  for (const kind of KINDS) {
    for (const [how, tidy] of Object.entries(TIDY)) {
      test(`${kind}, finished: ${how}, then a reload`, async () => {
        const comfy = box();
        const tab = await openTab();
        await seed(tab, kind, 3, 3);
        let page: Page = await mount(usePage, tab);
        await page.advance(2000);
        assert.equal(comfy.posts(), 0);
        await tidy(page);
        await page.advance(2000);
        page = await reload(page);
        await page.advance(10_000);
        assert.equal(comfy.posts(), 0);
        if (how === "Clear finished") {
          assert.equal(page.current.jobs.jobs.length, 0, "out of the library");
        }
        await page.unmount();
      });
    }
  }

  for (const how of Object.keys(TIDY)) {
    test(`remix, half done: ${how} costs nothing, and it still joins once`, async () => {
      const comfy = box();
      const tab = await openTab();
      await seed(tab, "remix", 3, 1);
      let page: Page = await mount(usePage, tab);
      await page.advance(2000);
      assert.equal(comfy.posts(), 2, "the two parts never sent");
      await TIDY[how](page);
      page = await reload(page);
      await page.advance(3000);
      assert.equal(comfy.posts(), 2);
      comfy.finishAll();
      await page.advance(5000);
      assert.equal(comfy.posts(), 3);
      assert.equal(comfy.joins(), 1);
      await page.unmount();
    });
  }

  for (const kind of ["continuous", "swap"] as const) {
    test(`${kind}, half done: carries on from where it was, one part at a time`, async () => {
      const comfy = box();
      const tab = await openTab();
      await seed(tab, kind, 3, 1);
      let page: Page = await mount(usePage, tab);
      await page.advance(2000);
      assert.equal(comfy.posts(), 1);
      await TIDY["deleting the day"](page);
      page = await reload(page);
      await page.advance(2000);
      assert.equal(comfy.posts(), 1);
      comfy.finishAll();
      await page.advance(3000);
      assert.equal(comfy.posts(), 2);
      comfy.finishAll();
      await page.advance(5000);
      assert.equal(comfy.posts(), 3);
      assert.equal(comfy.joins(), 1);
      await page.unmount();
    });
  }

  test("a run taken out of the library is dropped once its project is put away", async () => {
    box();
    const tab = await openTab();
    await seed(tab, "remix", 2, 2);
    const page: Page = await mount(usePage, tab);
    await TIDY["Clear finished"](page);
    assert.equal(page.current.jobs.tracked.length, 3);
    await page.act(() => page.current.chain.clear());
    assert.equal(page.current.jobs.tracked.length, 0);
    await page.unmount();
  });

  test("even with every job record gone, the project knows what it sent", async () => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, "remix", 2, 2);
    const page: Page = await mount(usePage, tab);
    await page.advance(1000);
    await page.act(() => page.tab.updateJobs(() => []));
    await page.advance(3000);
    assert.equal(comfy.posts(), 0);
    assert.deepEqual(page.current.chain.states, ["done", "done"]);
    assert.equal(page.current.chain.windowJobs[1]?.outputs[0].filename, "take-1.mp4");
    await page.unmount();
  });
});

describe("what someone asks for still happens", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  test("Redo sends that part once and joins again", async () => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, "remix", 3, 3);
    const page: Page = await mount(usePage, tab);
    await page.act(() => page.current.chain.redo(1));
    await page.advance(2000);
    assert.equal(comfy.posts(), 1);
    comfy.finishAll();
    await page.advance(5000);
    assert.equal(comfy.posts(), 2);
    assert.equal(comfy.joins(), 1);
    await page.unmount();
  });

  test("Redo of a continuous part sends it and those after it", async () => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, "continuous", 3, 3);
    const page: Page = await mount(usePage, tab);
    await page.act(() => page.current.chain.redo(1));
    for (let i = 0; i < 3; i += 1) {
      await page.advance(3000);
      comfy.finishAll();
    }
    await page.advance(3000);
    assert.deepEqual(comfy.sent.map((run) => run.workflow), ["remix", "remix", "join"]);
    await page.unmount();
  });

  test("Resume sends a failed part again, once", async () => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, "swap", 2, 1);
    const page: Page = await mount(usePage, tab);
    await page.advance(1000);
    comfy.states.set(comfy.sent[0].id, { state: "error", error: "Out of memory" });
    await page.advance(5000);
    assert.equal(page.current.swap.states[1], "failed");
    assert.equal(comfy.posts(), 1, "nothing on its own");
    await page.act(() => page.current.swap.resume());
    await page.advance(2000);
    assert.equal(comfy.posts(), 2);
    await page.unmount();
  });

  test("Resume asks about a lost part first, and leaves one still rendering", async () => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, "remix", 1, 0, { paused: true });
    tab.updateJobs(() => [
      storedJob("lost", {
        phase: "error", lostContact: true, error: "Gave up after 3 failed status checks.",
        musicVideo: { projectId: "p", part: "scene", scene: 0, kind: "remix" },
      }) as never,
    ]);
    const page: Page = await mount(usePage, tab);
    comfy.states.set("lost", { state: "running" });
    await page.act(() => page.current.chain.resume());
    await page.advance(3000);
    assert.equal(comfy.posts(), 0);
    assert.equal(page.current.chain.states[0], "running");
    await page.unmount();
  });

  test("a forgotten part waits for Resume", async () => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, "remix", 2, 1);
    const page: Page = await mount(usePage, tab);
    await page.advance(1000);
    comfy.states.clear();
    await page.advance(90_000);
    assert.equal(page.current.chain.windowJobs[1]?.phase, "unknown");
    assert.equal(comfy.posts(), 1);
    await page.act(() => page.current.chain.resume());
    await page.advance(1000);
    assert.equal(comfy.posts(), 2);
    await page.unmount();
  });

  test("a join that failed is offered, not sent again, across a reload", async () => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, "remix", 2, 2, {}, false);
    let page: Page = await mount(usePage, tab);
    await page.advance(1000);
    assert.equal(comfy.joins(), 1);
    comfy.states.set(comfy.sent[0].id, { state: "error", error: "x" });
    await page.advance(3000);
    page = await reload(page);
    await page.advance(5000);
    assert.equal(comfy.joins(), 1);
    await page.act(() => page.current.chain.join());
    assert.equal(comfy.joins(), 2);
    await page.unmount();
  });
  void slotOf;
});
