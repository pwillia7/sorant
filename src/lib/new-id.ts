/**
 * A UUID made in the browser. `crypto.randomUUID` is only there on HTTPS and
 * localhost, and this app is also opened over plain HTTP at a LAN address.
 */
export function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A seed for a whole project, fixed when it starts so that every part is made alike. */
export const randomSeed = (): number => Math.floor(Math.random() * 2 ** 31);
export const seedOr = (value: unknown): number => {
  const seed = Number(value);
  return Number.isInteger(seed) && seed >= 0 ? seed : randomSeed();
};
