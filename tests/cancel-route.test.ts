import { entry, FakeComfy, item } from "./support/comfy";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { POST } from "@/app/api/cancel/route";

const batchGraph = {
  a: { class_type: "VHS_BatchManager", inputs: {} },
  b: { class_type: "VHS_VideoCombine", inputs: { filename_prefix: "video/upscale_1" } },
};
const slice = () => entry({ graph: batchGraph, outputs: { b: { unfinished_batch: [true] } } });

describe("POST /api/cancel", () => {
  let comfy: FakeComfy;
  beforeEach(() => { comfy = new FakeComfy().install(); });
  const cancel = async (promptId: string) => {
    const response = await POST(
      new Request("http://app.test/api/cancel", { method: "POST", body: JSON.stringify({ promptId }) }),
    );
    return { status: response.status, body: (await response.json()) as { cancelled?: boolean; error?: string } };
  };

  test("says no when there was nothing to cancel", async () => {
    comfy.running = [item("other")];
    assert.deepEqual(await cancel("gone"), { status: 200, body: { cancelled: false } });
    assert.deepEqual(comfy.interrupted, []);
  });

  test("a later pass that would not cancel is not a success for having been found", async () => {
    comfy.running = [item("pass-2", 0, batchGraph)];
    comfy.history.first = slice();
    comfy.intercept = (call) =>
      call === "POST /api/jobs/pass-2/cancel" ? Response.json({ cancelled: false }) : undefined;
    assert.equal((await cancel("first")).body.cancelled, false);
  });

  test("a later pass that fails to cancel is an error", async () => {
    comfy.running = [item("pass-2", 0, batchGraph)];
    comfy.history.first = slice();
    comfy.intercept = (call) =>
      call === "POST /api/jobs/pass-2/cancel" ? new Response("boom", { status: 500 }) : undefined;
    assert.equal((await cancel("first")).status, 502);
  });

  test("a later pass is cancelled", async () => {
    comfy.running = [item("pass-2", 0, batchGraph)];
    comfy.pending = [item("other", 1)];
    comfy.history.first = slice();
    assert.equal((await cancel("first")).body.cancelled, true);
    assert.deepEqual(comfy.interrupted, ["pass-2"]);
    assert.equal(comfy.pending.length, 1);
  });

  test("a pass VHS queued while the first was being cancelled is cancelled too", async () => {
    comfy.running = [item("pass-2", 0, batchGraph)];
    comfy.history.first = slice();
    comfy.intercept = (call) => {
      if (call === "POST /api/jobs/pass-2/cancel") {
        comfy.running = [item("pass-3", -1, batchGraph)];
        comfy.history["pass-2"] = slice();
        return Response.json({ cancelled: false });
      }
    };
    assert.equal((await cancel("first")).body.cancelled, true);
    assert.deepEqual(comfy.interrupted, ["pass-3"]);
  });

  describe("on a build without the jobs API", () => {
    beforeEach(() => { comfy.jobsApi = false; comfy.version = "0.3.60"; });

    test("takes a queued prompt out, and interrupts nothing", async () => {
      comfy.running = [item("other")];
      comfy.pending = [item("mine", 1), item("third", 2)];
      assert.equal((await cancel("mine")).body.cancelled, true);
      assert.deepEqual(comfy.pending.map((entry) => entry[1]), ["third"]);
      assert.ok(!comfy.calls.includes("POST /interrupt"));
    });

    test("interrupts the running prompt", async () => {
      comfy.running = [item("mine")];
      assert.equal((await cancel("mine")).body.cancelled, true);
      assert.deepEqual(comfy.interrupted, ["mine"]);
    });

    test("says no for a prompt it does not have", async () => {
      comfy.running = [item("other")];
      assert.equal((await cancel("mine")).body.cancelled, false);
      assert.deepEqual(comfy.interrupted, []);
    });

    test("a prompt that starts as it is being taken out is interrupted", async () => {
      comfy.pending = [item("mine", 1)];
      comfy.intercept = (call) => {
        if (call === "POST /queue") {
          comfy.running = comfy.pending;
          comfy.pending = [];
        }
        return undefined;
      };
      assert.equal((await cancel("mine")).body.cancelled, true);
      assert.deepEqual(comfy.interrupted, ["mine"]);
    });

    test("a failed queue removal, or one that removed nothing, is an error", async () => {
      for (const status of [500, 200]) {
        comfy.pending = [item("mine", 1)];
        comfy.intercept = (call) => (call === "POST /queue" ? new Response("", { status }) : undefined);
        assert.equal((await cancel("mine")).status, 502);
      }
    });

    test("a failed interrupt is an error", async () => {
      comfy.running = [item("mine")];
      comfy.intercept = (call) => (call === "POST /interrupt" ? new Response("", { status: 500 }) : undefined);
      assert.equal((await cancel("mine")).status, 502);
    });

    test("a build that can only interrupt globally is never sent one", async () => {
      comfy.version = "0.3.40";
      comfy.running = [item("other")];
      comfy.pending = [item("mine", 1)];
      assert.equal((await cancel("mine")).body.cancelled, true);
      comfy.running = [item("mine")];
      const refused = await cancel("mine");
      assert.notEqual(refused.status, 200);
      assert.match(refused.body.error ?? "", /0\.3\.57/);
      assert.deepEqual(comfy.interrupted, []);
    });
  });

});
