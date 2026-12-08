import { describe, expect, it } from "vite-plus/test";

import { modStatusText, modUiSubscriptionInput, modPaneRevealKey } from "./modUi.logic";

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

  it("reveals nothing on the first roster a client sees", () => {
    expect(modPaneRevealKey(null, { panes: [flow], focusRequested: null })).toBeNull();
  });

  it("adds a pane the mod opens without selecting it", () => {
    expect(
      modPaneRevealKey(
        { panes: [flow], focusRequested: null },
        { panes: [flow, probe], focusRequested: null },
      ),
    ).toBeNull();
  });

  it("reveals a pane the mod asks to focus once", () => {
    const before = { panes: [flow, probe], focusRequested: null };
    const focused = { panes: [flow, probe], focusRequested: "m:flow" };
    expect(modPaneRevealKey(before, focused)).toBe("m:flow");
    expect(modPaneRevealKey(focused, focused)).toBeNull();
    expect(modPaneRevealKey(null, focused)).toBe("m:flow");
  });
});
