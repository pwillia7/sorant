/**
 * What someone sees, and what ComfyUI is sent, when things go wrong around a
 * run. The built app in a real browser: see app.ts. `pnpm test:browser`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { Page } from "playwright-core";
import { App, until } from "./app";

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

const CLIP = "tests/browser/media/clip-25s.webm";
const seen = (page: Page, text: string | RegExp) => () => page.getByText(text).first().isVisible();
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name });
const generate = (page: Page) => button(page, /^(Generate|Queue another)/).click();
const classOf = (id: string) => Object.values(comfy.graphOf(id)).map((node) => node.class_type);
/** Hold requests like this until told; what is held has arrived but is not yet answered. */
function hold(match: string) {
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  let held = 0;
  comfy.intercept = ((call: string) => {
    if (call !== match) return undefined;
    held += 1;
    return gate.then(() => undefined);
  }) as typeof comfy.intercept;
  return { release: () => { comfy.intercept = undefined; release(); }, held: () => held };
}

async function submitText(page: Page, idea: string) {
  const count = comfy.submitted.length;
  await prompt(page).fill(idea);
  await generate(page);
  await until(page, `"${idea}" is sent`, () => comfy.submitted.length > count);
  return comfy.submitted.at(-1)!;
}

const prompt = (page: Page) => page.locator("#dock-prompt");
async function choose(page: Page, workflow: RegExp) {
  await button(page, /^(Text to Video|Remix)$/).last().click();
  await page.getByRole("dialog").getByRole("radio", { name: workflow }).click();
}
const settings = (page: Page) => page.getByRole("complementary", { name: "Settings" });
/** Remix's form with its settings open, where its clip goes. */
async function openRemix(page: Page) {
  await choose(page, /Remix/);
  await page.locator('[aria-controls="run-settings"]').click();
  await page.locator('input[type="file"]').first().setInputFiles(CLIP);
}
/** A 25 s clip, which Remix sends in two parts and a join. */
async function startRemix(page: Page, change = "make it snow", { continuous = false } = {}) {
  const again = await button(page, "Start over").isVisible();
  if (!again && !(await settings(page).getByRole("heading", { name: "Remix" }).isVisible())) await openRemix(page);
  // Offered once the clip is known to run past one part.
  const parts = settings(page).getByRole("switch", { name: "Continuous parts" });
  await until(page, "the clip is up and measured", () => parts.isVisible());
  if (continuous) await parts.click();
  await prompt(page).fill(change);
  await generate(page);
  await until(page, "its parts are listed", seen(page, "Part 1"));
}
const done = (page: Page, count: string) => seen(page, `${count} done`);

describe("one run", () => {
  test("submit, queue, complete, reuse", async () => {
    const page = await (await app.profile()).open();
    const first = await submitText(page, "a paper boat");
    const second = await submitText(page, "a red kite");
    await until(page, "one is generating and one queued", async () => (await seen(page, "Generating")()) && (await seen(page, /^Queued/)()));

    comfy.finish(first);
    comfy.finish(second);
    await until(page, "both are finished", seen(page, "Clear 2 finished"));

    await button(page, "Open: a paper boat").click();
    await page.getByRole("dialog").getByRole("button", { name: "Settings" }).click();
    await button(page, "Reuse settings").click();
    await page.clock.runFor(500);
    assert.equal(await prompt(page).inputValue(), "a paper boat");
    assert.equal(comfy.submitted.length, 2, "putting settings in the form runs nothing");
    assert.ok(classOf(first).includes("SaveVideo") || classOf(first).some((name) => /Video/.test(name)));
  });

  test("reload while running: it is still there, and finishes", async () => {
    const page = await (await app.profile()).open();
    const id = await submitText(page, "a paper boat");
    await until(page, "it is generating", seen(page, "Generating"));
    await page.reload();
    await until(page, "it is generating after the reload", seen(page, "Generating"));
    comfy.finish(id);
    await until(page, "it is finished", seen(page, "Clear 1 finished"));
    assert.equal(comfy.submitted.length, 1);
  });

  test("a connection lost and found again: the run is picked up, not sent again", async () => {
    const page = await (await app.profile()).open();
    const id = await submitText(page, "a paper boat");
    await until(page, "it is generating", seen(page, "Generating"));
    comfy.fail(/./, "drop");
    await until(page, "the page gives up on it", seen(page, "Failed"), { limit: 120_000, step: 2000 });
    comfy.recover();
    comfy.finish(id);
    await until(page, "it is found finished", async () => !(await seen(page, "Failed")()), { limit: 120_000, step: 2000 });
    await button(page, "Open: a paper boat").click();
    await until(page, "its file is offered", () => page.getByRole("dialog").getByRole("link", { name: "Download" }).isVisible());
    assert.equal(comfy.submitted.length, 1);
  });

  test("38 at once: every poll asks about all of them, and all finish", async () => {
    const page = await (await app.profile()).open();
    const asked: string[][] = [];
    page.on("request", (request) => {
      const ids = new URL(request.url()).searchParams.get("promptIds");
      if (ids) asked.push(ids.split(","));
    });
    for (let n = 1; n <= 38; n += 1) await submitText(page, `boat ${n}`);
    assert.equal(new Set(comfy.submitted).size, 38);
    asked.length = 0;
    await until(page, "a full round of polls", () => asked.length >= 4);
    assert.ok(asked.every((ids) => ids.length <= 25));
    assert.deepEqual([...new Set(asked.flat())].sort(), [...comfy.submitted].sort());
    for (const id of [...comfy.submitted]) comfy.finish(id);
    await until(page, "all 38 are finished", seen(page, "Clear 38 finished"));
    assert.equal(comfy.submitted.length, 38);
  });

  test("a failed upload says so and runs nothing; choosing the same file again works", async () => {
    const page = await (await app.profile()).open();
    comfy.fail(/^POST \/upload\/image$/, 500);
    await openRemix(page);
    await until(page, "the page says the upload failed", () => settings(page).getByText(/ComfyUI (returned|responded|answered).*500|500/).first().isVisible());
    await generate(page);
    await page.clock.runFor(2000);
    assert.equal(comfy.submitted.length, 0);
    comfy.recover();
    await page.locator('input[type="file"]').first().setInputFiles(CLIP);
    await until(page, "the clip is up", () => button(page, /^Open .*clip-25s/).isVisible());
  });
});

describe("a clip remixed in parts", () => {
  test("Stop while a part is being sent: the late one is cancelled and nothing follows", async () => {
    const page = await (await app.profile()).open();
    const gate = hold("POST /prompt");
    await startRemix(page);
    await until(page, "the first part is on its way", () => gate.held() === 1);
    await button(page, "Stop").click();
    await page.clock.runFor(500);
    gate.release();
    await until(page, "ComfyUI is told to stop the one it took", () => comfy.interrupted.length === 1);
    await until(page, "the page offers to resume", () => button(page, "Resume").isVisible());
    await page.clock.runFor(10_000);
    assert.equal(comfy.submitted.length, 1, "the second part never went");
    assert.deepEqual(comfy.interrupted, comfy.submitted);

    await button(page, "Resume").click();
    await until(page, "both parts are sent", () => comfy.submitted.length === 3);
  });

  test("two tabs: each part and the join go once, and both tabs see them", async () => {
    const profile = await app.profile();
    const one = await profile.open();
    await startRemix(one);
    const two = await profile.open();
    await choose(two, /Remix/);
    const both = [one, two];
    await until(both, "both tabs show the parts", async () => (await seen(one, "Part 2")()) && (await seen(two, "Part 2")()));
    await until(both, "both parts are sent", () => comfy.submitted.length === 2);
    for (const id of [...comfy.submitted]) comfy.finish(id);
    await until(both, "it is joined", () => comfy.submitted.length === 3);
    comfy.finish(comfy.submitted[2]);
    await until(both, "both tabs say so", async () => (await seen(one, /^Joined\./)()) && (await seen(two, /^Joined\./)()));
    for (const page of both) await page.clock.runFor(15_000);
    assert.equal(comfy.submitted.length, 3);
  });

  test("two tabs: Stop in one as the other hears its part was taken; it is stopped, and stays in both", async () => {
    const profile = await app.profile();
    const one = await profile.open();
    const gate = hold("POST /prompt");
    await startRemix(one);
    await until(one, "the first part is on its way", () => gate.held() === 1);
    const two = await profile.open();
    await choose(two, /Remix/);
    await until(two, "the other tab has it", () => button(two, "Stop").isVisible());
    // Neither has heard the other when it writes.
    gate.release();
    await button(two, "Stop").click();
    const both = [one, two];
    // The second part may have gone before the Stop was heard, or not.
    await until(both, "everything sent is stopped", () => comfy.submitted.length > 0 && comfy.interrupted.length === comfy.submitted.length);
    for (const page of both) await page.clock.runFor(20_000);
    const sent = comfy.submitted.length;
    assert.deepEqual([...comfy.interrupted].sort(), [...comfy.submitted].sort());
    for (const page of both) {
      assert.equal(await page.getByText("cancelled", { exact: true }).count(), sent);
      assert.ok(await button(page, "Resume").isVisible());
    }
    await button(one, "Resume").click();
    await until(both, "both parts are sent, once each", () => comfy.submitted.length === sent + 2);
    for (const page of both) await page.clock.runFor(20_000);
    assert.equal(comfy.submitted.length, sent + 2);
  });

  test("Clear finished on a finished chain, then a reload: nothing is made again", async () => {
    const page = await (await app.profile()).open();
    await startRemix(page);
    await until(page, "both parts are sent", () => comfy.submitted.length === 2);
    for (const id of [...comfy.submitted]) comfy.finish(id);
    await until(page, "the join is sent", () => comfy.submitted.length === 3);
    comfy.finish(comfy.submitted[2]);
    await until(page, "it is joined", seen(page, /^Joined\./));

    await button(page, /^Clear \d+ finished$/).click();
    await page.clock.runFor(10_000);
    await page.reload();
    await choose(page, /Remix/);
    await until(page, "the project still knows its parts", done(page, "2 of 2"));
    await page.clock.runFor(30_000);
    assert.equal(comfy.submitted.length, 3);
  });

  test("replaced while a retry is on its way: the old one's answer does not touch the new", async () => {
    const page = await (await app.profile()).open();
    await startRemix(page, "the old one");
    await until(page, "both parts are sent", () => comfy.submitted.length === 2);
    const [first, second] = comfy.submitted;
    comfy.end(first, {}, "error");
    comfy.finish(second);
    await until(page, "it stops on the failed part", () => button(page, "Resume").isVisible());

    const gate = hold("POST /prompt");
    await button(page, "Resume").click();
    await until(page, "the retry is on its way", () => gate.held() === 1);
    await button(page, "Start over").click();
    await page.clock.runFor(500);
    gate.release();
    await until(page, "the retry is taken", () => comfy.submitted.length === 3);
    const late = comfy.submitted[2];
    assert.equal(await seen(page, "Part 1")(), false, "the project stays put away");

    await startRemix(page, "the new one");
    await until(page, "the new one's parts are sent", () => comfy.submitted.length === 5);
    // Start over leaves a render already sent to finish into the library.
    assert.deepEqual(comfy.interrupted, []);
    comfy.finish(late);
    for (const id of comfy.submitted.slice(3)) {
      comfy.finish(id);
      assert.ok(JSON.stringify(comfy.graphOf(id)).includes("the new one"));
    }
    await until(page, "only its own takes are joined", () => comfy.submitted.length === 6);
    const join = JSON.stringify(comfy.graphOf(comfy.submitted[5]));
    assert.match(join, /take_4_/);
    assert.match(join, /take_5_/);
    assert.doesNotMatch(join, /take_[123]_/);
  });

  test("continuous: the second part waits for the first and reads both halves of its tail", async () => {
    const page = await (await app.profile()).open();
    await startRemix(page, "make it snow", { continuous: true });
    await until(page, "the first part is sent", () => comfy.submitted.length === 1);
    await page.clock.runFor(10_000);
    assert.equal(comfy.submitted.length, 1, "the second waits");
    comfy.finish(comfy.submitted[0]);
    await until(page, "the second part is sent", () => comfy.submitted.length === 2);
    const loads = Object.values(comfy.graphOf(comfy.submitted[1])).flatMap((node) => Object.values(node.inputs)).filter((value) => String(value).endsWith(".latent"));
    assert.equal(loads.length, 2);
    for (const name of loads) assert.equal(await comfy.files.get(`input/${name}`)?.text(), comfy.submitted[0]);
  });
});
