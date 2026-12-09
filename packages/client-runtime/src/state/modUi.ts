import {
  MOD_UI_WS_METHODS,
  type ModUiCommands,
  type ModUiPane,
  type ModUiPaneKey,
  type ModUiPaneTree,
  type ModUiReveal,
  type ModUiStatuses,
  type ModUiUpdate,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** A thread's Claude Code mod panes and statuses, as one subscription holds them. */
export interface ModUiView {
  readonly viewerId: string;
  readonly statuses: ModUiStatuses;
  readonly commands: ModUiCommands;
  readonly panes: ReadonlyArray<ModUiPane>;
  readonly reveal: ModUiReveal | null;
  readonly focusRequested: ModUiPaneKey | null;
  readonly paused: boolean;
  readonly trees: Readonly<Record<ModUiPaneKey, ModUiPaneTree>>;
}

function applyModUiUpdate(view: ModUiView | null, update: ModUiUpdate): ModUiView | null {
  switch (update.type) {
    case "snapshot": {
      const { type: _type, ...snapshot } = update;
      return { ...snapshot, reveal: snapshot.reveal ?? null, commands: snapshot.commands ?? [] };
    }
    case "statuses":
      return view && { ...view, statuses: update.statuses };
    case "roster": {
      if (view === null) return null;
      const listed = new Set(update.panes.map((pane) => pane.key));
      return {
        ...view,
        panes: update.panes,
        reveal: update.reveal ?? null,
        commands: update.commands ?? view.commands,
        focusRequested: update.focusRequested,
        paused: update.paused,
        trees: Object.fromEntries(Object.entries(view.trees).filter(([key]) => listed.has(key))),
      };
    }
    case "pane":
      return view && { ...view, trees: { ...view.trees, [update.pane]: update.tree } };
  }
}

export function createModUiEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // One subscription per open Claude thread; its views end with it.
    view: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:mod-ui:view",
      tag: MOD_UI_WS_METHODS.subscribe,
      idleTtlMs: 0,
      transform: (updates) =>
        updates.pipe(
          Stream.scan((): ModUiView | null => null, applyModUiUpdate),
          Stream.filter((view): view is ModUiView => view !== null),
        ),
    }),
    paneView: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mod-ui:pane-view",
      tag: MOD_UI_WS_METHODS.paneView,
    }),
    press: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mod-ui:press",
      tag: MOD_UI_WS_METHODS.press,
    }),
    close: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:mod-ui:close",
      tag: MOD_UI_WS_METHODS.close,
    }),
  };
}
