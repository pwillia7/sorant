import {
  answerAll, deferred, done, failure, idsOf, installApi, mount, restoreClock, store, storedJob, useFakeClock,
} from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { useJobs } from "@/hooks/use-jobs";

/** Ids whose sorted order is nothing like the order they were made in. */
const shuffled = (count: number) =>
  Array.from({ length: count }, (_, i) => `${((i * 7919) % 1009).toString().padStart(4, "0")}-${i}`);

describe("polling the jobs in flight", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  /** The route's own rule, so a client that asks for too many is found out. */
  const limited = (url: URL, answer: () => unknown) =>
    idsOf(url).length > 25 ? failure(400, "too many") : answer();

  for (const count of [0, 1, 25, 26, 38]) {
    test(`${count} jobs are all asked about, and all finish`, async () => {
      const ids = shuffled(count);
      store(ids.map((id) => storedJob(id)));
      const api = installApi({ "/api/status": (url) => limited(url, () => answerAll(url, () => done())) });
      const hook = await mount(useJobs);
      await hook.advance(400);
      assert.equal(api.calls.length, Math.ceil(count / 25));
      assert.deepEqual(api.calls.flatMap((call) => idsOf(call.url)).sort(), [...ids].sort());
      assert.equal(hook.current.jobs.filter((job) => job.phase === "done").length, count);
      await hook.unmount();
    });
  }

  test("a failed chunk costs only its own jobs a tick, and is asked again", async () => {
    const ids = shuffled(38);
    store(ids.map((id) => storedJob(id)));
    const last = [...ids].sort().at(-1)!;
    let broken = true;
    installApi({
      "/api/status": (url) =>
        limited(url, () =>
          broken && idsOf(url).includes(last)
            ? failure(502, "ComfyUI returned 502")
            : answerAll(url, () => ({ state: "running" })),
        ),
    });
    const hook = await mount(useJobs);
    await hook.advance(400);
    assert.equal(hook.current.jobs.filter((job) => job.phase === "running").length, 25);
    // Well past the point where a dead connection is given up on.
    await hook.advance(90_000);
    assert.equal(hook.current.jobs.filter((job) => job.phase === "error").length, 0);
    broken = false;
    await hook.advance(1600);
    assert.equal(hook.current.jobs.filter((job) => job.phase === "running").length, 38);
    await hook.unmount();
  });

  test("ids the server leaves unanswered do not change, and are asked again", async () => {
    store([storedJob("a"), storedJob("b")]);
    let answered = false;
    installApi({
      "/api/status": (url) => answerAll(url, (id) => (id === "a" || answered ? { state: "running" } : undefined)),
    });
    const hook = await mount(useJobs);
    const phaseOf = (id: string) => hook.current.jobs.find((job) => job.promptId === id)?.phase;
    await hook.advance(60_000);
    assert.equal(phaseOf("a"), "running");
    assert.equal(phaseOf("b"), "queued");
    answered = true;
    await hook.advance(1600);
    assert.equal(phaseOf("b"), "running");
    await hook.unmount();
  });

  test("a connection that answers nothing is still given up on", async () => {
    store(shuffled(38).map((id) => storedJob(id)));
    installApi({ "/api/status": () => failure(502, "Could not reach ComfyUI.") });
    const hook = await mount(useJobs);
    await hook.advance(90_000);
    assert.equal(hook.current.jobs.filter((job) => job.lostContact).length, 38);
    await hook.unmount();
  });

  test("a job cancelled mid-poll is not dropped, and the others keep their answers", async () => {
    const ids = shuffled(38);
    store(ids.map((id) => storedJob(id)));
    const held = deferred<void>();
    let stopped = false;
    let first = true;
    installApi({
      "/api/status": async (url) => {
        if (first) await held.promise;
        return limited(url, () =>
          answerAll(url, (id) => (id === ids[3] && stopped ? { state: "unknown" } : { state: "running" })),
        );
      },
      "/api/cancel": () => { stopped = true; return { cancelled: true }; },
    });
    const hook = await mount(useJobs);
    await hook.advance(400);
    await hook.act(() => hook.current.cancel(ids[3]));
    first = false;
    await hook.act(() => held.resolve());
    await hook.advance(2000);
    const phases = Object.fromEntries(hook.current.jobs.map((job) => [job.promptId, job.phase]));
    assert.equal(phases[ids[3]], "cancelled");
    assert.equal(Object.values(phases).filter((phase) => phase === "running").length, 37);
    await hook.advance(5000);
    assert.equal(hook.current.jobs.find((job) => job.promptId === ids[3])?.phase, "cancelled");
    await hook.unmount();
  });

  test("an answer in flight when the set of jobs changes is kept", async () => {
    store([storedJob("a"), storedJob("b")]);
    const held = deferred<void>();
    let calls = 0;
    installApi({
      "/api/status": async (url) => {
        calls += 1;
        if (calls === 1) await held.promise;
        else return failure(502, "slow box");
        return answerAll(url, () => ({ state: "running" }));
      },
    });
    const hook = await mount(useJobs);
    await hook.advance(400);
    await hook.act(() => hook.current.remove("b"));
    await hook.act(() => held.resolve());
    assert.equal(hook.current.jobs.find((job) => job.promptId === "a")?.phase, "running");
    await hook.unmount();
  });
});
