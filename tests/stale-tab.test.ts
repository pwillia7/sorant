/** What a tab that is behind writes over a record another tab has moved on. */
import { answerAll, deferred, done, installApi, mount, NOW, openTab, restoreClock, storedJob, useFakeClock, type Tab } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { useJobs } from "@/hooks/use-jobs";
import { mergeJob } from "@/lib/app-store";
import type { Job } from "@/lib/jobs";
import { box, REMIX, seed, usePage } from "./support/projects";

const job = (extra: Record<string, unknown> = {}) => storedJob("x", extra) as unknown as Job;
const sending = { until: NOW };
const byId = (tab: Tab, id = "x") => tab.getJobs().find((one) => one.promptId === id);
/** Two tabs that both know a run as on its way, the second not yet told the first has heard it arrived. */
async function behind(ended: Partial<Job>) {
  const [a, b] = [await openTab(), await openTab()];
  a.updateJobs(() => [job({ sending })]);
  await a.saved();
  await b.refresh();
  a.updateJobs((jobs) => jobs.map((one) => ({ ...one, sending: undefined, ...ended })));
  const change = (fields: Partial<Job["sending"]>) =>
    b.updateJobs((jobs) => jobs.map((one) => (one.sending ? { ...one, sending: { ...one.sending, ...fields } as never } : one)));
  return { a, b, change, settle: async () => { await a.saved(); await b.saved(); await a.refresh(); } };
}

describe("a tab that is behind", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  test("no order of merging makes an acknowledged run one on its way again", () => {
    for (const phase of ["queued", "running", "done", "error", "cancelled", "unknown"] as const)
      for (const stale of [sending, { ...sending, absent: true }, { ...sending, unwanted: true }, { until: NOW + 15_000 }])
        assert.equal(mergeJob(job({ phase }), { sending: stale }).sending, undefined, phase);
    assert.deepEqual(mergeJob(job({ sending }), { sending: { ...sending, absent: true } }).sending, { ...sending, absent: true });
  });

  for (const [name, ended] of [
    ["running", { phase: "running" }],
    ["finished", { phase: "done", outputs: done().outputs as never }],
  ] as const) {
    for (const [what, fields] of [
      ["absent", { absent: true }], ["unwanted", { unwanted: true }], ["a new time limit", { until: NOW + 15_000 }],
    ] as const) {
      test(`${what} over a ${name} run: it stays in the library, in both`, async () => {
        const { a, b, change, settle } = await behind(ended as Partial<Job>);
        change(fields);
        await settle();
        for (const tab of [a, b, await openTab()]) {
          assert.equal(byId(tab)?.phase, ended.phase);
          assert.equal(byId(tab)?.sending, undefined);
        }
      });
    }
  }

  test("a star given in one is not lost to the other's tidying", async () => {
    const [a, b] = [await openTab(), await openTab()];
    a.updateJobs(() => [job({ phase: "done" }), storedJob("y", { phase: "done" }) as never]);
    await a.saved();
    const page = await mount(useJobs, b);
    await b.refresh();
    a.updateJobs((jobs) => jobs.map((one) => (one.promptId === "x" ? { ...one, favorite: true } : one)));
    await page.act(() => page.current.clearFinished());
    await a.saved();
    await a.refresh();
    assert.deepEqual(a.getJobs().map((one) => one.promptId), ["x"], "y goes, as asked");
    assert.equal(byId(a)?.favorite, true);
    // With the star in view, taking it out is what was asked.
    await b.refresh();
    await page.act(() => page.current.remove("x"));
    await b.saved();
    await a.refresh();
    assert.deepEqual(a.getJobs(), []);
    await page.unmount();
  });

  test("a history too long for its limit drops nothing another tab has starred or found running", async () => {
    const [a, b] = [await openTab(), await openTab()];
    const long = "x".repeat(400_000);
    a.updateJobs(() => [1, 2, 3, 4].map((n) => storedJob(`old-${n}`, { phase: "unknown", prompt: long, submittedAt: NOW - n * 1000 }) as never));
    await a.saved();
    await b.refresh();
    a.updateJobs((jobs) => jobs.map((one) => one.promptId === "old-4" ? { ...one, favorite: true } : one.promptId === "old-3" ? { ...one, phase: "running" } : one));
    b.updateJobs((jobs) => [storedJob("new", { phase: "done", submittedAt: NOW, prompt: long.repeat(4).slice(0, 1_500_000) }) as never, ...jobs]);
    await a.saved();
    await b.saved();
    const ids = (await openTab()).getJobs().map((one) => one.promptId);
    assert.ok(ids.includes("old-4") && ids.includes("old-3") && ids.includes("new"), ids.join());
    assert.ok(!ids.includes("old-2"), "the rest make way");
  });

  for (const kind of ["remix", "swap", "video"] as const) {
    for (const when of ["on its way", "accepted"] as const) {
      test(`${kind}: Stop in a tab that has not heard a part is ${when}: it is cancelled, and no more go`, async () => {
        const comfy = box();
        const answer = deferred<void>();
        comfy.hold.generate = answer.promise;
        const [a, b] = [await openTab(), await openTab()];
        await seed(a, kind, 2, 0);
        await b.refresh();
        const one = await mount(usePage, a);
        const two = await mount(usePage, b);
        // As two last drew it, however late the press is handled.
        const { video, chain, swap } = two.current;
        const stop = { remix: chain.stop, swap: swap.stop, video: video.stopAll }[kind];
        await one.act(() => (kind === "video" ? void one.current.video.renderAll() : undefined));
        await one.advance(100);
        if (when === "accepted") await one.act(() => answer.resolve());
        await one.advance(100);
        await two.act(() => void stop());
        await one.act(() => answer.resolve());
        for (let i = 0; i < 8; i += 1) {
          await one.advance(1000);
          await two.act(() => undefined);
        }
        const sent = comfy.sent.map((run) => run.id);
        assert.ok(sent.length >= 1 && sent.length <= 2, String(sent.length));
        for (const id of sent) assert.equal((comfy.states.get(id) as { interrupted?: boolean }).interrupted, true);
        const before = comfy.posts();
        await one.advance(30_000);
        assert.equal(comfy.posts(), before);
        await one.unmount();
        await two.unmount();
      });
    }
  }

  test("two pages: one sends, the other is behind and presses Cancel; the run is stopped, and stays in both", async () => {
    const answer = deferred<void>();
    const states: Record<string, object> = {};
    const api = installApi({
      "/api/generate": async (_url, body) => {
        await answer.promise;
        states[String(body.promptId)] = { state: "running" };
        return { promptId: body.promptId, resolved: {}, estimatedSeconds: null };
      },
      "/api/status": (url) => answerAll(url, (id) => states[id] ?? { state: "unknown" }),
      "/api/cancel": (_url, body) => {
        states[String(body.promptId)] = { state: "error", interrupted: true, error: "Interrupted." };
        return { cancelled: true };
      },
    });
    const a = await mount(useJobs);
    const b = await mount(useJobs);
    await a.act(() => void a.current.submit(REMIX, { prompt: "a" }));
    await b.act(() => undefined);
    const id = b.current.tracked[0].promptId;
    assert.ok(b.current.tracked[0].sending);
    // Both at once: neither has heard the other.
    await a.act(() => {
      answer.resolve();
      void b.current.cancel(id);
    });
    await a.advance(5000);
    await b.act(() => undefined);
    assert.ok(api.to("/api/cancel").length >= 1);
    for (const page of [a, b]) assert.equal(page.current.jobs[0]?.phase, "cancelled");
    await a.unmount();
    await b.unmount();
  });
});
