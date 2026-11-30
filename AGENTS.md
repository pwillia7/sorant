<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Soran’t

A Next.js front end for driving video generation on the user's own ComfyUI
instance. No weights, no inference, no database — every route handler proxies to
ComfyUI, which lives on their machine, not here.

## Setting it up

**If the user wants to get this running against their ComfyUI, or deploy it,
follow [`docs/agent-setup.md`](docs/agent-setup.md).** It is a phase-by-phase
runbook, run on the ComfyUI machine itself: installing the custom nodes,
downloading the models (`pnpm models:download`), locking ComfyUI with a
password, making it reachable from Vercel, the environment variables, and the
deploy.

**To update an install that already works**, follow that runbook's "Updating an
existing install" section: it works out whether the update needs the ComfyUI
machine before it deploys anything.

Do not improvise that process. Most of the runbook is failures that are
non-obvious in advance — a gateway key that has to live on the ComfyUI host
rather than in this app, a Windows GPU timeout that restarts the whole machine
mid-render, a bcrypt token that is escaped in one place and literal in another,
a ComfyUI-Login with no password that is open to whoever reaches it first, a
`COMFY_URL` that has to resolve from Vercel's network rather than the user's
laptop. Working it out from first principles will cost the user an
afternoon.

## Working on the code

- **Workflows are the interesting part.** `src/lib/workflows/` holds ComfyUI
  graphs verbatim plus a declaration of which node inputs the UI may drive.
  Never hand-edit a graph to change a value the UI should own — add a `param`
  with a `target` instead.
- **A rule that changes the graph is declared, not written ad hoc.** A
  workflow's `stepSampler` says what it *is* at one step count — which sampler,
  which weights, which switches it refuses; `pinnedBy` holds a control at a
  value another control forces; `directorBypass` unwires the prompt rewrite.
  Each is validated, so a stale one fails a check rather than a render.
- **`finalize` is the exception, so it declares its cases.** It is the one part
  that builds a *different* graph per run, which no static check can see into —
  a deletion naming an input that does not exist is silent, and what it leaves
  behind is a link to a node that is gone. A graph whose `finalize` branches
  lists the combinations it has to survive in `finalizeCases`, and the check
  queues each one.
- **`pnpm check:workflows`** validates every param target against its graph,
  every declaration above against it too, and every `finalizeCases` entry by
  queueing it. Needs nothing but this repo. Run it after touching anything under
  `src/lib/workflows/`.
- **A model file a graph names needs a download source** in
  `scripts/lib/model-sources.ts` — repo, path, folder and size from Hugging
  Face. `check:workflows` fails without one, because `pnpm models:download`
  could not fetch it. Which files a workflow needs is read off the graphs in
  `src/lib/workflows/needs.ts`, shared with `check:nodes`.
- **`machine-requirements.json` is generated, and committed.** It is what this
  version needs from the ComfyUI machine — every node class with the inputs the
  graphs drive, every model file — and its `fingerprint` is how an update tells
  an app-only release from one that needs the machine first, and how the app
  tells a stale machine apart. `pnpm requirements:write` after touching
  anything under `src/lib/workflows/`; `check:workflows` fails while it is
  stale. Never hand-edit it.
- **Voice swap's nodes are this project's own pack**,
  [comfyui-sorant-voice](https://github.com/pwillia7/comfyui-sorant-voice), a
  separate repo (GPL-3). Change a node's inputs there, push it, and only then
  release the app that drives them; see docs/development.md.
- **`pnpm check:nodes`** asks a real ComfyUI whether the classes and model files
  the graphs name are installed, whether every model the rewrite picker offers is
  still in the gateway's catalog, whether that machine has a gateway key at all,
  and whether each dynamic dropdown's declared `options` still cover what the
  install offers. Needs `COMFY_URL`.
- **A dynamic dropdown's declared `options` are its fallback, not a comment.**
  `optionsFrom` fills a select from the live schema, but ComfyUI answers
  `/object_info` on the loop it generates on — so the moment worth asking is the
  slowest to answer, and a failed lookup is cached for a minute. Whatever the
  workflow file declares is what the user sees for that minute. Declare the
  whole list; `check:nodes` says when one has drifted short.
- **The prompt rewrite runs on the Vercel AI Gateway, and the model is a
  setting** — one for the whole app, in the Gateway dialog, kept per browser;
  the key is on the ComfyUI host and this app never sees it.
  `pnpm sync:models` rebuilds the offered list from the gateway's live catalog
  into `src/lib/workflows/generated/` — it also runs before `next build`.
  The curation is `rewrite-catalog.ts`; never hand-edit the generated file, and
  never hardcode a model id in a graph: the node validates it against the live
  catalog, so a stale one is a rejected run.
- **The rewrite can also run on the ComfyUI machine.** `local-director.ts`
  swaps every gateway director for ComfyUI's own `TextGenerate`, per run, when
  the user chooses it beside the key — in-process so ComfyUI evicts it before
  the video models load, and 20–40 seconds slower for it. There are two
  models, chosen in a bake-off — Qwen 3.8 27B (the better writer, 24 GB) and
  an uncensored Gemma 4 12B (twice as fast, 16 GB) — and the app offers
  whichever the machine has. Each is found by pattern, not name, because
  downloads mangle filenames; a new one is an entry in `LOCAL_DIRECTOR_MODELS`
  and a source in `model-sources.ts`, tested through the app's own parsers.
- **`pnpm typecheck`** before calling anything done. There is no lint script —
  `next lint` was removed in Next 16.
- **Secrets never enter the repo.** `COMFY_URL`, `COMFY_API_TOKEN` and
  `APP_ACCESS_TOKEN` come from the environment and are read server-side only.
  Nothing under `src/lib/env.ts` may be imported from a client component.
