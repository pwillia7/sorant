/**
 * A ComfyUI made of plain objects, behind `fetch`, for driving the real route
 * handlers. Nothing here opens a connection: a path it does not know fails the
 * test that asked for it.
 */
process.env.COMFY_URL = "http://comfy.test";
delete process.env.COMFY_API_TOKEN;
delete process.env.APP_ACCESS_TOKEN;

type Item = [number, string, unknown, unknown, unknown];

export const item = (promptId: string, number = 0, graph: unknown = {}, extra: unknown = {}): Item => [
  number,
  promptId,
  graph,
  extra,
  [],
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export class FakeComfy {
  running: Item[] = [];
  pending: Item[] = [];
  history: Record<string, unknown> = {};
  /** Whether this build has POST /api/jobs/{id}/cancel. */
  jobsApi = true;
  version = "0.46.0";
  /** "GET /queue"-style log of everything asked. */
  calls: string[] = [];
  /** Prompt ids an interrupt landed on. */
  interrupted: string[] = [];
  /** Its disk: "output/latents/x.latent" to what is in it. */
  files = new Map<string, Blob>();
  /** Every graph queued, by prompt id. */
  prompts = new Map<string, Record<string, { class_type: string; inputs: Record<string, unknown> }>>();
  /** Answer a call instead of the behaviour below; undefined falls through. */
  intercept?: (call: string, body: unknown, url: URL) => Response | Promise<Response> | undefined;

  install(): this {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const call = `${init?.method ?? "GET"} ${url.pathname}`;
      this.calls.push(call);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const form = init?.body instanceof FormData ? init.body : undefined;
      return (await this.intercept?.(call, form ?? body, url)) ?? this.answer(call, url, body, form);
    }) as typeof fetch;
    return this;
  }

  /** What stopping the running prompt leaves in ComfyUI's history. */
  protected interrupt(promptId: string) {
    this.interrupted.push(promptId);
    const was = this.running.find((entry) => entry[1] === promptId);
    this.running = this.running.filter((entry) => entry[1] !== promptId);
    this.history[promptId] = entry({ graph: was?.[2], ended: "interrupted" });
  }

  /** What ComfyUI says to one request. */
  protected answer(call: string, url: URL, body: Record<string, unknown> | undefined, form?: FormData): Response {
    if (call === "GET /queue") {
      return json({ queue_running: this.running, queue_pending: this.pending });
    }
    if (call === "GET /history") return json(this.history);
    if (call.startsWith("GET /history/")) {
      const id = decodeURIComponent(url.pathname.split("/").pop()!);
      return json(id in this.history ? { [id]: this.history[id] } : {});
    }
    if (call === "GET /system_stats") return json({ system: { comfyui_version: this.version } });
    if (call === "POST /queue") {
      const doomed = (body?.delete ?? []) as string[];
      this.pending = this.pending.filter((entry) => !doomed.includes(entry[1]));
      return new Response(null, { status: 200 });
    }
    if (call === "POST /interrupt") {
      // Before 0.3.57 the body is not read, and whatever is running stops.
      const [, minor, patch] = this.version.split(".").map(Number);
      const targeted = minor > 3 || patch >= 57;
      for (const entry of [...this.running]) {
        if (!targeted || entry[1] === body?.prompt_id) this.interrupt(entry[1]);
      }
      return new Response(null, { status: 200 });
    }
    if (call === "GET /view" || call === "HEAD /view") {
      const [type, subfolder, filename] = ["type", "subfolder", "filename"].map((key) => url.searchParams.get(key));
      const file = this.files.get([type, subfolder, filename].filter(Boolean).join("/"));
      return file
        ? new Response(file, { headers: { "Content-Type": file.type || "application/octet-stream", "Content-Length": String(file.size) } })
        : new Response("", { status: 404 });
    }
    if (call === "POST /upload/image") {
      const file = form!.get("image") as File;
      this.files.set(`input/${file.name}`, file);
      return json({ name: file.name, subfolder: "", type: "input" });
    }
    if (call.startsWith("GET /object_info/")) return json({});
    if (call === "POST /free") return new Response(null, { status: 200 });
    if (call === "POST /prompt") {
      const id = String(body?.prompt_id);
      this.prompts.set(id, body?.prompt as never);
      this.running.push(item(id, this.prompts.size, body?.prompt));
      return json({ prompt_id: id, number: this.prompts.size, node_errors: {} });
    }
    const cancel = /^POST \/api\/jobs\/([^/]+)\/cancel$/.exec(call);
    if (cancel) {
      if (!this.jobsApi) return new Response("404: Not Found", { status: 404 });
      const id = cancel[1];
      const live = [...this.running, ...this.pending].some((entry) => entry[1] === id);
      this.pending = this.pending.filter((entry) => entry[1] !== id);
      if (this.running.some((entry) => entry[1] === id)) this.interrupt(id);
      return json({ cancelled: live });
    }
    throw new Error(`Unexpected ComfyUI call: ${call}`);
  }
}

/** One history entry, as ComfyUI records it. */
export function entry({
  graph = {},
  outputs = {},
  ended = "success",
}: {
  graph?: unknown;
  outputs?: Record<string, unknown>;
  ended?: "success" | "error" | "interrupted";
}) {
  const last = {
    success: ["execution_success", { timestamp: 1000 }],
    error: ["execution_error", { exception_message: "Out of memory", node_type: "KSampler", node_id: "3" }],
    interrupted: ["execution_interrupted", { node_id: "3", node_type: "KSampler", timestamp: 1000 }],
  }[ended];
  return {
    prompt: [0, "id", graph, {}, []],
    outputs,
    status: {
      status_str: ended === "success" ? "success" : "error",
      completed: ended === "success",
      messages: [["execution_start", {}], last],
    },
  };
}

export const file = (filename: string, type = "output", subfolder = "") => ({ filename, subfolder, type });
