/**
 * A `!` typed or pasted as the first character of an empty composer turns shell mode on and is
 * consumed. Text from an IME never does, nor does a full-width `！`.
 */
export function shellModeEntry(input: {
  readonly previous: string;
  readonly next: string;
  readonly composing: boolean;
  /** The session may run commands on this environment. */
  readonly allowed: boolean;
}): { readonly command: string } | null {
  if (!input.allowed || input.composing || input.previous.length > 0) return null;
  return input.next.startsWith("!") ? { command: input.next.slice(1) } : null;
}

export function shellModeExits(key: string, prompt: string): boolean {
  return key === "Escape" || (key === "Backspace" && prompt.length === 0);
}
