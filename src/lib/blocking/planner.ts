// blocking/planner bd5d403d1c4f3aab
// 3D blocking, part 6: asks a model for the plan, places it, checks the result.
// The model is only asked again about what it alone can decide; geometry never
// goes back to it. `ask` is the caller's: the bot's Qwen, or Soran't's planner.
import { check, type Report } from "./check";
import { type Blocking, place } from "./place";
import { PLANNER_SYSTEM, plannerPrompt, planSchema, type PlanRequest, readPlan, repairPrompt, type ScenePlan } from "./plan";

export type Message = { role: "system" | "user" | "assistant"; content: string };
export type Answer = { text: string; tokens?: number; cached?: number };
export type Planned = { plan: ScenePlan; blocking: Blocking; report: Report };
export type Attempt = { ms: number; tokens?: number; cached?: number; errors: string[] };
export type PlanResult = { ok: boolean; planned?: Planned; reason?: string; attempts: Attempt[]; repairs: string[]; nudges: number; ms: number };

export const PLAN_LIMITS = { tries: 3, ms: 90_000 };

export async function planScene(r: PlanRequest, o: { aspect: number; ask: (messages: Message[], msLeft: number, schema: object) => Promise<Answer>; now?: () => number; limits?: typeof PLAN_LIMITS }): Promise<PlanResult> {
  const now = o.now ?? Date.now, limits = o.limits ?? PLAN_LIMITS, t0 = now();
  const attempts: Attempt[] = [], first: Message[] = [{ role: "system", content: PLANNER_SYSTEM }, { role: "user", content: plannerPrompt(r) }];
  let messages = first;
  const out = (ok: boolean, more: Partial<PlanResult> = {}): PlanResult => ({ ok, attempts, repairs: [], nudges: 0, ms: now() - t0, ...more });
  for (let i = 0; i < limits.tries; i++) {
    const at = now(), left = limits.ms - (at - t0);
    // A try that can't finish in time only delays the ordinary video.
    if (i && left < (attempts[i - 1].ms || 0)) return out(false, { reason: "out of time" });
    let answer: Answer;
    try { answer = await o.ask(messages, left, planSchema(r)); } catch (e) { return out(false, { reason: `the planner didn't answer: ${String(e).slice(0, 120)}` }); }
    const read = readPlan(answer.text, r);
    let errors = "errors" in read ? read.errors : [], placed: ReturnType<typeof place> | undefined, report: Report | undefined;
    if (!("errors" in read)) {
      placed = place(read.plan, { seconds: r.seconds, aspect: o.aspect });
      report = check(read.plan, placed.blocking);
      errors = [...placed.problems.filter((p) => !p.who).map((p) => p.what), ...report.problems];
    }
    attempts.push({ ms: now() - at, tokens: answer.tokens, cached: answer.cached, errors });
    if (!errors.length && !("errors" in read)) return out(true, { planned: { plan: read.plan, blocking: placed!.blocking, report: report! }, repairs: read.repairs, nudges: placed!.nudges });
    messages = [...first, { role: "assistant", content: answer.text }, { role: "user", content: repairPrompt(errors) }];
  }
  return out(false, { reason: attempts.at(-1)?.errors[0] ?? "no plan" });
}
