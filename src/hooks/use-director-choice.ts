"use client";

import { useCallback, useMemo, useState } from "react";
import {
  readStoredDirectorEngine,
  readStoredLocalDirector,
  readStoredRewriteModel,
  writeStoredDirectorEngine,
  writeStoredLocalDirector,
  writeStoredRewriteModel,
} from "@/lib/param-storage";
import type { DirectorEngine } from "@/lib/workflows/local-director";
import { REWRITE_MODEL } from "@/lib/workflows/rewrite-model";
import type { WorkflowSummary } from "@/lib/workflows/types";

/** Who writes the briefs, for every workflow at once: the machine or the gateway, and which model of each. */
export function useDirectorChoice(
  workflows: WorkflowSummary[],
  /** The local models the ComfyUI machine has; null until it has answered. */
  installed: string[] | null,
) {
  /**
   * Where the prompt rewrite runs, and on which local model when it is the
   * ComfyUI machine. For every workflow at once, like `lowVram`: it is about
   * the setup rather than the shot. See local-director.ts.
   *
   * Until someone chooses, the local director — unless the machine has been
   * asked and has no local model at all, when a run there could only fail.
   * Before the machine answers it is local too: a run sent then that cannot
   * find the file says so and names the way back.
   *
   * The model is the one chosen while the machine has it, and otherwise the
   * best one it does have — a choice made against a machine that has since
   * lost the file, or never had it, is not one a run can keep.
   */
  const [chosenEngine, setChosenEngine] = useState(readStoredDirectorEngine);
  const [chosenLocalDirector, choose] = useState(readStoredLocalDirector);
  const localDirector =
    installed && !installed.includes(chosenLocalDirector)
      ? (installed[0] ?? chosenLocalDirector)
      : chosenLocalDirector;
  const engine: DirectorEngine =
    chosenEngine ?? (installed?.length === 0 ? "gateway" : "local");
  const setEngine = useCallback((next: DirectorEngine) => {
    setChosenEngine(next);
    writeStoredDirectorEngine(next);
  }, []);
  const setLocalDirector = useCallback((id: string) => {
    choose(id);
    writeStoredLocalDirector(id);
  }, []);
  /** What a run sends for it: a model id on a local run, nothing otherwise. */
  const runDirector = engine === "local" ? localDirector : undefined;

  /**
   * Which gateway model writes the briefs, for every workflow — set in the
   * key's dialog beside where the rewrite runs, rather than on each form. Like
   * the local model: about the setup rather than the shot, so a retry or a
   * rerun goes out on today's choice and not the old run's. See `REWRITE_MODEL`.
   *
   * What it offers is the picker a workflow would have drawn: the live
   * catalog's. Taken from a graph that shows its director a picture where
   * there is one, since that is the list that says which models can see. A
   * choice that list no longer has — retired since — falls back to the
   * picker's default, as does no choice at all: the forms' stored values are
   * the old default written back on every load, not something anyone chose.
   */
  const rewritePicker = useMemo(() => {
    const pickers = workflows.flatMap((workflow) =>
      workflow.params.flatMap((param) =>
        param.id === REWRITE_MODEL && param.type === "select" ? [param] : [],
      ),
    );
    return pickers.find((param) => param.options.some((option) => option.group)) ?? pickers[0];
  }, [workflows]);
  const [chosenRewriteModel, setChosenRewriteModel] = useState(readStoredRewriteModel);
  const rewriteModel = useMemo(() => {
    if (!rewritePicker) return undefined;
    const offeredIds = new Set(rewritePicker.options.map((option) => option.value));
    const candidate = [chosenRewriteModel, rewritePicker.default].find(
      (id): id is string => typeof id === "string" && offeredIds.has(id),
    );
    return candidate ?? rewritePicker.options[0]?.value;
  }, [rewritePicker, chosenRewriteModel]);
  const setRewriteModel = useCallback((id: string) => {
    setChosenRewriteModel(id);
    writeStoredRewriteModel(id);
  }, []);

  return {
    engine, setEngine, localDirector, setLocalDirector, installed, runDirector,
    rewritePicker, rewriteModel, setRewriteModel,
  };
}
