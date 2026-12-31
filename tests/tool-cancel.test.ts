/** Cancelling a picture tool's run, which is not a job. */
import { deferred, done, failure, installApi, mount, restoreClock, useFakeClock } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { useToolRun } from "@/hooks/use-tool-run";

describe("cancelling a tool's run", () => {
  beforeEach(useFakeClock);
  afterEach(restoreClock);

  async function working(cancel: () => unknown) {
    const box = { status: { state: "running", outputs: [] } as object };
    const made: string[] = [];
    const api = installApi({
      "/api/generate": () => ({ promptId: "t" }),
      "/api/status": () => box.status,
      "/api/remix": () => ({ ref: "made.png" }),
      "/api/cancel": cancel,
    });
    const hook = await mount(() => useToolRun({ onDone: (ref) => void made.push(ref), noun: "edit" }));
    await hook.act(() => hook.current.start({}));
    await hook.advance(1500);
    return { box, made, api, hook };
  }

  test("one that could not be cancelled is said to be going, still followed, and can be cancelled again", async () => {
    let answer: () => unknown = () => failure(502, "Could not reach ComfyUI.");
    const { box, made, hook } = await working(() => answer());
    await hook.act(() => hook.current.cancel());
    assert.equal(hook.current.busy, true, "so no other is started beside it");
    assert.match(hook.current.error ?? "", /still/);
    answer = () => ({ cancelled: true });
    await hook.act(() => hook.current.cancel());
    assert.equal(hook.current.busy, false);
    assert.equal(hook.current.error, null);
    box.status = done("late.png");
    await hook.advance(3000);
    assert.deepEqual(made, [], "stopped is stopped");
    await hook.unmount();
  });

  test("one that had just finished is kept", async () => {
    const answer = deferred<unknown>();
    const { box, made, hook } = await working(() => answer.promise);
    await hook.act(() => void hook.current.cancel());
    box.status = done("kept.png");
    await hook.advance(3000);
    assert.deepEqual(made, [], "not while the cancel may still win");
    await hook.act(() => answer.resolve({ cancelled: false }));
    await hook.advance(3000);
    assert.deepEqual(made, ["made.png"]);
    assert.equal(hook.current.busy, false);
    assert.equal(hook.current.error, null);
    await hook.unmount();
  });
});
