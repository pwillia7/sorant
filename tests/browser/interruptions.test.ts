/**
 * Projects already under way, and what happens to them when a cancel is
 * refused, a Stop comes at a bad moment, or the storage goes back a version.
 * The built app in a real browser, like projects.test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { Page } from "playwright-core";
import { App, NOW, until } from "./app";

const app = new App();
const { comfy } = app;
before(() => app.start());
after(() => app.stop());
beforeEach(() => comfy.reset());
afterEach(async () => {
  await app.closeProfiles();
  const { escaped, errors } = app;
  app.escaped = [];
  app.errors = [];
  assert.deepEqual(escaped, [], "nothing asked for anything outside this machine");
  assert.deepEqual(errors, [], "no page error");
});

const at = NOW.getTime();
const seen = (page: Page, text: string | RegExp) => () => page.getByText(text).first().isVisible();
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name });
const NOT_CANCELLED = /could not be cancelled/;
const GATEWAY = "Vercel AI Gateway request failed (HTTP 503): Service Unavailable";

const job = (promptId: string, extra: object = {}) => ({
  promptId, workflowId: "minimax-h3", workflowName: "Text to Video", prompt: "a boat", hasAudio: true, submittedAt: at - 120_000,
  phase: "done", queuePosition: null, outputs: [], resolved: {}, estimatedSeconds: null, ...extra,
});
const take = (name: string) => [{ url: `/api/view?filename=${name}&subfolder=video&type=output`, kind: "video", filename: name, subfolder: "video", type: "output" }];
type Stored = { jobs: object[]; projects: Record<string, object> };
const SLOTS = { music: "sorant-music-video", story: "sorant-multi-scene", swap: "sorant-long-swap" };

/** Put this in the page's storage as this version keeps it, and open the page on it. */
async function openOn(page: Page, { jobs, projects }: Stored, workflow: string) {
  // Made by the page, a moment after it opens.
  await until(page, "the page has its storage", () => page.evaluate(async () => (await indexedDB.databases()).some((one) => one.name === "sorant")));
  await page.evaluate(async ({ jobs, projects }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opened = indexedDB.open("sorant", 1);
      opened.onsuccess = () => resolve(opened.result);
      opened.onerror = () => reject(opened.error);
    });
    const tx = db.transaction(["jobs", "projects"], "readwrite");
    for (const one of jobs) tx.objectStore("jobs").put(one);
    for (const [slot, project] of Object.entries(projects)) tx.objectStore("projects").put({ slot, project });
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = reject; });
    db.close();
  }, { jobs, projects });
  await page.reload();
  await choose(page, workflow);
}
/** The names have the time a run takes before them, and what it does after. */
async function choose(page: Page, workflow: string) {
  await button(page, /^(Text to Video|Multi-scene video)$/).last().click();
  await page.getByRole("dialog").getByRole("radio", { name: new RegExp(`(^|[^e] )${workflow}`) }).click();
}
/** Everything the page has stored. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => { const opened = indexedDB.open("sorant", 1); opened.onsuccess = () => resolve(opened.result); });
    const [jobs, projects] = await Promise.all(["jobs", "projects"].map((name) =>
      new Promise<unknown[]>((resolve) => { const asked = db.transaction(name).objectStore(name).getAll(); asked.onsuccess = () => resolve(asked.result); })));
    db.close();
    return { jobs, projects } as { jobs: Array<Record<string, unknown>>; projects: Array<{ slot: string; project: Record<string, unknown> | null }> };
  });
/** A run ComfyUI already has. */
async function under(id: string) {
  await fetch(`${comfy.url}/prompt`, { method: "POST", body: JSON.stringify({ prompt: {}, prompt_id: id }) });
}
/** The run fails as the gateway does when it is busy. */
function gatewayFails(id: string) {
  comfy.end(id, {}, "error");
  (comfy.history[id] as { status: { messages: unknown[] } }).status.messages = [["execution_error", { exception_message: GATEWAY }]];
}

const scene = (index: number, extra: object = {}) => ({ start: index * 5, end: index * 5 + 5, seconds: 5, shot: `Shot ${index + 1}: a band plays on a roof.`, energy: 0.5, ...extra });
const video = (kind: "music" | "story", scenes: object[], extra: object = {}) => ({
  id: "v", ledger: 1, createdAt: at, ...(kind === "story" ? { kind } : {}), song: kind === "story" ? "" : "song.mp3", songSeconds: scenes.length * 5,
  title: "a band", modes: {}, values: { seed: 1, prompt: "a band on a roof" }, scenes, ...extra,
});
const tag = (part: string, index?: number, extra: object = {}) => ({ musicVideo: { projectId: "v", part, scene: index, ...extra } });

describe("scenes", () => {
  /** Scene 1 finished, scene 2 behind it, whatever ComfyUI has of it. */
  const two = (phase: string, extra: object = {}): Stored => ({
    jobs: [
      job("one", { phase: "done", outputs: take("one.mp4"), ...tag("scene", 0) }),
      job("two", { phase, ...tag("scene", 1) }),
    ],
    projects: { [SLOTS.music]: video("music", [scene(0, { promptId: "one" }), scene(1, { promptId: "two", ...extra })]) },
  });

  test("Re-queue after a refused cancel sends nothing and says so; once the cancel works, one goes", async () => {
    await under("someone-else");
    await under("two");
    const page = await (await app.profile()).open();
    await openOn(page, two("queued", { sentInputs: "as it was" }), "Music video");
    comfy.refuseCancel = true;
    await button(page, "Re-queue with changes").click();
    await until(page, "it says why nothing was sent", seen(page, NOT_CANCELLED));
    await page.clock.runFor(20_000);
    assert.equal(comfy.submitted.length, 2, "none in its place");
    assert.ok(comfy.isLive("two"));

    comfy.refuseCancel = false;
    await button(page, "Re-queue with changes").click();
    await until(page, "the new one is sent", () => comfy.submitted.length === 3);
    assert.equal(comfy.isLive("two"), false, "after the old one was gone");
    assert.ok(comfy.isLive("someone-else"));
    await page.clock.runFor(10_000);
    assert.equal(comfy.submitted.length, 3);
  });

  test("Stop, and the gateway fails the scene at that moment: nothing tries it again until Render", async () => {
    await under("two");
    const page = await (await app.profile()).open();
    await openOn(page, two("running"), "Music video");
    comfy.intercept = ((call: string) => {
      if (!/cancel$/.test(call)) return undefined;
      if (comfy.isLive("two")) gatewayFails("two");
      return Response.json({ cancelled: false });
    }) as typeof comfy.intercept;
    await button(page, "Stop rendering").click();
    await until(page, "it is no longer rendering", async () => !(await button(page, "Stop rendering").isVisible()));
    await page.clock.runFor(30_000);
    await page.reload();
    await page.clock.runFor(30_000);
    assert.equal(comfy.submitted.length, 1, "not after the Stop, nor the reload");

    await choose(page, "Music video");
    await button(page, "Render the 1 remaining").click();
    await until(page, "it is sent when asked for", () => comfy.submitted.length === 2);
    // Without a Stop the same failure is still tried again.
    comfy.intercept = undefined;
    gatewayFails(comfy.submitted[1]);
    await until(page, "it is sent again by itself", () => comfy.submitted.length === 3);
  });

  test("a scene that could not be cancelled says so, and can be cancelled again", async () => {
    await under("two");
    const page = await (await app.profile()).open();
    await openOn(page, two("running"), "Music video");
    comfy.fail(/cancel$|^POST \/interrupt$/, 500);
    await button(page, "Cancel").first().click();
    await until(page, "it says so", seen(page, /could not be (stopped|cancelled)|still (be )?(going|rendering|running)/i));
    assert.ok(comfy.isLive("two"));
    comfy.recover();
    await button(page, "Cancel").first().click();
    await until(page, "it is stopped", () => !comfy.isLive("two"));
    assert.equal(comfy.submitted.length, 1);
  });

  test("a story put away while its director writes: the late answer does not touch the next one", async () => {
    await under("rewrite");
    const page = await (await app.profile()).open();
    const story = (id: string, shot: string, extra: object = {}) => ({ ...video("story", [scene(0, { shot, ...extra })]), id });
    await openOn(page, {
      jobs: [job("rewrite", { phase: "running", hasAudio: false, musicVideo: { projectId: "old", part: "plan" } })],
      projects: { [SLOTS.story]: story("old", "The old shot.", { rewritePromptId: "rewrite" }) },
    }, "Multi-scene video");
    await until(page, "the old story is up", seen(page, "The old shot."));
    comfy.refuseCancel = true;
    await button(page, "Start over").click();
    await until(page, "the old story is gone", async () => !(await seen(page, "The old shot.")()));
    await openOn(page, { jobs: [], projects: { [SLOTS.story]: story("new", "The new shot.") } }, "Multi-scene video");
    comfy.end("rewrite", { "1:brief": { text: ["A late shot for the old story."] } });
    await page.clock.runFor(20_000);
    assert.ok(await seen(page, "The new shot.")());
    const now = await stored(page);
    const project = now.projects.find((row) => row.slot === SLOTS.story)!.project as { id: string; scenes: Array<{ shot: string }> };
    assert.deepEqual([project.id, project.scenes[0].shot], ["new", "The new shot."]);
    assert.equal(now.jobs.find((one) => one.promptId === "rewrite")?.phase, "done");
    assert.equal(comfy.submitted.length, 1);
  });
});

describe("segments of a character swap", () => {
  const swap = (jobs: object[] = []): Stored => ({
    jobs,
    projects: { [SLOTS.swap]: {
      id: "s", ledger: 1, createdAt: at, title: "swap", modes: {}, seconds: 10, values: { source_video: "clip.mp4", character_image: "face.png", character: "a woman in a coat", seed: 1, prompt: "man" },
      segments: [{ start: 0, frames: 121, history: 0 }, { start: 121, frames: 119, history: 18 }],
    } },
  });

  test("Stop, Resume: the first is stopped and sent once more, then the second follows", async () => {
    const page = await (await app.profile()).open();
    await openOn(page, swap(), "Character swap");
    await until(page, "the first is sent", () => comfy.submitted.length === 1);
    await button(page, "Stop").click();
    await until(page, "it is stopped", () => comfy.interrupted.length === 1);
    await until(page, "it can be resumed", () => button(page, "Resume").isVisible());
    await page.clock.runFor(20_000);
    assert.equal(comfy.submitted.length, 1);
    await button(page, "Resume").click();
    await until(page, "it is sent again", () => comfy.submitted.length === 2);
    await page.clock.runFor(10_000);
    assert.equal(comfy.submitted.length, 2, "the second waits for the first");
    comfy.finish(comfy.submitted[1]);
    await until(page, "the second is sent", () => comfy.submitted.length === 3);
    assert.deepEqual(comfy.interrupted, [comfy.submitted[0]]);
  });

  test("a Stop ComfyUI refuses says so, and nothing goes on", async () => {
    const page = await (await app.profile()).open();
    await openOn(page, swap(), "Character swap");
    await until(page, "the first is sent", () => comfy.submitted.length === 1);
    comfy.refuseCancel = true;
    await button(page, "Stop").click();
    await until(page, "it says so", seen(page, /could not be (stopped|cancelled)|still (be )?(going|rendering|running)/i));
    comfy.finish(comfy.submitted[0]);
    await page.clock.runFor(20_000);
    assert.equal(comfy.submitted.length, 1, "it finished, and the next was not sent");
    await until(page, "its take is kept", seen(page, "1 of 2 done"));
  });
});

describe("storage", () => {
  type Row = Record<string, unknown>;
  const COUNT = 700;
  /** A library as the version before kept it: about 1.3 MB, two projects, stars and lineage. */
  const history = () => [
    job("take-0", { outputs: take("take-0.mp4"), ...tag("scene", 0) }),
    ...Array.from({ length: COUNT - 1 }, (_, i) => job(`run-${i}`, {
      prompt: `${"a long idea about a boat, ".repeat(50)}${i}`, outputs: take(`run-${i}.mp4`), submittedAt: at - 200_000 - i * 1000,
      ...(i % 50 === 0 ? { favorite: true } : {}), ...(i % 7 === 1 ? { derivedFrom: `run-${i - 1}` } : {}),
    })),
  ];
  const old = () => {
    const { ledger: _music, ...music } = video("music", [scene(0, { promptId: "take-0" }), scene(1)]);
    const { ledger: _story, ...story } = { ...video("story", [scene(0), scene(1)]), id: "w" };
    return { "sorant-jobs": JSON.stringify(history()), [SLOTS.music]: JSON.stringify(music), [SLOTS.story]: JSON.stringify(story) };
  };
  const local = (page: Page) => page.evaluate(() => Object.fromEntries(["sorant-jobs", "sorant-music-video", "sorant-multi-scene"].map((key) => [key, localStorage.getItem(key)])));
  const byId = (jobs: Row[]) => Object.fromEntries(jobs.map((one) => [one.promptId, one]));
  const call = (page: Page, name: "rollBack" | "backUp") =>
    page.evaluate((name) => (window as unknown as { sorantStorage: Record<string, () => Promise<string>> }).sorantStorage[name]().then((said) => said, (error: Error) => `REFUSED ${error.message}`), name);

  async function migrated() {
    const page = await (await app.profile()).open();
    await page.evaluate((texts) => {
      indexedDB.deleteDatabase("sorant");
      for (const [key, text] of Object.entries(texts)) localStorage.setItem(key, text);
    }, old());
    await page.reload();
    await until(page, "the library is brought over", async () => (await stored(page)).jobs.length === COUNT);
    return page;
  }

  test("over, back and over again: every run, star, lineage and project, and nothing is sent", async () => {
    const page = await migrated();
    const first = await stored(page);
    assert.equal(first.projects.filter((row) => row.project).length, 2);

    const download = page.waitForEvent("download");
    assert.match(await call(page, "backUp"), new RegExp(`${COUNT} jobs and 2 projects`));
    const backup = JSON.parse(readFileSync(await (await download).path(), "utf8")) as { jobs: Row[]; projects: Row };
    assert.deepEqual(byId(backup.jobs), byId(first.jobs));

    assert.match(await call(page, "rollBack"), new RegExp(`^Wrote ${COUNT} jobs and 2 projects`));
    const back = JSON.parse((await local(page))["sorant-jobs"]!) as Row[];
    assert.equal(back.length, COUNT);
    assert.equal(back.filter((one) => one.favorite).length, first.jobs.filter((one) => one.favorite).length);
    assert.equal(back.filter((one) => one.derivedFrom).length, first.jobs.filter((one) => one.derivedFrom).length);

    await page.reload();
    await until(page, "the old keys are taken in", async () => (await local(page))["sorant-jobs"] === null);
    const again = await stored(page);
    assert.deepEqual(byId(again.jobs), byId(first.jobs));
    assert.deepEqual(again.projects, first.projects);
    await page.clock.runFor(20_000);
    assert.equal(comfy.submitted.length, 0);
  });

  test("with no room in the browser it is refused, and everything stays", async () => {
    const page = await migrated();
    const first = await stored(page);
    // The browser's own limit, near enough reached by something else.
    await page.evaluate(() => {
      localStorage.setItem("filler", "x".repeat(4_600_000));
      localStorage.setItem("sorant-music-video", "[left by an old tab]");
    });
    const before = await local(page);
    const said = await call(page, "rollBack");
    assert.match(said, /^REFUSED Not rolled back.*Nothing was changed.*backUp\(\)/);
    assert.deepEqual(await local(page), before);
    assert.deepEqual(await stored(page), first);
    await page.evaluate(() => { localStorage.removeItem("filler"); localStorage.removeItem("sorant-music-video"); });
    assert.match(await call(page, "rollBack"), /^Wrote 700 jobs/);
  });
});
