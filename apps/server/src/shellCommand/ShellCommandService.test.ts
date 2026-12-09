// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off - fixtures check real process ids, write rc files and inherit PATH.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ShellCommandRunInput,
  ThreadId,
  type ShellCommandError,
  type ShellCommandResult,
  type ShellCommandStreamEvent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as LaunchedChild from "../process/launchedChild.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "../terminal/Manager.ts";
import {
  make,
  shellCommandArgs,
  threadEventEndsShellCommands,
  type ShellCommandServiceOptions,
  type ShellCommandThread,
} from "./ShellCommandService.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layer = Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node)));

const THREAD = ThreadId.make("thread-shell");

// A killed process can linger as a zombie until its parent reaps it; that counts as gone.
const isAlive = (pid: number) => {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
};

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly threads: Map<string, ShellCommandThread>;
}

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = NodeFS.realpathSync(yield* fs.makeTempDirectoryScoped());
  const home = NodePath.join(root, "home");
  const worktree = NodePath.join(root, "worktree");
  NodeFS.mkdirSync(home);
  // Ubuntu's /etc/bash.bashrc prints a sudo hint to interactive shells in a home without this.
  NodeFS.writeFileSync(NodePath.join(home, ".sudo_as_admin_successful"), "");
  NodeFS.mkdirSync(worktree);
  const threads = new Map<string, ShellCommandThread>([
    [THREAD, { cwd: worktree, projectRoot: root, worktreePath: worktree }],
  ]);
  return { root, home, threads } satisfies Fixture;
});

const makeService = (
  fixture: Fixture,
  options: Partial<ShellCommandServiceOptions> & { readonly env?: NodeJS.ProcessEnv } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const manager = yield* makeWithOptions({
      logsDir: yield* fs.makeTempDirectoryScoped(),
      ptyAdapter: { spawn: () => Effect.die("terminals are not used here") },
      env: options.env ?? {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: fixture.home,
        SHELL: "/bin/bash",
        PORT: "4999",
      },
    });
    return yield* make({
      resolveThread: (threadId) => Effect.succeed(fixture.threads.get(threadId) ?? null),
      commandShell: manager.commandShell,
      spawn: LaunchedChild.spawnNative,
      platform: "linux",
      stopGraceMs: 200,
      stuckAfterKillMs: 200,
      ...options,
    });
  });

type Service = Effect.Success<ReturnType<typeof makeService>>;

/** A subscriber that reads events in order, as one client would. */
const subscriber = (service: Service, threadId: ThreadId = THREAD) =>
  Effect.gen(function* () {
    const pull = yield* Stream.toPull(service.subscribe({ threadId }));
    const buffered: ShellCommandStreamEvent[] = [];
    const next = Effect.gen(function* () {
      while (buffered.length === 0) buffered.push(...(yield* pull));
      return buffered.shift()!;
    });
    const until = <T extends ShellCommandStreamEvent["type"]>(
      type: T,
      match: (event: Extract<ShellCommandStreamEvent, { type: T }>) => boolean = () => true,
    ) =>
      Effect.gen(function* () {
        for (;;) {
          const event = yield* next;
          if (event.type === type && match(event as Extract<ShellCommandStreamEvent, { type: T }>))
            return event as Extract<ShellCommandStreamEvent, { type: T }>;
        }
      });
    const snapshot = yield* until("snapshot");
    return { next, until, snapshot, buffered };
  });

const runToResult = (service: Service, command: string, threadId: ThreadId = THREAD) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* subscriber(service, threadId);
      yield* service.run({ threadId, command });
      return (yield* client.until("result-added")).result;
    }),
  );

const runFailure = (service: Service, command: string, threadId: ThreadId = THREAD) =>
  service.run({ threadId, command }).pipe(
    Effect.flip,
    Effect.map((error: ShellCommandError) => error),
  );

describe("ShellCommandService", () => {
  describe("runs", () => {
    it.live("record_success: `echo hi` leaves `$ echo hi`, `hi` and `[exit 0]` pending", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const result = yield* runToResult(service, "echo hi");
        expect(result.record).toBe("$ echo hi\nhi\n[exit 0]");
        const client = yield* subscriber(service);
        expect(client.snapshot.pending.map((pending) => pending.record)).toEqual([result.record]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("record_failure: `false` ends `[exit 1]`", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const result = yield* runToResult(service, "false");
        expect(result.end).toEqual({ type: "exit", code: 1 });
        expect(result.record.endsWith("[exit 1]")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("cwd_is_worktree: runs in the thread's worktree", () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const service = yield* makeService(setup);
        const result = yield* runToResult(service, "pwd");
        expect(result.record).toBe(`$ pwd\n${setup.threads.get(THREAD)!.cwd}\n[exit 0]`);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("run_env_matches_terminal: project env and TERM=dumb, without blocklisted names", () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const service = yield* makeService(setup);
        const result = yield* runToResult(service, "env");
        const lines = result.record.split("\n");
        expect(lines).toContain(`T3CODE_PROJECT_ROOT=${setup.root}`);
        expect(lines).toContain("TERM=dumb");
        expect(lines.some((line) => line.startsWith("PORT="))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("shell_loads_user_rc: an interactive login shell reads the user's rc file", () =>
      Effect.gen(function* () {
        expect(shellCommandArgs("/usr/bin/zsh", "node -v")).toEqual(["-i", "-l", "-c", "node -v"]);
        expect(shellCommandArgs("/bin/bash", "node -v")).toEqual(["-i", "-l", "-c", "node -v"]);
        expect(shellCommandArgs("/usr/bin/fish", "node -v")).toEqual(["-l", "-c", "node -v"]);
        const setup = yield* fixture;
        NodeFS.writeFileSync(NodePath.join(setup.home, ".bash_profile"), ". ~/.bashrc\n");
        // An rc file that returns early outside interactive shells, as most do.
        NodeFS.writeFileSync(
          NodePath.join(setup.home, ".bashrc"),
          "case $- in *i*) ;; *) return;; esac\nexport RC_TOOL=asdf-node\n",
        );
        const service = yield* makeService(setup);
        const result = yield* runToResult(service, "echo $RC_TOOL");
        expect(result.record).toBe("$ echo $RC_TOOL\nasdf-node\n[exit 0]");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("no_shell_var_fallback: without $SHELL the terminal's fallback shell runs it", () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const service = yield* makeService(setup, {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: setup.home },
        });
        const result = yield* runToResult(service, "echo $0");
        expect(result.record).toMatch(/^\$ echo \$0\n(\/usr)?\/bin\/(zsh|bash)\n\[exit 0\]$/);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("stdin_is_dev_null: `cat` ends at once", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const result = yield* runToResult(service, "cat");
        expect(result.record).toBe("$ cat\n[exit 0]");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live(
      "background_job_killed_at_exit: the run ends with the shell and its job is killed",
      () =>
        Effect.gen(function* () {
          const service = yield* makeService(yield* fixture);
          const result = yield* runToResult(service, "sleep 100 & echo $!");
          const pid = Number(result.record.split("\n")[1]);
          expect(result.end).toEqual({ type: "exit", code: 0 });
          expect(isAlive(pid)).toBe(false);
        }).pipe(Effect.scoped, Effect.provide(layer)),
    );
  });

  describe("refuses", () => {
    it.live("run_in_draft_thread: a thread the server does not have yet", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const error = yield* runFailure(service, "ls", ThreadId.make("draft-thread"));
        expect(error.reason).toBe("thread-not-started");
        expect(error.message).toBe("Send a first message to start this thread");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("worktree_missing: an error names the missing folder", () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const service = yield* makeService(setup);
        NodeFS.rmSync(setup.threads.get(THREAD)!.cwd, { recursive: true });
        const error = yield* runFailure(service, "ls");
        expect(error.reason).toBe("cwd-missing");
        expect(error.message).toContain(setup.threads.get(THREAD)!.cwd);
        // The thread is free again.
        NodeFS.mkdirSync(setup.threads.get(THREAD)!.cwd);
        expect((yield* runToResult(service, "true")).end).toEqual({ type: "exit", code: 0 });
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("windows_host_refused", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture, { platform: "win32" });
        const error = yield* runFailure(service, "dir");
        expect(error.reason).toBe("unsupported-host");
        expect(error.message).toBe("Not supported on Windows hosts");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("busy_refused: a second run while one is active", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const client = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "sleep 100" });
        yield* client.until("run");
        const error = yield* runFailure(service, "ls");
        expect(error.reason).toBe("busy");
        expect(error.message).toBe("A command is still running");
        yield* service.stop({ threadId: THREAD });
        yield* client.until("result-added");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("busy_is_atomic: two runs at the same moment start one", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const client = yield* subscriber(service);
        const exits = yield* Effect.all(
          [
            Effect.exit(service.run({ threadId: THREAD, command: "sleep 100" })),
            Effect.exit(service.run({ threadId: THREAD, command: "sleep 100" })),
          ],
          { concurrency: "unbounded" },
        );
        expect(exits.filter(Exit.isSuccess)).toHaveLength(1);
        const failure = exits.find(Exit.isFailure);
        expect(failure && Exit.isFailure(failure) ? String(failure.cause) : "").toContain(
          "A command is still running",
        );
        yield* service.stop({ threadId: THREAD });
        yield* client.until("result-added");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.effect("long_command_refused: commands are 1 to 4,000 characters", () =>
      Effect.sync(() => {
        const decode = Schema.decodeUnknownExit(ShellCommandRunInput);
        expect(Exit.isSuccess(decode({ threadId: THREAD, command: "x".repeat(4_000) }))).toBe(true);
        expect(Exit.isFailure(decode({ threadId: THREAD, command: "x".repeat(4_001) }))).toBe(true);
        expect(Exit.isFailure(decode({ threadId: THREAD, command: "   " }))).toBe(true);
      }),
    );
  });

  describe("stops", () => {
    it.live("stop_escalates: a group that ignores SIGTERM gets SIGKILL and ends `[stopped]`", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const client = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "trap '' TERM; echo ready; sleep 100" });
        yield* client.until("output", (event) => event.output.includes("ready"));
        yield* service.stop({ threadId: THREAD });
        expect((yield* client.until("run")).run.stopping).toBe(true);
        const { result } = yield* client.until("result-added");
        expect(result.end).toEqual({ type: "stopped", stuck: false });
        expect(result.record).toBe("$ trap '' TERM; echo ready; sleep 100\nready\n[stopped]");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("stop_then_clean_exit: a command that exits 0 on SIGTERM still ends `[stopped]`", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture, { stopGraceMs: 60_000 });
        const client = yield* subscriber(service);
        yield* service.run({
          threadId: THREAD,
          command: "trap 'exit 0' TERM; echo ready; sleep 100 & wait",
        });
        yield* client.until("output", (event) => event.output.includes("ready"));
        yield* service.stop({ threadId: THREAD });
        expect((yield* client.until("result-added")).result.end).toEqual({
          type: "stopped",
          stuck: false,
        });
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("stop_after_exit: stopping a finished run changes nothing", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const result = yield* runToResult(service, "echo hi");
        yield* service.stop({ threadId: THREAD });
        const client = yield* subscriber(service);
        expect(client.snapshot.active).toBeNull();
        expect(client.snapshot.pending).toEqual([result]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("stop_kills_group: every process the command started is gone", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const client = yield* subscriber(service);
        yield* service.run({
          threadId: THREAD,
          command: "sleep 100 & echo $!; sleep 100 & echo $!; wait",
        });
        // Interactive bash also reports each job as `[1] <pid>`.
        const pidsIn = (output: string) =>
          output
            .split("\n")
            .filter((line) => /^\d+$/.test(line))
            .map(Number);
        const output = yield* client.until("output", (event) => pidsIn(event.output).length === 2);
        const pids = pidsIn(output.output);
        expect(pids.every(isAlive)).toBe(true);
        yield* service.stop({ threadId: THREAD });
        yield* client.until("result-added");
        expect(pids.some(isAlive)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live(
      "unkillable_process_frees_thread: a group that outlives SIGKILL still ends the run",
      () =>
        Effect.gen(function* () {
          const signals: string[] = [];
          const service = yield* makeService(yield* fixture, {
            spawn: () => {
              const child = Object.assign(new NodeEvents.EventEmitter(), {
                pid: 424_242,
                stdout: new NodeStream.PassThrough(),
                stderr: new NodeStream.PassThrough(),
                stdin: null,
                kill: () => true,
              });
              queueMicrotask(() => child.emit("spawn"));
              return child as unknown as ReturnType<LaunchedChild.Spawn>;
            },
            signalGroup: (_pid, signal) => {
              signals.push(signal);
            },
          });
          const client = yield* subscriber(service);
          yield* service.run({ threadId: THREAD, command: "stuck" });
          yield* client.until("run");
          yield* service.stop({ threadId: THREAD });
          const { result } = yield* client.until("result-added");
          expect(result.record).toBe("$ stuck\n[stopped; a process did not exit]");
          expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
          yield* service.run({ threadId: THREAD, command: "next" });
        }).pipe(Effect.scoped, Effect.provide(layer)),
    );
  });

  describe("clients", () => {
    it.live.each(["reload_reattaches", "relay_drop_keeps_run"])(
      "%s: a client that leaves mid-run finds the run on its next subscribe",
      () =>
        Effect.gen(function* () {
          const service = yield* makeService(yield* fixture);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const first = yield* subscriber(service);
              yield* service.run({ threadId: THREAD, command: "echo started; sleep 1; echo done" });
              yield* first.until("output", (event) => event.output.includes("started"));
            }),
          );
          const second = yield* subscriber(service);
          expect(second.snapshot.active?.command).toBe("echo started; sleep 1; echo done");
          expect(second.snapshot.active?.output).toContain("started");
          const { result } = yield* second.until("result-added");
          expect(result.record).toBe("$ echo started; sleep 1; echo done\nstarted\ndone\n[exit 0]");
        }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("second_client_sees_and_stops: every client sees the run and either can stop it", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const first = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "sleep 100" });
        yield* first.until("run");
        const second = yield* subscriber(service);
        expect(second.snapshot.active?.command).toBe("sleep 100");
        yield* service.stop({ threadId: THREAD });
        expect((yield* first.until("result-added")).result.end.type).toBe("stopped");
        expect((yield* second.until("result-added")).result.end.type).toBe("stopped");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live(
      "two_clients_one_delivery: both see one pending result and one message carries it",
      () =>
        Effect.gen(function* () {
          const service = yield* makeService(yield* fixture);
          const first = yield* subscriber(service);
          const second = yield* subscriber(service);
          yield* service.run({ threadId: THREAD, command: "echo hi" });
          const shown = [
            (yield* first.until("result-added")).result,
            (yield* second.until("result-added")).result,
          ];
          expect(shown[0]).toEqual(shown[1]);
          // One message claims it; a second message meanwhile gets nothing.
          expect(yield* service.claim(THREAD, "message-1")).toEqual([shown[0]]);
          expect(yield* service.claim(THREAD, "message-2")).toEqual([]);
          yield* service.settle(THREAD, "message-1", {
            delivered: [shown[0]!.resultId],
            read: true,
          });
          expect(yield* service.claim(THREAD, "message-3")).toEqual([]);
          expect((yield* first.until("results-removed")).resultIds).toEqual([shown[0]!.resultId]);
          expect((yield* second.until("results-removed")).resultIds).toEqual([shown[0]!.resultId]);
        }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("send_during_run_excludes_output: a message during a run goes without it", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const client = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "echo early; sleep 0.5; echo late" });
        yield* client.until("output", (event) => event.output.includes("early"));
        expect(yield* service.claim(THREAD, "during")).toEqual([]);
        const { result } = yield* client.until("result-added");
        expect(yield* service.claim(THREAD, "after")).toEqual([result]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("discarded_not_delivered: a discarded result is never claimed", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const result = yield* runToResult(service, "echo secret");
        yield* service.discard({ threadId: THREAD, resultId: result.resultId });
        expect(yield* service.claim(THREAD, "message")).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("discard_during_send_refused: a result a message is carrying stays until settled", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        const result = yield* runToResult(service, "echo secret");
        expect(yield* service.claim(THREAD, "message")).toEqual([result]);
        yield* service.discard({ threadId: THREAD, resultId: result.resultId });
        yield* service.settle(THREAD, "message", { delivered: [], read: false });
        expect(yield* service.claim(THREAD, "next")).toEqual([result]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("flood_output_bounded: a slow client gets the latest tail, never a backlog", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture, { liveIntervalMs: 100 });
        const slow = yield* subscriber(service);
        const reader = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "yes" });
        const first = yield* slow.until("output");
        // The slow client stops reading while another reads ten frames, a second's worth.
        const frames: string[] = [first.output];
        for (let index = 0; index < 10; index += 1) {
          frames.push((yield* reader.until("output")).output);
        }
        // What the slow client gets next is one frame of the latest tail, not ten queued ones.
        const caughtUp = yield* slow.until("output");
        expect(slow.buffered).toHaveLength(0);
        frames.push(caughtUp.output);
        for (const frame of frames) {
          expect(frame.length).toBeLessThanOrEqual(16_000);
          expect(frame.split("\n").length).toBeLessThanOrEqual(200);
        }
        yield* service.stop({ threadId: THREAD });
        const { result } = yield* reader.until("result-added");
        expect(result.record.length).toBeLessThanOrEqual(64_000);
        expect(result.record).toContain("characters cut");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("fork_keeps_results_on_parent: a fork's thread has no pending results", () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const fork = ThreadId.make("thread-fork");
        setup.threads.set(fork, setup.threads.get(THREAD)!);
        const service = yield* makeService(setup);
        const result = yield* runToResult(service, "echo parent");
        expect((yield* subscriber(service, fork)).snapshot.pending).toEqual([]);
        expect((yield* subscriber(service)).snapshot.pending).toEqual([result]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );
  });

  describe("races and restores", () => {
    /** Holds the thread lookup of a starting run until the test lets it go. */
    const held = (setup: Fixture) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        return {
          reached,
          release,
          resolveThread: (threadId: ThreadId) =>
            Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(setup.threads.get(threadId) ?? null),
            ),
        };
      });

    it.live("a thread cleared while its run starts never runs it", () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const gate = yield* held(setup);
        const service = yield* makeService(setup, {
          resolveThread: gate.resolveThread,
          globalPending: 1,
        });
        const marker = NodePath.join(setup.root, "ran");
        const running = yield* Effect.forkChild(
          service.run({ threadId: THREAD, command: `touch ${marker}` }),
        );
        yield* Deferred.await(gate.reached);
        yield* service.clearThread(THREAD);
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(running);
        // The thread is free, and the global count was not leaked by the cleared run.
        const other = ThreadId.make("thread-other");
        setup.threads.set(other, setup.threads.get(THREAD)!);
        yield* runToResult(service, "echo b", other);
        expect(NodeFS.existsSync(marker)).toBe(false);
        expect((yield* subscriber(service)).snapshot.pending).toEqual([]);
        expect((yield* subscriber(service, other)).snapshot).toMatchObject({ dropped: 0 });
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("a run that fails to start leaves no card on clients that saw it", () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        setup.threads.set(THREAD, {
          ...setup.threads.get(THREAD)!,
          cwd: NodePath.join(setup.root, "gone"),
        });
        const gate = yield* held(setup);
        const service = yield* makeService(setup, { resolveThread: gate.resolveThread });
        const running = yield* Effect.forkChild(
          Effect.exit(service.run({ threadId: THREAD, command: "ls" })),
        );
        yield* Deferred.await(gate.reached);
        const client = yield* subscriber(service);
        expect(client.snapshot.active).not.toBeNull();
        yield* Deferred.succeed(gate.release, undefined);
        expect(Exit.isFailure(yield* Fiber.join(running))).toBe(true);
        expect(yield* client.until("snapshot")).toMatchObject({ active: null });
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("an archived or moved thread refuses new runs", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture, {
          resolveThread: () => Effect.succeed("closed" as const),
        });
        expect((yield* runFailure(service, "ls")).reason).toBe("thread-closed");
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("a result a message is carrying is not dropped by the cap meanwhile", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture, { perThreadPending: 1 });
        const first = yield* runToResult(service, "echo 1");
        yield* service.claim(THREAD, "carrying");
        yield* runToResult(service, "echo 2");
        yield* service.settle(THREAD, "carrying", { delivered: [first.resultId], read: true });
        const { snapshot } = yield* subscriber(service);
        expect(snapshot.pending.map((result) => result.command)).toEqual(["echo 2"]);
        expect(snapshot.dropped).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("a result the cap drops while a message is read still counts as dropped", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture, { perThreadPending: 1 });
        yield* runToResult(service, "echo 1");
        yield* service.claim(THREAD, "too-big");
        yield* runToResult(service, "echo 2");
        yield* service.settle(THREAD, "too-big", { delivered: [], read: true });
        const { snapshot } = yield* subscriber(service);
        expect(snapshot.pending.map((result) => result.command)).toEqual(["echo 2"]);
        expect(snapshot.dropped).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("a message with nothing to carry still clears the dropped note", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture, { perThreadPending: 1 });
        yield* runToResult(service, "echo 1");
        const second = yield* runToResult(service, "echo 2");
        yield* service.discard({ threadId: THREAD, resultId: second.resultId });
        expect((yield* subscriber(service)).snapshot.dropped).toBe(1);
        yield* service.settle(THREAD, "message", { delivered: [], read: true });
        expect((yield* subscriber(service)).snapshot.dropped).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("a message that does not carry its claimed results leaves them as they were", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture, { perThreadPending: 3 });
        for (const n of [1, 2, 3, 4]) yield* runToResult(service, `echo ${n}`);
        const claimed = yield* service.claim(THREAD, "failed");
        yield* runToResult(service, "echo 5");
        yield* service.settle(THREAD, "failed", { delivered: [], read: false });
        const { snapshot } = yield* subscriber(service);
        expect(claimed.map((result) => result.command)).toEqual(["echo 2", "echo 3", "echo 4"]);
        expect(snapshot.pending.map((result) => result.command)).toEqual([
          "echo 3",
          "echo 4",
          "echo 5",
        ]);
        expect(snapshot.dropped).toBe(2);
        // Freed, they go with the next message; delivering them clears the dropped note.
        const next = yield* service.claim(THREAD, "next");
        yield* service.settle(THREAD, "next", { delivered: [next[0]!.resultId], read: true });
        const after = (yield* subscriber(service)).snapshot;
        expect(after.pending.map((result) => result.command)).toEqual(["echo 4", "echo 5"]);
        expect(after.dropped).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );
  });

  describe("send on finish", () => {
    /** A `send` that takes the pending results, as the server's message would, and records them. */
    const sender = Effect.gen(function* () {
      const sent: string[][] = [];
      const first = yield* Deferred.make<ReadonlyArray<string>>();
      const send: NonNullable<ShellCommandServiceOptions["send"]> = (threadId, delivery) =>
        Effect.gen(function* () {
          const claimId = `send-${sent.length}`;
          const results = yield* delivery.claim(threadId, claimId);
          const ids = results.map((result) => result.resultId);
          sent.push(ids);
          yield* delivery.settle(threadId, claimId, { delivered: ids, read: true });
          yield* Deferred.succeed(first, ids);
        });
      return { sent, first, send };
    });
    const runAs = { sendsMessages: true };

    it.live("send_on_finish_when_idle: a finished run is sent once, with no follow-up", () =>
      Effect.gen(function* () {
        const { sent, first, send } = yield* sender;
        const service = yield* makeService(yield* fixture, { send });
        const client = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "echo hi" }, runAs);
        const { result } = yield* client.until("result-added");
        expect(yield* Deferred.await(first)).toEqual([result.resultId]);
        expect((yield* client.until("results-removed")).resultIds).toEqual([result.resultId]);
        expect(sent).toEqual([[result.resultId]]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("stop_and_failure_send: `false` and a stopped run are both sent", () =>
      Effect.gen(function* () {
        const { sent, send } = yield* sender;
        const service = yield* makeService(yield* fixture, { send });
        const client = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "false" }, runAs);
        const failed = (yield* client.until("result-added")).result;
        yield* client.until("results-removed");
        yield* service.run({ threadId: THREAD, command: "echo ready; sleep 100" }, runAs);
        yield* client.until("output", (event) => event.output.includes("ready"));
        yield* service.stop({ threadId: THREAD });
        const stopped = (yield* client.until("result-added")).result;
        expect(stopped.end).toEqual({ type: "stopped", stuck: false });
        yield* client.until("results-removed");
        expect(sent).toEqual([[failed.resultId], [stopped.resultId]]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live(
      "setting_off_holds_result: `sendOnFinish: false` keeps the result for the next message",
      () =>
        Effect.gen(function* () {
          const { sent, send } = yield* sender;
          const service = yield* makeService(yield* fixture, { send });
          const client = yield* subscriber(service);
          yield* service.run({ threadId: THREAD, command: "echo hi", sendOnFinish: false }, runAs);
          const { result } = yield* client.until("result-added");
          yield* Effect.yieldNow;
          expect(sent).toEqual([]);
          expect(yield* service.claim(THREAD, "next-message")).toEqual([result]);
        }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("runner_without_send_scope_holds_result: no message rights, no send", () =>
      Effect.gen(function* () {
        const { sent, send } = yield* sender;
        const service = yield* makeService(yield* fixture, { send });
        const client = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "echo hi" }, { sendsMessages: false });
        const { result } = yield* client.until("result-added");
        yield* Effect.yieldNow;
        expect(sent).toEqual([]);
        expect(yield* service.claim(THREAD, "next-message")).toEqual([result]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("pending_results_ride_along: a held result goes with the next run's send", () =>
      Effect.gen(function* () {
        const { sent, first, send } = yield* sender;
        const service = yield* makeService(yield* fixture, { send });
        const client = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "echo one", sendOnFinish: false }, runAs);
        const held = (yield* client.until("result-added")).result;
        yield* service.run({ threadId: THREAD, command: "echo two" }, runAs);
        const next = (yield* client.until("result-added")).result;
        expect(yield* Deferred.await(first)).toEqual([held.resultId, next.resultId]);
        expect(sent).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("two_clients_one_send: two viewers, one send", () =>
      Effect.gen(function* () {
        const { sent, first, send } = yield* sender;
        const service = yield* makeService(yield* fixture, { send });
        const web = yield* subscriber(service);
        const desktop = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "echo hi" }, runAs);
        const { result } = yield* web.until("result-added");
        yield* desktop.until("result-added");
        yield* Deferred.await(first);
        yield* web.until("results-removed");
        yield* desktop.until("results-removed");
        expect(sent).toEqual([[result.resultId]]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("discard_before_send: a result discarded before the send claims it is not sent", () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const claimed = yield* Deferred.make<ReadonlyArray<ShellCommandResult>>();
        const service = yield* makeService(yield* fixture, {
          send: (threadId, delivery) =>
            Deferred.await(gate).pipe(
              Effect.andThen(delivery.claim(threadId, "send")),
              Effect.flatMap((results) => Deferred.succeed(claimed, results)),
            ),
        });
        const client = yield* subscriber(service);
        yield* service.run({ threadId: THREAD, command: "echo secret" }, runAs);
        const { result } = yield* client.until("result-added");
        yield* service.discard({ threadId: THREAD, resultId: result.resultId });
        yield* Deferred.succeed(gate, undefined);
        expect(yield* Deferred.await(claimed)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );
  });

  describe("limits and lifecycle", () => {
    it.live("pending_cap_per_thread: a sixth result drops the oldest and says so", () =>
      Effect.gen(function* () {
        const service = yield* makeService(yield* fixture);
        for (let index = 1; index <= 6; index += 1) yield* runToResult(service, `echo ${index}`);
        const { snapshot } = yield* subscriber(service);
        expect(snapshot.pending.map((result) => result.command)).toEqual([
          "echo 2",
          "echo 3",
          "echo 4",
          "echo 5",
          "echo 6",
        ]);
        expect(snapshot.dropped).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live("pending_cap_global: a result past the global cap drops the oldest of any thread", () =>
      Effect.gen(function* () {
        const setup = yield* fixture;
        const other = ThreadId.make("thread-other");
        setup.threads.set(other, setup.threads.get(THREAD)!);
        const service = yield* makeService(setup, { globalPending: 2 });
        yield* runToResult(service, "echo first");
        yield* runToResult(service, "echo second", other);
        yield* runToResult(service, "echo third", other);
        const parent = (yield* subscriber(service)).snapshot;
        expect(parent.pending).toEqual([]);
        expect(parent.dropped).toBe(1);
        expect(
          (yield* subscriber(service, other)).snapshot.pending.map((result) => result.command),
        ).toEqual(["echo second", "echo third"]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live(
      "thread_lifecycle_during_run: ending a thread kills its run and drops its results",
      () =>
        Effect.gen(function* () {
          const service = yield* makeService(yield* fixture);
          yield* runToResult(service, "echo kept");
          const client = yield* subscriber(service);
          yield* service.run({ threadId: THREAD, command: "echo $$; sleep 100" });
          const pid = Number(
            (yield* client.until("output", (event) => event.output !== "")).output,
          );
          yield* service.clearThread(THREAD);
          const cleared = yield* client.until("snapshot");
          expect(cleared).toEqual({ type: "snapshot", active: null, pending: [], dropped: 0 });
          expect(isAlive(pid)).toBe(false);
          const thread = { handoff: undefined } as const;
          expect(threadEventEndsShellCommands({ type: "thread.archived", payload: thread })).toBe(
            true,
          );
          expect(threadEventEndsShellCommands({ type: "thread.deleted", payload: thread })).toBe(
            true,
          );
          expect(
            threadEventEndsShellCommands({
              type: "thread.metadata-updated",
              payload: { handoff: { state: "departing" } },
            }),
          ).toBe(true);
          expect(threadEventEndsShellCommands({ type: "thread.forked", payload: thread })).toBe(
            false,
          );
          expect(
            threadEventEndsShellCommands({
              type: "thread.metadata-updated",
              payload: { handoff: { state: "pending" } },
            }),
          ).toBe(false);
        }).pipe(Effect.scoped, Effect.provide(layer)),
    );

    it.live(
      "restart_kills_and_clears: closing the service kills the run; a new one starts empty",
      () =>
        Effect.gen(function* () {
          const setup = yield* fixture;
          const scope = yield* Scope.make();
          const service = yield* makeService(setup).pipe(Scope.provide(scope));
          const pid = yield* Effect.gen(function* () {
            const client = yield* subscriber(service);
            yield* service.run({ threadId: THREAD, command: "echo $$; sleep 100" });
            return Number((yield* client.until("output", (event) => event.output !== "")).output);
          }).pipe(Scope.provide(scope));
          yield* Scope.close(scope, Exit.void);
          expect(isAlive(pid)).toBe(false);
          const restarted = yield* makeService(setup);
          const { snapshot } = yield* subscriber(restarted);
          expect(snapshot).toEqual({ type: "snapshot", active: null, pending: [], dropped: 0 });
        }).pipe(Effect.scoped, Effect.provide(layer)),
    );
  });
});
