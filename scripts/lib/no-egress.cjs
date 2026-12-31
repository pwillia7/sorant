/**
 * Loaded with `node --require` ahead of every offline check: a connection to
 * anything but this machine fails, and is written down.
 *
 * Under the tests' own mocks, not instead of them. It covers what they cannot:
 * the Next server the browser tests start, and code that opens a socket without
 * going through `fetch`. See scripts/check-release.ts.
 */
const { appendFileSync } = require("node:fs");
const net = require("node:net");

const LOCAL = /^(localhost|127(\.\d+){3}|::1|::ffff:127(\.\d+){3}|\[::1\]|0\.0\.0\.0|::)$/i;

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // `net.connect` hands its arguments on already sorted into an array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first && typeof first === "object" ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
  const host = options.path ? undefined : options.host;
  if (host === undefined || host === null || LOCAL.test(String(host))) return connect.apply(this, args);
  const what = `${host}:${options.port}`;
  if (process.env.SORANT_EGRESS_LOG) appendFileSync(process.env.SORANT_EGRESS_LOG, `${what}\n`);
  process.nextTick(() => this.destroy(Object.assign(new Error(`Refused: an offline check tried to reach ${what}`), { code: "ENOTLOCAL" })));
  return this;
};
