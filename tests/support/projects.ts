/** Projects half-way through, and a ComfyUI to carry on with them. */
import { answerAll, deferred, done, failure, installApi, NOW, storedJob, type Tab } from "./hooks";
import { useClipChain } from "@/hooks/use-clip-chain";
import { useJobs } from "@/hooks/use-jobs";
import { useLongSwap } from "@/hooks/use-long-swap";
import { useMusicVideo } from "@/hooks/use-music-video";
import { NOT_QUEUED_HEADER } from "@/lib/not-queued";
import type { WorkflowSummary } from "@/lib/workflows/types";

const workflow = (id: string, extra: object = {}) =>
  ({ id, name: id, description: "", params: [], patches: [], ...extra }) as unknown as WorkflowSummary;
export const REMIX = workflow("remix", {
  chain: {
    segmentParam: "segment", lengthParam: "clip_seconds", clipParam: "source_video",
    continuous: { param: "continuous", tailParam: "tail" },
  },
});
const JOIN = workflow("join");

/**
 * ComfyUI behind the app's routes. Every run accepted is `running` until told
 * otherwise, and `sent` lists what was accepted, in order.
 */
export function box() {
  const states = new Map<string, object>();
  const sent: Array<{ id: string; workflow: string; body: Record<string, unknown> }> = [];
  const hold: { generate?: Promise<unknown>; remix?: Promise<unknown> } = {};
  /** What to do with the next generate requests, first to last, instead of accepting them. */
  const next: Array<"refuse" | "lose answer" | "never arrives"> = [];
  /** Answers a cancel instead of stopping the run. */
  const refuse: { cancel?: (id: string) => unknown } = {};
  /** Runs the status route leaves out of its answers. */
  const silent = new Set<string>();
  const accept = (body: Record<string, unknown>) => {
    const id = String(body.promptId);
    sent.push({ id, workflow: String(body.workflowId), body });
    if (!states.has(id)) states.set(id, { state: "running" });
    return id;
  };
  const api = installApi({
    "/api/generate": async (_url, body) => {
      const held = hold.generate;
      if (held) await held;
      const how = next.shift();
      if (how === "refuse") {
        return Response.json({ error: "No." }, { status: 400, headers: { [NOT_QUEUED_HEADER]: "1" } });
      }
      if (how === "never arrives") return failure(502, "Could not reach ComfyUI.");
      const promptId = accept(body);
      if (how === "lose answer") return failure(504, "Timed out.");
      return { promptId, resolved: {}, estimatedSeconds: null };
    },
    "/api/status": (url) => answerAll(url, (id) => (silent.has(id) ? undefined : states.get(id) ?? { state: "unknown" })),
    "/api/remix": async () => {
      if (hold.remix) await hold.remix;
      return { ref: "copied.mp4", tail: "tail.latent" };
    },
    "/api/cancel": (_url, body) => {
      const id = String(body.promptId);
      if (refuse.cancel) return refuse.cancel(id);
      const live = (states.get(id) as { state?: string } | undefined)?.state === "running";
      if (live) states.set(id, { state: "error", interrupted: true, error: "Interrupted." });
      return { cancelled: live };
    },
    "/api/outputs": () => ({ files: [] }),
  });
  return {
    api,
    sent,
    states,
    hold,
    next,
    refuse,
    silent,
    accept,
    finish: (id: string) => void states.set(id, done(`${id}.mp4`)),
    finishAll: () => {
      for (const [id, status] of states) if ((status as { state: string }).state === "running") states.set(id, done(`${id}.mp4`));
    },
    joins: () => sent.filter((run) => run.workflow === "join").length,
    posts: () => api.to("/api/generate").length,
    cancels: () => api.to("/api/cancel").map((call) => call.body.promptId),
  };
}
export { deferred };

export type Kind = "remix" | "continuous" | "swap" | "video";
const SLOT = { remix: "sorant-clip-chain", continuous: "sorant-clip-chain", swap: "sorant-long-swap", video: "sorant-music-video" } as const;
export const slotOf = (kind: Kind) => SLOT[kind];

const PART = { remix: "remix", continuous: "remix", swap: "swap", video: undefined } as const;
export const tagged = (kind: Kind, part: string, scene?: number, extra: object = {}) => ({
  musicVideo: { projectId: "p", part, scene, kind: PART[kind], ...extra },
});

/**
 * A project of `count` parts as this version keeps it, with `finished` of them
 * done and joined if that is all, written straight to a tab's storage.
 */
export async function seed(
  tab: Tab, kind: Kind, count: number, finished: number, extra: object = {}, joined = finished === count,
  outputs: (part: number) => object[] = (part) => done(`take-${part}.mp4`).outputs,
) {
  const parts = Array.from({ length: count }, (_, i) => i);
  const jobs = [
    ...parts.slice(0, finished).map((i) =>
      storedJob(`take-${i}`, { ...done(), outputs: outputs(i), phase: "done", submittedAt: NOW - 200_000 + i, ...tagged(kind, "scene", i) })),
    ...(joined ? [storedJob("joined", { ...done("joined.mp4"), phase: "done", ...tagged(kind, "join") })] : []),
  ];
  const base = { id: "p", ledger: 1, createdAt: NOW, title: "a boat", modes: {}, values: { source_video: "clip.mp4", seed: 1, prompt: "a boat" } };
  const project = {
    remix: { ...base, workflowId: "remix", seconds: count * 5, windows: parts.map((i) => ({ start: i * 120, frames: 120 })) },
    continuous: { ...base, workflowId: "remix", seconds: count * 5, continuous: true, windows: parts.map((i) => ({ start: i * 120, frames: 120, lead: i ? 22 : 0 })) },
    swap: { ...base, seconds: count * 5, segments: parts.map((i) => ({ start: i * 120, frames: 121, history: i ? 18 : 0 })) },
    video: {
      ...base, song: "song.mp3", songSeconds: count * 5, stitchPromptId: joined ? "joined" : undefined,
      scenes: parts.map((i) => ({ start: i * 5, end: i * 5 + 5, seconds: 5, shot: "x", energy: 0.5, promptId: i < finished ? `take-${i}` : undefined })),
    },
  }[kind];
  tab.updateProject(SLOT[kind], () => ({ ...project, ...extra }) as never);
  tab.updateJobs((existing) => [...existing, ...(jobs as never[])]);
  await tab.saved();
}

/** Every project hook on one page, as Studio has them. */
export function usePage(tab: Tab) {
  const jobs = useJobs(tab);
  const chain = useClipChain({ workflow: REMIX, stitchWorkflow: JOIN, jobs });
  const swap = useLongSwap({ workflow: workflow("swap"), stitchWorkflow: JOIN, upscaleWorkflow: workflow("upscale"), jobs });
  const video = useMusicVideo({
    kind: "music", workflow: workflow("plan"), sceneWorkflow: workflow("scene"), bareSceneWorkflow: workflow("scene"),
    stitchWorkflow: JOIN, upscaleWorkflow: workflow("upscale"), values: {}, modes: {} as never, jobs, online: true,
  });
  return { jobs, chain, swap, video };
}
