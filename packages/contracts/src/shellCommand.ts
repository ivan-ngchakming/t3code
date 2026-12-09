import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const SHELL_COMMAND_MAX_CHARS = 4_000;
/** A live update carries at most this tail of the run's output. */
export const SHELL_COMMAND_LIVE_TAIL_MAX_LINES = 200;
export const SHELL_COMMAND_LIVE_TAIL_MAX_CHARS = 16_000;

const ShellCommandText = TrimmedNonEmptyString.check(Schema.isMaxLength(SHELL_COMMAND_MAX_CHARS));
const ShellCommandResultId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

export const ShellCommandRunInput = Schema.Struct({
  threadId: ThreadId,
  command: ShellCommandText,
  /** Sends the result to the agent when the run ends. Absent means yes. */
  sendOnFinish: Schema.optional(Schema.Boolean),
});
export type ShellCommandRunInput = typeof ShellCommandRunInput.Type;

export const ShellCommandStopInput = Schema.Struct({ threadId: ThreadId });
export type ShellCommandStopInput = typeof ShellCommandStopInput.Type;

export const ShellCommandDiscardInput = Schema.Struct({
  threadId: ThreadId,
  resultId: ShellCommandResultId,
});
export type ShellCommandDiscardInput = typeof ShellCommandDiscardInput.Type;

export const ShellCommandSubscribeInput = Schema.Struct({ threadId: ThreadId });
export type ShellCommandSubscribeInput = typeof ShellCommandSubscribeInput.Type;

export const ShellCommandRun = Schema.Struct({
  runId: ShellCommandResultId,
  command: Schema.String,
  startedAt: Schema.String,
  /** The bounded tail of the output so far. */
  output: Schema.String,
  stopping: Schema.Boolean,
});
export type ShellCommandRun = typeof ShellCommandRun.Type;

export const ShellCommandEnd = Schema.Union([
  Schema.Struct({ type: Schema.Literal("exit"), code: Schema.Int }),
  Schema.Struct({ type: Schema.Literal("signal"), signal: Schema.String }),
  /** `stuck`: a process in the group outlived SIGKILL. */
  Schema.Struct({ type: Schema.Literal("stopped"), stuck: Schema.Boolean }),
]);
export type ShellCommandEnd = typeof ShellCommandEnd.Type;

export const ShellCommandResult = Schema.Struct({
  resultId: ShellCommandResultId,
  command: Schema.String,
  finishedAt: Schema.String,
  end: ShellCommandEnd,
  /** What the agent reads: `$ <command>`, the output and the end marker. */
  record: Schema.String,
});
export type ShellCommandResult = typeof ShellCommandResult.Type;

/** `dropped` counts results the per-thread or global cap removed before they were sent. */
export const ShellCommandStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    active: Schema.NullOr(ShellCommandRun),
    pending: Schema.Array(ShellCommandResult),
    dropped: NonNegativeInt,
  }),
  Schema.Struct({ type: Schema.Literal("run"), run: ShellCommandRun }),
  Schema.Struct({
    type: Schema.Literal("output"),
    runId: ShellCommandResultId,
    output: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("result-added"),
    result: ShellCommandResult,
    dropped: NonNegativeInt,
  }),
  Schema.Struct({
    type: Schema.Literal("results-removed"),
    resultIds: Schema.Array(ShellCommandResultId),
    dropped: NonNegativeInt,
  }),
]);
export type ShellCommandStreamEvent = typeof ShellCommandStreamEvent.Type;

export class ShellCommandError extends Schema.TaggedError<ShellCommandError>()(
  "ShellCommandError",
  {
    reason: Schema.Literals([
      "busy",
      "thread-not-started",
      "thread-closed",
      "cwd-missing",
      "unsupported-host",
      "spawn-failed",
    ]),
    path: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
  },
) {
  override get message() {
    switch (this.reason) {
      case "busy":
        return "A command is still running";
      case "thread-not-started":
        return "Send a first message to start this thread";
      case "thread-closed":
        return "This thread is archived or moved to another machine";
      case "cwd-missing":
        return `The thread's folder does not exist: ${this.path ?? ""}`;
      case "unsupported-host":
        return "Not supported on Windows hosts";
      case "spawn-failed":
        return `The command could not start${this.detail ? `: ${this.detail}` : ""}`;
    }
  }
}
