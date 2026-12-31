/**
 * The built app, in a real browser, in front of a stand-in ComfyUI.
 *
 * Nothing here can leave the machine: the Next server runs under
 * scripts/lib/no-egress.cjs, and every page refuses any address but the app's.
 * Each page is its own profile, thrown away afterwards, with no recording.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { ComfyServer } from "../support/comfy-server";

/** What the page's clock says when a test starts. */
export const NOW = new Date("2027-01-15T12:00:00Z");

const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

export class App {
  url = "";
  /** Anything a page or the server tried to reach that was not the app. */
  escaped: string[] = [];
  /** What the pages logged as errors. */
  errors: string[] = [];
  private next?: ChildProcess;
  private browser?: Browser;
  private contexts: BrowserContext[] = [];
  constructor(readonly comfy = new ComfyServer()) {}

  async start(): Promise<this> {
    try {
      return await this.launch();
    } catch (error) {
      await this.stop();
      throw error;
    }
  }
  private async launch(): Promise<this> {
    if (!existsSync(".next/BUILD_ID")) throw new Error("Build the app first: pnpm test:browser does it for you.");
    await this.comfy.listen();
    const port = await freePort();
    this.url = `http://127.0.0.1:${port}`;
    // Only what it needs, and every name .env.local could fill in set to
    // nothing, so a real address or key on this machine is never picked up.
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production",
      COMFY_URL: this.comfy.url, COMFY_API_TOKEN: "", COMFY_BASIC_AUTH: "", COMFY_AUTH_HEADER_NAME: "", COMFY_AUTH_HEADER_VALUE: "",
      APP_ACCESS_TOKEN: "", BLOB_READ_WRITE_TOKEN: "", BLOB_STORE_ID: "", VERCEL_OIDC_TOKEN: "",
      SORANT_UPDATE_CHECK: "off", NEXT_TELEMETRY_DISABLED: "1",
      NODE_OPTIONS: `--require ${JSON.stringify(resolve("scripts/lib/no-egress.cjs"))}`,
      ...(process.env.SORANT_EGRESS_LOG ? { SORANT_EGRESS_LOG: process.env.SORANT_EGRESS_LOG } : {}),
    } as unknown as NodeJS.ProcessEnv;
    this.next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(port)], { env, stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    this.next.stdout!.on("data", (text) => (said += text));
    this.next.stderr!.on("data", (text) => (said += text));
    const until = Date.now() + 30_000;
    while (!(await fetch(`${this.url}/api/config`).then((answer) => answer.ok, () => false))) {
      if (Date.now() > until || this.next.exitCode !== null) throw new Error(`The app did not start:\n${said}`);
      await new Promise((done) => setTimeout(done, 100));
    }
    try {
      this.browser = await chromium.launch({ headless: true });
    } catch (error) {
      throw new Error(`No browser. Run: pnpm exec playwright-core install chromium-headless-shell\n${error instanceof Error ? error.message.split("\n")[0] : error}`);
    }
    return this;
  }

  async stop() {
    await this.browser?.close();
    if (this.next && this.next.exitCode === null) {
      this.next.kill();
      await new Promise((done) => this.next!.once("exit", done));
    }
    await this.comfy.close();
  }

  /** A person's browser: tabs opened in it share storage, and nothing else does. */
  async profile(): Promise<Profile> {
    const context = await this.browser!.newContext({ viewport: { width: 1280, height: 1600 }, reducedMotion: "reduce" });
    this.contexts.push(context);
    context.setDefaultTimeout(10_000);
    await context.clock.install({ time: NOW });
    // Chosen, as the first run would otherwise depend on which answer came first.
    await context.addInitScript(() => localStorage.setItem("sorant-director-engine", "gateway"));
    await context.route("**/*", (route) => {
      const url = route.request().url();
      if (url.startsWith(`${this.url}/`) || /^(data|blob):/.test(url)) return route.fallback();
      this.escaped.push(url);
      return route.abort();
    });
    return new Profile(this, context);
  }
  async closeProfiles() {
    await Promise.all(this.contexts.splice(0).map((context) => context.close()));
  }
}

export class Profile {
  constructor(private app: App, readonly context: BrowserContext) {}
  async open(path = "/"): Promise<Page> {
    const page = await this.context.newPage();
    page.on("pageerror", (error) => this.app.errors.push(String(error)));
    await page.goto(this.app.url + path);
    return page;
  }
}

/**
 * Move the page's clock on until something is so. The clock is the page's own,
 * so polls and retries happen because a test moved it, never because it waited.
 */
export async function until(pages: Page | Page[], what: string, holds: () => boolean | Promise<boolean>, { limit = 60_000, step = 500 } = {}) {
  const all = [pages].flat();
  for (let moved = 0; ; moved += step) {
    if (await holds()) return;
    if (moved >= limit) throw new Error(`Never happened, over ${limit / 1000} s of the page's time: ${what}`);
    for (const page of all) await page.clock.runFor(step);
    // Real time for the request that step sent to come back.
    await new Promise((done) => setTimeout(done, 25));
  }
}
