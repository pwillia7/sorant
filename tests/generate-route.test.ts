import { FakeComfy } from "./support/comfy";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { POST } from "@/app/api/generate/route";
import { NOT_QUEUED_HEADER } from "@/lib/not-queued";
import { WORKFLOWS } from "@/lib/workflows";
import { defaultValuesFor } from "@/lib/workflows/types";

const ID = "0b7e3f0a-52a4-4c1e-9a55-0d6f2c1b7a10";
const workflow = WORKFLOWS.find((entry) => entry.id === "minimax-h3")!;

describe("POST /api/generate", () => {
  let comfy: FakeComfy;
  let queued: Array<{ prompt_id?: string }>;
  let answer: () => Response | Promise<Response>;
  beforeEach(() => {
    comfy = new FakeComfy().install();
    queued = [];
    answer = () => Response.json({ prompt_id: queued.at(-1)?.prompt_id ?? "theirs", number: 1, node_errors: {} });
    comfy.intercept = (call, body) => {
      if (call === "POST /prompt") {
        queued.push(body as { prompt_id?: string });
        return answer();
      }
      if (call.startsWith("GET /object_info")) return Response.json({});
      if (call === "POST /free") return new Response(null, { status: 200 });
      return undefined;
    };
  });
  const send = async (extra: object = {}) => {
    const response = await POST(new Request("http://app.test/api/generate", {
      method: "POST",
      body: JSON.stringify({ workflowId: workflow.id, params: { ...defaultValuesFor(workflow as never), prompt: "a boat" }, ...extra }),
    }));
    return { status: response.status, unsent: response.headers.has(NOT_QUEUED_HEADER), body: (await response.json()) as { promptId?: string } };
  };

  test("queues under the id the browser chose", async () => {
    assert.equal((await send({ promptId: ID })).body.promptId, ID);
    assert.deepEqual(queued.map((body) => body.prompt_id), [ID]);
  });
  test("a page from before still works without one", async () => {
    assert.equal((await send()).body.promptId, "theirs");
  });
  test("a malformed id is refused, and said not to be queued", async () => {
    const { status, unsent } = await send({ promptId: "../x" });
    assert.deepEqual([status, unsent, queued.length], [400, true, 0]);
  });
  test("ComfyUI refusing the graph is said not to be queued", async () => {
    answer = () => Response.json({ error: { message: "bad" }, node_errors: {} }, { status: 400 });
    assert.equal((await send({ promptId: ID })).unsent, true);
  });
  test("a lost connection or a 5xx once sent is not said to be unqueued", async () => {
    answer = () => new Response("bad gateway", { status: 502 });
    assert.equal((await send({ promptId: ID })).unsent, false);
    answer = () => Promise.reject(new TypeError("fetch failed"));
    assert.equal((await send({ promptId: ID })).unsent, false);
  });
});
