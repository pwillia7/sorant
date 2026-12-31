/**
 * A ComfyUI on a real port, for driving the app over real HTTP: the release
 * tests, the browser tests, and the GPU benchmark's own.
 *
 * It answers like `FakeComfy` and adds what that leaves out: one run at a time
 * with the rest queued behind it, a token, a restart, and a line that drops.
 * Nothing happens by itself. A run ends when a test says so, so no test waits
 * on a clock.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import requirements from "../../machine-requirements.json";
import { entry, FakeComfy, file, item } from "./comfy";

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
type Fault = "drop" | number;

/** Every class and model file this version of the app needs, so nothing reads as missing. */
function schemaOf(cls: string) {
  if (!(cls in requirements.classes)) return {};
  const required: Record<string, unknown> = {};
  for (const [name, { loader, input }] of Object.entries(requirements.models)) {
    if (loader === cls) ((required[input] ??= [[]]) as string[][])[0].push(name);
  }
  return { [cls]: { input: { required } } };
}

export class ComfyServer extends FakeComfy {
  /** The token it asks for; none by default. */
  token?: string;
  /** Prompt ids in the order they were queued, whatever became of them. */
  submitted: string[] = [];
  /** Whether a cancel is refused: ComfyUI answers, and the run goes on. */
  refuseCancel = false;
  /** Whether it queues under an id of its own, as one too old to take ours does. */
  ownIds = false;
  /** Takes a prompt, and drops the line before saying so. */
  losesAnswer = false;
  private faults: Array<{ match: RegExp; fault: Fault; left: number }> = [];
  private server?: Server;
  url = "";

  async listen(): Promise<this> {
    this.server = createServer((request, response) => void this.serve(request, response));
    await new Promise<void>((done) => this.server!.listen(0, "127.0.0.1", done));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async close() {
    this.server?.closeAllConnections();
    await new Promise((done) => this.server?.close(done));
  }
  /** As it was when it started. Its port stays. */
  reset() {
    Object.assign(this, { running: [], pending: [], history: {}, calls: [], interrupted: [], submitted: [], faults: [], refuseCancel: false, ownIds: false, losesAnswer: false, token: undefined, jobsApi: true, intercept: undefined, version: "0.46.0" });
    this.files.clear();
    this.prompts.clear();
  }

  /** The next `times` requests matching get this instead of an answer. */
  fail(match: RegExp, fault: Fault, times = Infinity) {
    this.faults.push({ match, fault, left: times });
  }
  recover() {
    this.faults = [];
  }
  /** It comes back with its files and nothing else. */
  restart() {
    Object.assign(this, { running: [], pending: [], history: {} });
  }

  graphOf = (id: string) => this.prompts.get(id) as Graph;
  isLive = (id: string) => [...this.running, ...this.pending].some((one) => one[1] === id);

  /** End a run, with what its nodes saved, and start the next. */
  end(id: string, outputs: Record<string, unknown>, ended: "success" | "error" | "interrupted" = "success") {
    if (!this.isLive(id)) throw new Error(`${id} is not queued or running`);
    this.running = this.running.filter((one) => one[1] !== id);
    this.pending = this.pending.filter((one) => one[1] !== id);
    this.history[id] = entry({ graph: this.graphOf(id), outputs, ended });
    this.start();
  }
  /** End a run with one video saved, and return its name. */
  finish(id: string, name = `take_${this.submitted.indexOf(id) + 1}_00001_.mp4`): string {
    const graph = this.graphOf(id);
    const savers = Object.keys(graph).filter((node) => /SaveVideo|VHS_VideoCombine|SaveImage|SaveAudio/.test(graph[node].class_type));
    const saver = savers[0] ?? "save";
    this.files.set(`output/video/${name}`, new Blob(["not really a video"], { type: "video/mp4" }));
    this.end(id, { ...this.tails(id, graph), [saver]: { gifs: [file(name, "output", "video")] } });
    return name;
  }
  /** The latent tails an H3 run saves beside its clip. */
  private tails(id: string, graph: Graph) {
    return Object.fromEntries(
      Object.keys(graph).filter((node) => node.startsWith("tail:save_")).map((node) => {
        const name = `h3_tail_${node.slice("tail:save_".length)}_${this.submitted.indexOf(id) + 1}_.latent`;
        this.files.set(`output/latents/${name}`, new Blob([id]));
        return [node, { latents: [file(name, "output", "latents")] }];
      }),
    );
  }
  private start() {
    if (this.running.length === 0 && this.pending.length > 0) this.running.push(this.pending.shift()!);
  }

  protected override interrupt(id: string) {
    super.interrupt(id);
    this.start();
  }
  protected override answer(call: string, url: URL, body: Record<string, unknown> | undefined, form?: FormData): Response {
    if (call === "POST /prompt") {
      const id = this.ownIds ? crypto.randomUUID() : String(body?.prompt_id ?? crypto.randomUUID());
      this.submitted.push(id);
      this.prompts.set(id, body?.prompt as Graph);
      const queued = item(id, this.submitted.length, body?.prompt, { client_id: body?.client_id });
      if (body?.front) this.pending.unshift(queued);
      else this.pending.push(queued);
      this.start();
      return Response.json({ prompt_id: id, number: this.submitted.length, node_errors: {} });
    }
    if (this.refuseCancel && /cancel$|^POST \/(interrupt|queue)$/.test(call)) return Response.json({ cancelled: false });
    const cls = /^GET \/object_info\/(.+)$/.exec(call)?.[1];
    if (cls) return Response.json(schemaOf(decodeURIComponent(cls)));
    if (call === "GET /vercel_ai_gateway/status") return Response.json({ version: "1.1.0", credentials_configured: true });
    return super.answer(call, url, body, form);
  }

  private async serve(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", this.url);
    const call = `${request.method} ${url.pathname}`;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    this.calls.push(call);

    const fault = this.faults.find((one) => one.left > 0 && one.match.test(call));
    if (fault) {
      fault.left -= 1;
      if (fault.fault === "drop") return void request.socket.destroy();
      return void response.writeHead(fault.fault, { "Content-Type": "application/json" }).end("{}");
    }
    if (this.token && request.headers.authorization !== `Bearer ${this.token}`) {
      return void response.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"Authentication required."}');
    }
    const bytes = Buffer.concat(chunks);
    const type = request.headers["content-type"] ?? "";
    let answer: Response;
    try {
      const form = type.startsWith("multipart/")
        ? await new Response(bytes, { headers: { "Content-Type": type } }).formData()
        : undefined;
      const body = !form && bytes.length > 0 ? JSON.parse(bytes.toString()) : undefined;
      answer = (await this.intercept?.(call, form ?? body, url)) ?? this.answer(call, url, body, form);
    } catch (error) {
      answer = Response.json({ error: String(error) }, { status: 404 });
    }
    if (this.losesAnswer && call === "POST /prompt") return void request.socket.destroy();
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(request.method === "HEAD" ? undefined : Buffer.from(await answer.arrayBuffer()));
  }
}
