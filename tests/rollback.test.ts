/** Going back to the version before IndexedDB, and forward again, without losing anything. */
import { mount, NOW, openTab, restoreClock, storedJob, useFakeClock, type Tab } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { PROJECT_SLOTS } from "@/lib/app-store";
import type { Job } from "@/lib/jobs";
import { sameData } from "@/lib/project-ledger";
import { box, seed, slotOf, usePage } from "./support/projects";

const KEYS = ["sorant-jobs", ...PROJECT_SLOTS];
const LIMIT = 5_200_000;
const real = { set: localStorage.setItem, get: localStorage.getItem };
/** localStorage with the size a browser gives an origin, counting names and text. */
function quota(limit = LIMIT) {
  localStorage.setItem = (key, value) => {
    const others = KEYS.filter((one) => one !== key).reduce((sum, one) => sum + (real.get(one)?.length ?? 0), 0);
    if (others + String(value).length > limit) throw new DOMException("full", "QuotaExceededError");
    real.set(key, value);
  };
}
const held = () => Object.fromEntries(KEYS.map((key) => [key, real.get(key)]));
const everything = (tab: Tab) => ({
  jobs: Object.fromEntries(tab.getJobs().map((job) => [job.promptId, job])),
  projects: Object.fromEntries(PROJECT_SLOTS.map((slot) => [slot, tab.getProject(slot)])),
});
/** Two projects with a job taken out of the library, a star, a lineage, and `more` ordinary runs. */
async function lived(more: number, size = 1000) {
  box();
  const tab = await openTab();
  await seed(tab, "remix", 3, 2);
  tab.updateProject(slotOf("swap"), () => ({ id: "q", ledger: 1, title: "swap", values: {}, seconds: 5, paused: true, segments: [{ start: 0, frames: 121 }] }) as never);
  tab.updateJobs((jobs) => [
    ...jobs.map((job) => (job.promptId === "take-1" ? { ...job, removed: true } : job)),
    ...Array.from({ length: more }, (_, i) =>
      storedJob(`run-${i}`, { phase: "done", prompt: "p".repeat(size), submittedAt: NOW - 1_000_000 - i, favorite: i === 3 || undefined, derivedFrom: i === 4 ? "run-3" : undefined }) as never),
  ]);
  assert.equal(await tab.saved(), true);
  return tab;
}

describe("rolling back", () => {
  beforeEach(useFakeClock);
  afterEach(() => {
    localStorage.setItem = real.set;
    localStorage.getItem = real.get;
    restoreClock();
  });

  test("a full library goes over whole, and comes back exactly as it was", async () => {
    quota();
    const tab = await lived(900, 1500);
    const was = everything(tab);
    const count = Object.keys(was.jobs).length;
    const said = await tab.rollBack();
    const wrote = JSON.parse(localStorage.getItem("sorant-jobs")!) as Job[];
    assert.equal(count, 902);
    assert.equal(wrote.length, count);
    assert.match(said, /902 jobs and 2 projects/);
    assert.equal(wrote.find((job) => job.promptId === "run-3")?.favorite, true);
    const again = await openTab();
    assert.ok(sameData(everything(again), was), "stars, lineage, what was out of the library, and each project's own record");
    assert.deepEqual(Object.values(held()), KEYS.map(() => null));
  });

  test("one the browser will not take is refused, with nothing changed anywhere", async () => {
    const tab = await lived(900, 1500);
    const was = everything(tab);
    quota(1_000_000);
    await assert.rejects(tab.rollBack(), /backUp\(\)/);
    assert.deepEqual(held(), Object.fromEntries(KEYS.map((key) => [key, null])));
    assert.equal(tab.getProblem(), null, "and the page goes on working");
    localStorage.setItem = real.set;
    assert.ok(sameData(everything(await openTab()), was));
  });

  test("a history the earlier version would cut down as it opens is refused", async () => {
    const tab = await lived(3);
    // Out of the library, kept for the project: over that version's limit all the same.
    tab.updateJobs((jobs) => jobs.map((job) => (job.promptId === "take-0" ? { ...job, prompt: "x".repeat(2_100_000) } : job)));
    await tab.saved();
    await assert.rejects(tab.rollBack(), /earlier version keeps/);
    assert.equal(localStorage.getItem("sorant-jobs"), null);
  });

  for (const how of ["is refused", "is cut short", "is silently dropped"]) {
    test(`a write that ${how}, whichever it is, puts everything back`, async () => {
      const tab = await lived(5);
      const was = everything(tab);
      // What a tab of the old version left, which must survive too.
      real.set("sorant-jobs", '[{"promptId":"left-behind"}]');
      const before = held();
      for (let stage = 1; stage <= 3; stage += 1) {
        let writes = 0;
        localStorage.setItem = (key, value) => {
          writes += 1;
          if (writes !== stage) return real.set(key, value);
          if (how === "is refused") throw new DOMException("full", "QuotaExceededError");
          if (how === "is cut short") real.set(key, String(value).slice(0, 40));
        };
        await assert.rejects(tab.rollBack(), /Nothing was changed/, `write ${stage}`);
        assert.deepEqual(held(), before, `write ${stage}`);
        assert.ok(sameData(everything(tab), was));
      }
      localStorage.setItem = real.set;
      await tab.rollBack();
    });
  }

  test("when it cannot be marked as done, it is undone", async () => {
    const tab = await lived(5);
    const db = (tab as unknown as { db: IDBDatabase }).db;
    const transaction = db.transaction.bind(db);
    db.transaction = ((names: string | string[], mode?: IDBTransactionMode) => {
      if (mode === "readwrite" && localStorage.getItem("sorant-jobs")) throw new DOMException("full", "QuotaExceededError");
      return transaction(names, mode);
    }) as never;
    await assert.rejects(tab.rollBack(), /Nothing was changed/);
    assert.deepEqual(Object.values(held()), KEYS.map(() => null));
  });

  test("work still on its way is waited for, not dropped", async () => {
    const tab = await lived(1);
    tab.updateJobs((jobs) => [storedJob("sent", { sending: { until: NOW + 1000 } }) as never, ...jobs]);
    await tab.saved();
    await assert.rejects(tab.rollBack(), /still being sent/);
    tab.updateJobs((jobs) => jobs.filter((job) => job.promptId !== "sent"));
    tab.updateProject(slotOf("remix"), (project) => ({ ...project!, sending: { "scene:2": { promptId: "z", attempt: 0, stage: "sent", at: NOW } } }));
    await tab.saved();
    await assert.rejects(tab.rollBack(), /still being sent/);
    assert.equal(localStorage.getItem("sorant-jobs"), null);
    tab.updateProject(slotOf("remix"), (project) => ({ ...project!, sending: undefined }));
    // One rendering is followed by that version under the same id.
    tab.updateJobs((jobs) => [storedJob("going", { phase: "running" }) as never, ...jobs]);
    assert.match(await tab.rollBack(), /1 still rendering/);
    assert.equal((JSON.parse(localStorage.getItem("sorant-jobs")!) as Job[]).find((job) => job.promptId === "going")?.phase, "running");
  });

  test("forward again takes what the earlier version did, and only that", async () => {
    const tab = await lived(6);
    const was = everything(tab);
    await tab.rollBack();
    const jobs = JSON.parse(localStorage.getItem("sorant-jobs")!) as Job[];
    localStorage.setItem("sorant-jobs", JSON.stringify([
      storedJob("made-there", { phase: "done" }),
      ...jobs.filter((job) => job.promptId !== "run-0").map((job) => (job.promptId === "run-1" ? { ...job, favorite: true } : job)),
    ]));
    localStorage.removeItem(slotOf("swap"));
    const again = await openTab();
    const now = everything(again);
    const { "run-0": _gone, ...rest } = was.jobs;
    assert.ok(sameData(now.jobs, { ...rest, "run-1": { ...was.jobs["run-1"], favorite: true }, "made-there": now.jobs["made-there"] }));
    assert.equal(now.jobs["made-there"].phase, "done");
    assert.equal(now.projects[slotOf("swap")], null, "put away there");
    assert.ok(sameData(now.projects[slotOf("remix")], was.projects[slotOf("remix")]), "untouched there, so its record stands");
  });

  for (const [name, spoil] of [
    ["unreadable", () => localStorage.setItem("sorant-jobs", "[{\"promptId\":")],
    ["gone", () => localStorage.removeItem("sorant-jobs")],
  ] as const) {
    test(`forward again with the earlier version's history ${name}: this version's stands`, async () => {
      const tab = await lived(6);
      const was = everything(tab);
      await tab.rollBack();
      spoil();
      assert.ok(sameData(everything(await openTab()).jobs, was.jobs));
    });
  }

  test("forward again, cut off before the old keys are gone, ends the same", async () => {
    const tab = await lived(6);
    const was = everything(tab);
    await tab.rollBack();
    const remove = localStorage.removeItem;
    localStorage.removeItem = () => { throw new Error("closed"); };
    await openTab();
    localStorage.removeItem = remove;
    const again = await openTab();
    assert.equal(again.getProblem(), null);
    assert.ok(sameData(everything(again), was));
  });

  test("a backup has everything, and restores what is missing, held", async () => {
    const tab = await lived(6);
    const was = everything(tab);
    const { text, jobs, projects } = await tab.backUp();
    assert.deepEqual([jobs, projects], [8, 2]);
    // Lost since: all but one job, which was starred meanwhile, and one project.
    tab.updateProject(slotOf("remix"), () => null);
    tab.updateJobs((all) => all.filter((job) => job.promptId === "run-0").map((job) => ({ ...job, favorite: true })));
    await tab.saved();
    assert.match(await tab.restore(text), /7 jobs and 1 project/);
    const now = everything(tab);
    assert.equal(Object.keys(now.jobs).length, 8);
    assert.equal(now.jobs["run-0"].favorite, true, "what is here is not overwritten");
    assert.ok(sameData(now.jobs["take-1"], was.jobs["take-1"]));
    assert.equal((now.projects[slotOf("remix")] as { paused?: boolean }).paused, true);
    assert.ok(sameData(now.projects[slotOf("remix")]?.runs, was.projects[slotOf("remix")]?.runs));
    await assert.rejects(tab.restore("{}"), /not a Soran/);
    const comfy = box();
    const page = await mount(usePage, tab);
    await page.advance(10_000);
    assert.equal(comfy.posts(), 0, "nothing renders on the strength of a backup");
    await page.unmount();
  });

  /** The project's own part that never reached ComfyUI, which is on record until the project lets go of it. */
  const absent = (id = "never") =>
    storedJob(id, { sending: { until: NOW - 1, absent: true }, musicVideo: { projectId: "p", part: "scene", scene: 2, kind: "remix" } }) as never;

  test("one that never arrived is left out, and is not taken for history cut short", async () => {
    const tab = await lived(3);
    tab.updateJobs((jobs) => [absent(), ...jobs]);
    await tab.saved();
    const was = everything(tab);
    assert.ok(was.jobs.never);
    assert.match(await tab.rollBack(), /Wrote 5 jobs and 2 projects.* 1 never reached ComfyUI/);
    assert.ok(!localStorage.getItem("sorant-jobs")!.includes("never"));
    assert.ok(sameData(everything(await openTab()), was), "and it is here again coming forward");
  });

  test("a history really over the limit is refused with ones that never arrived in it, counting only runs", async () => {
    const tab = await lived(3);
    tab.updateJobs((jobs) => [absent(), absent("never-2"), ...jobs]);
    tab.updateJobs((jobs) => jobs.map((job) => (job.promptId === "take-0" ? { ...job, prompt: "x".repeat(2_100_000) } : job)));
    await tab.saved();
    await assert.rejects(tab.rollBack(), /would drop \d of 5 runs/);
    assert.equal(localStorage.getItem("sorant-jobs"), null);
  });

  test("one still being sent is waited for, whatever else never arrived", async () => {
    const tab = await lived(3);
    tab.updateJobs((jobs) => [absent(), storedJob("sent", { sending: { until: NOW + 1000 } }) as never, ...jobs]);
    await tab.saved();
    await assert.rejects(tab.rollBack(), /still being sent/);
  });

  /** A tab whose disk takes no more writes to one store until told. */
  function full(tab: Tab, store: "jobs" | "projects") {
    const db = (tab as unknown as { db: IDBDatabase }).db;
    const transaction = db.transaction.bind(db);
    db.transaction = ((names: string | string[], mode?: IDBTransactionMode) => {
      if (mode === "readwrite" && names === store) throw new DOMException("full", "QuotaExceededError");
      return transaction(names, mode);
    }) as never;
    return () => void (db.transaction = transaction);
  }
  const star = (tab: Tab) => tab.updateJobs((jobs) => jobs.map((job) => (job.promptId === "run-0" ? { ...job, favorite: true } : job)));
  const retitle = (tab: Tab) => tab.updateProject(slotOf("remix"), (project) => ({ ...project!, title: "changed" }) as never);
  const read = (text: string) => JSON.parse(text) as { jobs: Job[]; projects: Record<string, { title?: string }> };

  for (const [store, change, has] of [
    ["jobs", star, (text: string) => read(text).jobs.find((job) => job.promptId === "run-0")?.favorite === true],
    ["projects", retitle, (text: string) => read(text).projects[slotOf("remix")].title === "changed"],
  ] as const) {
    test(`no backup is made without a change to the ${store} that could not be saved`, async () => {
      const tab = await lived(3);
      const free = full(tab, store);
      change(tab);
      await assert.rejects(tab.backUp(), /Not backed up.*again/);
      await assert.rejects(tab.backUp(), /Not backed up/, "nor the second time");
      free();
      // Its own retry, a few seconds on.
      mock.timers.tick(6000);
      assert.ok(has((await tab.backUp()).text));
    });

    test(`a change to the ${store} still being saved is waited for, and in the backup`, async () => {
      const tab = await lived(3);
      change(tab);
      assert.ok(has((await tab.backUp()).text));
    });
  }

  test("with nowhere to save, a backup has what the tab has", async () => {
    box();
    const tab = await openTab(null as never);
    assert.match(tab.getProblem() ?? "", /not letting/);
    await seed(tab, "remix", 3, 2);
    retitle(tab);
    const { text, jobs, projects } = await tab.backUp();
    assert.deepEqual([jobs, projects], [2, 1]);
    assert.equal(read(text).projects[slotOf("remix")].title, "changed");
  });
});
