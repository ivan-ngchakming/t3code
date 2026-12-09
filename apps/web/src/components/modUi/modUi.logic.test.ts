import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { searchSlashCommandItems } from "../chat/composerSlashCommandSearch";
import {
  modStatusText,
  modUiSubscriptionInput,
  modPaneRevealKey,
  slashMenuProviderCommands,
} from "./modUi.logic";

describe("modStatusText", () => {
  it("lists non-empty statuses in plugin-name order", () => {
    expect(modStatusText({ q: "b", p: "a", r: "" })).toBe("p: a · q: b");
  });

  it("shows nothing when every status is empty", () => {
    expect(modStatusText({})).toBeNull();
    expect(modStatusText({ r: "" })).toBeNull();
  });

  it("puts many statuses on one line", () => {
    expect(
      modStatusText({ echo: "5", alpha: "1", delta: "4", charlie: "3", bravo: "2 waiting" }),
    ).toBe("alpha: 1 · bravo: 2 waiting · charlie: 3 · delta: 4 · echo: 5");
  });
});

describe("modUiSubscriptionInput", () => {
  it("subscribes only for a Claude thread", () => {
    expect(modUiSubscriptionInput("thread-1", "claudeAgent")).toEqual({ threadId: "thread-1" });
    expect(modUiSubscriptionInput("thread-1", "codex")).toBeNull();
    expect(modUiSubscriptionInput(null, "claudeAgent")).toBeNull();
  });
});

describe("modPaneRevealKey", () => {
  const flow = { key: "m:flow", plugin: "m", id: "flow", title: "Flow" };
  const probe = { key: "p:probe", plugin: "p", id: "probe", title: "Probe" };
  const roster = (
    panes: ReadonlyArray<typeof flow>,
    reveal: { key: string; seq: number } | null = null,
    focusRequested: string | null = null,
  ) => ({ panes, reveal, focusRequested });

  it("reveals nothing on the first roster a client sees", () => {
    expect(modPaneRevealKey(null, roster([flow], { key: "m:flow", seq: 1 }))).toBeNull();
  });

  it("reveals the pane of each new server reveal", () => {
    const opened = roster([flow], { key: "m:flow", seq: 1 });
    expect(modPaneRevealKey(roster([]), opened)).toBe("m:flow");
    expect(modPaneRevealKey(opened, roster([flow, probe], { key: "p:probe", seq: 2 }))).toBe(
      "p:probe",
    );
    expect(modPaneRevealKey(opened, roster([flow, probe], { key: "m:flow", seq: 3 }))).toBe(
      "m:flow",
    );
  });

  it("leaves a known pane alone on a later roster", () => {
    const opened = roster([flow, probe], { key: "p:probe", seq: 2 });
    expect(modPaneRevealKey(opened, roster([flow, probe], { key: "p:probe", seq: 2 }))).toBeNull();
    expect(modPaneRevealKey(opened, roster([flow], null))).toBeNull();
  });

  it("skips a reveal whose pane has left the roster", () => {
    expect(modPaneRevealKey(roster([flow]), roster([flow], { key: "p:probe", seq: 4 }))).toBeNull();
  });

  it("reveals a pane the client has not seen when the revealed one closed meanwhile", () => {
    expect(modPaneRevealKey(roster([]), roster([flow], { key: "p:probe", seq: 4 }))).toBe("m:flow");
  });

  it("reveals a pane the mod asks to focus once", () => {
    const before = roster([flow, probe]);
    const focused = roster([flow, probe], null, "m:flow");
    expect(modPaneRevealKey(before, focused)).toBe("m:flow");
    expect(modPaneRevealKey(focused, focused)).toBeNull();
    expect(modPaneRevealKey(null, focused)).toBe("m:flow");
  });
});

describe("slashMenuProviderCommands", () => {
  const compact = { name: "compact", description: "Clear history but keep a summary" };
  const waves = { name: "waves", description: "Show the Waves pane" };
  const skill = (name: string) => ({ name, path: `/skills/${name}/SKILL.md`, enabled: true });

  it("adds the thread's mod commands to the machine's", () => {
    expect(slashMenuProviderCommands([compact], [], [waves])).toEqual([compact, waves]);
  });

  it("lets a mod command replace a machine command of the same name", () => {
    const mod = { name: "Compact", description: "A mod's compact" };
    expect(slashMenuProviderCommands([compact, waves], [], [mod])).toEqual([waves, mod]);
  });

  it("keeps a mod command whose name a skill shares", () => {
    const flow = { name: "flow", description: "Show the Flow pane" };
    expect(slashMenuProviderCommands([compact, flow], [skill("flow")], [flow])).toEqual([
      compact,
      flow,
    ]);
  });

  it("finds /waves for /wa", () => {
    const items = slashMenuProviderCommands([compact], [], [waves]).map((command) => ({
      id: `provider-slash-command:claudeAgent:${command.name}`,
      type: "provider-slash-command" as const,
      provider: ProviderDriverKind.make("claudeAgent"),
      command,
      label: `/${command.name}`,
      description: command.description ?? "",
    }));
    expect(searchSlashCommandItems(items, "wa").map((item) => item.label)).toEqual(["/waves"]);
  });
});
