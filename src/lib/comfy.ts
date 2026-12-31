/**
 * Thin client for the ComfyUI HTTP API.
 *
 * Every call runs server-side. The browser never talks to ComfyUI directly:
 * the instance is plain HTTP, and an HTTPS page is not allowed to call an
 * http:// origin, so all traffic is proxied through our route handlers.
 */

import { compareVersions, parseVersion } from "./comfy-version";
import { comfyApiToken, comfyAuthHeaders, comfyUrl } from "./env";

/** A node in ComfyUI's "API format" graph, as exported by Save (API Format). */
export interface ComfyNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
}

/** API-format graph: node id -> node. */
export type ComfyGraph = Record<string, ComfyNode>;

/** A single produced file as ComfyUI reports it in history outputs. */
export interface ComfyFileRef {
  filename: string;
  subfolder: string;
  type: string;
  format?: string;
}

export interface QueuePromptResult {
  prompt_id: string;
  number: number;
  node_errors: Record<string, unknown>;
}

export interface ComfyHistoryEntry {
  prompt: unknown;
  outputs: Record<string, Record<string, ComfyFileRef[] | undefined>>;
  status?: {
    completed: boolean;
    status_str: string;
    messages?: unknown[];
  };
}

export interface ComfyQueue {
  queue_running: unknown[][];
  queue_pending: unknown[][];
}

export class ComfyError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: unknown,
    /** What ComfyUI itself answered, where it did: `status` is what we answer. */
    readonly upstream?: number,
  ) {
    super(message);
    this.name = "ComfyError";
  }
}

/** Raised when ComfyUI-Login rejects our token. A server misconfiguration. */
export class ComfyAuthError extends ComfyError {
  constructor(message: string) {
    // Deliberately surfaced as 502, not 401. A 401 from our own API means the
    // caller's APP_ACCESS_TOKEN is wrong, and the UI reacts by clearing it and
    // showing the token gate. This failure is ours to fix, not the user's.
    super(message, 502);
    this.name = "ComfyAuthError";
  }
}

async function comfyFetch(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const { timeoutMs = 20_000, ...rest } = init;
  const url = `${comfyUrl()}${path}`;

  let response: Response;
  try {
    response = await fetch(url, {
      ...rest,
      headers: { ...comfyAuthHeaders(), ...(rest.headers ?? {}) },
      signal: rest.signal ?? AbortSignal.timeout(timeoutMs),
      cache: "no-store",
      // Do not chase a redirect to a login page — following it would return
      // 200 with HTML and surface as an unintelligible JSON parse error.
      redirect: "manual",
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ComfyError(
      `Could not reach ComfyUI at ${comfyUrl()} (${reason}). Check the machine is on and the port is reachable from the internet.`,
      502,
      cause,
    );
  }

  // A redirect on an API call means a login wall stood in front of it.
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location") ?? "";
    await response.body?.cancel();
    throw new ComfyAuthError(
      `ComfyUI redirected ${path} to ${location || "a login page"} instead of answering. ` +
        "That means the request was not authenticated — check COMFY_API_TOKEN.",
    );
  }

  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new ComfyAuthError(
      comfyApiToken()
        ? "ComfyUI rejected the API token. Check COMFY_API_TOKEN matches the token printed in the ComfyUI console — and that every $ is escaped as \\$ in .env.local."
        : "ComfyUI requires authentication but COMFY_API_TOKEN is not set. Add the token that the ComfyUI-Login node printed to its console.",
    );
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new ComfyError(
      `ComfyUI returned ${response.status} for ${path}${body ? `: ${body.slice(0, 500)}` : ""}`,
      response.status === 404 ? 404 : 502,
      body,
      response.status,
    );
  }

  return response;
}

async function comfyJson<T>(
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const response = await comfyFetch(path, init);

  // A 200 carrying HTML is the other shape a login wall takes. Catch it here
  // rather than letting JSON.parse produce "Unexpected token <".
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("json")) {
    const preview = (await response.text().catch(() => "")).slice(0, 200);
    if (preview.trimStart().startsWith("<")) {
      throw new ComfyAuthError(
        `ComfyUI returned an HTML page for ${path} instead of JSON, which usually means a login page. Check COMFY_API_TOKEN.`,
      );
    }
    throw new ComfyError(
      `ComfyUI returned ${contentType || "an unknown content type"} for ${path} instead of JSON.`,
      502,
      preview,
    );
  }

  return (await response.json()) as T;
}

/** Submit a graph for execution. Returns the prompt id used to track it. */
export async function queuePrompt(
  graph: ComfyGraph,
  clientId: string,
  /** Ahead of everything pending — never ahead of what is already running. */
  {
    front = false,
    promptId,
  }: {
    front?: boolean;
    /**
     * The id to queue it under, a lowercase UUID; ComfyUI makes one up
     * otherwise. Only a name: sending it twice queues it twice.
     */
    promptId?: string;
  } = {},
): Promise<QueuePromptResult> {
  const result = await comfyJson<QueuePromptResult>("/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: graph,
      client_id: clientId,
      ...(front ? { front: true } : {}),
      ...(promptId ? { prompt_id: promptId } : {}),
    }),
    timeoutMs: 30_000,
  });

  if (result.node_errors && Object.keys(result.node_errors).length > 0) {
    throw new ComfyError(
      "ComfyUI rejected the workflow. This usually means a model file named in the workflow is missing, or an input is out of range.",
      400,
      result.node_errors,
    );
  }

  return result;
}

/**
 * Ask ComfyUI to drop the models it has loaded and the node outputs it is
 * holding from earlier runs.
 *
 * Not immediate: ComfyUI sets a flag that its worker acts on between prompts.
 * So it lands before the next prompt to start — which is the one about to be
 * queued when nothing is running, and otherwise whatever is next in line.
 */
export async function freeMemory(): Promise<void> {
  await comfyFetch("/free", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ unload_models: true, free_memory: true }),
    timeoutMs: 10_000,
  });
}

export async function getHistoryEntry(
  promptId: string,
  timeoutMs?: number,
): Promise<ComfyHistoryEntry | undefined> {
  const history = await comfyJson<Record<string, ComfyHistoryEntry>>(
    `/history/${encodeURIComponent(promptId)}`,
    { timeoutMs },
  );
  return history[promptId];
}

/** The most recent `count` history entries, keyed by prompt id. */
export async function getHistoryEntries(
  count: number,
  timeoutMs?: number,
): Promise<Record<string, ComfyHistoryEntry>> {
  return comfyJson<Record<string, ComfyHistoryEntry>>(
    `/history?max_items=${count}`,
    { timeoutMs },
  );
}

export async function getQueue(): Promise<ComfyQueue> {
  return comfyJson<ComfyQueue>("/queue");
}

/** Remove a not-yet-started prompt from the pending queue. No-op if running. */
export async function deleteFromQueue(promptId: string): Promise<void> {
  await comfyFetch("/queue", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delete: [promptId] }),
  });
}

/**
 * Interrupt a specific prompt.
 *
 * The prompt_id matters. Without it ComfyUI does a *global* interrupt — it
 * kills whatever happens to be executing, which with a queue is quite possibly
 * not the job the user asked to cancel. Given an id, ComfyUI checks it against
 * the running list first and does nothing if it does not match.
 */
export async function interruptPrompt(promptId: string): Promise<void> {
  await comfyFetch("/interrupt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt_id: promptId }),
  });
}

/** Every live queue item, running first. */
export function queueItems(queue: ComfyQueue): unknown[][] {
  return [...(queue.queue_running ?? []), ...(queue.queue_pending ?? [])];
}

/** Where a prompt is in the queue, or null when it is in neither half. */
function placeInQueue(queue: ComfyQueue, promptId: string): "running" | "pending" | null {
  const has = (items: unknown[][] | undefined) => items?.some((item) => item[1] === promptId);
  return has(queue.queue_running) ? "running" : has(queue.queue_pending) ? "pending" : null;
}

/** The first ComfyUI whose /interrupt reads the prompt id it is sent. */
const TARGETED_INTERRUPT = "0.3.57";

/**
 * Cancel a prompt whatever state it is in. True when ComfyUI took a live one
 * off the queue or was told to stop it, false when it had no such prompt to
 * cancel — finished already, or never heard of. Throws when it could not be
 * asked or did not do it.
 *
 * True is not "stopped": a running prompt ends at the next point ComfyUI looks,
 * and may finish first. Its status is what says how it ended.
 *
 * Newer ComfyUI has a jobs API that handles both states in one idempotent
 * call. Older builds do not, and answer 200 to a removal or an interrupt
 * whether or not it did anything, so there the queue is read to know which one
 * applies, and read again after a removal: the prompt may have started in
 * between, and is then interrupted.
 */
export async function cancelPrompt(promptId: string): Promise<boolean> {
  try {
    const result = await comfyJson<{ cancelled?: boolean }>(
      `/api/jobs/${encodeURIComponent(promptId)}/cancel`,
      { method: "POST", timeoutMs: 20_000 },
    );
    return result?.cancelled === true;
  } catch (error) {
    // Anything other than "this build has no jobs API" is a real failure.
    if (!(error instanceof ComfyError) || error.status !== 404) throw error;
  }

  let place = placeInQueue(await getQueue(), promptId);
  if (place === null) return false;
  if (place === "pending") {
    await deleteFromQueue(promptId);
    place = placeInQueue(await getQueue(), promptId);
    if (place === null) return true;
    if (place === "pending") {
      throw new ComfyError("ComfyUI did not take this run out of its queue.", 502);
    }
  }

  // Before 0.3.57 the prompt id is ignored and whatever is running stops —
  // someone else's render, if this one ended a moment ago.
  const stats = (await systemStats()) as { system?: { comfyui_version?: string } } | null;
  const version = parseVersion(stats?.system?.comfyui_version);
  if (!version || compareVersions(version, parseVersion(TARGETED_INTERRUPT)!) < 0) {
    throw new ComfyError(
      `This ComfyUI cannot stop one running generation without risking another. Update it to ${TARGETED_INTERRUPT} or later, or stop it on the machine itself.`,
      501,
    );
  }
  await interruptPrompt(promptId);
  return true;
}

/**
 * Restart ComfyUI, through ComfyUI-Manager's reboot route — the one way to do
 * it over HTTP. The process exits and starts itself again with the same
 * command line, so whatever it was launched with (a desktop shortcut, a
 * service) brings it back. Its memory starts from nothing: a day of runs grows
 * ComfyUI's RAM to over 30 GB, which slows everything that streams weights.
 *
 * The call often comes back as a dropped connection or a proxy's 502, because
 * the server is already going down. Both count as done. A 404 on both routes
 * means there is no Manager to ask.
 */
export async function restartComfy(): Promise<void> {
  // Manager 3.x serves POST /v2/manager/reboot; older ones GET /manager/reboot.
  // Manager 4.5 (ComfyUI 0.47) answers a POST that is not JSON with a 400 and
  // does not restart, so the POST carries an empty JSON body; older Managers
  // ignore it.
  for (const [path, method] of [["/v2/manager/reboot", "POST"], ["/manager/reboot", "GET"]] as const) {
    try {
      await comfyFetch(
        path,
        method === "POST"
          ? { method, timeoutMs: 15_000, headers: { "Content-Type": "application/json" }, body: "{}" }
          : { method, timeoutMs: 15_000 },
      );
      return;
    } catch (error) {
      if (error instanceof ComfyAuthError) throw error;
      if (error instanceof ComfyError && error.status === 404) continue;
      // Gone mid-answer: the restart has started.
      return;
    }
  }
  throw new ComfyError(
    "This ComfyUI has no ComfyUI-Manager, which is what restarts it over the network. Restart it on the machine itself, or install ComfyUI-Manager.",
    501,
  );
}

export async function systemStats(): Promise<unknown> {
  return comfyJson<unknown>("/system_stats", { timeoutMs: 8_000 });
}

export interface UploadedFile {
  name: string;
  subfolder: string;
  type: string;
}

/**
 * Push a file into ComfyUI's input directory so a LoadImage or LoadVideo node
 * can find it.
 *
 * Those nodes take a filename, not file data, so anything the user supplies has
 * to exist server-side before the prompt is queued.
 *
 * The endpoint is /upload/image whatever the media is — ComfyUI writes the
 * bytes without inspecting them, and its own frontend posts video and audio
 * here too. There is no /upload/video to use instead.
 */
export async function uploadInputFile(
  file: Blob,
  filename: string,
  /**
   * Overwrite an existing file of the same name instead of letting ComfyUI
   * suffix a fresh copy. Only for content whose name already identifies it —
   * a generated output being copied back in — so that repeating the operation
   * does not fill the input directory with duplicates.
   */
  { overwrite = false }: { overwrite?: boolean } = {},
): Promise<UploadedFile> {
  const form = new FormData();
  form.append("image", file, filename);
  form.append("overwrite", overwrite ? "true" : "false");
  form.append("type", "input");

  // Content-Type is deliberately unset: fetch must generate the multipart
  // boundary itself, and supplying the header would break the body framing.
  return comfyJson<UploadedFile>("/upload/image", {
    method: "POST",
    body: form,
    timeoutMs: 120_000,
  });
}

/**
 * How a loader node refers to an uploaded file: bare name at the input root, or
 * "subfolder/name" when ComfyUI filed it under one.
 */
export function inputFileRef(uploaded: UploadedFile): string {
  return uploaded.subfolder
    ? `${uploaded.subfolder}/${uploaded.name}`
    : uploaded.name;
}

/** One node class as ComfyUI describes it in /object_info. */
export interface NodeSchema {
  input?: {
    required?: Record<string, unknown>;
    optional?: Record<string, unknown>;
  };
  /**
   * Where the class comes from: "nodes" and friends for built-ins,
   * "custom_nodes.<pack>..." for everything installed. `check:nodes` reads this
   * to say which pack supplies each class the graphs need.
   */
  python_module?: string;
  display_name?: string;
}

// /object_info for the whole install is multiple megabytes, so fetch per class
// and hold it briefly. Node schemas only change when ComfyUI restarts.
const SCHEMA_TTL_MS = 60_000;
const schemaCache = new Map<string, { at: number; schema: NodeSchema | null }>();

export async function getNodeSchema(
  className: string,
): Promise<NodeSchema | null> {
  const cached = schemaCache.get(className);
  if (cached && Date.now() - cached.at < SCHEMA_TTL_MS) return cached.schema;

  let schema: NodeSchema | null = null;
  try {
    const response = await comfyJson<Record<string, NodeSchema>>(
      `/object_info/${encodeURIComponent(className)}`,
      { timeoutMs: 15_000 },
    );
    schema = response?.[className] ?? null;
  } catch {
    // Leave schema null; callers fall back to their static options.
    schema = null;
  }

  schemaCache.set(className, { at: Date.now(), schema });
  return schema;
}

/**
 * The same question as `getNodeSchema`, with "not installed" told apart from
 * "could not ask". `getNodeSchema` folds both into null because its callers
 * only want a fallback; a compatibility check that did the same would report
 * every class missing whenever ComfyUI was slow to answer, which is exactly
 * when it is busy generating.
 *
 * ComfyUI answers an unknown class with an empty object, not an error.
 */
export async function probeNodeSchema(
  className: string,
): Promise<NodeSchema | "absent" | "unknown"> {
  const cached = schemaCache.get(className);
  if (cached?.schema && Date.now() - cached.at < SCHEMA_TTL_MS) {
    return cached.schema;
  }
  try {
    const response = await comfyJson<Record<string, NodeSchema>>(
      `/object_info/${encodeURIComponent(className)}`,
      { timeoutMs: 15_000 },
    );
    const schema = response?.[className];
    if (!schema) return "absent";
    schemaCache.set(className, { at: Date.now(), schema });
    return schema;
  } catch {
    return "unknown";
  }
}

/**
 * Pull the allowed values for one input. ComfyUI describes an enum as a spec
 * whose first element is the array of choices: ["euler", "heun", ...].
 */
export function enumValuesFor(
  schema: NodeSchema | null,
  input: string,
): string[] | null {
  if (!schema) return null;

  const spec =
    schema.input?.required?.[input] ?? schema.input?.optional?.[input];
  if (!Array.isArray(spec) || spec.length === 0) return null;

  const choices = spec[0];
  if (Array.isArray(choices)) {
    return choices.filter((c): c is string => typeof c === "string");
  }

  // Newer COMBO form: { options: [...] } in the second slot.
  const meta = spec[1];
  if (meta && typeof meta === "object" && "options" in meta) {
    const options = (meta as { options?: unknown }).options;
    if (Array.isArray(options)) {
      return options.filter((c): c is string => typeof c === "string");
    }
  }

  return null;
}

/**
 * The rewrite pack's own status route.
 *
 * `comfyui-vercel-ai-gateway` serves a handful of routes off ComfyUI's own web
 * server, behind ComfyUI's own authentication — which is to say behind the same
 * token this client already sends. They exist so a headless or remote install
 * can be configured without shell access to the machine, which is exactly the
 * position this app is in: the browser cannot reach ComfyUI, and the person
 * running it may be nowhere near the GPU.
 *
 * Null when the pack is not installed, which is a 404 rather than a failure —
 * every other answer here is about a machine that is answering.
 */
export interface GatewayStatus {
  version?: string;
  /** Whether the pack can see a key. Never the key itself; the route has none. */
  credentials_configured?: boolean;
  /** Where a key written through `setGatewayKey` lands, on the GPU machine. */
  config_path?: string;
  models_cached?: number;
}

export async function gatewayStatus(): Promise<GatewayStatus | null> {
  try {
    return await comfyJson<GatewayStatus>("/vercel_ai_gateway/status", {
      timeoutMs: 10_000,
    });
  } catch (error) {
    if (error instanceof ComfyError && error.status === 404) return null;
    throw error;
  }
}

/**
 * Write a Vercel AI Gateway key into the pack's config.json, on the ComfyUI
 * machine.
 *
 * This is the only secret in the app that a user supplies rather than a
 * deployment does, and it deliberately does not stay here. It is not stored, not
 * logged, and not put into a graph — a key written into a node's widget travels
 * into the queued prompt, and ComfyUI copies the prompt into the metadata of
 * every file a workflow saves, so it would end up inside videos that get shared.
 * Instead it goes straight through to the machine that needs it, is written to a
 * gitignored file next to the node pack, and is never read back: the status
 * route answers with a boolean and nothing else.
 */
export async function setGatewayKey(apiKey: string): Promise<void> {
  await comfyJson<{ ok?: boolean }>("/vercel_ai_gateway/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: apiKey }),
    timeoutMs: 15_000,
  });
}

/**
 * Stream a produced file back to the caller without buffering it in memory.
 * `headers` exists so a Range request can be forwarded, which is what lets the
 * browser scrub through the video instead of only playing it start to finish.
 */
export async function viewFile(
  ref: ComfyFileRef,
  options: { headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<Response> {
  const query = new URLSearchParams({
    filename: ref.filename,
    subfolder: ref.subfolder ?? "",
    type: ref.type || "output",
  });
  return comfyFetch(`/view?${query}`, {
    timeoutMs: 120_000,
    headers: options.headers,
    signal: options.signal,
  });
}

/**
 * Whether a file exists, and when it was written, without reading it: a HEAD on
 * `/view`, whose Last-Modified is the file's own. Null when there is no such
 * file.
 */
export async function statFile(
  ref: ComfyFileRef,
): Promise<{ modifiedAt: number } | null> {
  const query = new URLSearchParams({
    filename: ref.filename,
    subfolder: ref.subfolder ?? "",
    type: ref.type || "output",
  });
  try {
    const response = await comfyFetch(`/view?${query}`, { method: "HEAD" });
    const modified = Date.parse(response.headers.get("last-modified") ?? "");
    return { modifiedAt: Number.isFinite(modified) ? modified : 0 };
  } catch (error) {
    if (error instanceof ComfyError && error.status === 404) return null;
    throw error;
  }
}

/** Bytes `start` up to `end` exclusive of a file, or fewer at its end. */
export async function readFileRange(
  ref: ComfyFileRef,
  start: number,
  end: number,
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await viewFile(ref, {
      headers: { Range: `bytes=${start}-${end - 1}` },
    });
  } catch (error) {
    // Asked for bytes past the end: there are none, which is an answer.
    if (error instanceof ComfyError && error.upstream === 416) return new Uint8Array();
    throw error;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  // A server that ignores Range sends the whole file from the start.
  return response.status === 206 ? bytes : bytes.subarray(start, end);
}

/**
 * ComfyUI groups outputs by an arbitrary key that depends on the save node:
 * `gifs` for VHS_VideoCombine, `videos` for SaveVideo/SaveWEBM, `images` for
 * still savers. Collect everything, then rank so real video lands first.
 */
const VIDEO_EXTENSIONS = /\.(mp4|webm|mkv|mov|m4v|gif|webp)$/i;
const KEY_PRIORITY = ["videos", "gifs", "animated", "images", "audio"];
/** A SaveAudio or SaveVideo prefix ending in "raw": "voice_part_raw_00001_.flac". */
const RAW_OUTPUT = /_raw_\d+_?\.\w+$/;

/**
 * Whether a file is one the run saved, one it only previewed, or one it read.
 * A loader reports its input as an output, so a run that got no further than
 * loading its clip has one of those and nothing made. No type is a save, as
 * everywhere else here.
 */
export function outputKind(ref: ComfyFileRef): "saved" | "preview" | "input" {
  const type = ref.type || "output";
  return type === "output" ? "saved" : type === "input" ? "input" : "preview";
}

export function collectOutputs(entry: ComfyHistoryEntry): ComfyFileRef[] {
  const files: Array<{ ref: ComfyFileRef; rank: number }> = [];

  for (const nodeOutput of Object.values(entry.outputs ?? {})) {
    for (const [key, refs] of Object.entries(nodeOutput ?? {})) {
      if (!Array.isArray(refs)) continue;

      const keyRank = KEY_PRIORITY.indexOf(key);
      for (const ref of refs) {
        if (!ref?.filename) continue;
        // A run's latent tail is for Extend to pick up, not a result to show
        // — see latent-tail.ts.
        if (ref.filename.endsWith(".latent")) continue;
        const looksLikeVideo = VIDEO_EXTENSIONS.test(ref.filename);
        files.push({
          ref,
          rank:
            // What the run saved ahead of what it only previewed: a graph that
            // loads clips — the music video's stitch loads one per scene —
            // reports each loader's input and each trim's temp file too.
            (ref.type && ref.type !== "output" ? 1000 : 0) +
            // A file saved for a later step rather than to be looked at — a
            // long voice swap part's raw take, kept for the join beside its
            // preview — after what the run made to be seen.
            (RAW_OUTPUT.test(ref.filename) ? 200 : 0) +
            (looksLikeVideo ? 0 : 100) +
            (keyRank === -1 ? 50 : keyRank),
        });
      }
    }
  }

  return files.sort((a, b) => a.rank - b.rank).map((f) => f.ref);
}

export function contentTypeFor(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "mp4":
    case "m4v":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "mkv":
      return "video/x-matroska";
    case "mov":
      return "video/quicktime";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    // The music workflow saves mp3; the rest are what SaveAudioAdvanced can be
    // set to. Without these an audio result would be served as a download
    // rather than played, since the fallback is application/octet-stream.
    case "mp3":
      return "audio/mpeg";
    case "flac":
      return "audio/flac";
    case "wav":
      return "audio/wav";
    case "opus":
    case "ogg":
      return "audio/ogg";
    case "m4a":
      return "audio/mp4";
    default:
      return "application/octet-stream";
  }
}
