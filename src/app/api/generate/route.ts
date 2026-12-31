import { unauthorized } from "@/lib/auth";
import { estimateScale } from "@/lib/workflows/slices";
import { NOT_QUEUED_HEADER } from "@/lib/not-queued";
import {
  ComfyAuthError,
  ComfyError,
  enumValuesFor,
  freeMemory,
  getNodeSchema,
  getQueue,
  queuePrompt,
} from "@/lib/comfy";
import { allowedValuesFor } from "@/lib/dynamic-options";
import { errorResponse } from "@/lib/errors";
import { runKey } from "@/lib/meta-batch";
import { applyParams, ParamError, validateWorkflow } from "@/lib/params";
import { getWorkflow } from "@/lib/workflows";
import {
  findLocalDirectorFile,
  LOCAL_DIRECTOR_MODELS,
  LOCAL_LOADER_CLASS,
  localDirectorSeconds,
} from "@/lib/workflows/local-director";
import { enabledPatches } from "@/lib/workflows/patches";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Queue a generation. Returns as soon as ComfyUI accepts the job — the client
 * then polls /api/status. We never hold the request open for the whole render:
 * a video can take many minutes and no function timeout would survive it.
 */
export async function POST(request: Request) {
  const denied = unauthorized(request);
  if (denied) return notQueued(denied);

  // From here an error no longer means the run was not queued.
  let sent = false;
  try {
    const body = (await request.json()) as {
      /** The id to queue it under, chosen by the browser so it can ask about it whatever comes back. */
      promptId?: string;
      workflowId?: string;
      params?: Record<string, unknown>;
      turbo?: boolean;
      lowVram?: boolean;
      patches?: string[];
      lora?: Record<string, string>;
      tier?: Record<string, string>;
      strengths?: Record<string, number>;
      alternateBase?: Record<string, boolean>;
      director?: string;
      localDirector?: string;
    };

    if (body.promptId !== undefined && !UUID.test(body.promptId)) {
      throw new ParamError("The run's id is not a UUID.");
    }
    if (!body.workflowId) {
      throw new ParamError("No workflow selected.");
    }

    const workflow = getWorkflow(body.workflowId);
    if (!workflow) {
      throw new ParamError(`Unknown workflow "${body.workflowId}".`);
    }

    // Modes rather than workflows of their own: each splices a node into the
    // graph on the way past, and they stack. See src/lib/workflows/modes.ts.
    const turbo = body.turbo === true;
    if (turbo && !workflow.turbo) {
      throw new ParamError(`Workflow "${workflow.id}" has no turbo mode.`);
    }
    const patches = Array.isArray(body.patches) ? body.patches : [];
    for (const id of patches) {
      if (!workflow.patches?.some((patch) => patch.id === id)) {
        throw new ParamError(`Workflow "${workflow.id}" has no "${id}" switch.`);
      }
    }
    // Ignored rather than refused off turbo: the input it sets belongs to the
    // LoRA node, which a standard run never splices in, so there is nothing
    // for it to be wrong about.
    const lowVram = turbo && body.lowVram === true;
    // Numbers only, and only for switches this workflow has. Clamping to each
    // control's own range is `applyPatch`'s job, since the range lives with the
    // patch that declares it.
    const strengths: Record<string, number> = {};
    for (const [id, value] of Object.entries(body.strengths ?? {})) {
      if (typeof value === "number" && Number.isFinite(value)) {
        strengths[id] = value;
      }
    }
    // Ids only, resolved against the workflow's own list on the way past — an
    // id naming no entry falls back to the default rather than failing.
    const lora: Record<string, string> = {};
    for (const [id, value] of Object.entries(body.lora ?? {})) {
      if (typeof value === "string" && value) lora[id] = value;
    }
    const tier: Record<string, string> = {};
    for (const [id, value] of Object.entries(body.tier ?? {})) {
      if (typeof value === "string" && value) tier[id] = value;
    }
    // Booleans only. Which file each side means is this side's business — the
    // browser is never given either filename. See `PatchBaseAlternate`.
    const alternateBase: Record<string, boolean> = {};
    for (const [id, value] of Object.entries(body.alternateBase ?? {})) {
      if (typeof value === "boolean") alternateBase[id] = value;
    }

    // Which file the local director is, found on this install rather than sent
    // by the browser: the browser names a model, never a path, and the file is
    // matched by what it is because what it was saved as varies. See
    // `LocalDirectorModel.match`.
    let localDirector: string | undefined;
    if (body.director === "local") {
      // Refused rather than swapped for another: a run on a model nobody chose
      // is one whose speed, length and refusals nobody expected.
      const model = LOCAL_DIRECTOR_MODELS.find(
        (candidate) => candidate.id === body.localDirector,
      );
      if (!model) {
        throw new ParamError(
          `There is no local director called "${body.localDirector}". Choose one again in the prompt rewrite dialog.`,
        );
      }
      const files = enumValuesFor(
        await getNodeSchema(LOCAL_LOADER_CLASS),
        "clip_name",
      );
      if (!files) {
        throw new ParamError(
          "Could not ask ComfyUI which text encoders it has, so the local director cannot be found. Try again in a minute, or switch the director back to the AI Gateway.",
        );
      }
      localDirector = findLocalDirectorFile(model, files);
      if (!localDirector) {
        throw new ParamError(
          `The local director is chosen but ${model.label} is not in ComfyUI's models/text_encoders folder. Download it from ${model.download}, or switch the director back to the AI Gateway.`,
        );
      }
    }

    const problems = validateWorkflow(workflow);
    if (problems.length > 0) {
      return notQueued(Response.json(
        {
          error: `Workflow "${workflow.id}" is misconfigured and was not submitted.`,
          detail: problems,
        },
        { status: 500 },
      ));
    }

    // Validate selects against the live enum lists, so a value that is valid on
    // this ComfyUI install is not rejected by a stale hardcoded list.
    const allowedValues: Record<string, string[] | null> = {};
    await Promise.all(
      workflow.params.map(async (param) => {
        if (param.type !== "select") return;
        allowedValues[param.id] = await allowedValuesFor(workflow, param);
      }),
    );

    // `applied` is what the run actually got: the step count can refuse a
    // switch that was asked for, and the answer has to reach the client or the
    // history would name a mode the graph did not have. See `suppresses`.
    const {
      graph,
      resolved,
      patches: applied,
      loras: appliedLoras,
    } = applyParams(workflow, body.params ?? {}, allowedValues, {
      turbo,
      lowVram,
      patches,
      lora,
      tier,
      strengths,
      alternateBase,
      localDirector,
    });

    // Only when ComfyUI is idle. A free is applied between prompts and drops
    // every cached node *instance* along with the models — and a batched run
    // keeps its place in the clip on one of those instances (VHS's batch
    // manager). Freed between two of its passes, a run in progress loses it.
    // Best effort either way: a run short of RAM still says so itself.
    const freesMemory =
      typeof workflow.freesMemory === "function"
        ? workflow.freesMemory(resolved)
        : workflow.freesMemory;
    if (freesMemory) {
      await getQueue()
        .then((queue) =>
          queue.queue_running.length + queue.queue_pending.length === 0
            ? freeMemory()
            : undefined,
        )
        .catch(() => undefined);
    }

    // A run that is several runs' worth of work, such as a long clip swapped
    // in slices. See `slicedBy`.
    const scale = estimateScale(workflow.slicedBy, resolved);
    const scaled = scale > 1 ? scale : undefined;

    const clientId = crypto.randomUUID();
    sent = true;
    const result = await queuePrompt(graph, clientId, {
      promptId: body.promptId,
      front: workflow.tool === true || workflow.jumpsQueue?.(resolved) === true,
    });

    return Response.json({
      promptId: result.prompt_id,
      queueNumber: result.number,
      clientId,
      resolved,
      patches: applied,
      // Which LoRA each switch actually applied, and at what — sent back for
      // the same reason `applied` is rather than being assumed from the
      // request: an id that no longer names an entry resolved to the default.
      loras: appliedLoras,
      // Echoed for the same reason: the history buckets render times by how a
      // run was made, and a local brief adds time to it.
      localDirector: localDirector !== undefined,
      // And on which model, which the history keeps apart for the same reason.
      localModel: localDirector !== undefined ? body.localDirector : undefined,
      // The file name a batched run writes under, unique to it: what finds its
      // file again if ComfyUI restarts and forgets the run. See meta-batch.ts.
      runKey: runKey(graph) ?? undefined,
      // Only ever a starting point: the client replaces it with this machine's
      // own median for this workflow and these modes as soon as it has one, so
      // the fact that neither number describes both switches at once costs a
      // rough progress bar on the first run in a combination and nothing after.
      // Which bucket this machine's learned estimate is kept in, beside the
      // modes: a six-slice swap is not a slow one-slice swap.
      variant: scaled !== undefined ? `x${scaled}` : undefined,
      estimatedSeconds: withScale(withLocalDirector(
        enabledPatches(workflow.patches, applied)
          .map((patch) => patch.estimatedSeconds)
          .findLast((seconds) => seconds !== undefined) ??
          (turbo ? workflow.turbo?.estimatedSeconds : undefined) ??
          (workflow.estimateBy
            ? workflow.estimateBy.seconds[String(resolved[workflow.estimateBy.param])]
            : undefined) ??
          workflow.estimatedSeconds ??
          null,
        localDirector,
      ), scaled),
    });
  } catch (error) {
    // ComfyUI's own refusal of a graph is a 400.
    const refused =
      error instanceof ComfyAuthError ||
      (error instanceof ComfyError && error.upstream !== undefined && error.upstream < 500);
    return sent && !refused ? errorResponse(error) : notQueued(errorResponse(error));
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** See `NOT_QUEUED_HEADER`. */
function notQueued(response: Response): Response {
  response.headers.set(NOT_QUEUED_HEADER, "1");
  return response;
}

/** An estimate times the runs' worth of work a submission is. */
function withScale(seconds: number | null, scale: number | undefined): number | null {
  return seconds === null || scale === undefined ? seconds : Math.round(seconds * scale);
}

/** The gateway-run estimate, plus what writing the brief on the box costs. */
function withLocalDirector(
  seconds: number | null,
  file: string | undefined,
): number | null {
  return seconds !== null && file !== undefined
    ? seconds + localDirectorSeconds(file)
    : seconds;
}
