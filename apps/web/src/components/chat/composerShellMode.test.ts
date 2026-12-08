import { describe, expect, it } from "vite-plus/test";

import { shellModeEntry, shellModeExits } from "./composerShellMode";

describe("composer shell mode", () => {
  const typed = (previous: string, next: string, composing = false) =>
    shellModeEntry({ previous, next, composing, allowed: true });

  it("enters_shell_mode_on_bang: `!` in an empty composer turns it on and is consumed", () => {
    expect(typed("", "!")).toEqual({ command: "" });
  });

  it("paste_bang_enters_shell_mode: a paste that starts with `!` keeps the rest as the command", () => {
    expect(typed("", "!ls -la")).toEqual({ command: "ls -la" });
  });

  it("bang_inside_text_is_text: a `!` after text stays text", () => {
    expect(typed("hi", "hi!")).toBeNull();
    expect(typed(" ", " !")).toBeNull();
  });

  it("ime_bang_no_shell_mode: `!` or `！` from an IME never turns it on", () => {
    expect(typed("", "!", true)).toBeNull();
    expect(typed("", "！")).toBeNull();
  });

  it("guest_bang_is_text: without permission to run commands, `!` is text", () => {
    expect(
      shellModeEntry({ previous: "", next: "!ls", composing: false, allowed: false }),
    ).toBeNull();
  });

  it("leaves_shell_mode: Backspace in an empty composer or Escape turns it off", () => {
    expect(shellModeExits("Backspace", "")).toBe(true);
    expect(shellModeExits("Escape", "git status")).toBe(true);
    expect(shellModeExits("Backspace", "git")).toBe(false);
    expect(shellModeExits("Enter", "")).toBe(false);
  });
});
