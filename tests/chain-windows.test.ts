/** Every clip length a Remix sends in parts, frame by frame from 20 s to eight minutes. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { applyParams } from "@/lib/params";
import { getWorkflow } from "@/lib/workflows";
import {
  CHAIN_FPS, CHAIN_LEAD, CHAIN_OVER_FRAMES, CHAIN_WINDOW_FRAMES, chainPartOf, chainValue, chainWindows, isChained, MAX_CHAIN_SECONDS,
} from "@/lib/workflows/chain";

const FIRST = CHAIN_OVER_FRAMES + 1;
const LAST = MAX_CHAIN_SECONDS * CHAIN_FPS;
/** What H3 makes without rounding a length up and inventing the rest. */
const onGrid = (frames: number) => (frames - 5) % 17 === 0;

test("the lengths covered are the ones sent in parts", () => {
  assert.deepEqual([FIRST, LAST], [481, 11_520]);
  assert.equal(isChained((FIRST - 1) / CHAIN_FPS), false);
  assert.equal(isChained(FIRST / CHAIN_FPS), true);
});

for (const continuous of [false, true]) {
  describe(continuous ? "continuous parts" : "parts on their own", () => {
    // One loop, so a failure names its length and 11,040 passes are one line.
    const each = (check: (windows: ReturnType<typeof chainWindows>, total: number, where: string) => void) => {
      for (let total = FIRST; total <= LAST; total += 1) check(chainWindows(total / CHAIN_FPS, continuous), total, `${total} frames`);
    };

    test("cover every frame once: no gap, no overlap, nothing past the end", () => {
      each((windows, total, where) => {
        let at = 0;
        for (const window of windows) {
          assert.equal(window.start, at, where);
          assert.ok(window.frames > 0, where);
          at += window.frames;
        }
        assert.equal(at, total, where);
        assert.ok(windows.length > 1, where);
      });
    });

    test("every run fits the box, and each but the last is a length H3 makes exactly", () => {
      each((windows, _total, where) => {
        windows.forEach((window, index) => {
          const run = window.frames + (window.lead ?? 0);
          assert.ok(run <= CHAIN_WINDOW_FRAMES, `${where}: part ${index + 1} runs ${run}`);
          if (index < windows.length - 1) assert.ok(onGrid(run), `${where}: part ${index + 1} runs ${run}`);
        });
      });
    });

    test(continuous ? "every part after the first re-reads the 22 frames it is held to, and the last has room for them" : "no part re-reads anything, and the last is no sliver", () => {
      each((windows, _total, where) => {
        windows.forEach((window, index) => {
          assert.equal(window.lead ?? 0, continuous && index > 0 ? CHAIN_LEAD : 0, `${where}: part ${index + 1}`);
          assert.ok(window.start >= (window.lead ?? 0), where);
        });
        assert.ok(windows.at(-1)!.frames >= (continuous ? 17 : CHAIN_WINDOW_FRAMES / 3), `${where}: the last part is ${windows.at(-1)!.frames}`);
      });
    });

    test("each reads back as it was written, the last as 'to the end of the clip'", () => {
      each((windows, _total, where) => {
        windows.forEach((window, index) => {
          assert.deepEqual(chainPartOf(chainValue(windows, index)), {
            part: index + 1, parts: windows.length, start: window.start, lead: window.lead ?? 0,
            frames: index === windows.length - 1 ? 0 : window.frames,
          }, where);
        });
      });
    });

    test("the graph loads that stretch, and drops what it only re-read", () => {
      const remix = getWorkflow("minimax-h3-ref2v")!;
      for (const total of [481, 600, 601, 5_000, 11_519, 11_520]) {
        const windows = chainWindows(total / CHAIN_FPS, continuous);
        for (const index of [0, 1, windows.length - 1]) {
          const { start, frames, lead = 0 } = windows[index];
          const { graph } = applyParams(remix, {
            reference_video: "c.mp4", prompt: "snow", literal_prompt: true, seed: 1,
            segment: chainValue(windows, index), source_seconds: (frames + lead) / CHAIN_FPS, part_tail: lead ? "t.latent" : "",
          });
          const where = `${total} frames, part ${index + 1}`;
          const load = Object.values(graph).find((node) => node.class_type === "VHS_LoadVideo")!.inputs;
          assert.equal(load.skip_first_frames, start - lead, where);
          assert.equal(load.frame_load_cap, index === windows.length - 1 ? 0 : frames + lead, where);
          assert.equal(graph["179"].inputs.batch_index, lead, where);
          assert.equal(graph["180"].inputs.start_index, lead / CHAIN_FPS, where);
          assert.equal(Object.values(graph).filter((node) => node.class_type === "LoadLatent").length, lead ? 2 : 0, where);
        }
      }
    });
  });
}

test("what is not a part reads back as none", () => {
  for (const value of [undefined, "", "0/2:0:100", "3/2:0:100", "1/2:0", "1/2:-5:100", "a/b:c:d", "1/2:0:100:22:9"]) assert.equal(chainPartOf(value), null, String(value));
});
