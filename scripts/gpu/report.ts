import { badge, esc, page, table } from "../release/page";
import { compare, differences, median, timesOf, type Session } from "./session";

const or = (value: number | undefined, write: (value: number) => string) => (value === undefined ? "–" : write(value));
const seconds = (value: number) => `${value.toFixed(1)} s`;
const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;

/** One benchmark session, as part of a page. */
export function gpuSection(session: Session | null, baseline: Session | null): string {
  if (!session)
    return `<p>${badge("pending")} No benchmark has been run on a real GPU. The harness is tested against a stand-in ComfyUI only, so there are no times, memory figures or renders here.</p>
<pre>pnpm bench:gpu               # what it would do; contacts nothing
pnpm bench:gpu --preflight   # asks ComfyUI and the machine whether it could run now
pnpm bench:gpu --yes         # renders</pre>`;
  const { machine: m, results } = session;
  const steps = [...new Map(results.map((one) => [one.step, one.name]))];
  const counted = (outcome: string) => results.filter((one) => one.outcome === outcome).length;
  const against = baseline ? differences(baseline, session) : [];
  const compared = baseline && against.length === 0 ? compare(baseline, session) : [];
  return `${session.stopped ? `<p><span class="stopped">Stopped early:</span> ${esc(session.stopped)}</p>` : ""}
<p>${results.length} runs planned: ${counted("passed")} passed, ${counted("failed")} failed, ${counted("stopped")} stopped, ${counted("skipped")} skipped.</p>
${table(["Machine", ""], ([
    ["Graphics card", m.gpu && `${m.gpu}, ${or(m.vramMb, gb)}, ${or(m.powerLimitWatts, (one) => `${one} W limit`)}`], ["Driver", m.driver], ["RAM", or(m.ramMb, gb)], ["ComfyUI", m.comfyui], ["PyTorch", m.pytorch], ["Python", m.python],
    ["ComfyUI switches", m.flags.join(" ") || "none"], ["App", `${session.app.version} (${session.app.commit})`], ["Made", session.made],
  ] as Array<[string, string | undefined]>).map(([name, value]) => [name, esc(value ?? "unknown")]))}
<h3>Render time</h3>
${table(["Step", "Start", "Median", "Range", "Runs"], steps.flatMap(([step, name]) => (["cold", "warm", "switched"] as const).flatMap((start) => {
    const times = timesOf(session, step, start);
    return times.length === 0 ? [] : [[esc(name), start, seconds(median(times)), `${seconds(Math.min(...times))} to ${seconds(Math.max(...times))}`, times.length]];
  })))}
<p class="dim">By ComfyUI's own clock. Cold: ComfyUI held under 2 GB of the card when the run started; its files may still have been in RAM. Warm: the run before used the same workflow. Switched: other models were loaded. Nothing is unloaded to make a run cold. Runs ComfyUI answered from its cache are left out.</p>
<h3>Every run</h3>
${table(["Step", "Seed", "Result", "Start", "Queued", "Render", "Peak card", "Peak ComfyUI on card", "Peak RAM used", "Looks", "Length", "Sound", "Note"], results.map((one) => [
    esc(one.name), one.seed, badge(one.outcome), one.start ?? "–", or(one.queueSeconds, seconds), or(one.renderSeconds, seconds) + (one.reused ? " (from cache)" : ""),
    or(one.peakVramMb, gb), or(one.peakComfyVramMb, gb), or(one.peakRamUsedMb, gb), one.samples ?? 0, or(one.seconds, (value) => `${value.toFixed(2)} s`), one.sound === undefined || one.sound === null ? "–" : one.sound ? "yes" : "no", esc(one.why ?? ""),
  ]))}
<p class="dim">Peaks are the highest of the looks counted beside them, several seconds apart, so a short spike can be missed. Queue time is to the nearest poll.</p>
<h3>Against the baseline</h3>
${!baseline ? "<p>There is no baseline. Keep a good session as one with <code>pnpm bench:gpu --yes --save-baseline</code>.</p>"
    : against.length > 0 ? `<p>Not compared. Different or unknown: ${esc(against.join(", "))}.</p>`
    : compared.length === 0 ? "<p>Nothing to compare: no step has the same graph, the same kind of start and a finished run on both sides.</p>"
    : table(["Step", "Start", "Baseline", "Now", "Change", ""], compared.map((one) => [esc(one.step), one.start, `${seconds(one.before.median)} (${one.before.count})`, `${seconds(one.now.median)} (${one.now.count})`, `${one.percent > 0 ? "+" : ""}${one.percent.toFixed(0)}%`, one.verdict]))}
<p>Run again with <code>${esc(session.command)}</code>. The clips are in ComfyUI's output folder. Nobody has judged how they look.</p>`;
}

export const gpuPage = (session: Session, baseline: Session | null) => page("GPU benchmark", `<h1>GPU benchmark</h1>${gpuSection(session, baseline)}`);
