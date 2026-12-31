import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { FIXTURES } from "./fixtures";
import { buildRun, chars, ROUTES, words } from "./variants";

export const FROZEN_FILE = fileURLToPath(new URL("../../tests/fixtures/director-baseline.json", import.meta.url));

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/** What today's directors are sent for every case and route: a hash of each text and its size. */
export function frozen() {
  return Object.fromEntries(FIXTURES.flatMap((fixture) => ROUTES.map((route) => {
    const { system, user } = buildRun(fixture, "baseline", route);
    return [`${fixture.id} ${route}`, {
      ...(system === null ? { system: null } : { system: hash(system), chars: chars(system), words: words(system) }),
      user: hash(user),
    }];
  })));
}
