"use client";

import { Button, Spinner } from "@/components/ui/button";
import { useToolRun } from "@/hooks/use-tool-run";
import { IMAGE_EDIT_DEFAULTS } from "@/lib/workflows/image-edit-settings";

/**
 * A picture made from another one in the form by a fixed Image Edit, for an
 * empty slot that declares `madeFrom`: Character swap's back view, from the
 * character's picture. One button, since the instruction is the slot's, not
 * the user's; the result lands in the slot, where its own Edit button can
 * change it like any other picture.
 */
export function MadeFrom({
  source,
  button,
  instruction,
  disabled,
  onMade,
}: {
  /** The picture it is made from; nothing to do until there is one. */
  source: string;
  button: string;
  instruction: string;
  disabled?: boolean;
  onMade: (ref: string) => void;
}) {
  const { stage, busy, error, seconds, start, cancel } = useToolRun({ noun: "picture", onDone: onMade });
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled || busy || !source}
          title={source ? undefined : "Add that picture first"}
          onClick={() =>
            void start({
              workflowId: "image-edit",
              params: { ...IMAGE_EDIT_DEFAULTS, image: source, instruction, seed: -1 },
            })
          }
        >
          {button}
        </Button>
        {busy ? (
          <>
            <Spinner className="size-3.5 shrink-0" />
            <span className="text-[12px] text-fg-muted" aria-live="polite">
              {stage === "waiting"
                ? `Waiting for the video that is rendering to finish — this is next. ${seconds}s`
                : stage === "saving"
                  ? "Almost done…"
                  : `Making it… ${seconds}s — usually under half a minute`}
            </span>
            {stage === "waiting" || stage === "working" ? (
              <Button variant="quiet" size="xs" onClick={() => void cancel()}>
                Cancel
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {error ? <p className="text-[12px] text-danger">{error}</p> : null}
    </div>
  );
}
