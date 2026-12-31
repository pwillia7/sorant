import { FakeComfy } from "./support/comfy";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { GET } from "@/app/api/outputs/route";

/** An MP4 that is only a header: `moov` holding an `mvhd` of five seconds. */
function header(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(200);
  const view = new DataView(bytes.buffer);
  const box = (at: number, size: number, type: string) => {
    view.setUint32(at, size);
    bytes.set([...type].map((c) => c.charCodeAt(0)), at + 4);
  };
  box(0, 200, "moov");
  box(8, 108, "mvhd");
  view.setUint32(8 + 20, 1000);
  view.setUint32(8 + 24, 5000);
  return bytes;
}

describe("GET /api/outputs?run=, which decides whether a lost upscale is rendered again", () => {
  let comfy: FakeComfy;
  beforeEach(() => { comfy = new FakeComfy().install(); });
  const look = async (head: number, read: () => Response) => {
    comfy.intercept = (call) =>
      call === "HEAD /view" ? new Response(null, { status: head }) : call === "GET /view" ? read() : undefined;
    const response = await GET(new Request("http://app.test/api/outputs?run=video/upscale_1"));
    return { status: response.status, files: ((await response.json()) as { files?: unknown[] }).files };
  };

  test("a finished file is found", async () => {
    assert.equal((await look(200, () => new Response(header(), { status: 206 }))).files?.length, 2);
  });
  test("no file, and one a run died writing, are both an empty answer", async () => {
    assert.deepEqual(await look(404, () => new Response(null, { status: 404 })), { status: 200, files: [] });
    assert.deepEqual(await look(200, () => new Response(null, { status: 416 })), { status: 200, files: [] });
  });
  test("a file that could not be read is an error, not an empty answer", async () => {
    assert.equal((await look(200, () => new Response("", { status: 500 }))).status, 502);
    assert.equal((await look(500, () => new Response("", { status: 500 }))).status, 502);
  });
});
