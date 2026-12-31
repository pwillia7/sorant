/**
 * What this app costs the ComfyUI machine and its own functions: requests by
 * endpoint, bytes each way, how long a poll takes, and peak memory.
 *
 *   pnpm bench:traffic                 # a table
 *   pnpm bench:traffic --json out.json # and the numbers
 *
 * Everything is synthetic. The real route handlers run against an HTTP server
 * in another process standing in for ComfyUI and the Blob store, so nothing
 * reaches a GPU or a paid service. Each request to it waits DELAY_MS, a stand-in
 * for the network: durations compare two versions of the code, and are not what
 * anyone will see.
 *
 * The memory half reads /proc, so it needs Linux.
 *
 * It asks for what the current page asks for. A route that does not know a
 * field ignores it, so copied into an older checkout this measures that one.
 */
import { fork, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { localOnly } from "./lib/local-only";

const DELAY_MS = 20;
const MB = 1024 * 1024;
const CHUNK = Buffer.alloc(64 * 1024, 7);

/* ---------- the stand-in for ComfyUI and Blob ---------- */

interface Scenario {
  running?: unknown[][];
  pending?: unknown[][];
  history?: Record<string, unknown>;
  /** The size of any clip, and of the two halves of any tail. */
  clipBytes?: number;
  tailBytes?: [number, number];
}

const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const track = (kind: string) => box("trak", box("mdia", box("hdlr", Buffer.alloc(8), Buffer.from(kind), Buffer.alloc(12))));
/** An MP4 as ffmpeg writes one: the header last, so finding it means getting past the media. */
function mp4Ends(size: number): [Buffer, Buffer] {
  const start = box("ftyp", Buffer.from("isomiso2"));
  const moov = box("moov", box("mvhd", Buffer.alloc(100)), track("vide"), track("soun"));
  const mdat = Buffer.alloc(8);
  mdat.writeUInt32BE(size - start.length - moov.length);
  mdat.write("mdat", 4, "latin1");
  return [Buffer.concat([start, mdat]), moov];
}

function standIn() {
  let scenario: Scenario = {};
  let calls: Record<string, { count: number; sent: number; received: number }> = {};
  let open = 0;
  let mostOpen = 0;

  const endpoint = (method: string, url: URL) => {
    const path = url.pathname
      .replace(/^\/history\/.+/, "/history/{id}")
      .replace(/^\/blob-store\/.+/, "/blob-store/{file}");
    const file = url.searchParams.get("filename");
    return `${method} ${path}${file ? (file.endsWith(".latent") ? " (tail)" : " (clip)") : ""}${url.searchParams.has("max_items") ? "?max_items" : ""}`;
  };

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://stand.in");
    if (url.pathname.startsWith("/__")) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (url.pathname === "/__set") scenario = JSON.parse(Buffer.concat(chunks).toString()) as Scenario;
      const body = JSON.stringify({ calls, mostOpen });
      if (url.pathname === "/__set" || url.pathname === "/__reset") {
        calls = {};
        mostOpen = 0;
      }
      return void response.end(body);
    }

    open += 1;
    mostOpen = Math.max(mostOpen, open);
    let received = 0;
    // An upload's name is in its first part, before the bytes.
    let name = "";
    for await (const chunk of request) {
      if (!name) name = /filename="([^"]+)"/.exec((chunk as Buffer).toString("latin1"))?.[1] ?? "";
      received += (chunk as Buffer).length;
    }
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS));

    let key = endpoint(request.method ?? "GET", url);
    if (url.pathname === "/upload/image") key += name.endsWith(".latent") ? " (tail)" : " (clip)";
    const call = (calls[key] ??= { count: 0, sent: 0, received: 0 });
    call.count += 1;
    call.received += received;
    response.on("close", () => (open -= 1));

    const json = (value: unknown) => {
      const text = JSON.stringify(value);
      call.sent += Buffer.byteLength(text);
      response.writeHead(200, { "Content-Type": "application/json" }).end(text);
    };
    const file = async (size: number, type: string, video: boolean) => {
      call.sent += size;
      response.writeHead(200, { "Content-Type": type, "Content-Length": size });
      const [start, end] = video ? mp4Ends(size) : [Buffer.alloc(0), Buffer.alloc(0)];
      response.write(start);
      for (let left = size - start.length - end.length; left > 0; left -= CHUNK.length) {
        if (!response.write(left < CHUNK.length ? CHUNK.subarray(0, left) : CHUNK)) {
          await new Promise((resolve) => response.once("drain", resolve));
        }
      }
      response.end(end);
    };

    if (url.pathname === "/queue") return json({ queue_running: scenario.running ?? [], queue_pending: scenario.pending ?? [] });
    if (url.pathname === "/history") {
      const recent = Object.entries(scenario.history ?? {}).slice(-Number(url.searchParams.get("max_items")));
      return json(Object.fromEntries(recent));
    }
    if (url.pathname.startsWith("/history/")) {
      const id = url.pathname.slice("/history/".length);
      const found = scenario.history?.[id];
      return json(found ? { [id]: found } : {});
    }
    if (url.pathname === "/view") {
      const wanted = url.searchParams.get("filename") ?? "";
      if (!wanted.endsWith(".latent")) return file(scenario.clipBytes ?? MB, "video/mp4", true);
      return file(scenario.tailBytes![wanted.includes("video") ? 0 : 1], "application/octet-stream", false);
    }
    if (url.pathname === "/upload/image") return json({ name, subfolder: "", type: "input" });
    if (url.pathname.startsWith("/blob-store/")) return file(scenario.clipBytes ?? MB, "video/mp4", true);
    if (url.pathname.startsWith("/blob-api")) return json({ blobs: [], hasMore: false });
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1", () => process.send!({ port: (server.address() as AddressInfo).port }));
  process.on("disconnect", () => process.exit(0));
}

/* ---------- the app's side ---------- */

const pointAt = (port: number) => {
  process.env.COMFY_URL = `http://127.0.0.1:${port}`;
  return localOnly(process.env.COMFY_URL);
};

const post = (path: string, body: object) =>
  new Request(`http://app.test${path}`, { method: "POST", body: JSON.stringify(body) });

/** One file through one route, in a process of its own so its peak is its own. */
async function memoryCase(port: number, route: "claim" | "remix") {
  await pointAt(port);
  const { POST } = route === "claim" ? await import("@/app/api/upload/blob/route") : await import("@/app/api/remix/route");
  const send = () =>
    POST(route === "claim"
      ? post("/api/upload/blob", { pathname: "uploads/clip.mp4", name: "clip.mp4" })
      : post("/api/remix", { filename: "clip.mp4", type: "output" }));
  const control = (path: string, body?: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body });
  // Everything loaded and warm before the file that is measured.
  await control("/__set", JSON.stringify({ clipBytes: MB }));
  await (await send()).json();
  await control("/__set", process.env.BENCH_SCENARIO);
  globalThis.gc?.();
  await new Promise((resolve) => setTimeout(resolve, 50));

  // The kernel's own high-water mark, which misses no spike between samples,
  // set back to now: it starts out as the parent's.
  writeFileSync("/proc/self/clear_refs", "5");
  const residentMb = (field: "VmRSS" | "VmHWM") =>
    Number(new RegExp(`${field}:\\s+(\\d+) kB`).exec(readFileSync("/proc/self/status", "utf8"))![1]) / 1024;
  const before = residentMb("VmRSS");
  const startedAt = performance.now();
  const response = await send();
  const body = (await response.json()) as { ref?: string };
  const ms = performance.now() - startedAt;
  if (!body.ref) throw new Error(`The route answered ${response.status}: ${JSON.stringify(body)}`);
  process.send?.({ peak: (residentMb("VmHWM") - before) * MB, ms });
  process.disconnect?.();
}

const start = (role: string[], env: Record<string, string> = {}): ChildProcess =>
  fork(__filename, role, { execArgv: [...process.execArgv, "--expose-gc"], env: { ...process.env, ...env } });
const told = <T,>(child: ChildProcess) =>
  new Promise<T>((resolve, reject) => {
    child.once("message", (message) => resolve(message as T));
    child.once("exit", (code) => reject(new Error(`A benchmark process ended early (${code}).`)));
  });
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

interface Row {
  name: string;
  calls: Record<string, { count: number; sent: number; received: number }>;
  requests: number;
  fromComfy: number;
  toComfy: number;
  mostAtOnce: number;
  ms: number;
}

async function main() {
  const server = start(["stand-in"]);
  const { port } = await told<{ port: number }>(server);
  await pointAt(port);
  const { GET } = await import("@/app/api/status/route");
  const { POST: remix } = await import("@/app/api/remix/route");
  const { WORKFLOWS } = await import("@/lib/workflows");
  const { chainWindows } = await import("@/lib/workflows/chain");
  const control = async (path: string, scenario?: Scenario) =>
    (await (await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST", body: scenario && JSON.stringify(scenario),
    })).json()) as Pick<Row, "calls"> & { mostOpen: number };

  // Real graphs, since how much a queue or a history weighs is mostly graphs.
  const graph = WORKFLOWS.find((workflow) => workflow.id === "minimax-h3-ref2v")!.graph;
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const item = (n: number, of: unknown = graph) => [n, id(n), of, {}, []];
  const ended = (of: unknown, outputs: object) => ({
    prompt: [0, "", of, {}, []], outputs,
    status: { status_str: "success", completed: true, messages: [["execution_success", { timestamp: 1 }]] },
  });
  const done = (n: number) => ended(graph, { 130: { gifs: [{ filename: `clip_${n}.mp4`, subfolder: "", type: "output" }] } });
  const batched = (run: number) => ({
    a: { class_type: "VHS_BatchManager", inputs: {} },
    b: { class_type: "VHS_VideoCombine", inputs: { filename_prefix: `video/upscale_${run}` } },
    ...graph,
  });
  const slice = (run: number) => ended(batched(run), { b: { unfinished_batch: [true] } });
  const others = Object.fromEntries(Array.from({ length: 60 }, (_, n) => [id(900 + n), done(900 + n)]));
  const range = (count: number, from = 0) => Array.from({ length: count }, (_, n) => from + n);

  const poll = async (name: string, scenario: Scenario, ids: string[]): Promise<Row> => {
    await control("/__set", scenario);
    const once = async () => {
      const chunks: string[][] = [];
      for (let from = 0; from < ids.length; from += 25) chunks.push(ids.slice(from, from + 25));
      const startedAt = performance.now();
      await Promise.all(chunks.map(async (chunk) => {
        const response = await GET(new Request(`http://app.test/api/status?promptIds=${chunk.join(",")}`));
        const { statuses } = (await response.json()) as { statuses: Record<string, { state: string }> };
        for (const each of chunk) if (!statuses[each] || statuses[each].state === "unknown") throw new Error(`${name}: no answer for ${each}`);
      }));
      return performance.now() - startedAt;
    };
    await once();
    await control("/__reset");
    const times = [await once()];
    const { calls, mostOpen } = await control("/__reset");
    for (let again = 0; again < 14; again += 1) times.push(await once());
    return row(name, calls, mostOpen, median(times));
  };
  const row = (name: string, calls: Row["calls"], mostAtOnce: number, ms: number): Row => {
    const all = Object.values(calls);
    const sum = (field: "count" | "sent" | "received") => all.reduce((total, call) => total + call[field], 0);
    return { name, calls, requests: sum("count"), fromComfy: sum("sent"), toComfy: sum("received"), mostAtOnce, ms };
  };

  const live = (count: number): Scenario => ({
    running: [item(0)], pending: range(count - 1, 1).map((n) => item(n)).reverse(), history: others,
  });
  const batches = 4;
  const rows: Row[] = [];
  for (const count of [1, 25, 38]) rows.push(await poll(`${count} active`, live(count), range(count).map(id)));
  rows.push(await poll("25 finished", { history: { ...others, ...Object.fromEntries(range(25).map((n) => [id(n), done(n)])) } }, range(25).map(id)));
  rows.push(await poll(`${batches} VHS runs between passes`, {
    running: [item(100, batched(0))], pending: range(batches - 1, 1).map((run) => item(100 + run, batched(run))),
    history: { ...others, ...Object.fromEntries(range(batches).map((run) => [id(run), slice(run)])) },
  }, range(batches).map(id)));
  rows.push(await poll(`${batches} VHS runs completed`, {
    history: {
      ...others,
      ...Object.fromEntries(range(batches).map((run) => [id(run), slice(run)])),
      ...Object.fromEntries(range(batches).map((run) => [id(100 + run), ended(batched(run), { b: { gifs: [{ filename: `up_${run}.mp4`, subfolder: "", type: "output" }] } })])),
    },
  }, range(batches).map(id)));

  // Eight minutes, the longest clip Remix takes, in continuous parts.
  const windows = chainWindows(480, true);
  const tail = (part: string, n: number) => ({ latents: [{ filename: `h3_tail_${part}_${n}_.latent`, subfolder: "latents", type: "output" }] });
  const parts = range(windows.length);
  await control("/__set", {
    clipBytes: 8 * MB, tailBytes: [1.9 * MB, 0.1 * MB].map(Math.round) as [number, number],
    history: Object.fromEntries(parts.map((n) => [id(n), ended(graph, { "tail:save_video": tail("video", n), "tail:save_audio": tail("audio", n) })])),
  });
  const handOver = async (name: string, extra: object) => {
    await control("/__reset");
    const startedAt = performance.now();
    for (const n of parts.slice(0, -1)) {
      const response = await remix(post("/api/remix", { filename: `clip_${n}.mp4`, type: "output", tailOf: id(n), ...extra }));
      const body = (await response.json()) as { tail?: string | null };
      if (!body.tail) throw new Error(`${name}: part ${n} handed no tail on`);
    }
    const ms = performance.now() - startedAt;
    const { calls, mostOpen } = await control("/__reset");
    rows.push(row(name, calls, mostOpen, ms));
  };
  await handOver(`8 min continuous remix, ${windows.length - 1} hand-offs`, { tailOnly: true });
  await handOver(`${windows.length - 1} Extend hand-offs (needs the video)`, {});

  const memory: Array<{ name: string; peak: number; ms: number }> = [];
  for (const [route, size] of [["claim", 5], ["claim", 100], ["remix", 8], ["remix", 250]] as const) {
    const runs: Array<{ peak: number; ms: number }> = [];
    for (let again = 0; again < 5; again += 1) {
      runs.push(await told(start(["memory", route, String(port)], { BENCH_SCENARIO: JSON.stringify({ clipBytes: size * MB }) })));
    }
    memory.push({ name: `${route === "claim" ? "Blob claim" : "Remix copy"}, ${size} MB`, peak: median(runs.map((run) => run.peak)), ms: median(runs.map((run) => run.ms)) });
  }
  server.disconnect?.();

  const mb = (bytes: number) => (bytes / MB).toFixed(2);
  console.log(`Synthetic: every request to the stand-in waits ${DELAY_MS} ms.\n`);
  console.log("| Case | Requests | MB from ComfyUI | MB to ComfyUI | Most at once | ms |\n|---|---|---|---|---|---|");
  for (const r of rows) console.log(`| ${r.name} | ${r.requests} | ${mb(r.fromComfy)} | ${mb(r.toComfy)} | ${r.mostAtOnce} | ${r.ms.toFixed(0)} |`);
  console.log("\n| Case | Endpoint | Requests | MB from | MB to |\n|---|---|---|---|---|");
  for (const r of rows) for (const [name, call] of Object.entries(r.calls)) console.log(`| ${r.name} | ${name} | ${call.count} | ${mb(call.sent)} | ${mb(call.received)} |`);
  console.log("\n| One file | Peak memory over idle, MB | ms |\n|---|---|---|");
  for (const m of memory) console.log(`| ${m.name} | ${mb(m.peak)} | ${m.ms.toFixed(0)} |`);
  const out = process.argv.indexOf("--json");
  if (out > 0) writeFileSync(process.argv[out + 1], JSON.stringify({ delayMs: DELAY_MS, rows, memory }, null, 2));
}

const [role, ...rest] = process.argv.slice(2);
if (role === "stand-in") standIn();
else if (role === "memory") void memoryCase(Number(rest[1]), rest[0] as "claim" | "remix");
else void main().catch((error) => { console.error(error); process.exit(1); });
