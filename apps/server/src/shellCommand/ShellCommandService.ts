import {
  CommandId,
  MessageId,
  ShellCommandError,
  type ShellCommandDiscardInput,
  type ShellCommandEnd,
  type ShellCommandResult,
  type ShellCommandRun,
  type ShellCommandRunInput,
  type ShellCommandStopInput,
  type ShellCommandStreamEvent,
  type ShellCommandSubscribeInput,
  type ThreadId,
} from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as LaunchedChild from "../process/launchedChild.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  TerminalManager as TerminalManagerService,
  type TerminalManager,
} from "../terminal/Manager.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import { ShellCommandDelivery, type ShellCommandDeliveryShape } from "./ShellCommandDelivery.ts";
import { ShellOutput, shellRecord } from "./shellOutput.ts";

const STOP_GRACE_MS = 3_000;
const STUCK_AFTER_KILL_MS = 5_000;
const LIVE_INTERVAL_MS = 100;
const PENDING_PER_THREAD = 5;
const PENDING_GLOBAL = 200;
// A daemon that keeps the pipes open must not hold the run open after its shell exited.
const PIPE_CLOSE_WAIT_MS = 1_000;

/** Where a thread's commands run, or null when the server has no such thread yet. */
export interface ShellCommandThread {
  readonly cwd: string;
  readonly projectRoot: string;
  readonly worktreePath: string | null;
}

export interface ShellCommandServiceOptions {
  /** Null when the server has no such thread yet; "closed" when it is archived or moved away. */
  readonly resolveThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ShellCommandThread | "closed" | null>;
  readonly commandShell: TerminalManager["Service"]["commandShell"];
  readonly spawn: LaunchedChild.Spawn;
  readonly platform: NodeJS.Platform;
  readonly stopGraceMs?: number;
  readonly stuckAfterKillMs?: number;
  readonly liveIntervalMs?: number;
  readonly perThreadPending?: number;
  readonly globalPending?: number;
  readonly signalGroup?: (pid: number, signal: NodeJS.Signals) => void;
  /** Sends the thread's pending results to the agent, taking them through `delivery`. */
  readonly send?: (threadId: ThreadId, delivery: ShellCommandDeliveryShape) => Effect.Effect<void>;
}

export interface ShellCommandServiceShape {
  /** `sender.sendsMessages`: the person running it may send messages to the agent. */
  readonly run: (
    input: ShellCommandRunInput,
    sender?: { readonly sendsMessages: boolean },
  ) => Effect.Effect<void, ShellCommandError>;
  readonly stop: (input: ShellCommandStopInput) => Effect.Effect<void>;
  readonly discard: (input: ShellCommandDiscardInput) => Effect.Effect<void>;
  readonly subscribe: (input: ShellCommandSubscribeInput) => Stream.Stream<ShellCommandStreamEvent>;
  /** Removes and returns the thread's pending results, for the message that delivers them. */
  readonly claim: ShellCommandDeliveryShape["claim"];
  readonly settle: ShellCommandDeliveryShape["settle"];
  /** Kills the thread's run and drops its results: the thread was archived, deleted or moved. */
  readonly clearThread: (threadId: ThreadId) => Effect.Effect<void>;
}

export class ShellCommandService extends Context.Service<
  ShellCommandService,
  ShellCommandServiceShape
>()("t3/shellCommand/ShellCommandService") {}

/** zsh and bash read `.zshrc` and `.bashrc` only when interactive, where asdf and nvm live. */
export function shellCommandArgs(shell: string, command: string): ReadonlyArray<string> {
  return /(^|\/)(zsh|bash)$/.test(shell) ? ["-i", "-l", "-c", command] : ["-l", "-c", command];
}

/** Archiving, deleting or moving a thread to another environment ends its commands. */
export function threadEventEndsShellCommands(event: {
  readonly type: string;
  readonly payload?: unknown;
}): boolean {
  if (event.type === "thread.archived" || event.type === "thread.deleted") return true;
  if (!event.type.startsWith("thread.")) return false;
  const handoff = (event.payload as { readonly handoff?: { readonly state?: string } } | undefined)
    ?.handoff;
  return handoff?.state === "departing" || handoff?.state === "departed";
}

interface ActiveRun {
  runId: string;
  readonly command: string;
  /** The result goes to the agent when the run ends. */
  readonly send: boolean;
  startedAt: string;
  output: ShellOutput;
  stopping: boolean;
  pid: number | undefined;
  /** Ends the run once; later exits and timers do nothing. */
  finish: ((end: ShellCommandEnd) => void) | undefined;
  exited: boolean;
  /** The thread was cleared; a run still starting must never spawn or must die at once. */
  cleared: boolean;
  child: ReturnType<LaunchedChild.Spawn> | undefined;
}

interface Subscriber {
  readonly events: ShellCommandStreamEvent[];
  outputDirty: boolean;
  readonly wake: Queue.Queue<void>;
}

interface ThreadState {
  active: ActiveRun | null;
  /** `claimedBy`: the message that is carrying the result to the agent right now. */
  pending: Array<ShellCommandResult & { readonly order: number; claimedBy?: string }>;
  dropped: number;
  readonly subscribers: Set<Subscriber>;
}

const runView = (run: ActiveRun): ShellCommandRun => ({
  runId: run.runId,
  command: run.command,
  startedAt: run.startedAt,
  output: run.output.liveTail(),
  stopping: run.stopping,
});

const publicResult = ({
  order: _order,
  claimedBy: _claimedBy,
  ...result
}: ThreadState["pending"][number]) => result;

export const make = Effect.fn("ShellCommandService.make")(function* (
  options: ShellCommandServiceOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const agentScope = yield* AgentScope;
  const random = yield* SecureRandom.SecureRandom;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  const stuckAfterKillMs = options.stuckAfterKillMs ?? STUCK_AFTER_KILL_MS;
  const liveIntervalMs = options.liveIntervalMs ?? LIVE_INTERVAL_MS;
  const perThreadPending = options.perThreadPending ?? PENDING_PER_THREAD;
  const globalPending = options.globalPending ?? PENDING_GLOBAL;
  const signalGroup =
    options.signalGroup ??
    ((pid: number, signal: NodeJS.Signals) => {
      try {
        signalProcessGroup(pid, signal);
      } catch {}
    });

  const threads = new Map<ThreadId, ThreadState>();
  let order = 0;
  let pendingTotal = 0;

  const stateOf = (threadId: ThreadId): ThreadState => {
    let state = threads.get(threadId);
    if (state === undefined) {
      state = { active: null, pending: [], dropped: 0, subscribers: new Set() };
      threads.set(threadId, state);
    }
    return state;
  };
  const forget = (threadId: ThreadId, state: ThreadState) => {
    if (
      state.active === null &&
      state.pending.length === 0 &&
      state.dropped === 0 &&
      state.subscribers.size === 0
    )
      threads.delete(threadId);
  };
  const broadcast = (state: ThreadState, event: ShellCommandStreamEvent) => {
    for (const subscriber of state.subscribers) {
      subscriber.events.push(event);
      Queue.offerUnsafe(subscriber.wake, undefined);
    }
  };
  const wake = (state: ThreadState) => {
    for (const subscriber of state.subscribers) {
      subscriber.outputDirty = true;
      Queue.offerUnsafe(subscriber.wake, undefined);
    }
  };
  const snapshot = (state: ThreadState): ShellCommandStreamEvent => ({
    type: "snapshot",
    active: state.active === null ? null : runView(state.active),
    pending: state.pending.map(publicResult),
    dropped: state.dropped,
  });

  const dropOldestGlobally = () => {
    let oldest:
      | { threadId: ThreadId; state: ThreadState; result: ThreadState["pending"][number] }
      | undefined;
    for (const [threadId, state] of threads) {
      const first = state.pending.find((result) => result.claimedBy === undefined);
      if (first === undefined) continue;
      if (oldest === undefined || first.order < oldest.result.order) {
        oldest = { threadId, state, result: first };
      }
    }
    if (oldest === undefined) return;
    const removed = oldest.result;
    oldest.state.pending = oldest.state.pending.filter((result) => result !== removed);
    pendingTotal -= 1;
    oldest.state.dropped += 1;
    broadcast(oldest.state, {
      type: "results-removed",
      resultIds: [removed.resultId],
      dropped: oldest.state.dropped,
    });
    forget(oldest.threadId, oldest.state);
  };

  /** Drops the oldest results over the cap. Results a message is carrying don't count yet. */
  const capThread = (state: ThreadState): string[] => {
    const dropped: string[] = [];
    let free = state.pending.filter((result) => result.claimedBy === undefined).length;
    for (let index = 0; free > perThreadPending && index < state.pending.length;) {
      if (state.pending[index]!.claimedBy !== undefined) {
        index += 1;
        continue;
      }
      dropped.push(state.pending.splice(index, 1)[0]!.resultId);
      free -= 1;
      pendingTotal -= 1;
      state.dropped += 1;
    }
    return dropped;
  };

  const addResult = (threadId: ThreadId, state: ThreadState, result: ShellCommandResult) => {
    state.pending.push({ ...result, order: order++ });
    pendingTotal += 1;
    const dropped: string[] = [];
    dropped.push(...capThread(state));
    if (dropped.length > 0) {
      broadcast(state, { type: "results-removed", resultIds: dropped, dropped: state.dropped });
    }
    broadcast(state, { type: "result-added", result, dropped: state.dropped });
    for (let excess = pendingTotal - globalPending; excess > 0; excess -= 1) dropOldestGlobally();
    forget(threadId, state);
  };

  const later = (ms: number, effect: () => void) =>
    runFork(Effect.sleep(ms).pipe(Effect.andThen(Effect.sync(effect))));

  const start = Effect.fn("ShellCommandService.start")(function* (
    threadId: ThreadId,
    state: ThreadState,
    run: ActiveRun,
    input: {
      readonly shell: string;
      readonly env: NodeJS.ProcessEnv;
      readonly cwd: string;
    },
  ) {
    const launch = yield* agentScope.wrap({
      command: input.shell,
      args: shellCommandArgs(input.shell, run.command),
      name: "shell-command",
      env: input.env,
      survivesRestart: false,
    });
    if (run.cleared) return;
    run.output = new ShellOutput(run.command, { shell: input.shell });
    const child = options.spawn(launch.command, launch.args, {
      cwd: input.cwd,
      env: input.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    run.child = child;
    let openPipes = 0;
    let pipesClosed: (() => void) | undefined;
    for (const [stream, name] of [
      [child.stdout, "stdout"],
      [child.stderr, "stderr"],
    ] as const) {
      if (stream === null || stream === undefined) continue;
      openPipes += 1;
      stream.on("data", (chunk: Uint8Array) => {
        if (run.finish === undefined) return;
        run.output.write(chunk, name);
        wake(state);
      });
      stream.once("close", () => {
        openPipes -= 1;
        if (openPipes === 0) pipesClosed?.();
      });
      stream.on("error", () => {});
    }

    run.finish = (end) => {
      run.finish = undefined;
      for (const stream of [child.stdout, child.stderr]) stream?.destroy();
      const finishedAt = DateTime.formatIso(DateTime.nowUnsafe());
      const record = shellRecord(run.output, end);
      if (state.active === run) state.active = null;
      addResult(threadId, state, {
        resultId: run.runId,
        command: run.command,
        finishedAt,
        end,
        record,
      });
      if (run.send && options.send !== undefined) {
        runFork(options.send(threadId, { claim, settle }));
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      run.exited = true;
      // Whatever the shell left in its group, such as `cmd &`, ends with it.
      if (run.pid !== undefined) signalGroup(run.pid, "SIGKILL");
      const end: ShellCommandEnd = run.stopping
        ? { type: "stopped", stuck: false }
        : signal !== null
          ? { type: "signal", signal }
          : { type: "exit", code: code ?? 0 };
      if (openPipes === 0) return run.finish?.(end);
      pipesClosed = () => run.finish?.(end);
      later(PIPE_CLOSE_WAIT_MS, () => run.finish?.(end));
    };
    child.once("exit", onExit);
    child.once("error", (error: Error) => {
      if (run.exited) return;
      run.exited = true;
      run.output.write(new TextEncoder().encode(`${error.message}\n`), "stderr");
      run.finish?.({ type: "exit", code: 127 });
    });
    const started = () => {
      run.pid = child.pid;
      if (run.cleared && run.pid !== undefined) signalGroup(run.pid, "SIGKILL");
      else if (run.stopping) requestStop(run);
    };
    if (child.pid !== undefined) started();
    else child.once("spawn", started);
  });

  const requestStop = (run: ActiveRun) => {
    run.stopping = true;
    if (run.pid === undefined || run.exited) return;
    const pid = run.pid;
    signalGroup(pid, "SIGTERM");
    later(stopGraceMs, () => {
      if (run.exited || run.finish === undefined) return;
      signalGroup(pid, "SIGKILL");
      later(stuckAfterKillMs, () => {
        if (run.exited) return;
        run.finish?.({ type: "stopped", stuck: true });
      });
    });
  };

  const run: ShellCommandServiceShape["run"] = Effect.fn("ShellCommandService.run")(function* (
    { threadId, command, sendOnFinish },
    sender,
  ) {
    if (options.platform === "win32") {
      return yield* new ShellCommandError({ reason: "unsupported-host" });
    }
    const state = stateOf(threadId);
    if (state.active !== null) return yield* new ShellCommandError({ reason: "busy" });
    const active: ActiveRun = {
      runId: "",
      command,
      send: sendOnFinish !== false && sender?.sendsMessages === true,
      startedAt: "",
      output: new ShellOutput(command),
      stopping: false,
      pid: undefined,
      finish: undefined,
      exited: false,
      cleared: false,
      child: undefined,
    };
    // Claimed before anything yields, so a second run in the same instant sees it busy.
    state.active = active;
    // Clients may already show the claimed run, through a snapshot or a stop.
    const release = Effect.sync(() => {
      if (state.active === active) {
        state.active = null;
        broadcast(state, snapshot(state));
      }
      forget(threadId, state);
    });
    yield* Effect.gen(function* () {
      active.runId = yield* random.uuidV4();
      active.startedAt = DateTime.formatIso(yield* DateTime.now);
      const thread = yield* options.resolveThread(threadId);
      if (thread === null) return yield* new ShellCommandError({ reason: "thread-not-started" });
      if (thread === "closed") return yield* new ShellCommandError({ reason: "thread-closed" });
      const exists = yield* fileSystem.exists(thread.cwd).pipe(Effect.orElseSucceed(() => false));
      if (!exists) return yield* new ShellCommandError({ reason: "cwd-missing", path: thread.cwd });
      const shell = yield* options
        .commandShell({
          threadId,
          cwd: thread.cwd,
          env: projectScriptRuntimeEnv({
            project: { cwd: thread.projectRoot },
            worktreePath: thread.worktreePath,
          }),
        })
        .pipe(
          Effect.mapError(
            (cause) => new ShellCommandError({ reason: "spawn-failed", detail: cause.message }),
          ),
        );
      yield* start(threadId, state, active, {
        shell: shell.shell,
        env: { ...shell.env, TERM: "dumb" },
        cwd: thread.cwd,
      });
    }).pipe(Effect.onError(() => release));
    if (state.active === active) broadcast(state, { type: "run", run: runView(active) });
  });

  const stop: ShellCommandServiceShape["stop"] = ({ threadId }) =>
    Effect.sync(() => {
      const state = threads.get(threadId);
      const active = state?.active;
      if (state === undefined || active === null || active === undefined || active.stopping) return;
      requestStop(active);
      broadcast(state, { type: "run", run: runView(active) });
    });

  const discard: ShellCommandServiceShape["discard"] = ({ threadId, resultId }) =>
    Effect.sync(() => {
      const state = threads.get(threadId);
      if (state === undefined) return;
      const index = state.pending.findIndex((result) => result.resultId === resultId);
      // A message is carrying it right now; removing the card would not take it back.
      if (index === -1 || state.pending[index]!.claimedBy !== undefined) return;
      state.pending.splice(index, 1);
      pendingTotal -= 1;
      broadcast(state, { type: "results-removed", resultIds: [resultId], dropped: state.dropped });
      forget(threadId, state);
    });

  const claim: ShellCommandServiceShape["claim"] = (threadId, claimId) =>
    Effect.sync(() => {
      const claimed = (threads.get(threadId)?.pending ?? []).filter(
        (result) => result.claimedBy === undefined,
      );
      for (const result of claimed) result.claimedBy = claimId;
      return claimed.map(publicResult);
    });

  const settle: ShellCommandServiceShape["settle"] = (threadId, claimId, { delivered, read }) =>
    Effect.sync(() => {
      const state = threads.get(threadId);
      if (state === undefined) return;
      const removed = new Set(delivered);
      const resultIds: string[] = [];
      const kept = state.pending.filter((result) => {
        if (removed.has(result.resultId)) {
          resultIds.push(result.resultId);
          return false;
        }
        if (result.claimedBy === claimId) delete result.claimedBy;
        return true;
      });
      pendingTotal -= resultIds.length;
      state.pending = kept;
      const before = state.dropped;
      // What was dropped is moot once the agent has read a message after it.
      if (read) state.dropped = 0;
      // Freed results count toward the cap again.
      resultIds.push(...capThread(state));
      if (resultIds.length > 0 || state.dropped !== before) {
        broadcast(state, { type: "results-removed", resultIds, dropped: state.dropped });
      }
      forget(threadId, state);
    });

  const killRun = (run: ActiveRun) => {
    run.cleared = true;
    run.finish = undefined;
    if (run.pid !== undefined && !run.exited) signalGroup(run.pid, "SIGKILL");
    for (const stream of [run.child?.stdout, run.child?.stderr]) stream?.destroy();
  };

  const clearThread: ShellCommandServiceShape["clearThread"] = (threadId) =>
    Effect.sync(() => {
      const state = threads.get(threadId);
      if (state === undefined) return;
      if (state.active !== null) killRun(state.active);
      pendingTotal -= state.pending.length;
      state.active = null;
      state.pending = [];
      state.dropped = 0;
      broadcast(state, snapshot(state));
      forget(threadId, state);
    });

  const subscribe: ShellCommandServiceShape["subscribe"] = ({ threadId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const state = stateOf(threadId);
        const subscriber: Subscriber = {
          events: [snapshot(state)],
          outputDirty: false,
          wake: yield* Queue.sliding<void>(1),
        };
        state.subscribers.add(subscriber);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            state.subscribers.delete(subscriber);
            forget(threadId, state);
          }),
        );
        let lastFrameAt = Number.NEGATIVE_INFINITY;
        // Pulled on demand: a slow client gets the newest tail, never a backlog of frames.
        const next = Effect.gen(function* () {
          for (;;) {
            if (subscriber.events.length > 0) return subscriber.events.splice(0);
            if (!subscriber.outputDirty) {
              yield* Queue.take(subscriber.wake);
              continue;
            }
            const wait = lastFrameAt + liveIntervalMs - (yield* Clock.currentTimeMillis);
            if (wait > 0) {
              yield* Queue.take(subscriber.wake).pipe(Effect.timeoutOption(wait));
              continue;
            }
            subscriber.outputDirty = false;
            lastFrameAt = yield* Clock.currentTimeMillis;
            const active = state.active;
            if (active === null || active.finish === undefined) continue;
            return [
              { type: "output", runId: active.runId, output: active.output.liveTail() } as const,
            ];
          }
        });
        return Stream.fromEffectRepeat(next).pipe(
          Stream.flatMap((events) => Stream.fromIterable(events)),
        );
      }),
    );

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const exits: Promise<void>[] = [];
      for (const state of threads.values()) {
        const active = state.active;
        if (active === null) continue;
        const child = active.child;
        if (child !== undefined && !active.exited) {
          exits.push(new Promise((resolve) => child.once("exit", () => resolve())));
        }
        killRun(active);
      }
      threads.clear();
      await Promise.all(exits);
    }).pipe(Effect.timeoutOption(PIPE_CLOSE_WAIT_MS)),
  );

  return ShellCommandService.of({ run, stop, discard, subscribe, claim, settle, clearThread });
});

export const layer = Layer.effect(
  ShellCommandService,
  Effect.gen(function* () {
    const terminals = yield* TerminalManagerService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const engine = yield* Orchestrator.OrchestratorV2;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const random = yield* SecureRandom.SecureRandom;
    const service = yield* make({
      resolveThread: Effect.fn("ShellCommandService.resolveThread")(
        function* (threadId: ThreadId) {
          const shell = yield* threads.getThreadShell(threadId);
          if (shell === null || shell.deletedAt !== null) return null;
          const moved = shell.handoff?.state === "departing" || shell.handoff?.state === "departed";
          if (shell.archivedAt !== null || moved) return "closed" as const;
          const project = Option.getOrUndefined(yield* projects.getById(shell.projectId));
          const cwd = shell.worktreePath ?? project?.workspaceRoot;
          if (cwd === undefined) return null;
          return {
            cwd,
            projectRoot: project?.workspaceRoot ?? cwd,
            worktreePath: shell.worktreePath,
          };
        },
        Effect.orElseSucceed(() => null),
      ),
      commandShell: terminals.commandShell,
      // On Linux the server's spawner is the process launcher, so a run never forks the server.
      spawn: platform === "linux" ? LaunchedChild.makeLaunch(spawner) : LaunchedChild.spawnNative,
      platform,
      send: Effect.fn("ShellCommandService.send")(function* (threadId, delivery) {
        const id = yield* random.uuidV4();
        yield* ThreadMessageIntake.sendShellCommandResults({
          threadId,
          commandId: CommandId.make(`shell-command:${id}`),
          messageId: MessageId.make(`shell-command:${id}`),
        }).pipe(
          Effect.provideService(ShellCommandDelivery, delivery),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          // A refused send leaves the results pending for the next message.
          Effect.catch((error) =>
            Effect.logWarning("sending a shell command result failed", error),
          ),
        );
      }),
    });
    yield* Stream.runForEach(engine.streamDomainEvents, (event) =>
      threadEventEndsShellCommands(event) ? service.clearThread(event.threadId) : Effect.void,
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("shell command lifecycle stream failed", cause),
      ),
      Effect.forkScoped,
    );
    return service;
  }),
);
