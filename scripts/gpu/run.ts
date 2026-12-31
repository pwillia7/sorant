/**
 * Runs the benchmark's cases one at a time on a real ComfyUI.
 *
 * It queues its own runs, reads what comes of them, and cancels only those.
 * It never frees memory, restarts, clears a queue or changes a setting, which
 * is why it queues graphs itself rather than through /api/generate: that
 * unloads the models before some workflows.
 */
import { POST as handOver } from "../../src/app/api/remix/route";
import { hasAudioTrack } from "../../src/lib/audio-track";
import {
  cancelPrompt, collectOutputs, ComfyError, enumValuesFor, getHistoryEntry, getQueue, outputKind, probeNodeSchema, queueItems, queuePrompt, systemStats, viewFile,
  type ComfyGraph, type ComfyHistoryEntry,
} from "../../src/lib/comfy";
import { ACCESS_TOKEN_HEADER } from "../../src/lib/auth";
import { appAccessToken } from "../../src/lib/env";
import { mp4Seconds } from "../../src/lib/mp4";
import { graphFor, type Case, type Made, type Step } from "./cases";
import { objections, type Probe } from "./probe";

export interface Measured {
  case: string;
  step: string;
  name: string;
  repeat: number;
  seed: number;
  promptId?: string;
  outcome: "passed" | "failed" | "skipped" | "stopped";
  why?: string;
  /**
   * "cold": ComfyUI held under 2 GB of the card when it started. "warm": the
   * run before it was the same workflow. "switched": something else was loaded.
   */
  start?: "cold" | "warm" | "switched";
  /** Submitted to first seen running, by our clock, to the nearest poll. */
  queueSeconds?: number;
  /** ComfyUI's own start to finish. */
  renderSeconds?: number;
  /** ComfyUI answered from its cache, so the time says nothing. */
  reused?: boolean;
  /** Highest of `samples` looks, so a peak between two is missed. */
  peakVramMb?: number;
  peakComfyVramMb?: number;
  peakRamUsedMb?: number;
  peakComfyRamMb?: number;
  samples?: number;
  file?: string;
  seconds?: number;
  wantedSeconds?: number;
  sound?: boolean | null;
}

export interface Machine {
  gpu?: string;
  driver?: string;
  vramMb?: number;
  powerLimitWatts?: number;
  ramMb?: number;
  os?: string;
  comfyui?: string;
  pytorch?: string;
  python?: string;
  /** ComfyUI's own switches, without paths or addresses. */
  flags: string[];
}

export interface Limits {
  maxJobs: number;
  totalMinutes: number;
  jobMinutes: number;
  pollMs: number;
  sampleMs: number;
  /** How long a cancelled run has to leave the queue, and an unanswered submission to turn up in it. */
  settleMs: number;
}
export const LIMITS: Limits = { maxJobs: 20, totalMinutes: 60, jobMinutes: 12, pollMs: 2000, sampleMs: 8000, settleMs: 60_000 };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const OOM = /out of memory|OutOfMemory|allocation on device|paging file/i;
const COLD_MB = 2000;

/** `--flag` and a number after it. Anything else in argv may be a path or an address. */
export const flagsOf = (argv: unknown): string[] =>
  (Array.isArray(argv) ? argv.map(String) : []).flatMap((word, index, all) =>
    word.startsWith("--") ? [/^\d+(\.\d+)?$/.test(all[index + 1] ?? "") && word !== "--port" ? `${word} ${all[index + 1]}` : word.split("=")[0]] : []).sort();

export async function describeMachine(probe: Probe | null): Promise<Machine> {
  const { system = {} } = ((await systemStats()) ?? {}) as { system?: Record<string, unknown> };
  const text = (key: string) => (typeof system[key] === "string" ? (system[key] as string) : undefined);
  return {
    gpu: probe?.gpu?.name, driver: probe?.gpu?.driver, vramMb: probe?.gpu?.totalMb, powerLimitWatts: probe?.gpu?.limitWatts, ramMb: probe?.ram?.totalMb,
    os: text("os"), comfyui: text("comfyui_version"), pytorch: text("pytorch_version"), python: text("python_version")?.split(" ")[0], flags: flagsOf(system.argv),
  };
}

/** Whether anything at all may run now: the machine quiet, and ComfyUI's, and its queue empty. */
export async function preflight(probe: () => Promise<Probe | null>): Promise<{ probe: Probe | null; refused: string[] }> {
  const [seen, queue, stats] = await Promise.all([probe(), getQueue().catch(() => null), systemStats().catch(() => null)]);
  const refused = objections(seen);
  const cards = ((stats as { devices?: Array<{ name?: string }> } | null)?.devices ?? []).map((one) => one.name ?? "");
  if (seen?.gpu && !cards.some((name) => name.includes(seen.gpu!.name.replace(/^NVIDIA /, "")))) refused.push(`ComfyUI's card is ${cards[0] || "unknown"} and the machine asked about has ${seen.gpu.name}, so it is not the same machine.`);
  if (!queue) refused.push("ComfyUI did not answer about its queue.");
  else if (queueItems(queue).length > 0) refused.push(`ComfyUI has ${queueItems(queue).length} run(s) queued or running.`);
  return { probe: seen, refused };
}

/** What this ComfyUI lacks for a graph, or null when it has everything. */
export async function missingFor(graph: ComfyGraph): Promise<string | null> {
  const nodes = Object.values(graph);
  for (const type of new Set(nodes.map((node) => node.class_type))) {
    const schema = await probeNodeSchema(type);
    if (schema === "absent") return `This ComfyUI has no ${type} node.`;
    if (schema === "unknown") return `ComfyUI did not say whether it has ${type}.`;
    for (const node of nodes.filter((one) => one.class_type === type))
      for (const [input, value] of Object.entries(node.inputs))
        if (typeof value === "string" && /\.(safetensors|sft|pth?|ckpt|gguf|bin)$/i.test(value)) {
          const files = enumValuesFor(schema, input);
          if (files && !files.includes(value)) return `This ComfyUI does not have ${value}.`;
        }
  }
  return null;
}

const messagesOf = (entry: ComfyHistoryEntry) => (entry.status?.messages ?? []) as Array<[string, Record<string, unknown>]>;
const said = (entry: ComfyHistoryEntry, name: string) => messagesOf(entry).find(([one]) => one === name)?.[1];

class Stop extends Error {}

/**
 * Take a run of ours out of ComfyUI after something went wrong, and say what
 * is not certain about that. Nothing is cancelled that is not known to be
 * ours: by the id ComfyUI gave it, or by the client id it was sent with.
 */
async function letGo(run: { id?: string; asked: string; clientId: string }, settleMs: number): Promise<string> {
  const until = Date.now() + settleMs;
  const queued = async () => queueItems(await getQueue());
  let id = run.id;
  while (!id) {
    const mine = (await queued().catch(() => [])).find((one) => one[1] === run.asked || (one[3] as { client_id?: unknown } | null)?.client_id === run.clientId);
    if (mine) id = String(mine[1]);
    else if (await getHistoryEntry(run.asked).catch(() => null)) return "";
    else if (Date.now() > until) return " It is not certain whether ComfyUI queued it, so nothing was cancelled. Look at its queue.";
    else await sleep(Math.min(1000, settleMs / 4));
  }
  try {
    await cancelPrompt(id);
  } catch (error) {
    return ` It could not be cancelled and may still be running: ${message(error)}`;
  }
  // Being told it was cancelled is not its having stopped.
  for (let there: boolean | null = null; ; await sleep(Math.min(1000, settleMs / 4))) {
    there = await queued().then((items) => items.some((one) => one[1] === id), () => null);
    if (there === false) return "";
    if (Date.now() > until) return there ? " It was asked to stop and is still in ComfyUI's queue." : " It was asked to stop, and ComfyUI has not said whether it did. It may still be running.";
  }
}

export interface Plan {
  cases: Case[];
  repeats: number;
  limits: Limits;
  probe: () => Promise<Probe | null>;
  signal?: AbortSignal;
}

/** Every step, in order; `onEach` after each, so an interrupted session keeps what it has. */
export async function runCases(plan: Plan, onEach: (sofar: Measured[], stopped?: string) => void): Promise<{ results: Measured[]; stopped?: string }> {
  const { cases, repeats, limits, probe, signal } = plan;
  const results: Measured[] = [];
  const endBy = Date.now() + limits.totalMinutes * 60_000;
  const own = new Set<string>();
  let made: Made = { clip: "", clipSeconds: 0, tail: "" };
  let previous: string | undefined;
  let jobs = 0;
  let stopped: string | undefined;

  const copy = async (promptId: string, ref: { filename: string; subfolder?: string; type?: string }, tailOnly: boolean) => {
    // The app's own route, in this process: it asks for the password all the same.
    const password = appAccessToken();
    const response = await handOver(new Request("http://benchmark.local/api/remix", {
      method: "POST", headers: password ? { [ACCESS_TOKEN_HEADER]: password } : {}, body: JSON.stringify({ filename: ref.filename, subfolder: ref.subfolder ?? "", type: ref.type ?? "output", ...(tailOnly ? { tailOf: promptId, tailOnly } : {}) }),
    }));
    const body = (await response.json()) as { ref?: string; tail?: string | null; error?: string };
    if (!response.ok) throw new Error(body.error ?? `The copy was refused (${response.status}).`);
    return body;
  };

  /** One run, followed to its end. Throws `Stop` when nothing more may run. */
  const follow = async (step: Step, repeat: number, graph: ComfyGraph, result: Measured) => {
    // Just before each run and not once at the start: someone may have come home.
    const { probe: before, refused } = await preflight(probe);
    if (refused.length > 0) throw new Stop(refused.join(" "));
    if (signal?.aborted) throw new Stop("Stopped by hand.");
    const held = before!.programs!.filter((one) => before!.comfy.includes(one.pid)).reduce((sum, one) => sum + one.mb, 0);
    result.start = held < COLD_MB ? "cold" : previous === step.workflow ? "warm" : "switched";
    previous = step.workflow;

    const asked = crypto.randomUUID();
    const clientId = crypto.randomUUID();
    let id: string | undefined;
    jobs += 1;
    const submittedAt = Date.now();
    const giveUpAt = Math.min(endBy, submittedAt + limits.jobMinutes * 60_000);
    let ended = false;
    let interference: string | undefined;

    // Looking at the machine takes seconds, so it goes on beside the polling.
    const look = (seen: Probe | null) => {
      if (!seen) return;
      const mine = (seen.programs ?? []).filter((one) => seen.comfy.includes(one.pid)).reduce((sum, one) => sum + one.mb, 0);
      const most = (field: "peakVramMb" | "peakComfyVramMb" | "peakRamUsedMb" | "peakComfyRamMb", value: number | null | undefined) => {
        if (value !== null && value !== undefined) result[field] = Math.max(result[field] ?? 0, value);
      };
      result.samples = (result.samples ?? 0) + 1;
      most("peakVramMb", seen.gpu?.usedMb);
      most("peakComfyVramMb", seen.programs ? mine : undefined);
      most("peakRamUsedMb", seen.ram ? seen.ram.totalMb - seen.ram.freeMb : undefined);
      most("peakComfyRamMb", seen.comfyRamMb);
    };
    const watching = (async () => {
      let unanswered = 0;
      while (!ended) {
        const seen = await probe();
        if (ended) return;
        look(seen);
        const against = objections(seen);
        // One look that failed is not a reason; a run of them is no longer knowing.
        unanswered = seen ? 0 : unanswered + 1;
        if (against.length > 0 && (seen || unanswered >= 3)) {
          interference = against.join(" ");
          return;
        }
        for (let left = limits.sampleMs; left > 0 && !ended; left -= 100) await sleep(Math.min(100, left));
      }
    })();

    try {
      // Older versions queue it under an id of their own.
      const { prompt_id: promptId } = await queuePrompt(graph, clientId, { promptId: asked });
      if (!promptId) throw new Error("ComfyUI did not say what it queued the run as.");
      result.promptId = id = promptId;
      own.add(promptId);
      for (let lost = 0; ; ) {
        await sleep(limits.pollMs);
        if (signal?.aborted) throw new Stop("Stopped by hand.");
        if (interference) throw new Stop(interference);
        if (Date.now() > giveUpAt) throw new Stop(Date.now() > endBy ? `Reached the limit of ${limits.totalMinutes} minutes.` : `Ran past the limit of ${limits.jobMinutes} minutes for one run.`);
        let entry: ComfyHistoryEntry | undefined;
        let queue;
        try {
          queue = await getQueue();
          entry = await getHistoryEntry(promptId);
          lost = 0;
        } catch (error) {
          lost += 1;
          if (lost >= 5) throw new Stop(`ComfyUI stopped answering: ${message(error)}`);
          continue;
        }
        if (entry) return entry;
        const ids = queueItems(queue).map((one) => String(one[1]));
        if (ids.some((id) => !own.has(id))) throw new Stop("Someone else queued a run.");
        if (!ids.includes(promptId)) throw new Stop("ComfyUI no longer has this run. It may have restarted.");
        if (queue.queue_running.some((one) => one[1] === promptId)) result.queueSeconds ??= (Date.now() - submittedAt) / 1000;
      }
    } catch (error) {
      if (error instanceof ComfyError && error.upstream === 400) {
        result.outcome = "failed";
        throw new Error(`ComfyUI would not take it: ${error.message}`);
      }
      result.outcome = "stopped";
      throw new Stop(message(error) + (await letGo({ id, asked, clientId }, limits.settleMs)));
    } finally {
      ended = true;
      await watching;
    }
  };

  const measure = async (step: Step, entry: ComfyHistoryEntry, graph: ComfyGraph, result: Measured) => {
    const started = Number(said(entry, "execution_start")?.timestamp);
    const finished = Number((said(entry, "execution_success") ?? said(entry, "execution_error") ?? said(entry, "execution_interrupted"))?.timestamp);
    if (finished >= started) result.renderSeconds = (finished - started) / 1000;
    const cached = (said(entry, "execution_cached")?.nodes ?? []) as string[];
    const work = Object.keys(graph).filter((id) => /Sampler(Custom|$)|VoiceConvert|^KSampler$/i.test(graph[id].class_type));
    result.reused = (work.length > 0 ? work : Object.keys(graph)).every((id) => cached.includes(id));
    if (said(entry, "execution_interrupted")) throw new Stop("The run was interrupted by someone else.");
    const broke = said(entry, "execution_error");
    if (broke || entry.status?.status_str === "error") {
      const why = String(broke?.exception_message ?? "ComfyUI failed the run without saying why.").trim();
      if (OOM.test(why)) throw new Stop(`Out of memory: ${why}`);
      throw new Error(why);
    }
    const saved = collectOutputs(entry).find((ref) => outputKind(ref) === "saved" && /\.mp4$/i.test(ref.filename));
    if (!saved) throw new Error("It finished and saved no video.");
    result.file = saved.filename;
    const blob = await (await viewFile(saved)).blob();
    result.seconds = (await mp4Seconds(async (from, to) => new Uint8Array(await blob.slice(from, to).arrayBuffer()))) ?? undefined;
    result.sound = await hasAudioTrack(blob);
    if (result.seconds === undefined) throw new Error("Its video could not be read.");
    if (Math.abs(result.seconds - result.wantedSeconds!) > 0.25) throw new Error(`It runs ${result.seconds.toFixed(2)} s and should run ${result.wantedSeconds!.toFixed(2)} s.`);
    if (result.sound !== true) throw new Error("It has no sound.");
    return saved;
  };

  for (const one of cases) {
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      made.tail = "";
      let broken: string | undefined;
      for (const step of one.steps) {
        const result: Measured = { case: one.id, step: step.id, name: step.name, repeat, seed: 1001 + repeat, outcome: "skipped" };
        results.push(result);
        try {
          if (stopped) throw new Stop(stopped);
          if (broken) throw new Error(broken);
          if (step.id !== "baseline" && !made.clip) throw new Error("There is no first clip to work from.");
          if (jobs >= limits.maxJobs) throw new Stop(`Reached the limit of ${limits.maxJobs} runs.`);
          if (Date.now() > endBy) throw new Stop(`Reached the limit of ${limits.totalMinutes} minutes.`);
          const graph = graphFor(step, repeat, made);
          const lacking = await missingFor(graph);
          if (lacking) throw new Error((broken = lacking));
          result.wantedSeconds = step.seconds(made);
          const entry = await follow(step, repeat, graph, result);
          result.outcome = "failed";
          const saved = await measure(step, entry, graph, result);
          if (step.id === "baseline" && !made.clip) made = { ...made, clip: (await copy(result.promptId!, saved, false)).ref!, clipSeconds: result.seconds! };
          if (one.steps[one.steps.indexOf(step) + 1]?.handoff) {
            made.tail = (await copy(result.promptId!, saved, true)).tail ?? "";
            if (!made.tail) throw new Error((broken = "ComfyUI no longer had this part's tail to hand on."));
          }
          result.outcome = "passed";
        } catch (error) {
          result.why = message(error);
          if (error instanceof Stop) {
            // The run in hand is stopped or failed; the rest never started.
            if (!stopped && result.outcome === "skipped" && result.promptId) result.outcome = "stopped";
            stopped ??= result.why;
          } else broken ??= `Part before it did not finish: ${result.why}`;
        }
        onEach(results, stopped);
      }
    }
  }
  return { results, stopped };
}
