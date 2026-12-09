import type {
  ModUiCommands,
  ModUiPane,
  ModUiPaneKey,
  ModUiReveal,
  ModUiStatuses,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { getProviderSlashCommandsForSlashMenu } from "@t3tools/client-runtime/providerSkills";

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

/**
 * The provider commands the `/` menu lists. The machine's probe runs without hooks, so it never
 * sees the commands mods register; they go in after the skill filter, so a skill sharing a mod
 * command's name cannot hide it.
 */
export function slashMenuProviderCommands(
  machine: ReadonlyArray<ServerProviderSlashCommand>,
  skills: ReadonlyArray<ServerProviderSkill>,
  mod: ModUiCommands,
): ReadonlyArray<ServerProviderSlashCommand> {
  const listed = getProviderSlashCommandsForSlashMenu(machine, skills);
  if (mod.length === 0) return listed;
  const names = new Set(mod.map((command) => command.name.toLowerCase()));
  return [...listed.filter((command) => !names.has(command.name.toLowerCase())), ...mod];
}

interface Roster {
  readonly panes: ReadonlyArray<ModUiPane>;
  readonly reveal: ModUiReveal | null;
  readonly focusRequested: ModUiPaneKey | null;
}

/**
 * The tab a roster change brings forward: a pane the mod newly asked to focus, or the server's
 * newest reveal. The first roster a client sees reveals only a focus request, so opening a
 * thread does not pull its panes forward.
 */
export function modPaneRevealKey(previous: Roster | null, next: Roster): ModUiPaneKey | null {
  if (next.focusRequested !== null && next.focusRequested !== previous?.focusRequested) {
    return next.focusRequested;
  }
  if (previous === null || next.reveal === null) return null;
  if (next.reveal.seq === previous.reveal?.seq) return null;
  const { key } = next.reveal;
  if (next.panes.some((pane) => pane.key === key)) return key;
  // The revealed pane closed before this client saw it; one it hasn't seen yet stands in.
  const known = new Set(previous.panes.map((pane) => pane.key));
  return next.panes.findLast((pane) => !known.has(pane.key))?.key ?? null;
}
