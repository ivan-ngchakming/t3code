import { COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { ShellOutput, shellRecord } from "./shellOutput.ts";

const encode = (text: string) => new TextEncoder().encode(text);

function collect(chunks: ReadonlyArray<string | Uint8Array>, command = "cmd") {
  const output = new ShellOutput(command);
  for (const chunk of chunks) output.write(typeof chunk === "string" ? encode(chunk) : chunk);
  return output;
}

describe("shell output", () => {
  it("record_success: `$ <command>`, the output and the exit marker", () => {
    const output = collect(["hi\n"], "echo hi");
    expect(shellRecord(output, { type: "exit", code: 0 })).toBe("$ echo hi\nhi\n[exit 0]");
  });

  it("record_failure and agent_markers_not_translated: the end markers are fixed English", () => {
    expect(shellRecord(collect([], "false"), { type: "exit", code: 1 })).toBe("$ false\n[exit 1]");
    expect(shellRecord(collect(["x"], "kill"), { type: "signal", signal: "SIGSEGV" })).toBe(
      "$ kill\nx\n[signal SIGSEGV]",
    );
    expect(shellRecord(collect([], "sleep"), { type: "stopped", stuck: false })).toBe(
      "$ sleep\n[stopped]",
    );
    expect(shellRecord(collect([], "sleep"), { type: "stopped", stuck: true })).toBe(
      "$ sleep\n[stopped; a process did not exit]",
    );
  });

  it("output_bound: keeps the first 4,000 characters, a cut marker and a tail within 64,000", () => {
    const lines = Array.from(
      { length: 20_000 },
      (_, index) => `line ${String(index).padStart(5, "0")}`,
    );
    const output = collect([lines.join("\n") + "\n"], "seq");
    const record = shellRecord(output, { type: "exit", code: 0 });
    expect(record.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS);
    expect(record.startsWith("$ seq\nline 00000\nline 00001\n")).toBe(true);
    expect(record).toMatch(/\n\[… \d+ characters cut …\]\n/);
    expect(record.endsWith("line 19999\n[exit 0]")).toBe(true);
    const cut = Number(/\[… (\d+) characters cut …\]/.exec(record)![1]);
    const total = lines.join("\n").length + 1;
    const [head, tail] = record
      .slice("$ seq\n".length, -"[exit 0]".length)
      .split(/\n?\[… \d+ characters cut …\]\n/);
    expect(head!.length).toBe(4_000);
    expect(head!.length + cut + tail!.length).toBe(total);
  });

  it("output_at_bound_no_marker: output that fits exactly is kept whole", () => {
    const command = "fill";
    const end = "[exit 0]";
    const room = COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS - `$ ${command}\n`.length - end.length;
    const text = "a".repeat(room - 1) + "\n";
    const record = shellRecord(collect([text], command), { type: "exit", code: 0 });
    expect(record).toBe(`$ ${command}\n${text}${end}`);
    expect(record.length).toBe(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS);
    const over = shellRecord(collect([`b${text}`], command), { type: "exit", code: 0 });
    expect(over).toContain("characters cut");
    expect(over.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS);
  });

  it("chunk_boundary_decode: a split character or escape survives, and escapes are stripped", () => {
    const bytes = encode("é🙂 \u001b[31mred\u001b[0m \u001b]0;title\u0007done\n");
    const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte));
    const record = shellRecord(collect(chunks, "c"), { type: "exit", code: 0 });
    expect(record).toBe("$ c\né🙂 red done\n[exit 0]");
  });

  it("carriage_return_collapsed: only the final text of each line is kept", () => {
    const output = collect(["10%\r50%", "\r100%\r\ndone\r\n"], "dl");
    expect(shellRecord(output, { type: "exit", code: 0 })).toBe("$ dl\n100%\ndone\n[exit 0]");
  });

  it("flood_output_bounded: memory and the live tail stay bounded however much is written", () => {
    const output = new ShellOutput("yes");
    const chunk = encode("y\n".repeat(32_768));
    for (let index = 0; index < 200; index += 1) output.write(chunk);
    const unbroken = encode("z".repeat(65_536));
    for (let index = 0; index < 20; index += 1) output.write(unbroken);
    expect(output.retainedChars()).toBeLessThanOrEqual(
      2 * COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
    );
    const tail = output.liveTail();
    expect(tail.length).toBeLessThanOrEqual(16_000);
    expect(tail.split("\n").length).toBeLessThanOrEqual(200);
    expect(shellRecord(output, { type: "exit", code: 0 }).length).toBeLessThanOrEqual(
      COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
    );
  });

  it("drops bash's job-control warnings that start an interactive shell without a terminal", () => {
    const output = new ShellOutput("ls", { shell: "/usr/bin/bash" });
    output.write(
      encode(
        "bash: cannot set terminal process group (-1): Inappropriate ioctl for device\nbash: no job control in this shell\nfile\nbash: no job control in this shell\n",
      ),
    );
    expect(shellRecord(output, { type: "exit", code: 0 })).toBe(
      "$ ls\nfile\nbash: no job control in this shell\n[exit 0]",
    );
  });

  it("never keeps half of a character where the head or the tail is cut", () => {
    const output = collect(["🙂".repeat(60_000)], "emoji");
    const record = shellRecord(output, { type: "exit", code: 0 });
    expect(record.isWellFormed()).toBe(true);
    expect(record).toContain("characters cut");
  });
});
