import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ModUiView } from "@t3tools/client-runtime/state/modUi";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { modUiEnvironment } from "../../state/modUi";
import { useEnvironmentQuery } from "../../state/query";
import { modPaneRevealKey, modUiSubscriptionInput } from "./modUi.logic";

type Roster = Pick<ModUiView, "panes" | "reveal" | "focusRequested">;

/**
 * A Claude thread's mod UI, with its panes mirrored as right-panel tabs. Other providers have
 * none: their thread neither subscribes nor keeps mod tabs.
 */
export function useModUi(
  environmentId: EnvironmentId,
  threadRef: ScopedThreadRef | null,
  driverKind: string | null | undefined,
): ModUiView | null {
  const input = modUiSubscriptionInput(threadRef?.threadId ?? null, driverKind);
  const view =
    useEnvironmentQuery(input === null ? null : modUiEnvironment.view({ environmentId, input }))
      .data ?? null;
  const seen = useRef<{ readonly threadKey: string; roster: Roster | null } | null>(null);
  const panes = view?.panes;
  const reveal = view?.reveal ?? null;
  const focusRequested = view?.focusRequested ?? null;
  const subscribed = input !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Mirrors the server's mod roster into the right-panel store, which lives outside React.
  useEffect(() => {
    if (threadRef === null) return;
    const threadKey = scopedThreadKey(threadRef);
    if (seen.current?.threadKey !== threadKey) seen.current = { threadKey, roster: null };
    const store = useRightPanelStore.getState();
    if (!subscribed) {
      seen.current.roster = null;
      store.reconcileModPaneSurfaces(threadRef, [], null);
      return;
    }
    if (panes === undefined) return;
    const roster = { panes, reveal, focusRequested };
    const revealKey = modPaneRevealKey(seen.current.roster, roster);
    seen.current.roster = roster;
    store.reconcileModPaneSurfaces(threadRef, panes, revealKey);
  }, [threadRef, subscribed, panes, reveal, focusRequested]);

  return view;
}
