import type { ModUiPane, ModUiPaneKey, ModUiStatuses } from "@t3tools/contracts";

/** `plugin: text` for each mod with a status, in plugin-name order; null when none has one. */
export function modStatusText(statuses: ModUiStatuses): string | null {
  const entries = Object.entries(statuses)
    .filter(([, text]) => text.length > 0)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([plugin, text]) => `${plugin}: ${text}`);
  return entries.length === 0 ? null : entries.join(" · ");
}

/** Mod UI exists only for Claude Code threads; other providers never subscribe. */
export function modUiSubscriptionInput<ThreadId extends string>(
  threadId: ThreadId | null,
  driverKind: string | null | undefined,
): { readonly threadId: ThreadId } | null {
  return threadId !== null && driverKind === "claudeAgent" ? { threadId } : null;
}

interface Roster {
  readonly panes: ReadonlyArray<ModUiPane>;
  readonly focusRequested: ModUiPaneKey | null;
}

/** The pane a mod newly asked to focus, whose tab a roster change brings forward. */
export function modPaneRevealKey(previous: Roster | null, next: Roster): ModUiPaneKey | null {
  return next.focusRequested !== null && next.focusRequested !== previous?.focusRequested
    ? next.focusRequested
    : null;
}
