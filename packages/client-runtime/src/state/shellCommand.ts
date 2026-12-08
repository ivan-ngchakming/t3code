import {
  type ShellCommandResult,
  type ShellCommandRun,
  type ShellCommandStreamEvent,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

/** A thread's `!` commands as the server holds them: one active run and the pending results. */
export interface ShellCommandState {
  readonly active: ShellCommandRun | null;
  readonly pending: ReadonlyArray<ShellCommandResult>;
  /** Results the caps removed before a message took them. */
  readonly dropped: number;
}

export const EMPTY_SHELL_COMMAND_STATE: ShellCommandState = {
  active: null,
  pending: [],
  dropped: 0,
};

export function applyShellCommandEvent(
  state: ShellCommandState,
  event: ShellCommandStreamEvent,
): ShellCommandState {
  switch (event.type) {
    case "snapshot":
      return { active: event.active, pending: event.pending, dropped: event.dropped };
    case "run":
      return { ...state, active: event.run };
    case "output":
      return state.active?.runId === event.runId
        ? { ...state, active: { ...state.active, output: event.output } }
        : state;
    case "result-added":
      return {
        active: state.active?.runId === event.result.resultId ? null : state.active,
        pending: [
          ...state.pending.filter((result) => result.resultId !== event.result.resultId),
          event.result,
        ],
        dropped: event.dropped,
      };
    case "results-removed": {
      const removed = new Set(event.resultIds);
      return {
        ...state,
        pending: state.pending.filter((result) => !removed.has(result.resultId)),
        dropped: event.dropped,
      };
    }
  }
}

export function createShellCommandEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    state: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:shell-command:state",
      subscribe: (input: { readonly threadId: ThreadId }) =>
        subscribe(WS_METHODS.shellCommandSubscribe, input).pipe(
          Stream.scan(() => EMPTY_SHELL_COMMAND_STATE, applyShellCommandEvent),
          // The scan seed is not the server's state.
          Stream.drop(1),
        ),
    }),
    run: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell-command:run",
      tag: WS_METHODS.shellCommandRun,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell-command:stop",
      tag: WS_METHODS.shellCommandStop,
    }),
    discard: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shell-command:discard",
      tag: WS_METHODS.shellCommandDiscard,
    }),
  };
}
