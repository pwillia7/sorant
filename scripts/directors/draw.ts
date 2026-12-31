import { deflateSync } from "node:zlib";

/** A picture made of flat shapes, so a trial needs nobody's photograph. */
export interface Scene {
  back: string;
  floor: string;
  door?: string;
  people: { x: number; coat: string; hair: string; hat?: string }[];
  /** Bands of flat colour, for a picture that is only a style. */
  blocks?: string[];
}

const NAMED: Record<string, string> = {
  red: "#c62828", black: "#1d1a19", seagreen: "#2e8b57", silver: "#c0c0c0", gold: "#d4a017", saddlebrown: "#8b4513", purple: "#6a1b9a", skin: "#c99a7a",
};
const rgb = (colour: string) => {
  const hex = NAMED[colour] ?? colour;
  return [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
};

const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc = (data: Buffer) => (data.reduce((sum, byte) => CRC[(sum ^ byte) & 255] ^ (sum >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length);
  body.copy(out, 4);
  out.writeUInt32BE(crc(body), body.length + 4);
  return out;
};

export function drawPng(scene: Scene, width = 432, height = 768): Buffer {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  const fill = (colour: string, inside: (x: number, y: number) => boolean) => {
    const [r, g, b] = rgb(colour);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        if (inside(x / width, y / height)) rows.set([r, g, b], y * (width * 3 + 1) + 1 + x * 3);
  };
  const box = (colour: string, left: number, top: number, w: number, h: number) =>
    fill(colour, (x, y) => x >= left && x < left + w && y >= top && y < top + h);
  const disc = (colour: string, cx: number, cy: number, r: number) =>
    fill(colour, (x, y) => (x - cx) ** 2 + (((y - cy) * height) / width) ** 2 < r * r);

  box(scene.back, 0, 0, 1, 1);
  box(scene.floor, 0, 0.78, 1, 0.22);
  scene.blocks?.forEach((colour, i) => box(colour, 0.1 + i * 0.2, 0.15 + (i % 2) * 0.1, 0.2, 0.55));
  if (scene.door) box(scene.door, 0.72, 0.3, 0.2, 0.48);
  for (const { x, coat, hair, hat } of scene.people) {
    disc(hair, x, 0.36, 0.085);
    disc("skin", x, 0.375, 0.065);
    if (hat) box(hat, x - 0.1, 0.3, 0.2, 0.025);
    box(coat, x - 0.09, 0.42, 0.18, 0.24);
    box(coat, x - 0.13, 0.43, 0.035, 0.18);
    box(coat, x + 0.095, 0.43, 0.035, 0.18);
    box("black", x - 0.07, 0.66, 0.055, 0.17);
    box("black", x + 0.015, 0.66, 0.055, 0.17);
  }

  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
