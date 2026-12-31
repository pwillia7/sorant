import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { FakeComfy } from "./support/comfy";
import { localOnly } from "../scripts/lib/local-only";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { POST as remix } from "@/app/api/remix/route";
import { POST as claim } from "@/app/api/upload/blob/route";
import { hasAudioTrack } from "@/lib/audio-track";
import { FileTooLargeError, IncompleteFileError, readBlob } from "@/lib/read-blob";
import { LARGE_UPLOAD_MAX_BYTES } from "@/lib/upload-limits";

const MB = 1024 * 1024;
const box = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const track = (kind: string) => box("trak", box("mdia", box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from(kind), Buffer.alloc(12)]))));
/** An MP4 with its header after its media, as ffmpeg leaves one. */
const mp4 = (size: number, kinds = ["vide", "soun"]) =>
  new Uint8Array(Buffer.concat([box("ftyp", Buffer.from("isom")), box("mdat", Buffer.alloc(size)), box("moov", Buffer.concat(kinds.map(track)))]));

describe("reading a download", () => {
  const stream = (chunks: Uint8Array[], cancelled?: () => void) => {
    const left = [...chunks];
    return new ReadableStream<Uint8Array>({
      pull: (controller) => (left.length ? controller.enqueue(left.shift()!) : controller.close()),
      cancel: cancelled,
    }, { highWaterMark: 0 });
  };
  const bytes = Uint8Array.from({ length: 9 * MB + 13 }, (_, i) => i % 251);
  const cut = (size: number) => Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));

  test("comes back byte for byte however it was cut up", async () => {
    for (const size of [1000, 65536, 5 * MB, bytes.length]) {
      const blob = await readBlob(stream(cut(size)), new Headers({ "content-type": "video/mp4" }), { maxBytes: 10 * MB });
      assert.equal(blob.type, "video/mp4");
      assert.equal(Buffer.compare(Buffer.from(await blob.arrayBuffer()), Buffer.from(bytes)), 0);
    }
  });

  test("stops at the limit whatever was declared, and lets go of the rest", async () => {
    for (const declared of [undefined, "5"]) {
      let cancelled = false;
      const headers = new Headers(declared ? { "content-length": declared } : {});
      await assert.rejects(readBlob(stream(cut(MB), () => (cancelled = true)), headers, { maxBytes: 2 * MB }), FileTooLargeError);
      assert.ok(cancelled);
    }
    assert.equal((await readBlob(stream([bytes]), new Headers(), { maxBytes: bytes.length })).size, bytes.length);
  });

  test("less than was declared is not the file, unless it was compressed", async () => {
    const headers = { "content-length": String(bytes.length + 1) };
    await assert.rejects(readBlob(stream([bytes]), new Headers(headers), { maxBytes: 10 * MB }), IncompleteFileError);
    assert.equal((await readBlob(stream([bytes]), new Headers({ ...headers, "content-encoding": "gzip" }), { maxBytes: 10 * MB })).size, bytes.length);
  });

  test("a clip's sound is found behind its media without reading it", async () => {
    let read = 0;
    const file = (kinds: string[]) => {
      const blob = new Blob([mp4(8 * MB, kinds)]);
      const slice = blob.slice.bind(blob);
      blob.slice = (from = 0, to = blob.size) => {
        read += Math.min(to, blob.size) - from;
        return slice(from, to);
      };
      return blob;
    };
    assert.equal(await hasAudioTrack(file(["vide", "soun"])), true);
    assert.equal(await hasAudioTrack(file(["vide"])), false);
    assert.ok(read < MB, `${read} bytes read`);
    assert.equal(await hasAudioTrack(new Blob([])), null);
    assert.equal(await hasAudioTrack(new Blob(["not a clip"])), null);
  });
});

describe("POST /api/remix with a file that is not what it said", () => {
  const send = async () => {
    const response = await remix(new Request("http://app.test/api/remix", { method: "POST", body: JSON.stringify({ filename: "clip.mp4" }) }));
    return { status: response.status, body: (await response.json()) as { ref?: string; error?: string } };
  };
  test("cut short, it is an error and nothing is stored; whole, a silent clip is marked", async () => {
    const comfy = new FakeComfy().install();
    const bytes = mp4(1000, ["vide"]);
    comfy.intercept = (call) => (call === "GET /view" ? new Response(bytes.subarray(0, 500), { headers: { "content-length": String(bytes.length) } }) : undefined);
    const { status, body } = await send();
    assert.equal(status, 502);
    assert.match(body.error ?? "", /partway/);
    assert.equal(comfy.files.size, 0);
    comfy.intercept = undefined;
    comfy.files.set("output/clip.mp4", new Blob([bytes], { type: "video/mp4" }));
    assert.equal((await send()).body.ref, "noaudio--clip.mp4");
  });
});

describe("POST /api/upload/blob", () => {
  let server: Server;
  let comfy: FakeComfy;
  let serve: (response: ServerResponse) => void;
  let listed: Array<{ pathname: string; uploadedAt: string }>;
  let deleted: string[][];
  let pages: number;
  let asked: string[];
  const whole = (bytes: Uint8Array, type = "video/mp4") => (response: ServerResponse) =>
    void response.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length }).end(bytes);

  before(async () => {
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const url = new URL(request.url ?? "/", "http://x");
      if (url.pathname.startsWith("/blob-store/")) {
        asked.push(`${url.pathname} ${request.headers.authorization ? "with" : "without"} a token`);
        return serve(response);
      }
      if (url.pathname === "/blob-api/delete") {
        deleted.push((JSON.parse(Buffer.concat(chunks).toString()) as { urls: string[] }).urls);
        return void response.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      }
      if (url.pathname.startsWith("/blob-api")) {
        pages += 1;
        const from = Number(url.searchParams.get("cursor") ?? 0);
        const next = from + Number(url.searchParams.get("limit"));
        const blobs = listed.slice(from, next).map((blob) => ({ ...blob, url: blob.pathname, downloadUrl: "", size: 1, etag: "" }));
        return void response.writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ blobs, hasMore: next < listed.length, cursor: next < listed.length ? String(next) : undefined }));
      }
      response.end("");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await localOnly(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { guardFetch: false });
  });
  after(() => { server.closeAllConnections(); server.close(); });
  beforeEach(() => {
    comfy = new FakeComfy().install();
    [listed, deleted, pages, asked] = [[], [], 0, []];
  });
  const send = async (name = "clip.mp4") => {
    const response = await claim(new Request("http://app.test/api/upload/blob", {
      method: "POST", body: JSON.stringify({ pathname: `uploads/${name}`, name }),
    }));
    return { status: response.status, body: (await response.json()) as { ref?: string; error?: string } };
  };
  const gone = () => deleted.flat().some((url) => url.includes("uploads/clip"));

  test("copies the file across under its name, privately, and deletes it from the store", async () => {
    serve = whole(mp4(5 * MB));
    assert.deepEqual(await send("clip #2.mp4").then(({ status, body }) => [status, body.ref]), [200, "clip #2.mp4"]);
    assert.deepEqual(asked, ["/blob-store/uploads/clip%20%232.mp4 with a token"]);
    assert.equal(comfy.files.get("input/clip #2.mp4")!.size, mp4(5 * MB).length);
    assert.ok(gone());
    serve = whole(mp4(1000, ["vide"]));
    assert.equal((await send()).body.ref, "noaudio--clip.mp4");
  });

  test("a file at the limit goes through", async () => {
    const bytes = mp4(LARGE_UPLOAD_MAX_BYTES - mp4(0).length);
    assert.equal(bytes.length, LARGE_UPLOAD_MAX_BYTES);
    serve = whole(bytes);
    assert.equal((await send()).status, 200);
    assert.equal(comfy.files.get("input/clip.mp4")!.size, LARGE_UPLOAD_MAX_BYTES);
  });

  test("one over the limit is refused, whether or not it says how big it is, and still deleted", async () => {
    let stopped: Promise<void> | undefined;
    serve = (response) => {
      stopped = new Promise((resolve) => response.once("close", () => resolve()));
      response.writeHead(200, { "Content-Type": "video/mp4" });
      const more = () => { while (!response.destroyed && response.write(Buffer.alloc(MB))); };
      response.on("drain", more);
      more();
    };
    const endless = await send();
    assert.equal(endless.status, 400);
    assert.match(endless.body.error ?? "", /100 MB/);
    await stopped;
    assert.ok(gone());

    deleted = [];
    serve = (response) => {
      stopped = new Promise((resolve) => response.once("close", () => resolve()));
      response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": 500 * MB }).write("x");
    };
    assert.equal((await send()).status, 400);
    await stopped;
    assert.ok(gone());
    assert.equal(comfy.files.size, 0);
  });

  test("a store that hangs up partway stores nothing in ComfyUI, and is cleaned up", async () => {
    serve = (response) => {
      response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": 5 * MB });
      response.write(Buffer.alloc(MB), () => response.destroy());
    };
    const { status, body } = await send();
    assert.equal(status, 502);
    assert.match(body.error ?? "", /Try again/);
    assert.equal(comfy.files.size, 0);
    assert.ok(gone());
  });

  test("ComfyUI refusing the copy still cleans up", async () => {
    serve = whole(mp4(1000));
    comfy.intercept = (call) => (call === "POST /upload/image" ? new Response("", { status: 413 }) : undefined);
    assert.equal((await send()).status, 502);
    assert.ok(gone());
  });

  test("abandoned uploads are swept, behind a page of new ones too, and new ones left", async () => {
    serve = whole(mp4(1000));
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    listed = [
      ...Array.from({ length: 150 }, (_, i) => ({ pathname: `uploads/new-${i}`, uploadedAt: at(1) })),
      { pathname: "uploads/old", uploadedAt: at(3) },
    ];
    assert.equal((await send()).status, 200);
    assert.equal(pages, 2);
    assert.deepEqual(deleted.flat().filter((url) => !url.includes("uploads/clip")), ["uploads/old"]);
  });
});
