import {
  answerAll, deferred, done, failure, idsOf, installApi, lost, mount, NOW, restoreClock, store, storedJob, useFakeClock,
} from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { useEffect } from "react";
import { useJobs } from "@/hooks/use-jobs";
import { useMusicVideo } from "@/hooks/use-music-video";
import type { WorkflowSummary } from "@/lib/workflows/types";

const range = (count: number) => Array.from({ length: count }, (_, i) => i);

describe("asking again about lost jobs", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  test("two checks at once each cover the ids they were asked for", async () => {
    store([storedJob("a", lost), storedJob("b", lost), storedJob("c", lost)]);
    const held = deferred<void>();
    const api = installApi({
      "/api/status": async (url) => { await held.promise; return answerAll(url, () => done()); },
    });
    const hook = await mount(useJobs);
    let first: Record<string, unknown> | null = null;
    let second: Record<string, unknown> | null = null;
    await hook.act(() => {
      void hook.current.recheckLost(["a", "b"]).then((answer) => { first = answer; });
      void hook.current.recheckLost(["b", "c"]).then((answer) => { second = answer; });
    });
    await hook.act(() => held.resolve());
    assert.deepEqual(Object.keys(first!).sort(), ["a", "b"]);
    assert.deepEqual(Object.keys(second!).sort(), ["b", "c"]);
    // The id both wanted was asked about once.
    assert.deepEqual(api.calls.flatMap((call) => idsOf(call.url)).sort(), ["a", "b", "c"]);
    assert.ok(hook.current.jobs.every((job) => job.phase === "done"));
    await hook.unmount();
  });

  test("a missing answer is missing, an explicit unknown is unknown, and nothing is null", async () => {
    store(range(26).map((i) => storedJob(`job-${String(i).padStart(2, "0")}`, lost)));
    let all = false;
    installApi({
      "/api/status": (url) =>
        all || idsOf(url).includes("job-25")
          ? failure(502, "timeout")
          : answerAll(url, () => ({ state: "unknown" })),
    });
    const hook = await mount(useJobs);
    const ids = hook.current.jobs.map((job) => job.promptId).sort();
    let answer: Record<string, { state: string }> | null = null;
    await hook.act(async () => { answer = await hook.current.recheckLost(ids); });
    assert.equal(answer!["job-00"].state, "unknown");
    assert.ok(!("job-25" in answer!));
    all = true;
    await hook.act(async () => { answer = await hook.current.recheckLost(ids); });
    assert.equal(answer, null);
    await hook.unmount();
  });

  test("ids asked for by name are never skipped by the 100-job limit", async () => {
    store(range(130).map((i) => storedJob(`job-${i}`, { ...lost, submittedAt: NOW - 1000 * i })));
    installApi({ "/api/status": (url) => answerAll(url, () => ({ state: "unknown" })) });
    const hook = await mount(useJobs);
    let named: object | null = null;
    let every: object | null = null;
    await hook.act(async () => { named = await hook.current.recheckLost(range(130).map((i) => `job-${i}`)); });
    await hook.act(async () => { every = await hook.current.recheckLost(); });
    assert.equal(Object.keys(named!).length, 130);
    assert.equal(Object.keys(every!).length, 100);
    await hook.unmount();
  });

  test("a job someone cancelled is not lost once ComfyUI has no record of it", async () => {
    store([storedJob("a", { ...lost, cancelRequest: { state: "failed", at: NOW } })]);
    installApi({ "/api/status": (url) => answerAll(url, () => ({ state: "unknown" })) });
    const hook = await mount(useJobs);
    await hook.act(() => hook.current.recheckLost(["a"]));
    assert.equal(hook.current.jobs[0].phase, "cancelled");
    await hook.unmount();
  });
});

describe("resending lost upscales", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  const upscale = { id: "upscale", name: "Upscale", description: "", params: [], patches: [] } as unknown as WorkflowSummary;

  /** A project of `count` scenes, every upscale lost, mounted with both hooks as Studio has them. */
  async function project(
    count: number,
    handlers: { status: (url: URL) => unknown; outputs?: (url: URL) => unknown },
    extra: Record<string, unknown> = {},
    /** Lost jobs of something else, checked on just before this project's. */
    others: string[] = [],
  ) {
    const scenes = range(count).map((i) => ({
      start: i * 5, end: i * 5 + 5, seconds: 5, shot: "x", promptId: `take-${i}`, upscalePromptId: `up-${i}`,
    }));
    localStorage.setItem("sorant-music-video", JSON.stringify({
      id: "p", createdAt: NOW, song: "song.mp3", songSeconds: count * 5, values: { prompt: "idea" }, scenes,
      upscaleRequested: true, upscaleSize: 1080, upscaleFrameRate: 1,
    }));
    store([...others.map((id) => storedJob(id, lost)), ...range(count).flatMap((i) => [
      storedJob(`take-${i}`, { ...done(`take_0000${i}_.mp4`), phase: "done", submittedAt: NOW - 200_000 }),
      storedJob(`up-${i}`, {
        ...lost, workflowId: "upscale", runKey: `video/upscale_${i}`, submittedAt: NOW - 1000 * (i + 1), ...extra,
      }),
    ])]);
    let sent = 0;
    const api = installApi({
      "/api/status": (url) =>
        idsOf(url).some((id) => id.startsWith("new-"))
          ? answerAll(url, () => ({ state: "running" }))
          : handlers.status(url),
      "/api/outputs": handlers.outputs ?? (() => ({ files: [] })),
      "/api/remix": () => ({ ref: "copied.mp4" }),
      "/api/generate": () => ({ promptId: `new-${(sent += 1)}`, resolved: {}, estimatedSeconds: null }),
      "/api/cancel": () => ({ cancelled: true }),
    });
    const hook = await mount(() => {
      const jobs = useJobs();
      const { recheckLost } = jobs;
      useEffect(() => {
        if (others.length > 0) void recheckLost(others);
      }, [recheckLost]);
      const video = useMusicVideo({
        kind: "music", workflow: undefined, sceneWorkflow: undefined, stitchWorkflow: undefined,
        upscaleWorkflow: upscale, values: {}, modes: {} as never, jobs, online: true,
      });
      return { jobs, video };
    });
    await hook.advance(5000);
    return { hook, api, submissions: () => api.to("/api/generate").length };
  }

  test("one ComfyUI has no record of, with no file, is sent again once", async () => {
    const { hook, submissions } = await project(2, { status: (url) => answerAll(url, () => ({ state: "unknown" })) });
    assert.equal(submissions(), 2);
    await hook.advance(60_000);
    assert.equal(submissions(), 2);
    await hook.unmount();
  });

  test("one still running, or finished, is not sent again", async () => {
    const { hook, submissions } = await project(2, {
      status: (url) => answerAll(url, (id) => (id === "up-0" ? { state: "running" } : done("up.mp4"))),
    });
    assert.equal(submissions(), 0);
    await hook.unmount();
  });

  test("a query nobody answered sends nothing", async () => {
    const { hook, submissions } = await project(2, { status: () => failure(504, "timeout") });
    await hook.advance(60_000);
    assert.equal(submissions(), 0);
    await hook.unmount();
  });

  test("an id missing from the answer sends nothing, until it is answered", async () => {
    let complete = false;
    const { hook, submissions } = await project(2, {
      status: (url) => answerAll(url, (id) => (id === "up-0" || complete ? { state: "unknown" } : undefined)),
    });
    assert.equal(submissions(), 1);
    complete = true;
    await hook.advance(300_000);
    assert.ok(submissions() <= 2);
    await hook.unmount();
  });

  test("a failed file lookup sends nothing, and is retried without hammering", async () => {
    let broken = true;
    const { hook, submissions, api } = await project(1, {
      status: (url) => answerAll(url, () => ({ state: "unknown" })),
      outputs: () => (broken ? failure(502, "timeout") : {
        files: [{ ...done("upscale_0_00001-audio.mp4").outputs[0], modifiedAt: NOW, seconds: 5 }],
      }),
    });
    assert.equal(submissions(), 0);
    assert.ok(api.to("/api/outputs").length <= 2);
    broken = false;
    await hook.advance(35_000);
    assert.equal(submissions(), 0);
    assert.equal(hook.current.jobs.jobs.find((job) => job.promptId === "up-0")?.phase, "done");
    await hook.unmount();
  });

  test("one lookup failing does not throw away the file another found", async () => {
    const { hook, submissions } = await project(2, {
      status: (url) => answerAll(url, () => ({ state: "unknown" })),
      outputs: (url) =>
        url.searchParams.get("run") === "video/upscale_0"
          ? { files: [{ ...done("upscale_0_00001-audio.mp4").outputs[0], modifiedAt: NOW, seconds: 5 }] }
          : failure(502, "timeout"),
    });
    assert.equal(submissions(), 0);
    assert.equal(hook.current.jobs.jobs.find((job) => job.promptId === "up-0")?.phase, "done");
    await hook.unmount();
  });

  test("of 130 lost upscales all running, none is sent again", async () => {
    const { hook, submissions, api } = await project(130, {
      status: (url) => answerAll(url, () => ({ state: "running" })),
    });
    assert.equal(submissions(), 0);
    assert.equal(new Set(api.to("/api/status").flatMap((call) => idsOf(call.url))).size, 130);
    await hook.unmount();
  });

  test("a check already in flight for other ids does not decide for these", async () => {
    // The other planned video's check, asked first, whose answer says nothing of this one's upscale.
    const { hook, submissions } = await project(
      1,
      { status: (url) => answerAll(url, () => ({ state: "running" })) },
      {},
      ["other-video"],
    );
    assert.equal(submissions(), 0);
    await hook.unmount();
  });

  test("an upscale someone cancelled is not sent again", async () => {
    const { hook, submissions } = await project(
      1,
      { status: (url) => answerAll(url, () => ({ state: "unknown" })) },
      { cancelRequest: { state: "failed", at: NOW } },
    );
    await hook.advance(60_000);
    assert.equal(submissions(), 0);
    await hook.unmount();
  });
});
