/**
 * Real trials: the director stage alone, on the user's own ComfyUI. H3 is
 * never loaded and no video is made. Only the drawn pictures are uploaded.
 */
import { randomUUID } from "node:crypto";
import { deleteFromQueue, getHistoryEntry, inputFileRef, queuePrompt, uploadInputFile, type ComfyGraph } from "../../src/lib/comfy";
import { pruneUnreachable } from "../../src/lib/workflows/director";
import { drawPng } from "./draw";
import type { Fixture } from "./fixtures";
import { buildRun, lastTextNode, promptForH3, type Run, type VariantId } from "./variants";

export type Engine = "gateway" | "local";

export interface Usage {
  tokensIn?: number;
  tokensOut?: number;
  finish?: string;
  /** The gateway call itself, any retries inside the node included. */
  elapsed?: number;
  /** The node's own figure, at the catalog's rates for that model. */
  cost?: number;
}

export interface Trial {
  fixture: string;
  variant: VariantId;
  engine: Engine;
  model: string;
  seed: number;
  /** 1 unless the first try failed. */
  attempts: number;
  error?: string;
  /** What the director wrote, and what H3 would then read. */
  written?: string;
  prompt?: string;
  usage?: Usage;
  /** The whole run on ComfyUI's clock, loading the model included. */
  seconds?: number;
  /** ComfyUI answered from its own cache, so the time and cost are not this run's. */
  reused?: boolean;
  /** The first run of the trial, which loads a local model. */
  first: boolean;
}

const ID = { written: "trial:written", prompt: "trial:prompt", info: "trial:info" };

/** Only what it takes to write the prompt, shown these pictures and sent this seed. */
export function trialGraph(run: Run, pictures: string[], seed: number): ComfyGraph {
  const graph = structuredClone(run.graph);
  const node = graph[run.director];
  // Fixed, and the same for every variant. The app sends 0, which the node leaves out.
  node.inputs["sampling_mode.seed" in node.inputs ? "sampling_mode.seed" : "seed"] = seed;
  if (node.inputs.image !== undefined) {
    if (pictures.length === 0) throw new Error(`${run.fixture.id} shows its director a picture and has none drawn.`);
    pictures.forEach((image, i) => {
      graph[`trial:picture:${i}`] = { class_type: "LoadImage", inputs: { image }, _meta: { title: `Drawn picture ${i + 1}` } };
      if (i > 0)
        graph[`trial:batch:${i}`] = {
          class_type: "ImageBatch",
          inputs: { image1: [i === 1 ? "trial:picture:0" : `trial:batch:${i - 1}`, 0], image2: [`trial:picture:${i}`, 0] },
          _meta: { title: "Drawn pictures" },
        };
    });
    node.inputs.image = [pictures.length > 1 ? `trial:batch:${pictures.length - 1}` : "trial:picture:0", 0];
  }
  const show = (source: [string, number], title: string) => ({ class_type: "PreviewAny", inputs: { source }, _meta: { title } });
  graph[ID.written] = show([run.director, 0], "Written");
  graph[ID.prompt] = show([lastTextNode(run), 0], "For H3");
  const roots = [ID.written, ID.prompt];
  if (run.route !== "local") {
    graph[ID.info] = show([run.director, 1], "Usage");
    roots.push(ID.info);
  }
  pruneUnreachable(graph, roots);
  return graph;
}

/** The gateway node's report: "tokens: 6120 in / 804 out / 6924 total". */
export function readUsage(info: string): Usage {
  const number = (pattern: RegExp) => {
    const found = pattern.exec(info)?.[1];
    return found === undefined ? undefined : Number(found);
  };
  const [tokensIn, tokensOut] = [number(/tokens:\s+(\d+) in/), number(/\/ (\d+) out/)];
  return {
    // Zero of both is a provider that reported nothing, not a free call.
    ...(tokensIn || tokensOut ? { tokensIn, tokensOut } : {}),
    finish: /finish:\s+(\S+)/.exec(info)?.[1],
    elapsed: number(/elapsed:\s+([\d.]+)s/),
    cost: number(/est\. cost:\s+\$([\d.]+)/),
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Messages = [string, { timestamp?: number; nodes?: string[]; exception_message?: string }][];

/** ComfyUI ran it and it failed, so trying again cannot be a second copy of one still going. */
class RunFailed extends Error {}
class TimedOut extends Error {}

async function once(graph: ComfyGraph, director: string, pollMs: number, timeoutMs: number) {
  const { prompt_id: id } = await queuePrompt(graph, randomUUID());
  const until = Date.now() + timeoutMs;
  for (;;) {
    const entry = await getHistoryEntry(id).catch(() => undefined);
    if (entry?.status && entry.status.status_str !== "running") {
      const messages = (entry.status.messages ?? []) as Messages;
      const at = (name: string) => messages.find(([one]) => one === name)?.[1];
      if (entry.status.status_str !== "success") throw new RunFailed(at("execution_error")?.exception_message?.trim() || "ComfyUI stopped the run.");
      const said = (node: string) => ((entry.outputs[node] as { text?: string[] } | undefined)?.text ?? []).join("");
      const [start, end] = [at("execution_start")?.timestamp, at("execution_success")?.timestamp];
      return {
        written: said(ID.written), prompt: said(ID.prompt), info: said(ID.info),
        seconds: start && end ? (end - start) / 1000 : undefined,
        reused: at("execution_cached")?.nodes?.includes(director) ?? false,
      };
    }
    if (Date.now() > until) {
      // By id, so nothing else on the machine is touched.
      await deleteFromQueue(id).catch(() => undefined);
      throw new TimedOut(`No answer in ${timeoutMs / 1000} s. It may still be running.`);
    }
    await wait(pollMs);
  }
}

export interface Plan {
  fixtures: Fixture[];
  variants: VariantId[];
  repeats: number;
  engine: Engine;
  /** The gateway model, or the local model's file. */
  model: string;
}

/** Every run, with the variants taking turns to go first. */
export function schedule({ fixtures, variants, repeats }: Pick<Plan, "fixtures" | "variants" | "repeats">) {
  return Array.from({ length: repeats }, (_, repeat) => fixtures.flatMap((fixture, i) =>
    variants.map((_, k) => ({ fixture, variant: variants[(i + repeat + k) % variants.length], seed: 1001 + repeat })))).flat();
}

export async function runTrials(plan: Plan, onEach: (trials: Trial[]) => void, { pollMs = 1500, timeoutMs = 600_000 } = {}): Promise<Trial[]> {
  const trials: Trial[] = [];
  const uploaded = new Map<string, string[]>();
  for (const { fixture, variant, seed } of schedule(plan)) {
    if (!uploaded.has(fixture.id)) {
      const names: string[] = [];
      for (const [i, scene] of (fixture.shown ?? []).entries())
        names.push(inputFileRef(await uploadInputFile(new Blob([new Uint8Array(drawPng(scene))], { type: "image/png" }), `director-trial-${fixture.id}-${i}.png`, { overwrite: true })));
      uploaded.set(fixture.id, names);
    }
    const run = buildRun(fixture, variant, plan.engine, plan.engine === "gateway" ? plan.model : undefined, plan.model);
    const graph = trialGraph(run, uploaded.get(fixture.id)!, seed);
    const trial: Trial = { fixture: fixture.id, variant, engine: plan.engine, model: run.model ?? plan.model, seed, attempts: 0, first: trials.length === 0 };
    // One more try after a run that failed, and it is counted. A timeout is not
    // retried, and a run ComfyUI would not take ends the trial: so would the next.
    for (let tries = 1; tries <= 2; tries++) {
      trial.attempts = tries;
      try {
        const { written, prompt, info, seconds, reused } = await once(graph, run.director, pollMs, timeoutMs);
        delete trial.error;
        Object.assign(trial, { written, prompt: prompt || promptForH3(run, written), seconds, reused, ...(plan.engine === "gateway" ? { usage: readUsage(info) } : {}) });
        break;
      } catch (error) {
        trial.error = error instanceof Error ? error.message : String(error);
        if (error instanceof TimedOut) break;
        if (!(error instanceof RunFailed)) throw error;
      }
    }
    trials.push(trial);
    onEach(trials);
  }
  return trials;
}
