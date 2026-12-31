import { realpathSync } from "node:fs";
import { createRequire } from "node:module";

/** Node's own, before a test puts something else there. */
const real = globalThis.fetch;

/** The store id in the token below, which is where the Blob client finds it. */
const STORE = "localonly";

/**
 * Point this app and the Blob client at a server on this machine, and refuse
 * everything else, so a benchmark or a test cannot reach a real one.
 *
 * Blob files are asked for at `/blob-store/…` and its API at `/blob-api…`. The
 * client has its own copy of undici and its store's address built in, so that
 * one is turned aside where undici sends requests.
 */
export async function localOnly(here: string, { guardFetch = true } = {}): Promise<void> {
  process.env.COMFY_URL ??= here;
  process.env.VERCEL_BLOB_API_URL = `${here}/blob-api`;
  process.env.VERCEL_BLOB_RETRIES = "0";
  process.env.BLOB_READ_WRITE_TOKEN = `vercel_blob_rw_${STORE}_none`;
  for (const name of ["COMFY_API_TOKEN", "APP_ACCESS_TOKEN", "VERCEL_OIDC_TOKEN", "BLOB_STORE_ID"]) delete process.env[name];

  const refuse = (target: string): never => {
    throw new Error(`Something meant to stay local tried to reach ${target}`);
  };
  // Node loads its own undici on the first request, and that takes over the
  // dispatcher both share. So first it, then ours.
  await (await real(`${here}/`)).text();
  if (guardFetch) {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const target = String(input instanceof Request ? input.url : input);
      return target.startsWith(`${here}/`) ? real(input, init) : refuse(target);
    }) as typeof fetch;
  }

  type Options = { origin?: string | URL; path: string };
  const { Agent, setGlobalDispatcher } = createRequire(realpathSync(require.resolve("@vercel/blob")))("undici") as {
    Agent: new () => { dispatch(options: Options, handler: object): boolean };
    setGlobalDispatcher(agent: object): void;
  };
  class Local extends Agent {
    dispatch(options: Options, handler: object): boolean {
      const origin = String(options.origin).replace(/\/$/, "");
      if (origin === here) return super.dispatch(options, handler);
      if (origin !== `https://${STORE}.private.blob.vercel-storage.com`) return refuse(origin);
      return super.dispatch({ ...options, origin: here, path: `/blob-store${options.path}` }, handler);
    }
  }
  setGlobalDispatcher(new Local());
}
