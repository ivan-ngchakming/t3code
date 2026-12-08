import { useAtomValue } from "@effect/atom-react";
import { EMPTY_SHELL_COMMAND_STATE } from "@t3tools/client-runtime/state/shell-command";
import type { EnvironmentId, ShellCommandResult, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { shellCommandEnvironment } from "../../state/shellCommand";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";

function ResultStatus({ result }: { result: ShellCommandResult }) {
  const gt = useGT();
  const end = result.end;
  const failed = end.type !== "exit" || end.code !== 0;
  return (
    <span className={cn("shrink-0 text-xs", failed ? "text-destructive" : "text-muted-foreground")}>
      {end.type === "exit"
        ? gt`exit ${{ code: end.code }}`
        : end.type === "signal"
          ? gt`signal ${{ signal: end.signal }}`
          : end.stuck
            ? gt`stopped; a process did not exit`
            : gt`stopped`}
    </span>
  );
}

function PendingResultCard({
  result,
  onDiscard,
}: {
  result: ShellCommandResult;
  onDiscard: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border bg-card/80 text-sm">
      <div className="flex items-center gap-2 px-2 py-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 basis-1/2 cursor-pointer items-center gap-1.5 text-start"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
          <code className="truncate font-mono text-xs">! {result.command}</code>
        </button>
        <span className="min-w-0 shrink truncate text-xs text-muted-foreground">
          {gt`Goes to the agent with your next message`}
        </span>
        <ResultStatus result={result} />
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Discard output of ${{ command: result.command }}`}
          onClick={onDiscard}
        >
          <XIcon />
        </Button>
      </div>
      {open ? (
        <pre className="max-h-80 overflow-auto border-t px-2 py-1 font-mono text-xs whitespace-pre-wrap">
          {result.record}
        </pre>
      ) : null}
    </div>
  );
}

/** The thread's `!` commands: the active run, then each result waiting for the next message. */
export function ShellRunCards({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const result = useAtomValue(
    shellCommandEnvironment.state({ environmentId, input: { threadId } }),
  );
  const stop = useAtomCommand(shellCommandEnvironment.stop, "shell command stop");
  const discard = useAtomCommand(shellCommandEnvironment.discard, "shell command discard");
  const state = AsyncResult.getOrElse(result, () => EMPTY_SHELL_COMMAND_STATE);
  const { active, pending, dropped } = state;
  if (active === null && pending.length === 0 && dropped === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 pb-1.5" data-testid="shell-run-cards">
      {active !== null ? (
        <div className="rounded-lg border border-primary/40 bg-card/80 text-sm">
          <div className="flex items-center gap-2 px-2 py-1">
            <Spinner className="size-3.5" />
            <code className="min-w-0 flex-1 truncate font-mono text-xs">! {active.command}</code>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={active.stopping}
              onClick={() => void stop({ environmentId, input: { threadId } })}
            >
              {active.stopping ? gt`Stopping…` : gt`Stop`}
            </Button>
          </div>
          {active.output.length > 0 ? (
            <pre
              className={cn(
                "overflow-auto border-t px-2 py-1 font-mono text-xs whitespace-pre-wrap",
                expanded ? "max-h-[60vh]" : "max-h-[20lh]",
              )}
            >
              {active.output}
            </pre>
          ) : null}
          {active.output.split("\n").length > 20 ? (
            <button
              type="button"
              className="w-full cursor-pointer border-t px-2 py-0.5 text-start text-xs text-muted-foreground"
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? gt`Show less` : gt`Show more`}
            </button>
          ) : null}
        </div>
      ) : null}
      {pending.map((pendingResult) => (
        <PendingResultCard
          key={pendingResult.resultId}
          result={pendingResult}
          onDiscard={() =>
            void discard({
              environmentId,
              input: { threadId, resultId: pendingResult.resultId },
            })
          }
        />
      ))}
      {dropped > 0 ? (
        <p className="px-1 text-xs text-muted-foreground">
          {gt`${plural(
            { count: dropped },
            {
              one: part`${{ count: dropped }} older result was dropped before it was sent`,
              other: part`${{ count: dropped }} older results were dropped before they were sent`,
            },
          )}`}
        </p>
      ) : null}
    </div>
  );
}
