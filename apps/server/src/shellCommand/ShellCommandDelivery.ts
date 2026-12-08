import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type OrchestrationMessageContext,
  type ShellCommandResult,
  type TerminalContextRecord,
  type ThreadId,
} from "@t3tools/contracts";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

const SLASH_COMMAND = /^\s*\/[^\s/]+(?:\s|$)/u;

export const isSlashCommand = (text: string): boolean => SLASH_COMMAND.test(text);

/** How a user message picks up the thread's pending `!` results. Absent outside the server. */
export interface ShellCommandDeliveryShape {
  /**
   * Marks the thread's pending results as carried by `claimId` and returns them. Another message
   * cannot claim them meanwhile; they stay pending, and on every client, until settled.
   */
  readonly claim: (
    threadId: ThreadId,
    claimId: string,
  ) => Effect.Effect<ReadonlyArray<ShellCommandResult>>;
  /**
   * Removes the `delivered` results and frees the rest of the claim for a later message. `read`:
   * the agent read a message after them, which clears the note that older results were dropped.
   */
  readonly settle: (
    threadId: ThreadId,
    claimId: string,
    outcome: { readonly delivered: ReadonlyArray<string>; readonly read: boolean },
  ) => Effect.Effect<void>;
}

/** How a user message picks up the thread's pending `!` results. Absent outside the server. */
export class ShellCommandDelivery extends Context.Reference<ShellCommandDeliveryShape>(
  "t3/shellCommand/ShellCommandDelivery",
  {
    defaultValue: () => ({ claim: () => Effect.succeed([]), settle: () => Effect.void }),
  },
) {}

function resultRecord(result: ShellCommandResult): TerminalContextRecord {
  const label = sanitizeComposerContextLabel(
    `! ${Array.from(result.command)
      .slice(0, 80)
      .join("")
      .replace(/[[\]\\]/g, "")}`,
    "terminal",
  );
  return {
    version: 1,
    kind: "terminal",
    contextId: toKindScopedComposerContextId("terminal", `shell-${result.resultId}`),
    label,
    terminalId: `shell:${result.resultId}`,
    terminalLabel: label,
    lineStart: 1,
    lineEnd: result.record.split("\n").length,
    text: result.record,
  };
}

/** Adds each result as a terminal context record, referenced after the user's text. */
export function attachShellCommandResults(
  message: { readonly text: string; readonly context: OrchestrationMessageContext | undefined },
  results: ReadonlyArray<ShellCommandResult>,
): {
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
  /** The results the message carries; the others stay pending for a later message. */
  readonly delivered: ReadonlyArray<string>;
} {
  // A slash command must stay exact text, so `/compact` is never turned into a prompt.
  if (results.length === 0 || isSlashCommand(message.text)) {
    return { ...message, delivered: [] };
  }
  const existing = message.context?.records ?? [];
  const records: TerminalContextRecord[] = [];
  let text = message.text;
  for (const result of results) {
    const record = resultRecord(result);
    const reference = formatComposerContextReference(record);
    const next =
      text.length > 0 ? `${text}${records.length === 0 ? "\n\n" : "\n"}${reference}` : reference;
    if (
      existing.length + records.length >= COMPOSER_CONTEXT_MAX_RECORDS ||
      // The server measures the text with quoted responses expanded.
      expandAssistantCitationsForProvider(next).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ) {
      break;
    }
    records.push(record);
    text = next;
  }
  if (records.length === 0) return { ...message, delivered: [] };
  return {
    text,
    context: { version: 1, ...message.context, records: [...existing, ...records] },
    delivered: results.slice(0, records.length).map((result) => result.resultId),
  };
}
