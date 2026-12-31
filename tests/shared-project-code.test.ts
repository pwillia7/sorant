import { NOW, storedJob } from "./support/hooks";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { handedOffValues } from "@/lib/clip-handoff";
import { loaderName, measuredSeconds, savedSound, savedVideo, savedVideoWithSound, silentCopy } from "@/lib/job-outputs";
import type { Job, JobOutput } from "@/lib/jobs";
import { seedOr } from "@/lib/new-id";
import {
  failedForGood, goingRuns, recordedTake, unitState, withoutUncertain, withoutUnsent, type Claim, type ProjectLedger,
} from "@/lib/project-ledger";
import type { WorkflowSummary } from "@/lib/workflows/types";

const file = (filename: string, extra: object = {}): JobOutput => ({ filename, subfolder: "", type: "output", url: "", ...extra }) as JobOutput;
const job = (promptId: string, extra: Record<string, unknown> = {}) => storedJob(promptId, extra) as unknown as Job;
const claim = (stage: Claim["stage"], promptId?: string): Claim => ({ stage, promptId, attempt: 0, at: NOW });

describe("what a run saved", () => {
  const upscale = job("a", { phase: "done", outputs: [
    file("in.mp4", { type: "input" }), file("seen.mp4", { type: "temp" }), file("x_00001.mp4", { subfolder: "video" }), file("x_00001-audio.mp4"), file("x.flac"),
  ] });
  test("is never something it read or previewed, nor anything before it is done", () => {
    assert.equal(savedVideo(upscale)?.filename, "x_00001.mp4");
    assert.equal(savedVideoWithSound(upscale)?.filename, "x_00001-audio.mp4");
    assert.equal(savedSound(upscale)?.filename, "x.flac");
    for (const phase of ["running", "error", "unknown"]) assert.equal(savedVideo({ ...upscale, phase } as Job), undefined);
    assert.equal(savedVideo(undefined), undefined);
    assert.equal(savedVideo(job("b", { phase: "done", outputs: [file("in.mp4", { type: "input" })] })), undefined);
    // From before outputs said which folder they are in.
    assert.equal(savedVideo(job("c", { phase: "done", outputs: [file("old.mp4", { type: "" })] }))?.filename, "old.mp4");
  });
  test("is named as a loader takes it, and measured only where it was", () => {
    assert.equal(loaderName(file("a.mp4", { subfolder: "video" })), "video/a.mp4 [output]");
    assert.equal(loaderName(file("a.mp4", { type: "" })), "a.mp4 [output]");
    assert.equal(silentCopy(file("x_00001-audio.mp4")).filename, "x_00001.mp4");
    assert.equal(silentCopy(file("my-audio.mp4")).filename, "my-audio.mp4");
    assert.equal(measuredSeconds(file("a", { metadata: { duration: 4.5 } })), 4.5);
    for (const metadata of [undefined, {}, { duration: 0 }, { duration: "4" }]) assert.equal(measuredSeconds(file("a", { metadata })), undefined);
  });
});

describe("a project's units", () => {
  test("a claim says more than the take under it", () => {
    assert.equal(unitState(undefined, undefined), "waiting");
    assert.equal(unitState(job("a", { phase: "done" }), claim("preparing")), "sending");
    assert.equal(unitState(undefined, claim("sent", "x")), "sending");
    assert.equal(unitState(undefined, claim("uncertain", "x")), "uncertain");
    assert.deepEqual(["queued", "running", "done", "error", "cancelled", "unknown"].map((phase) => unitState(job("a", { phase }), undefined)),
      ["queued", "running", "done", "failed", "failed", "failed"]);
  });
  test("Stop lets go of what never went and cancels the rest once each", () => {
    const project: ProjectLedger = { id: "p", sending: { a: claim("preparing", "1"), b: claim("sent", "2"), c: claim("uncertain", "3") } };
    assert.deepEqual(Object.keys(withoutUnsent(project, ["a", "b", "c"]).sending!), ["b", "c"]);
    assert.equal(withoutUnsent(project, ["b"]), project);
    assert.deepEqual(goingRuns(Object.values(project.sending!), [job("2", { phase: "queued" }), job("4", { phase: "running" }), job("5", { phase: "done" }), undefined]), ["2", "4"]);
  });
  test("asking again lets go of the uncertain ones only, on a new attempt", () => {
    const project: ProjectLedger = { id: "p", sending: { a: claim("sent", "1"), b: claim("uncertain", "2") } };
    const next = withoutUncertain(project, ["a", "b", "never sent"]);
    assert.deepEqual([Object.keys(next.sending!), next.attempts], [["a"], { b: 1 }]);
    assert.equal(withoutUncertain(project, ["a"]), project);
  });
  test("the recorded take is the newest of the attempt it is on", () => {
    const run = (id: string, at: number, attempt?: number) => [id, job(id, { submittedAt: at, musicVideo: { projectId: "p", part: "scene", scene: 0, attempt } })];
    const project = { id: "p", attempts: { "scene:0": 1 }, runs: Object.fromEntries([run("old", 9), run("a", 1, 1), run("b", 2, 1)]) } as unknown as ProjectLedger;
    assert.equal(recordedTake(project, "scene", 0)?.promptId, "b");
    assert.equal(recordedTake(project, "scene", 1), undefined);
  });
});

describe("Resume: which failed takes may be made again", () => {
  const takes = [job("ok", { phase: "done" }), job("bad", { phase: "error", error: "Out of memory" }), job("lost", { phase: "unknown" }), job("away", { phase: "error", lostContact: true }), undefined];
  const ask = async (states: Record<string, string> | null) => {
    const asked: string[][] = [];
    const answer = await failedForGood(takes, async (ids) => {
      asked.push(ids);
      return states && Object.fromEntries(Object.entries(states).map(([id, state]) => [id, { state, outputs: [] }])) as never;
    });
    return { asked, answer: answer && [...answer] };
  };
  test("one still rendering, or done after all, is not", async () => {
    assert.deepEqual(await ask({ lost: "running", away: "done" }), { asked: [["lost", "away"]], answer: ["bad"] });
    assert.deepEqual((await ask({ lost: "unknown", away: "error" })).answer, ["bad", "lost", "away"]);
  });
  test("without an answer for every one, none may be", async () => {
    assert.equal((await ask({ lost: "unknown" })).answer, null);
    assert.equal((await ask(null)).answer, null);
  });
  test("ComfyUI is not asked when nothing was lost", async () => {
    const answer = await failedForGood(takes.slice(0, 2), () => assert.fail("asked"));
    assert.deepEqual([...answer!], ["bad"]);
  });
});

test("a seed is kept when it is one, 0 included, and chosen otherwise", () => {
  assert.deepEqual([0, 7, "7"].map(seedOr), [0, 7, 7]);
  for (const none of [-1, 1.5, undefined, "x"]) assert.ok(Number.isInteger(seedOr(none)) && seedOr(none) >= 0);
});

describe("handing a generation on to another form", () => {
  const target = {
    id: "extend", name: "", patches: [],
    params: [{ id: "clip", type: "video", default: "" }, { id: "story", type: "textarea", default: "", maxLength: 30 }, { id: "aspect", type: "select", default: "16:9", options: [] }, { id: "steps", type: "number", default: 8 }],
    clipTarget: { action: "extend", accepts: "video", sourceParam: "clip", carriedParam: "tail", storyParam: "story", carry: ["aspect", "steps"] },
  } as unknown as WorkflowSummary;
  const from = (resolved: object, prompt = "third") => job("a", { prompt, resolved });

  test("fills in the clip, its tail and what is carried, and leaves the rest of the form", () => {
    const values = handedOffValues(from({ aspect: "9:16", steps: "many" }), target, { kept: 1, tail: "old", steps: 4 }, { ref: "new.mp4", tail: null });
    assert.deepEqual(values, { kept: 1, clip: "new.mp4", tail: "", story: "third", aspect: "9:16", steps: 4 });
  });
  test("the story goes on only from the same hand-off, dropping the middle when it is too long", () => {
    const told = { clip: "x.mp4", story: "the first prompt\nthe second one" };
    const story = (resolved: object) => handedOffValues(from(resolved), target, {}, { ref: "y.mp4" }).story;
    assert.equal(story({ ...told, tail: "x.mp4" }), "the first prompt\nthird");
    assert.equal(story({ ...told, tail: "z.mp4" }), "third");
  });
  test("a destination that starts afresh starts from its defaults", () => {
    const fresh = { ...target, clipTarget: { ...target.clipTarget!, fresh: true } } as WorkflowSummary;
    assert.equal(handedOffValues(from({}), fresh, { kept: 1, steps: 4 }, { ref: "y.mp4" }).steps, 8);
  });
});
