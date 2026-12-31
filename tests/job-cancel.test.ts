import {
  answerAll, deferred, done, failure, idsOf, installApi, mount, NOW, restoreClock, store, storedJob, useFakeClock,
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

/** `endRun` is leave to send something else, so it has to answer, and never yes on a guess. */
describe("waiting for a cancelled run to end", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  /** A run whose cancel ComfyUI takes, with a status route the test controls. */
  async function waiting(status: (url: URL) => unknown, others = 0) {
    const box = { status };
    store([JOB, ...Array.from({ length: others }, (_, i) => `a-${String(i).padStart(2, "0")}`)].map((id) =>
      storedJob(id, { phase: "running", startedAt: NOW - 60_000 })));
    const api = installApi({ "/api/status": (url) => box.status(url), "/api/cancel": () => ({ cancelled: true }) });
    const hook = await mount(useJobs);
    await hook.advance(400);
    const answers: boolean[] = [];
    const end = () => hook.act(() => void hook.current.endRun(JOB).then((answer) => answers.push(answer)));
    const listeners = () => (hook.tab as unknown as { listeners: Set<unknown> }).listeners.size;
    const idle = listeners();
    return { box, api, hook, answers, end, listeners, idle, job: () => hook.current.jobs.find((one) => one.promptId === JOB)! };
  }
  const all = (state: object) => (url: URL) => answerAll(url, () => state);
  const others = (url: URL) => answerAll(url, (id) => (id === JOB ? undefined : { state: "running" }));

  for (const [name, status, more] of [
    ["the answers leave it out", others, 1],
    ["its part of the poll fails and the rest does not", (url: URL) => (idsOf(url).includes(JOB) ? failure(502, "x") : others(url)), 30],
    ["the status route wants a login", () => failure(401, "x"), 0],
  ] as const) {
    test(`${name}: refused in the end, and offered again`, async () => {
      const { hook, answers, end, listeners, idle, job } = await waiting(status, more);
      await end();
      await hook.advance(90_000);
      assert.deepEqual(answers, [], "no sooner than a cancel is given up on otherwise");
      await hook.advance(6000);
      assert.deepEqual(answers, [false]);
      assert.equal(listeners(), idle);
      assert.equal(job().phase, "running", "it is not taken for stopped");
      assert.equal(job().cancelRequest?.state, "failed");
      assert.match(job().cancelRequest?.error ?? "", /again/);
      await hook.unmount();
    });
  }

  test("a clip that turns up after that is kept", async () => {
    const { box, hook, answers, end, job } = await waiting(others, 1);
    await end();
    await hook.advance(96_000);
    assert.deepEqual(answers, [false]);
    box.status = all(done("late.mp4"));
    await hook.advance(2000);
    assert.equal(job().phase, "done");
    assert.equal(job().outputs[0].filename, "late.mp4");
    await end();
    assert.deepEqual(answers, [false, true]);
    await hook.unmount();
  });

  test("asked for again meanwhile, both wait on the newer cancel, and hear the same", async () => {
    for (const ends of [true, false]) {
      const { box, api, hook, answers, end, listeners, idle } = await waiting(others, 1);
      await end();
      await hook.advance(60_000);
      await end();
      assert.equal(api.to("/api/cancel").length, 2);
      await hook.advance(60_000);
      assert.deepEqual(answers, []);
      if (ends) box.status = all(interrupted);
      await hook.advance(36_000);
      assert.deepEqual(answers, [ends, ends]);
      assert.equal(listeners(), idle);
      await hook.unmount();
      restoreClock();
      useFakeClock();
    }
  });

  test("one that ended leaves nothing behind to change it later", async () => {
    const { box, hook, answers, end, listeners, idle, job } = await waiting(others, 1);
    await end();
    await hook.advance(5000);
    box.status = all(interrupted);
    await hook.advance(2000);
    assert.deepEqual(answers, [true]);
    assert.equal(listeners(), idle);
    const ended = job();
    await hook.advance(100_000);
    assert.equal(job(), ended);
    await hook.unmount();
  });

  test("one still on its way that nobody can say arrived is refused in the end", async () => {
    const sent = (id: string) => id === "sent";
    const { hook, answers, listeners, idle } = await waiting((url) => answerAll(url, (id) => (sent(id) ? undefined : { state: "running" })));
    await hook.act(() => hook.tab.updateJobs((jobs) => [storedJob("sent", { sending: { until: Date.now() + 30_000 } }) as never, ...jobs]));
    await hook.act(() => void hook.current.endRun("sent").then((answer) => answers.push(answer)));
    await hook.advance(119_000);
    assert.deepEqual(answers, []);
    await hook.advance(8000);
    assert.deepEqual(answers, [false]);
    assert.equal(listeners(), idle);
    assert.ok(hook.tab.getJobs().some((job) => sent(job.promptId) && job.sending), "still asked about");
    await hook.unmount();
  });
});
