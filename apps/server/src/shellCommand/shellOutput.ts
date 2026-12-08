import {
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  SHELL_COMMAND_LIVE_TAIL_MAX_CHARS,
  SHELL_COMMAND_LIVE_TAIL_MAX_LINES,
  type ShellCommandEnd,
} from "@t3tools/contracts";

const RECORD_MAX_CHARS = COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS;
const SHELL_OUTPUT_HEAD_CHARS = 4_000;
// A line with no newline is broken here, so `yes | tr -d '\n'` cannot grow without bound.
const LINE_MAX_CHARS = RECORD_MAX_CHARS;
const TAIL_BLOCK_CHARS = 4_096;

const ANSI_ESCAPE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[PX^_][^\u001b]*\u001b\\|[@-Z\\-_]|$)/g;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
// `bash -i` without a terminal prints these before running anything.
const BASH_NO_TERMINAL_WARNINGS = [
  /^bash: cannot set terminal process group \(-?\d+\): /,
  /^bash: no job control in this shell$/,
];

const isLowSurrogate = (text: string, index: number) => {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
};

/** Moves a cut forward past the second half of a split character, so no half is kept. */
const cutStart = (text: string, index: number) =>
  index > 0 && index < text.length && isLowSurrogate(text, index) ? index + 1 : index;

function finalLineText(line: string): string {
  const withoutEnding = line.endsWith("\r") ? line.slice(0, -1) : line;
  const overwritten = withoutEnding.slice(withoutEnding.lastIndexOf("\r") + 1);
  return overwritten.replace(ANSI_ESCAPE, "").replace(CONTROL_CHARACTERS, "");
}

/**
 * A run's output as the agent will read it: decoded, one final text per line, and bounded to
 * the first 4,000 characters plus a tail that fills the rest of a 64,000-character record.
 */
export class ShellOutput {
  private readonly decoders = {
    stdout: new TextDecoder("utf-8"),
    stderr: new TextDecoder("utf-8"),
  };
  private readonly prefix: string;
  private readonly tailCapacity: number;
  private head = "";
  private headClosed = false;
  private tail: string[] = [];
  private tailChars = 0;
  private dropped = 0;
  private pending = "";
  private linesSeen = 0;
  private readonly bash: boolean;

  constructor(command: string, options?: { readonly shell?: string }) {
    this.prefix = `$ ${command}\n`;
    this.tailCapacity = Math.max(
      0,
      RECORD_MAX_CHARS - this.prefix.length - SHELL_OUTPUT_HEAD_CHARS,
    );
    this.bash = /(^|\/)bash$/.test(options?.shell ?? "");
  }

  write(chunk: Uint8Array, stream: "stdout" | "stderr" = "stdout"): void {
    this.append(this.decoders[stream].decode(chunk, { stream: true }));
  }

  /** Flushes decoders and the last line without a newline. */
  end(): void {
    this.append(this.decoders.stdout.decode() + this.decoders.stderr.decode());
    if (this.pending.length > 0) this.keep(finalLineText(this.pending));
    this.pending = "";
  }

  retainedChars(): number {
    return this.head.length + this.tailChars + this.pending.length;
  }

  /** The last lines a live card shows, at most 200 lines or 16,000 characters. */
  liveTail(): string {
    let text = this.pending.length > 0 ? finalLineText(this.pending) : "";
    for (
      let index = this.tail.length - 1;
      index >= 0 && text.length < SHELL_COMMAND_LIVE_TAIL_MAX_CHARS;
      index -= 1
    ) {
      text = this.tail[index]! + text;
    }
    if (this.dropped === 0 && text.length < SHELL_COMMAND_LIVE_TAIL_MAX_CHARS) {
      text = this.head + text;
    }
    text = text.endsWith("\n") ? text.slice(0, -1) : text;
    text = text.slice(-SHELL_COMMAND_LIVE_TAIL_MAX_CHARS);
    const lines = text.split("\n");
    return lines.length > SHELL_COMMAND_LIVE_TAIL_MAX_LINES
      ? lines.slice(-SHELL_COMMAND_LIVE_TAIL_MAX_LINES).join("\n")
      : text;
  }

  /** Builds the record text; call `end` first. */
  record(endLine: string): string {
    const tail = this.tail.join("");
    const whole = this.head + tail;
    const closing = (text: string) => (text.length > 0 && !text.endsWith("\n") ? "\n" : "");
    const fits = RECORD_MAX_CHARS - this.prefix.length - endLine.length - closing(whole).length;
    if (this.dropped === 0 && whole.length <= fits) {
      return `${this.prefix}${whole}${closing(whole)}${endLine}`;
    }
    const total = this.head.length + this.dropped + tail.length;
    const headBreak = this.head.endsWith("\n") ? "" : "\n";
    const markerFor = (cut: number) => `[… ${cut} characters cut …]\n`;
    const room = (marker: string) =>
      RECORD_MAX_CHARS -
      this.prefix.length -
      this.head.length -
      headBreak.length -
      marker.length -
      endLine.length -
      1;
    let marker = markerFor(total);
    const keepTail = () =>
      tail.slice(cutStart(tail, tail.length - Math.min(tail.length, room(marker))));
    let kept = keepTail();
    marker = markerFor(total - this.head.length - kept.length);
    kept = keepTail();
    marker = markerFor(total - this.head.length - kept.length);
    return `${this.prefix}${this.head}${headBreak}${marker}${kept}${closing(kept)}${endLine}`;
  }

  private append(text: string): void {
    if (text.length === 0) return;
    this.pending += text;
    let newline = this.pending.indexOf("\n");
    while (newline !== -1) {
      this.line(this.pending.slice(0, newline));
      this.pending = this.pending.slice(newline + 1);
      newline = this.pending.indexOf("\n");
    }
    if (this.pending.length > LINE_MAX_CHARS) {
      this.keep(finalLineText(this.pending));
      this.pending = "";
    }
  }

  private line(raw: string): void {
    const text = finalLineText(raw);
    const seen = this.linesSeen;
    this.linesSeen += 1;
    if (this.bash && seen < BASH_NO_TERMINAL_WARNINGS.length) {
      if (BASH_NO_TERMINAL_WARNINGS[seen]!.test(text)) return;
      this.linesSeen = BASH_NO_TERMINAL_WARNINGS.length;
    }
    this.keep(`${text}\n`);
  }

  private keep(text: string): void {
    const headRoom = this.headClosed ? 0 : SHELL_OUTPUT_HEAD_CHARS - this.head.length;
    if (headRoom > 0) {
      // A split character goes whole into the tail rather than half into each.
      const cut = isLowSurrogate(text, headRoom) ? headRoom - 1 : headRoom;
      this.head += text.slice(0, cut);
      text = text.slice(cut);
      if (text.length > 0) this.headClosed = true;
    }
    if (text.length === 0) return;
    // Lines are kept in blocks, so a flood of short lines never makes a long array.
    const last = this.tail.length - 1;
    if (last >= 0 && this.tail[last]!.length < TAIL_BLOCK_CHARS) this.tail[last] += text;
    else this.tail.push(text);
    this.tailChars += text.length;
    while (this.tailChars > this.tailCapacity && this.tail.length > 0) {
      const excess = this.tailChars - this.tailCapacity;
      const first = this.tail[0]!;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailChars -= first.length;
        this.dropped += first.length;
      } else {
        const cut = cutStart(first, excess);
        this.tail[0] = first.slice(cut);
        this.tailChars -= cut;
        this.dropped += cut;
      }
    }
  }
}

function shellEndLine(end: ShellCommandEnd): string {
  switch (end.type) {
    case "exit":
      return `[exit ${end.code}]`;
    case "signal":
      return `[signal ${end.signal}]`;
    case "stopped":
      return end.stuck ? "[stopped; a process did not exit]" : "[stopped]";
  }
}

export function shellRecord(output: ShellOutput, end: ShellCommandEnd): string {
  output.end();
  return output.record(shellEndLine(end));
}
