import type { ComfyGraph } from "../../src/lib/comfy";
import { applyParams } from "../../src/lib/params";
import { getWorkflow } from "../../src/lib/workflows";
import { LENGTH_RULES } from "../../src/lib/workflows/minimax-directors";
import { REWRITE_MODELS } from "../../src/lib/workflows/rewrite-model";
import type { ParamValue } from "../../src/lib/workflows/types";
import { BASELINE, contextOf, WORKFLOW_OF, type Context } from "./context";
import { dedup } from "./dedup";
import type { Fixture } from "./fixtures";
import { SHORT, shortLength } from "./short";

export type VariantId = "baseline" | "dedup" | "short";
export const VARIANTS: Record<VariantId, string> = {
  baseline: "Baseline",
  dedup: "Repeats and conflicts removed",
  short: "Shorter, conditional",
};
export const VARIANT_IDS = Object.keys(VARIANTS) as VariantId[];

/** The four ways a run's prompt reaches H3. */
export type Route = "gateway" | "blind" | "local" | "literal";
export const ROUTES: Route[] = ["gateway", "blind", "local", "literal"];

export interface Run {
  fixture: Fixture;
  variant: VariantId;
  route: Route;
  context: Context;
  graph: ComfyGraph;
  values: Record<string, ParamValue>;
  /** The node that writes the prompt; not in the graph on the literal route. */
  director: string;
  /** What the director is told, and what it is asked. Null on the literal route. */
  system: string | null;
  user: string;
  model: string | null;
}

/**
 * The first line H3 needs on a video that starts from a picture. It never
 * varies, so the short candidate has the graph write it.
 */
export const ALIGNMENT =
  "For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.";
const FORMAT_NODES = ["format:strip", "format:alignment"] as const;

/** Put the alignment line on top of what the director wrote, once, whether or not it wrote one itself. */
function alignmentLine(graph: ComfyGraph, director: string): void {
  const [strip, add] = FORMAT_NODES;
  for (const node of Object.values(graph))
    for (const [input, value] of Object.entries(node.inputs))
      if (Array.isArray(value) && value[0] === director && value[1] === 0) node.inputs[input] = [add, 0];
  graph[strip] = {
    class_type: "RegexReplace",
    inputs: {
      string: [director, 0], regex_pattern: "^\\s*For the target video, at 0\\.00 seconds[^\\n]*\\n*", replace: "",
      case_insensitive: true, multiline: false, dotall: false, count: 1,
    },
    _meta: { title: "Alignment line, if the director wrote one" },
  };
  graph[add] = {
    class_type: "StringConcatenate",
    inputs: { string_a: ALIGNMENT, string_b: [strip, 0], delimiter: "\n\n" },
    _meta: { title: "Alignment line" },
  };
}

/** One variant's instructions for a run, given what the app assembled. */
export function rewriteSystem(system: string, variant: VariantId, run: Context): string {
  const baseline = BASELINE[run.director];
  if (!system.startsWith(baseline)) throw new Error(`The ${run.director} director is not what this run was given.`);
  const rest = system.slice(baseline.length);
  if (variant === "baseline") return system;
  if (variant === "dedup") return dedup(baseline, run) + rest;
  return SHORT[run.director](run) + rest.replace(LENGTH_RULES, () => shortLength(run));
}

const blindModel = () => {
  const model = REWRITE_MODELS.find((one) => !one.vision);
  if (!model) throw new Error("The catalog offers no text-only model.");
  return model.id;
};

/** The graph a real run would queue, then the variant put in the director's place. */
export function buildRun(fixture: Fixture, variant: VariantId, route: Route = "gateway", model?: string, localFile = "local-director.safetensors"): Run {
  const workflow = getWorkflow(WORKFLOW_OF[fixture.director]);
  if (!workflow?.directorBypass) throw new Error(`No workflow for the ${fixture.director} director.`);
  const { graph, resolved: values } = applyParams(
    workflow,
    {
      ...fixture.values, seed: 7,
      ...(route === "literal" ? { literal_prompt: true } : {}),
      ...(route === "blind" ? { rewrite_model: blindModel() } : model ? { rewrite_model: model } : {}),
    },
    undefined,
    { ...fixture.mode, ...(route === "local" ? { localDirector: localFile } : {}) },
  );
  const context = contextOf(fixture.director, values);
  const director = workflow.directorBypass.node;
  const user = String(graph[workflow.directorBypass.prompt.node].inputs.value ?? "");
  const run = { fixture, variant, route, context, graph, values, director, user };
  const node = graph[director];
  if (!node) return { ...run, system: null, model: null };

  // The local director's instruction is on a node of its own.
  const told = node.inputs.system_prompt;
  const [holder, input] = Array.isArray(told) ? [graph[String(told[0])], "value"] : [node, "system_prompt"];
  const system = rewriteSystem(String(holder.inputs[input]), variant, context);
  holder.inputs[input] = system;
  if (variant === "short" && (fixture.director === "image" || fixture.director === "extend")) alignmentLine(graph, director);
  return { ...run, system, model: route === "local" ? localFile : String(node.inputs.model) };
}

const isString = (id: string, graph: ComfyGraph) => ["RegexReplace", "StringConcatenate"].includes(graph[id]?.class_type);

/** The last node the prompt passes through before H3 reads it: the script's lines, a trigger, the alignment line. */
export function lastTextNode(run: Run): string {
  const from = run.graph[run.director] ? run.director : Object.entries(run.graph).find(([, node]) => node.inputs.value === run.user)![0];
  let last = from;
  for (;;) {
    const next = Object.keys(run.graph).find(
      (id) => isString(id, run.graph) && Object.values(run.graph[id].inputs).some((value) => Array.isArray(value) && value[0] === last),
    );
    if (!next) return last;
    last = next;
  }
}

/** What H3 reads, given what the director wrote: ComfyUI's text nodes, worked out here. */
export function promptForH3(run: Run, written: string): string {
  const value = (of: unknown): string => {
    if (!Array.isArray(of)) return String(of);
    const node = run.graph[String(of[0])];
    if (node.class_type === "StringConcatenate")
      return [value(node.inputs.string_a), value(node.inputs.string_b)].join(String(node.inputs.delimiter));
    if (node.class_type === "RegexReplace") {
      const pattern = new RegExp(String(node.inputs.regex_pattern), node.inputs.case_insensitive ? "gi" : "g");
      const put = String(node.inputs.replace).replace(/\\\\/g, "\\");
      return value(node.inputs.string).replace(pattern, () => put);
    }
    return of[0] === run.director ? written : String(node.inputs.value);
  };
  return value([lastTextNode(run), 0]);
}

export const chars = (text: string) => text.length;
export const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
