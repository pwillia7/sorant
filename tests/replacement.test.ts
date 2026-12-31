/** Nothing takes a run's place until that run is known to have ended. */
import { done, failure, mount, openTab, restoreClock, useFakeClock, type Mounted } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { box, seed, usePage } from "./support/projects";

type Page = Mounted<ReturnType<typeof usePage>>;
type Kind = "video" | "remix" | "swap";
/** A project whose one part ComfyUI is rendering, sent through the page. */
async function rendering(kind: Kind) {
  const comfy = box();
  const tab = await openTab();
  await seed(tab, kind, 1, 0);
  const page: Page = await mount(usePage, tab);
  if (kind === "video") await page.act(() => page.current.video.renderAll());
  await page.advance(2000);
  assert.equal(comfy.posts(), 1);
  const old = comfy.sent[0].id;
  const again = () => page.act(() => void (kind === "video" ? page.current.video.requeue(0) : kind === "swap" ? page.current.swap.redo(0, 1) : page.current.chain.redo(0)));
  const stop = () => page.act(() => void (kind === "video" ? page.current.video.stopAll() : kind === "swap" ? page.current.swap.stop() : page.current.chain.stop()));
  const error = () => (kind === "video" ? page.current.video.error : kind === "swap" ? page.current.swap.error : page.current.chain.error) ?? "";
  const phase = () => page.current.jobs.tracked.find((job) => job.promptId === old)?.phase;
  return { comfy, page, old, again, stop, error, phase };
}

describe("a replacement", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  for (const kind of ["video", "remix", "swap"] as const) {
    for (const [name, reply] of [
      ["answered false", () => ({ cancelled: false })],
      ["timed out", () => { throw new DOMException("timed out", "TimeoutError"); }],
      ["refused by a ComfyUI too old to stop one run", () => failure(501, "This ComfyUI cannot stop one running generation.")],
    ] as const) {
      test(`${kind}: a cancel ${name} sends none, and says so`, async () => {
        const { comfy, page, again, error, phase } = await rendering(kind);
        comfy.refuse.cancel = reply;
        await again();
        await page.advance(5000);
        assert.equal(comfy.posts(), 1);
        assert.equal(phase(), "running");
        assert.match(error(), /could not be cancelled/);
        // Asked again once ComfyUI does stop it.
        comfy.refuse.cancel = undefined;
        await again();
        await page.advance(5000);
        assert.equal(comfy.posts(), 2);
        assert.equal(phase(), "cancelled");
        await page.unmount();
      });
    }

    test(`${kind}: an accepted cancel is waited for, then one goes, however often it is asked for`, async () => {
      const { comfy, page, old, again } = await rendering(kind);
      comfy.refuse.cancel = () => ({ cancelled: true });
      await again();
      await again();
      await page.advance(20_000);
      assert.equal(comfy.posts(), 1, "it has not stopped yet");
      comfy.states.set(old, { state: "error", interrupted: true, error: "Interrupted." });
      await page.advance(5000);
      assert.equal(comfy.posts(), 2);
      await page.unmount();
    });

    test(`${kind}: an accepted cancel nothing more is heard of sends none, says so, and can be asked again`, async () => {
      const { comfy, page, old, again, error, phase } = await rendering(kind);
      comfy.refuse.cancel = () => ({ cancelled: true });
      comfy.silent.add(old);
      await again();
      await page.advance(96_000);
      assert.equal(comfy.posts(), 1);
      assert.equal(phase(), "running");
      assert.match(error(), /could not be cancelled.*Try again/);
      comfy.silent.clear();
      comfy.refuse.cancel = undefined;
      await again();
      await page.advance(5000);
      assert.equal(comfy.posts(), 2);
      await page.unmount();
    });

    test(`${kind}: Stop while waiting for that sends none`, async () => {
      const { comfy, page, old, again, stop } = await rendering(kind);
      comfy.refuse.cancel = () => ({ cancelled: true });
      await again();
      await page.advance(1000);
      await stop();
      comfy.states.set(old, { state: "error", interrupted: true, error: "Interrupted." });
      await page.advance(10_000);
      assert.equal(comfy.posts(), 1);
      await page.unmount();
    });

    test(`${kind}: a clip that finishes while being cancelled is kept`, async () => {
      const { comfy, page, old, again, phase } = await rendering(kind);
      comfy.refuse.cancel = () => {
        comfy.states.set(old, done("kept.mp4"));
        return { cancelled: false };
      };
      await again();
      await page.advance(5000);
      const job = page.current.jobs.jobs.find((one) => one.promptId === old);
      assert.equal(phase(), "done");
      assert.equal(job?.outputs[0]?.filename, "kept.mp4");
      assert.equal(comfy.sent.filter((run) => run.workflow !== "join").length, 2, "it was asked for, and nothing is rendering beside it");
      await page.unmount();
    });
  }

  test("a cancel says which way it went", async () => {
    const { comfy, page, old } = await rendering("remix");
    const cancel = async () => {
      let outcome: unknown;
      await page.act(async () => { outcome = await page.current.jobs.cancel(old); });
      return outcome;
    };
    comfy.refuse.cancel = () => ({ cancelled: false });
    assert.equal(await cancel(), "refused");
    comfy.refuse.cancel = () => failure(502, "x");
    assert.equal(await cancel(), "failed");
    comfy.refuse.cancel = () => ({ cancelled: true });
    assert.equal(await cancel(), "accepted");
    comfy.finish(old);
    await page.advance(2000);
    assert.equal(await cancel(), "ended");
    await page.unmount();
  });

  for (const reload of [false, true]) {
    test(`a gateway failure that lands after Stop is not retried${reload ? ", nor after a reload" : ""}`, async () => {
      const run = await rendering("video");
      const { comfy, old } = run;
      let { page } = run;
      comfy.refuse.cancel = () => failure(502, "x");
      await run.stop();
      if (reload) {
        await page.unmount();
        page = await mount(usePage);
      }
      comfy.states.set(old, { state: "error", error: "AI Gateway request failed (HTTP 503)" });
      await page.advance(10_000);
      assert.equal(comfy.posts(), 1);
      await page.act(() => page.current.video.renderAll());
      await page.advance(1000);
      assert.equal(comfy.posts(), 2, "Render still sends it");
      // And a failure of that one, which nobody stopped, is retried.
      comfy.states.set(comfy.sent[1].id, { state: "error", error: "AI Gateway request failed (HTTP 503)" });
      await page.advance(3000);
      assert.equal(comfy.posts(), 3);
      await page.unmount();
    });
  }
});
