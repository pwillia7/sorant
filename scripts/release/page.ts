/** The one look the local reports share: a file that opens anywhere and asks for nothing. */
export const esc = (text: unknown) => String(text).replace(/[&<>"]/g, (one) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[one]!);

/** Cells are HTML: escape what goes in them. */
export const table = (head: string[], rows: Array<Array<string | number>>) =>
  `<div class="scroll"><table><thead><tr>${head.map((one) => `<th>${one}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((one) => `<td>${one}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;

export type Outcome = "passed" | "failed" | "skipped" | "stopped" | "pending";
export const badge = (outcome: Outcome) => `<span class="${outcome}">${outcome}</span>`;

export const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>
:root{--bg:#fbfaf8;--fg:#1f2328;--dim:#5c6570;--line:#dcd9d2;--card:#fff;--good:#0b6e5f;--bad:#a3281f;--wait:#8a5a00}
@media(prefers-color-scheme:dark){:root{--bg:#15181b;--fg:#e4e6e8;--dim:#98a1ab;--line:#31373d;--card:#1c2024;--good:#5cc7b2;--bad:#f08a7e;--wait:#e3b35c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,sans-serif}
main{max-width:1200px;margin:auto;padding:32px 24px 80px}h1{font-size:26px;margin:0 0 4px}h2{font-size:19px;margin:40px 0 8px}p,li{max-width:80ch}.dim{color:var(--dim)}
.scroll{overflow-x:auto}table{border-collapse:collapse;margin:12px 0;font-variant-numeric:tabular-nums}th,td{border-bottom:1px solid var(--line);padding:6px 16px 6px 0;text-align:left;vertical-align:top}th{color:var(--dim);font-size:13px;font-weight:600}
code,pre{font:13px/1.5 ui-monospace,monospace}pre{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:12px;overflow:auto;max-height:420px;white-space:pre-wrap;overflow-wrap:anywhere}
.passed{color:var(--good);font-weight:600}.failed,.stopped{color:var(--bad);font-weight:600}.skipped,.pending{color:var(--wait);font-weight:600}
</style></head><body><main>${body}</main></body></html>
`;
