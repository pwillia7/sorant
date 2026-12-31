/** The guard every offline check runs under. See scripts/lib/no-egress.cjs. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "no-egress-"));
const server = createServer((_request, response) => response.end("here"));
before(() => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)));
after(() => {
  server.close();
  rmSync(home, { recursive: true });
});

test("this machine answers, and nothing else is reached by fetch, https or a bare socket", async () => {
  const log = join(home, "refused.log");
  const { port } = server.address() as AddressInfo;
  // Addresses set aside for documentation, so that a broken guard still reaches nobody.
  const script = `(async () => {
    const said = [await fetch("http://127.0.0.1:${port}").then((r) => r.text())];
    said.push(await fetch("http://192.0.2.1:8188/prompt").catch((e) => e.cause.code));
    said.push(await new Promise((done) => require("https").get("https://comfy.example/").on("error", (e) => done(e.code))));
    said.push(await new Promise((done) => require("net").connect(443, "192.0.2.2").on("error", (e) => done(e.code))));
    console.log(JSON.stringify(said));
  })()`;
  const out = await new Promise<string>((done, broke) =>
    execFile(process.execPath, ["--require", resolve("scripts/lib/no-egress.cjs"), "-e", script], { env: { PATH: process.env.PATH, SORANT_EGRESS_LOG: log } as unknown as NodeJS.ProcessEnv, timeout: 10_000 }, (error, said) => (error ? broke(error) : done(said))));
  assert.deepEqual(JSON.parse(out), ["here", "ENOTLOCAL", "ENOTLOCAL", "ENOTLOCAL"]);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["192.0.2.1:8188", "comfy.example:443", "192.0.2.2:443"]);
});
