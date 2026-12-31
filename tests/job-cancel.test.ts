import {
  answerAll, deferred, done, failure, installApi, mount, NOW, restoreClock, store, storedJob, useFakeClock,
} from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { useJobs } from "@/hooks/use-jobs";

const JOB = "job-1";
const interrupted = { state: "error", interrupted: true, error: "Stopped." };

describe("cancelling a job", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  /** One rendering job, a status the test moves, and a cancel it answers. */
  async function rendering(cancel: () => unknown, submittedAt = NOW - 120_000) {
    const box = { status: { state: "running" } as object };
    store([storedJob(JOB, { phase: "running", startedAt: NOW - 60_000, submittedAt })]);
    const api = installApi({
      "/api/status": (url) => answerAll(url, () => box.status),
      "/api/cancel": cancel,
    });
    const hook = await mount(useJobs);
    await hook.advance(400);
    return { box, api, hook, job: () => hook.current.jobs[0] };
  }

  test("a job stays tracked, and is still polled, while the cancel is pending", async () => {
    const answer = deferred<unknown>();
    const { hook, job, api } = await rendering(() => answer.promise);
    await hook.act(() => void hook.current.cancel(JOB));
    assert.equal(job().phase, "running");
    assert.equal(job().cancelRequest?.state, "pending");
    const before = api.to("/api/status").length;
    await hook.advance(3500);
    assert.ok(api.to("/api/status").length > before);
    await hook.act(() => answer.resolve({ cancelled: true }));
    await hook.unmount();
  });

  for (const [name, reply] of [
    ["rejected", () => failure(502, "Could not reach ComfyUI.")],
    ["lost on the network", () => { throw new TypeError("fetch failed"); }],
    ["timed out", () => { throw new DOMException("timed out", "TimeoutError"); }],
  ] as const) {
    test(`a ${name} cancel is a retryable error on a job still tracked`, async () => {
      let answer: () => unknown = reply;
      const { hook, job, box } = await rendering(() => answer());
      let result: unknown;
      await hook.act(async () => { result = await hook.current.cancel(JOB); });
      assert.equal(result, "failed");
      assert.equal(job().phase, "running");
      assert.equal(job().cancelRequest?.state, "failed");
      assert.ok(job().cancelRequest?.error);

      answer = () => ({ cancelled: true });
      await hook.act(() => hook.current.cancel(JOB));
      assert.equal(job().cancelRequest?.state, "accepted");
      box.status = interrupted;
      await hook.advance(1600);
      assert.equal(job().phase, "cancelled");
      assert.equal(job().cancelRequest, undefined);
      await hook.unmount();
    });
  }

  test("a false answer is not success: the job is tracked until its state is known", async () => {
    const { hook, job, box } = await rendering(() => ({ cancelled: false }));
    await hook.act(() => hook.current.cancel(JOB));
    assert.equal(job().phase, "running");
    assert.equal(job().cancelRequest?.state, "failed");
    box.status = done();
    await hook.advance(1600);
    assert.equal(job().phase, "done");
    assert.equal(job().outputs.length, 1);
    await hook.unmount();
  });

  test("a result that lands while the cancel is in flight wins, whatever the cancel says", async () => {
    for (const reply of [{ cancelled: true }, failure(502, "gone")]) {
      const answer = deferred<unknown>();
      const { hook, job, box } = await rendering(() => answer.promise);
      await hook.act(() => void hook.current.cancel(JOB));
      box.status = done();
      await hook.advance(1600);
      assert.equal(job().phase, "done");
      await hook.act(() => answer.resolve(reply));
      assert.equal(job().phase, "done");
      assert.equal(job().cancelRequest, undefined);
      await hook.unmount();
    }
  });

  test("a queued job taken out of the queue leaves no history, and is cancelled", async () => {
    // Seconds old, so the settling grace would otherwise hold it.
    const { hook, job, box } = await rendering(() => ({ cancelled: true }), NOW - 5000);
    await hook.act(() => hook.current.cancel(JOB));
    box.status = { state: "unknown" };
    await hook.advance(1600);
    assert.equal(job().phase, "cancelled");
    await hook.unmount();
  });

  test("a cancel that timed out but landed ends as cancelled, not lost", async () => {
    const { hook, job, box } = await rendering(() => failure(504, "timeout"));
    await hook.act(() => hook.current.cancel(JOB));
    box.status = { state: "unknown" };
    await hook.advance(1600);
    assert.equal(job().phase, "cancelled");
    await hook.unmount();
  });

  test("an accepted cancel that stops nothing becomes retryable", async () => {
    const { hook, job } = await rendering(() => ({ cancelled: true }));
    await hook.act(() => hook.current.cancel(JOB));
    await hook.advance(95_000);
    assert.equal(job().phase, "running");
    assert.equal(job().cancelRequest?.state, "failed");
    await hook.unmount();
  });

  test("pressing Cancel twice sends one request", async () => {
    const answer = deferred<unknown>();
    const { hook, api } = await rendering(() => answer.promise);
    await hook.act(() => { void hook.current.cancel(JOB); void hook.current.cancel(JOB); });
    assert.equal(api.to("/api/cancel").length, 1);
    await hook.act(() => answer.resolve({ cancelled: true }));
    await hook.unmount();
  });

  test("a cancel cut off by a reload is offered again", async () => {
    store([storedJob(JOB, { phase: "running", cancelRequest: { state: "pending", at: NOW } })]);
    installApi({ "/api/status": (url) => answerAll(url, () => ({ state: "running" })) });
    const hook = await mount(useJobs);
    assert.equal(hook.current.jobs[0].cancelRequest?.state, "failed");
    await hook.unmount();
  });
});
