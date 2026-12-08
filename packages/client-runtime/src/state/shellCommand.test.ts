import type { ShellCommandResult, ShellCommandRun } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyShellCommandEvent, EMPTY_SHELL_COMMAND_STATE } from "./shellCommand.ts";

const run: ShellCommandRun = {
  runId: "r1",
  command: "sleep 5; echo done",
  startedAt: "2026-12-08T00:00:00.000Z",
  output: "",
  stopping: false,
};
const result: ShellCommandResult = {
  resultId: "r1",
  command: run.command,
  finishedAt: "2026-12-08T00:00:05.000Z",
  end: { type: "exit", code: 0 },
  record: "$ sleep 5; echo done\ndone\n[exit 0]",
};

describe("applyShellCommandEvent", () => {
  it("follows a run from snapshot to delivery, as every client of the thread does", () => {
    let state = applyShellCommandEvent(EMPTY_SHELL_COMMAND_STATE, {
      type: "snapshot",
      active: run,
      pending: [],
      dropped: 0,
    });
    state = applyShellCommandEvent(state, { type: "output", runId: "r1", output: "partial" });
    expect(state.active?.output).toBe("partial");
    // A late frame of another run changes nothing.
    expect(applyShellCommandEvent(state, { type: "output", runId: "old", output: "x" })).toBe(
      state,
    );
    state = applyShellCommandEvent(state, { type: "result-added", result, dropped: 1 });
    expect(state).toEqual({ active: null, pending: [result], dropped: 1 });
    // A frame after the run ended does not bring it back.
    expect(applyShellCommandEvent(state, { type: "output", runId: "r1", output: "y" })).toBe(state);
    state = applyShellCommandEvent(state, {
      type: "results-removed",
      resultIds: ["r1"],
      dropped: 0,
    });
    expect(state).toEqual(EMPTY_SHELL_COMMAND_STATE);
  });
});
