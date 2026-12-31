import { mount, openTab, restoreClock, storedJob, theDisk, useFakeClock, type Mounted, type Tab } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { useJobs } from "@/hooks/use-jobs";
import type { ProjectLedger } from "@/lib/project-ledger";
import { box, deferred, REMIX, seed, usePage } from "./support/projects";

type Page = Mounted<ReturnType<typeof usePage>>;
const SLOT = "sorant-clip-chain" as const;
const ids = (page: Page) => page.current.jobs.jobs.map((job) => job.promptId).sort();
/** Both pages' timers run on the one clock. */
const advance = async (pages: Page[], ms: number) => {
  for (let left = ms; left > 0; left -= 500) {
    await pages[0].advance(Math.min(500, left));
    for (const page of pages.slice(1)) await page.act(() => undefined);
  }
};
const two = async (kind: "remix" | "swap" | "continuous", count: number, finished: number, extra: object = {}, joined?: boolean) => {
  const first = await openTab();
  await seed(first, kind, count, finished, extra, joined);
  const second = await openTab();
  return [await mount(usePage, first), await mount(usePage, second)] as [Page, Page];
};
const stored = async (): Promise<Tab> => openTab();

describe("two tabs", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  test("opened on the same history, each keeps what the other adds", async () => {
    box();
    const [a, b] = await two("remix", 1, 1);
    // Both before either has heard from the other.
    await a.act(() =>
      Promise.all([a.current.jobs.submit(REMIX, { prompt: "a" }), b.current.jobs.submit(REMIX, { prompt: "b" })]));
    await advance([a, b], 500);
    assert.equal(ids(a).length, 4);
    assert.deepEqual(ids(a), ids(b));
    await a.unmount();
    await b.unmount();
    assert.equal((await stored()).getJobs().length, 4);
  });

  test("a star in one and progress in the other both stick, and what was forgotten stays so", async () => {
    const comfy = box();
    const [first, second] = [await openTab(), await openTab()];
    const a = await mount(useJobs, first);
    const b = await mount(useJobs, second);
    await a.act(() => a.current.submit(REMIX, { prompt: "a" }, { derivedFrom: "parent" }));
    await b.act(() => undefined);
    const [{ promptId }] = b.current.jobs;
    comfy.finish(promptId);
    // Neither has heard the other when it acts.
    await b.act(() => {
      b.current.toggleFavorite(promptId);
      first.updateJobs((jobs) => jobs.map((job) => ({ ...job, progress: 0.5 }) as never));
    });
    await a.advance(3000);
    await b.act(() => undefined);
    for (const page of [a, b]) {
      assert.equal(page.current.jobs[0].phase, "done");
      assert.equal(page.current.jobs[0].favorite, true);
      assert.equal(page.current.jobs[0].derivedFrom, "parent");
    }
    await a.act(() => a.current.remove(promptId));
    await b.advance(3000);
    assert.equal(b.current.jobs.length, 0);
    assert.equal((await stored()).getJobs().length, 0);
    await a.unmount();
    await b.unmount();
  });

  test("a tab that is behind cannot undo an ending", async () => {
    const [a, b] = [await openTab(), await openTab()];
    a.updateJobs(() => [storedJob("x", { phase: "running" }) as never]);
    await a.saved();
    await b.refresh();
    a.updateJobs((jobs) => jobs.map((job) => ({ ...job, phase: "done" as const, outputs: [{ url: "u", filename: "f", subfolder: "", type: "output" }] })));
    b.updateJobs((jobs) => jobs.map((job) => ({ ...job, phase: "unknown" as const, queuePosition: 2 })));
    await a.saved();
    await b.saved();
    const [job] = (await stored()).getJobs();
    assert.equal(job.phase, "done");
    assert.equal(job.outputs.length, 1);
  });

  test("of many claims made at once, one stands", async () => {
    const tabs = await Promise.all(Array.from({ length: 5 }, () => openTab()));
    await seed(tabs[0], "remix", 1, 0);
    const results = await Promise.all(tabs.map(async (tab, i) => {
      const result = await tab.commitProject(SLOT, (project) =>
        project && !project.sending?.["scene:0"]
          ? { ...project, sending: { "scene:0": { promptId: `tab-${i}`, attempt: 0, stage: "preparing", at: 1 } } }
          : project);
      return result?.after?.sending?.["scene:0"].promptId === `tab-${i}`;
    }));
    assert.equal(results.filter(Boolean).length, 1);
  });

  for (const kind of ["remix", "swap", "continuous"] as const) {
    test(`${kind}: open in both, every part and the join go once`, async () => {
      const comfy = box();
      const pages = await two(kind, 3, 1);
      for (let i = 0; i < 4; i += 1) {
        await advance(pages, 3000);
        comfy.finishAll();
      }
      await advance(pages, 3000);
      assert.equal(comfy.posts(), 3);
      assert.equal(comfy.joins(), 1);
      assert.deepEqual(pages.map((page) => page.current[kind === "swap" ? "swap" : "chain"].joinJob?.phase), ["done", "done"]);
      for (const page of pages) await page.unmount();
    });
  }

  test("Resume pressed in both sends the failed part once", async () => {
    const comfy = box();
    const pages = await two("remix", 1, 0, { paused: true });
    await pages[0].act(() => pages[0].tab.updateJobs((jobs) => [
      storedJob("bad", { phase: "error", error: "x", musicVideo: { projectId: "p", part: "scene", scene: 0, kind: "remix" } }) as never, ...jobs]));
    await advance(pages, 500);
    assert.equal(pages[1].current.chain.states[0], "failed");
    await pages[0].act(() => Promise.all(pages.map((page) => page.current.chain.resume())));
    await advance(pages, 3000);
    assert.equal(comfy.posts(), 1);
    for (const page of pages) await page.unmount();
  });

  test("a Stop in one stops the other's sending", async () => {
    const comfy = box();
    const remix = deferred<void>();
    comfy.hold.remix = remix.promise;
    const pages = await two("continuous", 2, 1);
    await advance(pages, 500);
    assert.equal(comfy.posts(), 0);
    await pages[1].act(() => pages[1].current.chain.stop());
    await pages[0].act(() => remix.resolve());
    await advance(pages, 3000);
    assert.equal(comfy.posts(), 0);
    for (const page of pages) await page.unmount();
  });

  test("closed while handing on: another takes over once the claim runs out", async () => {
    const comfy = box();
    comfy.hold.remix = new Promise(() => undefined);
    const first = await openTab();
    await seed(first, "continuous", 2, 1);
    const a = await mount(usePage, first);
    await a.advance(200);
    await a.unmount();
    comfy.hold.remix = undefined;
    const b = await mount(usePage);
    // The interval that keeps a claim alive died with the tab; here it has to be made to.
    await b.advance(30_000);
    assert.equal(comfy.posts(), 0, "still the other tab's");
    await b.advance(30_000);
    assert.equal(comfy.posts(), 1);
    await b.unmount();
  });

  test("closed after ComfyUI took a run, before the answer: it is found, not sent again", async () => {
    const comfy = box();
    const first = await openTab();
    await seed(first, "remix", 1, 0);
    const held = deferred<void>();
    comfy.hold.generate = held.promise;
    const a = await mount(usePage, first);
    await a.advance(200);
    const claim = (first.getProject(SLOT) as ProjectLedger).sending!["scene:0"];
    assert.equal(claim.stage, "sent");
    await a.unmount();
    comfy.states.set(claim.promptId!, { state: "running" });
    const b = await mount(usePage);
    await b.advance(5000);
    assert.equal(b.current.chain.states[0], "running");
    assert.equal(b.current.chain.windowJobs[0]?.promptId, claim.promptId);
    assert.equal(comfy.posts(), 1);
    await b.unmount();
  });

  test("closed before ComfyUI took it: uncertain, never sent by itself, sent by Resume", async () => {
    const comfy = box();
    const first = await openTab();
    await seed(first, "remix", 1, 0);
    comfy.hold.generate = new Promise(() => undefined);
    const a = await mount(usePage, first);
    await a.advance(200);
    await a.unmount();
    comfy.hold.generate = undefined;
    const b: Page = await mount(usePage);
    await b.advance(60_000);
    assert.equal(b.current.chain.states[0], "sending");
    await b.advance(60_000);
    assert.equal(b.current.chain.states[0], "uncertain");
    await b.advance(60_000);
    assert.equal(comfy.posts(), 1);
    await b.act(() => b.current.chain.resume());
    await b.advance(1000);
    assert.equal(comfy.posts(), 2);
    assert.equal(comfy.sent.length, 1);
    await b.unmount();
  });

  test("with no storage it says so, and still works in the one tab", async () => {
    const comfy = box();
    const tab = await openTab({ open: () => { throw new Error("denied"); } } as unknown as IDBFactory);
    const page = await mount(usePage, tab);
    assert.match(page.current.jobs.storageProblem ?? "", /not letting/);
    await page.act(() => page.current.jobs.submit(REMIX, { prompt: "a" }));
    assert.equal(page.current.jobs.jobs.length, 1);
    assert.equal(comfy.posts(), 1);
    await page.unmount();
  });

  test("a save that fails says so, sends nothing for a project, and recovers", async () => {
    const comfy = box();
    const tab = await openTab();
    await seed(tab, "remix", 1, 0, { paused: true });
    const page: Page = await mount(usePage, tab);
    const db = (tab as unknown as { db: IDBDatabase }).db;
    const real = db.transaction.bind(db);
    db.transaction = (() => { throw new DOMException("full", "QuotaExceededError"); }) as never;
    await page.act(() => page.current.chain.resume());
    await page.advance(3000);
    assert.equal(comfy.posts(), 0);
    assert.match(page.current.jobs.storageProblem ?? "", /could not save/);
    db.transaction = real as never;
    await page.advance(8000);
    assert.equal(page.current.jobs.storageProblem, null);
    await page.act(() => page.current.chain.resume());
    await page.advance(1000);
    assert.equal(comfy.posts(), 1);
    await page.unmount();
  });
  void theDisk;
});

test("ids are UUIDs where the browser has no randomUUID, as over plain HTTP", async () => {
  const { newId } = await import("@/lib/new-id");
  const real = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
  try {
    assert.match(newId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  } finally {
    if (real) Object.defineProperty(crypto, "randomUUID", real);
    else delete (crypto as unknown as Record<string, unknown>).randomUUID;
  }
});
