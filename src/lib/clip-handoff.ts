import type { Job } from "@/lib/jobs";
import { defaultValuesFor, type ParamValue, type WorkflowSummary } from "@/lib/workflows/types";

/**
 * The form a finished generation is handed on to, filled in with it: `ref` in
 * the slot that takes it, and whatever else the destination's `clipTarget`
 * says comes along.
 */
export function handedOffValues(
  job: Job,
  target: WorkflowSummary,
  /** What the destination's form holds now. */
  previous: Record<string, ParamValue> | undefined,
  { ref, tail }: { ref: string; tail?: string | null },
): Record<string, ParamValue> {
  if (!target.clipTarget) return previous ?? {};
  const { sourceParam, carry, fresh, carriedParam, storyParam } = target.clipTarget;
  const next: Record<string, ParamValue> = {
    ...(fresh ? defaultValuesFor(target) : previous),
    [sourceParam]: ref,
    // Cleared when this clip has none, so an earlier clip's tail is not left in
    // the slot. Extend would ignore it anyway — it only takes a tail named
    // after the clip it is given.
    ...(carriedParam ? { [carriedParam]: tail ?? "" } : {}),
    ...(storyParam ? { [storyParam]: storySoFar(job, target, storyParam) } : {}),
  };

  // Carry across whatever this destination asked for, so the new run starts
  // out matching the generation it came from rather than reverting to whatever
  // was last used here.
  for (const param of target.params) {
    if (!carry?.includes(param.id)) continue;
    const carried = job.resolved?.[param.id];
    // A type mismatch means the source workflow used the id for something
    // else — take the target's default over nonsense.
    if (carried === undefined) continue;
    if (typeof carried !== typeof param.default) continue;
    next[param.id] = carried;
  }
  return next;
}

/**
 * What a clip already showed, for a destination with a `storyParam`: the story
 * its own run was given, if it was made by that same hand-off, and then the
 * prompt that made it. So the third Extend in a chain still knows the first
 * prompt, not only the second.
 *
 * The earlier story counts only where that run's tail named its source — the
 * rule the workflow itself reads it by. A run on an upload kept whatever was
 * left in the hidden box, which describes some other clip.
 *
 * Over the control's limit, the first prompt is kept — it is the one that says
 * who and where — and the oldest Extend lines after it go.
 */
function storySoFar(
  job: Job,
  target: WorkflowSummary,
  storyParam: string,
): string {
  const { sourceParam, carriedParam } = target.clipTarget ?? {};
  const resolved = job.resolved ?? {};
  const earlier =
    sourceParam &&
    carriedParam &&
    resolved[sourceParam] &&
    resolved[carriedParam] === resolved[sourceParam]
      ? resolved[storyParam]
      : undefined;
  const lines = [
    ...(typeof earlier === "string" ? earlier.split("\n") : []),
    job.prompt,
  ]
    .map((line) => line.trim())
    .filter(Boolean);

  const param = target.params.find((p) => p.id === storyParam);
  const max = param && "maxLength" in param ? param.maxLength : undefined;
  while (max && lines.length > 2 && lines.join("\n").length > max) {
    lines.splice(1, 1);
  }
  const story = lines.join("\n");
  return max ? story.slice(0, max) : story;
}
