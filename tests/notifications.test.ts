import { mount, NOW, openTab, restoreClock, storedJob, useFakeClock } from "./support/hooks";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { useJobs } from "@/hooks/use-jobs";
import { box } from "./support/projects";

let told: string[] = [];
class FakeNotification {
  static permission = "granted";
  constructor(_title: string, options: { tag: string }) {
    told.push(options.tag);
  }
  close() {}
}

describe("completion notifications", () => {
  beforeEach(() => {
    useFakeClock();
    told = [];
    (globalThis as Record<string, unknown>).Notification = FakeNotification;
    (window as unknown as Record<string, unknown>).Notification = FakeNotification;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    localStorage.setItem("sorant-notifications", "on");
  });
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).Notification;
    delete (window as unknown as Record<string, unknown>).Notification;
    delete (document as unknown as Record<string, unknown>).hidden;
    restoreClock();
  });
  const running = async () => {
    const tab = await openTab();
    tab.updateJobs(() => [storedJob("a", { phase: "running" }) as never, storedJob("b", { phase: "running" }) as never]);
    await tab.saved();
    return tab;
  };

  test("told once with two tabs open, and once for each run", async () => {
    const comfy = box();
    for (const id of ["a", "b"]) comfy.states.set(id, { state: "running" });
    const first = await running();
    const a = await mount(useJobs, first);
    const b = await mount(useJobs);
    comfy.finish("a");
    await a.advance(5000);
    await b.act(() => undefined);
    assert.equal(told.length, 1);
    comfy.finish("b");
    await a.advance(5000);
    await b.act(() => undefined);
    assert.equal(told.length, 2);
    await a.unmount();
    await b.unmount();
  });

  test("a reload right after does not tell again, and a later run is still told", async () => {
    const comfy = box();
    comfy.states.set("b", { state: "running" });
    comfy.finish("a");
    const page = await mount(useJobs, await running());
    await page.advance(3000);
    assert.equal(told.length, 1);
    await page.unmount();
    const again = await mount(useJobs);
    assert.ok(Date.now() - NOW < 10_000);
    await again.advance(1000);
    assert.equal(told.length, 1);
    comfy.finish("b");
    await again.advance(5000);
    assert.equal(told.length, 2);
    await again.unmount();
  });
});
