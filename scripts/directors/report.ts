import type { DirectorId } from "./context";
import { editsFor } from "./dedup";
import { promptForH3, VARIANT_IDS, VARIANTS, type VariantId } from "./variants";
import { conflicts, coverage } from "./rules";
import { advise, cut, DIRECTORS, missing, regressions, scored, sharedPrefix, size, tally, type Case, type Scored } from "./results";
import { LEFT_OUT } from "./short";
import type { Trial } from "./trial";

const NAMES: Record<DirectorId, string> = { text: "Text", image: "Image", reference: "Reference", remix: "Remix", extend: "Extend" };
const esc = (text: unknown) => String(text).replace(/[&<>"]/g, (one) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[one]!);
const n = (value: number) => value.toLocaleString("en-US");
const table = (head: string[], rows: (string | number)[][], classes = "") =>
  `<div class="scroll"><table class="${classes}"><thead><tr>${head.map((one) => `<th>${one}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((one) => `<td>${one}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
const passed = ([yes, of]: [number, number]) => (of === 0 ? "–" : `${yes}/${of}`);
const or = (value: number | undefined, write: (value: number) => string) => (value === undefined ? "not measured" : write(value));

/** A prompt with what this variant does not share with the other marked, a paragraph at a time. */
function marked(text: string, other: string, tag: "del" | "ins"): string {
  const theirs = new Set(other.split("\n\n"));
  return text.split("\n\n").map((part) => (theirs.has(part) ? esc(part) : `<${tag}>${esc(part)}</${tag}>`)).join("\n\n");
}

const STYLE = `
:root{--bg:#fbfaf8;--fg:#1f2328;--dim:#5c6570;--line:#dcd9d2;--card:#fff;--accent:#0b6e5f;--bad:#a3281f;--ins:#dff3e6;--del:#fbe3df}
@media(prefers-color-scheme:dark){:root{--bg:#15181b;--fg:#e4e6e8;--dim:#98a1ab;--line:#31373d;--card:#1c2024;--accent:#5cc7b2;--bad:#f08a7e;--ins:#173a2a;--del:#46231f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,sans-serif}
main{max-width:1500px;margin:auto;padding:32px 24px 80px}h1{font-size:26px;margin:0 0 4px}h2{font-size:19px;margin:44px 0 8px}h3{font-size:16px;margin:0}
p{max-width:80ch}.dim{color:var(--dim)}.bad{color:var(--bad);font-weight:600}
.scroll{overflow-x:auto}table{border-collapse:collapse;margin:12px 0;font-variant-numeric:tabular-nums}th,td{border-bottom:1px solid var(--line);padding:6px 14px 6px 0;text-align:left;vertical-align:top}th{font-weight:600;color:var(--dim);font-size:13px}
details{border:1px solid var(--line);background:var(--card);border-radius:6px;margin:10px 0}summary{cursor:pointer;padding:10px 14px}details>div{padding:0 14px 14px}
.cols{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.cols>section{min-width:0}
@media(max-width:900px){.cols{grid-template-columns:1fr}}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 ui-monospace,monospace;border:1px solid var(--line);border-radius:4px;padding:10px;margin:6px 0;max-height:560px;overflow:auto;background:var(--bg)}
ins{background:var(--ins);text-decoration:none}del{background:var(--del);text-decoration:none}
nav a{margin-right:16px}a{color:var(--accent)}`;

function trialSection(trials: Scored[]): string {
  if (trials.length === 0)
    return `<p>None yet, so quality is <strong>unverified</strong> for every candidate. No tokens, times or costs were measured, and none are guessed from the length of a prompt.</p>
<p>To run some, on your own ComfyUI:</p><pre>pnpm eval:directors --live gateway          # says what it would do and spend, and stops
pnpm eval:directors --live gateway --yes    # does it
pnpm eval:directors --live local --yes      # on the local director, no gateway cost</pre>`;
  const rows = DIRECTORS.flatMap((director) => VARIANT_IDS.flatMap((variant) => {
    const mine = trials.filter((trial) => trial.variant === variant && trial.fixture.startsWith(prefix(director)));
    if (mine.length === 0) return [];
    const t = tally(mine);
    return [[NAMES[director], VARIANTS[variant], t.runs, t.failed, t.retried, t.malformed, passed(t.passed.format), passed(t.passed.adherence), passed(t.passed.additions),
      or(t.seconds, (one) => `${one.toFixed(1)} s`), or(t.tokensIn, (one) => n(Math.round(one))), or(t.tokensOut, (one) => n(Math.round(one))), or(t.cost, (one) => `$${one.toFixed(5)}`)]];
  }));
  const worse = regressions(trials);
  const models = [...new Set(trials.map((trial) => `${trial.model} (${trial.engine})`))];
  return `<p>Written by ${esc(models.join(", "))}. The model, sampling settings and seeds are the same for every variant; a provider may ignore the seed. Variants took turns to go first.</p>
${table(["Director", "Version", "Runs", "Failed", "Retried", "Malformed", "Format", "Adherence", "Nothing added", "Mean time", "Tokens in", "Tokens out", "Mean cost"], rows)}
<p class="dim">Tokens are the provider's own count. Cost is the gateway node's estimate, those tokens at its catalog's rates for that model. Provider cache hits are not reported by the node, so cached and uncached calls cannot be told apart. Retries inside the node (up to 3) show only as time. Left out of the means: answers ComfyUI reused, and a local model's first run, which loads it.</p>
<h3>Worse than the baseline</h3>
${worse.length === 0 ? "<p>No check.</p>" : table(["Case", "Version", "Check", "Baseline", "Now", "Example"], worse.map((one) => [esc(one.fixture), VARIANTS[one.variant], esc(one.check), one.baseline, one.now, esc(one.detail ?? "")]))}`;
}
const prefix = (director: DirectorId) => (director === "reference" ? "ref-" : `${director}-`);

function caseSection({ fixture, runs }: Case, trials: Scored[]): string {
  const base = size(runs.baseline);
  const column = (variant: VariantId) => {
    const run = runs[variant];
    const now = size(run);
    const lost = missing(run);
    const found = conflicts(run);
    const replies = trials.filter((trial) => trial.fixture === fixture.id && trial.variant === variant);
    return `<section><h3>${VARIANTS[variant]}</h3>
<p>${n(now.chars)} characters, ${n(now.words)} words${variant === "baseline" ? "" : ` (${cut(base.chars, now.chars)}% shorter)`}<br>
Rules covered: ${coverage(run).length - lost.length}/${coverage(run).length}${lost.length ? ` <span class="bad">missing ${esc(lost.map((rule) => rule.what).join("; "))}</span>` : ""}<br>
Contradictions: ${found.length === 0 ? "none found" : `<span class="bad">${found.length}</span> ${esc(found.map((rule) => rule.what).join("; "))}`}</p>
<details><summary>Instructions</summary><div><pre>${variant === "baseline" ? marked(run.system!, runs.dedup.system!, "del") : marked(run.system!, runs.baseline.system!, "ins")}</pre></div></details>
${run.graph["format:alignment"] ? `<p class="dim">The graph puts the alignment line on top of the reply.</p>` : ""}
${replies.length === 0 ? `<p class="dim">No reply yet.</p>` : replies.map((trial) => `<details><summary>Reply, seed ${trial.seed}: ${trial.error ? `<span class="bad">failed</span>` : `${trial.checks.filter((check) => check.pass).length}/${trial.checks.length} checks`}</summary><div>
${trial.error ? `<p class="bad">${esc(trial.error)}</p>` : ""}
${trial.checks.filter((check) => !check.pass).map((check) => `<p class="bad">${esc(check.group)}: ${esc(check.id)}${check.detail ? ` – ${esc(check.detail)}` : ""}</p>`).join("")}
<pre>${esc(trial.prompt ?? promptForH3(run, trial.written ?? ""))}</pre></div></details>`).join("")}
</section>`;
  };
  return `<details id="${fixture.id}"><summary><strong>${esc(fixture.name)}</strong> <span class="dim">${NAMES[fixture.director]} – ${esc(fixture.covers)}</span></summary><div>
<p>The user's text, as the director gets it:</p><pre>${esc(runs.baseline.user)}</pre>
<div class="cols">${VARIANT_IDS.map(column).join("")}</div></div></details>`;
}

export function reportHtml(all: Case[], raw: Trial[], made: string): string {
  const trials = scored(raw, all);
  const advice = DIRECTORS.map((director) => advise(director, all, trials));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Director prompt comparison</title><style>${STYLE}</style></head><body><main>
<h1>Director prompt comparison</h1><p class="dim">${esc(made)}. ${all.length} synthetic cases, 3 versions of each director. The app still uses the baseline everywhere.</p>
<nav><a href="#advice">Recommendations</a><a href="#sizes">Sizes</a><a href="#trials">Trials</a><a href="#changes">What changed</a><a href="#cases">Side by side</a></nav>

<h2 id="advice">Recommendations</h2>
${table(["Director", "Use", "Quality of the candidates", "Why"], advice.map((one) => [NAMES[one.director], "Baseline", one.quality, esc(one.text)]))}
<p>No score here says how a video looks. Before any candidate becomes the default, a person has to compare videos made from both prompts with the same seed, for likeness on Reference and Image and for continuity on Extend and continuous Remix. To render one, copy a reply below into the prompt box and turn on <em>Send my prompt as written</em>.</p>

<h2 id="sizes">Size of each request</h2>
<p>The instructions and the user's text together, measured on what the app would send.</p>
${table(["Case", "Director", "Baseline", "Repeats and conflicts removed", "Shorter, conditional"], all.map(({ fixture, runs }) => {
    const base = size(runs.baseline);
    const cell = (variant: VariantId) => `${n(size(runs[variant]).chars)} characters<br>${n(size(runs[variant]).words)} words${variant === "baseline" ? "" : `<br><span class="dim">${cut(base.chars, size(runs[variant]).chars)}% shorter</span>`}`;
    return [`<a href="#${fixture.id}">${esc(fixture.name)}</a>`, NAMES[fixture.director], cell("baseline"), cell("dedup"), cell("short")];
  }))}
<h3>Text shared from the first character on</h3><p>What a provider that caches prompt prefixes could reuse between the cases of one director. Image has one case, so there is nothing to compare.</p>
${table(["Director", ...VARIANT_IDS.map((id) => VARIANTS[id])], DIRECTORS.filter((director) => all.filter((one) => one.fixture.director === director).length > 1).map((director) => [NAMES[director], ...VARIANT_IDS.map((id) => `${n(sharedPrefix(director, id, all))} characters`)]))}

<h2 id="trials">Trials</h2>${trialSection(trials)}

<h2 id="changes">What changed, and why</h2>
<h3>Repeats and conflicts removed</h3>
${DIRECTORS.map((director) => {
    const edits = [...new Set(all.filter((one) => one.fixture.director === director).flatMap((one) => editsFor(one.runs.dedup.context)))];
    return `<details><summary>${NAMES[director]}: ${edits.filter((one) => one.kind === "repeat").length} repeats, ${edits.filter((one) => one.kind === "conflict").length} conflicts</summary><div>${table(["", "Was", "Now", "Why"], edits.map((one) => [one.kind, `<pre>${esc(one.from.trim())}</pre>`, one.to.trim() ? `<pre>${esc(one.to.trim())}</pre>` : "removed", esc(one.why) + (one.when ? ` <span class="dim">Only on runs it applies to.</span>` : "")]))}</div></details>`;
  }).join("")}
<h3>Shorter, conditional</h3><p>Rewritten rather than edited. "Rules covered" looks for the wording each rule depends on; it cannot tell whether a shorter rule is obeyed as well. Known to be gone:</p>
${table(["Director", "Left out"], DIRECTORS.map((director) => [NAMES[director], esc(LEFT_OUT[director].join("; "))]))}

<h2 id="cases">Side by side</h2><p>In the baseline, paragraphs the second version edits or drops are marked. In the other two, paragraphs the baseline does not have.</p>
${all.map((one) => caseSection(one, trials)).join("")}
</main></body></html>
`;
}
