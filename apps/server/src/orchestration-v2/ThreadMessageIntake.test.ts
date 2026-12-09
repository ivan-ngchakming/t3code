import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  ChatAttachmentId,
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  CommandId,
  GuestMessageId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  RuntimeRequestId,
  ThreadId,
  OrchestrationMessageContext,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type ShellCommandResult,
} from "@t3tools/contracts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  attachShellCommandResults,
  ShellCommandDelivery,
} from "../shellCommand/ShellCommandDelivery.ts";
import { OrchestratorCommandRejectedError, OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

/** A thread that is neither archived, deleted nor moved. */
const OPEN_THREAD_SHELL = { archivedAt: null, deletedAt: null } as never;

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-1"),
      threadId: ThreadId.make("thread-answer"),
      requestId: RuntimeRequestId.make("request-1"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-ambiguous"),
      threadId: ThreadId.make("thread-ambiguous"),
      requestId: RuntimeRequestId.make("request-ambiguous"),
      answers: { q: ["one"] },
      attachmentsByQuestionId: {
        q: [
          {
            type: "image",
            id: pendingId,
            name: "screen.png",
            mimeType: "image/png",
            sizeBytes: 3,
          },
        ],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: OrchestrationV2ServerCommand[] = [];
    const layerGuestShare = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: layerFailingDispatchHandler(captured),
      // Only the share is read.
      getThreadSnapshotWindow: () =>
        Effect.succeed({
          projection: {
            thread: {
              guestShare: {
                messages: [{ id: guestMessageId, status: "pending", attachments: [guestFile] }],
              },
            },
          },
        } as unknown as Effect.Success<
          ReturnType<
            ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshotWindow"]
          >
        >),
    });
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-message"),
      threadId: ThreadId.make("thread-guest"),
      messageId: MessageId.make("message-guest"),
      guestMessageId,
      text: "",
      attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(layerGuestShare), Effect.result);
    const command = captured[0];
    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.attachments).toHaveLength(1);
    // The guest's file, which is already the thread's.
    expect(command.attachments).toEqual([guestFile]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    // The edit omits `attachments`, as an older client's does, so the queued ones stay.
    const edit = (run: string, managesProviders: boolean) =>
      dispatchCommand(
        {
          type: "queued-run.edit",
          commandId: CommandId.make(`edit-${run}-${managesProviders}`),
          threadId,
          runId: RunId.make(run),
          text: " /LOGOUT ",
        },
        { managesProviders },
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) => Effect.succeed(commandId === "edit-replayed-false"),
            hasAcceptedReceipt: (commandId) => Effect.succeed(commandId === "edit-replayed-false"),
            getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
            getThreadRecords: () =>
              Effect.succeed({
                runs: ["attached", "bare"].map((id) => ({
                  id: RunId.make(id),
                  status: "queued",
                  userMessageId: MessageId.make(id),
                })),
              } as never),
            getMessagesById: (_threadId, [id]) =>
              Effect.succeed(
                new Map([[id, { attachments: id === "attached" ? [image] : [] }]]) as never,
              ),
          }),
        ),
        Effect.flip,
      );

    expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
    expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
    expect(captured).toEqual([]);
    yield* edit("attached", false);
    yield* edit("bare", true);
    // A retry of an accepted edit reaches its receipt after its run left the queue.
    yield* edit("replayed", false);
    // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
    expect(captured).toMatchObject([
      { runId: "attached", attachments: [image] },
      { runId: "bare" },
      { runId: "replayed" },
    ]);
    expect(captured[1]).not.toHaveProperty("attachments");
    expect(captured[2]).not.toHaveProperty("attachments");
  }).pipe(Effect.provide(layerIntakeTest)),
);

const decodeMessageContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

const shellResult = (resultId: string, command: string, record: string): ShellCommandResult => ({
  resultId,
  command,
  finishedAt: "2026-12-08T00:00:00.000Z",
  end: { type: "exit", code: 0 },
  record,
});

/** Pending `!` results the way the shell command service holds them: claimed, then settled. */
const pendingShellResults = (results: ReadonlyArray<ShellCommandResult>) => {
  const pending = new Map<string, ShellCommandResult[]>([["thread-shell", [...results]]]);
  const claims = new Map<string, string>();
  return {
    pending,
    claims,
    layer: Layer.succeed(ShellCommandDelivery, {
      claim: (threadId, claimId) =>
        Effect.sync(() => {
          const free = (pending.get(threadId) ?? []).filter(
            (result) => !claims.has(result.resultId),
          );
          for (const result of free) claims.set(result.resultId, claimId);
          return free;
        }),
      settle: (threadId, claimId, { delivered }) =>
        Effect.sync(() => {
          pending.set(
            threadId,
            (pending.get(threadId) ?? []).filter((result) => !delivered.includes(result.resultId)),
          );
          for (const [resultId, owner] of claims) if (owner === claimId) claims.delete(resultId);
        }),
    }),
  };
};

const shellMessage = (commandId: string, text: string): OrchestrationV2Command => ({
  type: "message.dispatch",
  commandId: CommandId.make(commandId),
  threadId: ThreadId.make("thread-shell"),
  messageId: MessageId.make(`message-${commandId}`),
  text,
  attachments: [],
  dispatchMode: { type: "queue_after_active" },
  createdBy: "user",
  creationSource: "web",
});

const acceptingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: (command) => {
      captured.push(command);
      return Effect.succeed({ storedEvents: [] } as never);
    },
    hasReceipt: () => Effect.succeed(false),
    hasAcceptedReceipt: () => Effect.succeed(false),
    getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
    getThreadRecords: noPendingRuntimeRequests,
  });

it.effect(
  "delivery_on_next_message: pending `!` results ride the next message after its text, once",
  () =>
    Effect.gen(function* () {
      const shell = pendingShellResults([shellResult("r1", "echo hi", "$ echo hi\nhi\n[exit 0]")]);
      const captured: OrchestrationV2ServerCommand[] = [];
      yield* dispatchCommand(shellMessage("why", "why?")).pipe(
        Effect.provide(Layer.merge(acceptingDispatch(captured), shell.layer)),
      );
      const command = captured[0];
      if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
      const records = command.context?.records ?? [];
      expect(records).toEqual([
        {
          version: 1,
          kind: "terminal",
          contextId: expect.any(String),
          label: "!echo hi",
          terminalId: "shell:r1",
          terminalLabel: "!echo hi",
          lineStart: 1,
          lineEnd: 3,
          text: "$ echo hi\nhi\n[exit 0]",
        },
      ]);
      expect(command.text).toBe(
        `why?\n\n[!echo hi](t3-context://v1/terminal/${(records[0] as { contextId: string }).contextId})`,
      );
      expect(shell.pending.get("thread-shell")).toEqual([]);
      // The next message carries nothing.
      yield* dispatchCommand(shellMessage("again", "and now?")).pipe(
        Effect.provide(Layer.merge(acceptingDispatch(captured), shell.layer)),
      );
      expect(captured[1]).toMatchObject({ text: "and now?" });
      expect(captured[1]).not.toHaveProperty("context");
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a message the server does not accept leaves its `!` results pending", () =>
  Effect.gen(function* () {
    const result = shellResult("r1", "echo hi", "$ echo hi\nhi\n[exit 0]");
    const shell = pendingShellResults([result]);
    const rejecting = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        Effect.fail(
          new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
          }),
        ),
      hasReceipt: () => Effect.succeed(false),
      hasAcceptedReceipt: () => Effect.succeed(false),
      getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
      getThreadRecords: noPendingRuntimeRequests,
    });
    yield* dispatchCommand(shellMessage("rejected", "why?")).pipe(
      Effect.provide(Layer.merge(rejecting, shell.layer)),
      Effect.result,
    );
    expect(shell.pending.get("thread-shell")).toEqual([result]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("answer_does_not_take_results: an answer to the agent leaves `!` results pending", () =>
  Effect.gen(function* () {
    const result = shellResult("r1", "ls", "$ ls\n[exit 0]");
    const shell = pendingShellResults([result]);
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-shell"),
      threadId: ThreadId.make("thread-shell"),
      requestId: RuntimeRequestId.make("request-shell"),
      answers: { q: ["Yes"] },
    }).pipe(Effect.provide(Layer.merge(acceptingDispatch(captured), shell.layer)));
    expect(captured).toHaveLength(1);
    expect(shell.pending.get("thread-shell")).toEqual([result]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("scheduled_prompt_bang_is_text: a prompt that starts with `!` is sent as text", () =>
  Effect.gen(function* () {
    const shell = pendingShellResults([]);
    const sent: ThreadManagementService.ThreadManagementSendInput[] = [];
    yield* ThreadMessageIntake.sendToThread({
      projectId: ProjectId.make("project-shell"),
      commandId: CommandId.make("scheduled-bang"),
      threadId: ThreadId.make("thread-shell"),
      messageId: MessageId.make("message-scheduled-bang"),
      scheduledTaskId: ScheduledTaskId.make("task-bang"),
      text: "!rm -rf build",
      attachments: [],
      mode: "queue",
      createdBy: "user",
      creationSource: "server",
    }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            sendToThread: (input) => {
              sent.push(input);
              return Effect.succeed({ message: { attachments: [] } } as never);
            },
          }),
          shell.layer,
        ),
      ),
    );
    expect(sent.map((input) => input.text)).toEqual(["!rm -rf build"]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it("provider_receives_terminal_context: a full 64,000-character record reaches the agent", () => {
  const lines = Array.from({ length: 6_000 }, (_, index) => `output line ${index}`);
  let record = `$ big\n${lines.join("\n")}`;
  record = `${record.slice(0, COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS - "\n[exit 0]".length)}\n[exit 0]`;
  expect(record.length).toBe(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS);
  const message = attachShellCommandResults({ text: "summarize", context: undefined }, [
    shellResult("big", "big", record),
  ]);
  const decoded = decodeMessageContext(message.context);
  expect(decoded.records).toHaveLength(1);
  // Every provider gets this one projection (ProviderTurnStartService).
  const prompt = projectComposerContextForProvider({
    text: message.text,
    records: decoded.records,
  });
  expect(prompt).toContain("terminal: !big");
  expect(prompt).toContain("1 | $ big");
  expect(prompt).toContain(`${record.split("\n").length} | [exit 0]`);
});

it.effect("a message the server may not have recorded leaves its `!` results pending", () =>
  Effect.gen(function* () {
    const result = shellResult("r1", "echo hi", "$ echo hi\nhi\n[exit 0]");
    const failed = pendingShellResults([result]);
    yield* dispatchCommand(shellMessage("failed", "why?")).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: (command) =>
              Effect.fail(
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "write failed",
                }),
              ),
            hasReceipt: () => Effect.succeed(false),
            hasAcceptedReceipt: () => Effect.succeed(false),
            getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
            getThreadRecords: noPendingRuntimeRequests,
          }),
          failed.layer,
        ),
      ),
      Effect.result,
    );
    expect(failed.pending.get("thread-shell")).toEqual([result]);

    // A socket that drops mid-dispatch interrupts the request.
    const dropped = pendingShellResults([result]);
    const started = yield* Deferred.make<void>();
    const fiber = yield* dispatchCommand(shellMessage("dropped", "why?")).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            hasReceipt: () => Effect.succeed(false),
            hasAcceptedReceipt: () => Effect.succeed(false),
            getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
            getThreadRecords: noPendingRuntimeRequests,
          }),
          dropped.layer,
        ),
      ),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(dropped.pending.get("thread-shell")).toEqual([result]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it("results wait for a later message when this one has no room or is a slash command", () => {
  const results = [shellResult("r1", "echo 🙂".padEnd(79, "x") + "🙂🙂", "$ x\n[exit 0]")];
  expect(attachShellCommandResults({ text: "/compact", context: undefined }, results)).toEqual({
    text: "/compact",
    context: undefined,
    delivered: [],
  });
  const full = {
    version: 1 as const,
    records: Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS }, (_, index) => ({
      version: 1 as const,
      kind: "mention" as const,
      contextId: `m${index}`,
      label: "x",
      path: "x",
    })),
  };
  expect(
    attachShellCommandResults({ text: "hi", context: decodeMessageContext(full) }, results)
      .delivered,
  ).toEqual([]);
  // A label cut at 80 characters never keeps half of a character.
  const attached = attachShellCommandResults({ text: "hi", context: undefined }, results);
  const record = attached.context!.records[0] as { label: string };
  expect(record.label.isWellFormed()).toBe(true);
  expect(attached.delivered).toEqual(["r1"]);
  // The limit is measured as the server measures it, with quoted responses expanded.
  const reference = attached.text.length - "hi\n\n".length;
  const quote = serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread-shell"),
    messageId: MessageId.make("reply"),
    text: "quoted",
    start: 0,
    end: 6,
    prefix: "",
    suffix: "",
  });
  const text = `${quote} ${"a".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS - quote.length - reference - 10)}`;
  expect(expandAssistantCitationsForProvider(text).length).toBeGreaterThan(text.length + 10);
  expect(attachShellCommandResults({ text, context: undefined }, results).delivered).toEqual([]);
});

it.effect("results a recorded message carried leave even when its request fails afterwards", () =>
  Effect.gen(function* () {
    const carried = shellResult("r1", "echo hi", "$ echo hi\nhi\n[exit 0]");
    const shell = pendingShellResults([carried]);
    let stored = false;
    const recorded = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        Effect.sync(() => {
          stored = true;
        }).pipe(
          Effect.andThen(
            Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "reply lost after commit",
              }),
            ),
          ),
        ),
      // The receipt is written once the message is recorded.
      hasReceipt: () => Effect.sync(() => stored),
      hasAcceptedReceipt: () => Effect.sync(() => stored),
      getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
      getThreadRecords: noPendingRuntimeRequests,
    });
    yield* dispatchCommand(shellMessage("recorded", "why?")).pipe(
      Effect.provide(Layer.merge(recorded, shell.layer)),
      Effect.result,
    );
    expect(shell.pending.get("thread-shell")).toEqual([]);
    expect(shell.claims.size).toBe(0);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a request dropped while it checks for a replay keeps its `!` results pending", () =>
  Effect.gen(function* () {
    const result = shellResult("r1", "echo hi", "$ echo hi\nhi\n[exit 0]");
    const shell = pendingShellResults([result]);
    const checking = yield* Deferred.make<void>();
    const fiber = yield* dispatchCommand(shellMessage("checking", "why?")).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: () => Effect.die("not reached"),
            // The replay check hangs until the request drops; the later check answers.
            hasAcceptedReceipt: () => Effect.succeed(false),
            hasReceipt: () =>
              Deferred.isDone(checking).pipe(
                Effect.flatMap((asked) =>
                  asked
                    ? Effect.succeed(false)
                    : Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never)),
                ),
              ),
            getThreadRecords: noPendingRuntimeRequests,
          }),
          shell.layer,
        ),
      ),
      Effect.forkChild,
    );
    yield* Deferred.await(checking);
    yield* Fiber.interrupt(fiber);
    expect(shell.pending.get("thread-shell")).toEqual([result]);
    expect(shell.claims.size).toBe(0);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a retry that replays the first attempt's receipt carries none of its own claim", () =>
  Effect.gen(function* () {
    const later = shellResult("r2", "echo later", "$ echo later\nlater\n[exit 0]");
    const shell = pendingShellResults([later]);
    yield* dispatchCommand(shellMessage("retried", "why?")).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            // The first attempt committed meanwhile; this retry gets its receipt back.
            dispatch: () => Effect.succeed({ storedEvents: [], replayed: true } as never),
            hasReceipt: () => Effect.succeed(false),
            hasAcceptedReceipt: () => Effect.succeed(false),
            getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
            getThreadRecords: noPendingRuntimeRequests,
          }),
          shell.layer,
        ),
      ),
    );
    expect(shell.pending.get("thread-shell")).toEqual([later]);
    expect(shell.claims.size).toBe(0);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a retry sent while the first attempt still runs claims nothing of its own", () =>
  Effect.gen(function* () {
    const first = shellResult("r1", "echo first", "$ echo first\nfirst\n[exit 0]");
    const later = shellResult("r2", "echo later", "$ echo later\nlater\n[exit 0]");
    const shell = pendingShellResults([first]);
    const inFlight = yield* Deferred.make<void>();
    const commit = yield* Deferred.make<void>();
    let stored = false;
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        command.type === "message.dispatch" && command.text.includes("echo first")
          ? Deferred.succeed(inFlight, undefined).pipe(
              Effect.andThen(Deferred.await(commit)),
              Effect.andThen(
                Effect.sync(() => {
                  stored = true;
                  return { storedEvents: [] } as never;
                }),
              ),
            )
          : Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: "retry failed",
              }),
            ),
      hasReceipt: () => Effect.sync(() => stored),
      hasAcceptedReceipt: () => Effect.sync(() => stored),
      getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
      getThreadRecords: noPendingRuntimeRequests,
    });
    const attempt = dispatchCommand(shellMessage("retry", "why?")).pipe(
      Effect.provide(Layer.merge(threads, shell.layer)),
    );
    const firstAttempt = yield* Effect.forkChild(attempt);
    yield* Deferred.await(inFlight);
    shell.pending.set("thread-shell", [first, later]);
    const retry = yield* Effect.forkChild(Effect.result(attempt));
    yield* Deferred.succeed(commit, undefined);
    yield* Fiber.join(firstAttempt);
    yield* Fiber.join(retry);
    // The first attempt carried r1; r2 waits for the next message.
    expect(shell.pending.get("thread-shell")).toEqual([later]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a retry waits for the first attempt, then carries what that attempt did not", () =>
  Effect.gen(function* () {
    const result = shellResult("r1", "echo hi", "$ echo hi\nhi\n[exit 0]");
    const shell = pendingShellResults([result]);
    const inFlight = yield* Deferred.make<void>();
    const fail = yield* Deferred.make<void>();
    const carried: string[] = [];
    let attempts = 0;
    let stored = false;
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        Effect.suspend(() => {
          attempts += 1;
          if (attempts === 1) {
            // The first attempt fails before anything is recorded.
            return Deferred.succeed(inFlight, undefined).pipe(
              Effect.andThen(Deferred.await(fail)),
              Effect.andThen(
                Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "lost before commit",
                  }),
                ),
              ),
            );
          }
          stored = true;
          if (command.type === "message.dispatch") carried.push(command.text);
          return Effect.succeed({ storedEvents: [] } as never);
        }),
      hasReceipt: () => Effect.sync(() => stored),
      hasAcceptedReceipt: () => Effect.sync(() => stored),
      getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
      getThreadRecords: noPendingRuntimeRequests,
    });
    const attempt = dispatchCommand(shellMessage("waits", "why?")).pipe(
      Effect.provide(Layer.merge(threads, shell.layer)),
    );
    const first = yield* Effect.forkChild(Effect.result(attempt));
    yield* Deferred.await(inFlight);
    const retry = yield* Effect.forkChild(attempt);
    // The retry has started and is waiting; the first attempt has not failed yet.
    yield* Effect.yieldNow;
    expect(attempts).toBe(1);
    yield* Deferred.succeed(fail, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(retry);
    expect(carried).toHaveLength(1);
    expect(carried[0]).toContain("!echo hi");
    expect(shell.pending.get("thread-shell")).toEqual([]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

const serverSend = (id: string) =>
  ThreadMessageIntake.sendShellCommandResults({
    threadId: ThreadId.make("thread-shell"),
    commandId: CommandId.make(`shell-command:${id}`),
    messageId: MessageId.make(`shell-command:${id}`),
  });

it.effect(
  "send_on_finish_message: the server's send is a user message with no text, queued behind any turn",
  () =>
    Effect.gen(function* () {
      const earlier = shellResult("r0", "git status", "$ git status\nclean\n[exit 0]");
      const latest = shellResult("r1", "ls", "$ ls\na\n[exit 0]");
      const shell = pendingShellResults([earlier, latest]);
      const captured: OrchestrationV2ServerCommand[] = [];
      yield* serverSend("a").pipe(
        Effect.provide(Layer.merge(acceptingDispatch(captured), shell.layer)),
      );
      expect(captured).toHaveLength(1);
      const command = captured[0];
      if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
      // A running turn or queued messages keep it in the queue; an idle thread starts it.
      expect(command).toMatchObject({
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        attachments: [],
      });
      // Earlier results that were held ride along, in order, and the text is only their references.
      const records = command.context?.records ?? [];
      expect(records.map((record) => (record as { terminalId: string }).terminalId)).toEqual([
        "shell:r0",
        "shell:r1",
      ]);
      expect(command.text.startsWith("[!git status](t3-context://")).toBe(true);
      expect(shell.pending.get("thread-shell")).toEqual([]);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("server_send_skipped_when_nothing_claimed: no results left, no message", () =>
  Effect.gen(function* () {
    const shell = pendingShellResults([]);
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* serverSend("empty").pipe(
      Effect.provide(Layer.merge(acceptingDispatch(captured), shell.layer)),
    );
    expect(captured).toEqual([]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "user_message_claims_first: a user's message that took the results leaves the server nothing",
  () =>
    Effect.gen(function* () {
      const result = shellResult("r1", "ls", "$ ls\n[exit 0]");
      const shell = pendingShellResults([result]);
      const captured: OrchestrationV2ServerCommand[] = [];
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // The user's message is mid-dispatch, its claim open, when the server's send runs.
      const holding = Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) => {
          captured.push(command);
          return Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ storedEvents: [] } as never),
          );
        },
        hasReceipt: () => Effect.succeed(false),
        hasAcceptedReceipt: () => Effect.succeed(false),
        getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
        getThreadRecords: noPendingRuntimeRequests,
      });
      const user = yield* dispatchCommand(shellMessage("why", "why?")).pipe(
        Effect.provide(Layer.merge(holding, shell.layer)),
        Effect.forkChild,
      );
      yield* Deferred.await(entered);
      yield* serverSend("late").pipe(Effect.provide(Layer.merge(holding, shell.layer)));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(user);
      expect(captured.map((command) => command.commandId)).toEqual(["why"]);
      expect(shell.pending.get("thread-shell")).toEqual([]);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("failed_send_keeps_results: a refused server send leaves the results pending", () =>
  Effect.gen(function* () {
    const result = shellResult("r1", "ls", "$ ls\n[exit 0]");
    const shell = pendingShellResults([result]);
    const rejecting = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        Effect.fail(
          new OrchestratorCommandRejectedError({
            commandId: command.commandId,
            commandType: command.type,
          }),
        ),
      hasReceipt: () => Effect.succeed(false),
      hasAcceptedReceipt: () => Effect.succeed(false),
      getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
      getThreadRecords: noPendingRuntimeRequests,
    });
    yield* serverSend("refused").pipe(
      Effect.provide(Layer.merge(rejecting, shell.layer)),
      Effect.result,
    );
    expect(shell.pending.get("thread-shell")).toEqual([result]);
    expect(shell.claims.size).toBe(0);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "refused_with_receipt_keeps_results: a refused message leaves a receipt but carried nothing",
  () =>
    Effect.gen(function* () {
      const result = shellResult("r1", "ls", "$ ls\n[exit 0]");
      // The orchestrator writes a refused command's receipt while it refuses it.
      const refused = new Set<string>();
      const refusing = Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) =>
          Effect.sync(() => refused.add(command.commandId)).pipe(
            Effect.andThen(
              Effect.fail(
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "A merge-back transfer is pending",
                }),
              ),
            ),
          ),
        hasReceipt: (commandId) => Effect.sync(() => refused.has(commandId)),
        hasAcceptedReceipt: () => Effect.succeed(false),
        getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
        getThreadRecords: noPendingRuntimeRequests,
      });
      const user = pendingShellResults([result]);
      yield* dispatchCommand(shellMessage("refused", "why?")).pipe(
        Effect.provide(Layer.merge(refusing, user.layer)),
        Effect.result,
      );
      expect(user.pending.get("thread-shell")).toEqual([result]);
      const server = pendingShellResults([result]);
      yield* serverSend("refused").pipe(
        Effect.provide(Layer.merge(refusing, server.layer)),
        Effect.result,
      );
      expect(server.pending.get("thread-shell")).toEqual([result]);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("archive_during_send: a thread archived after the claim gets no message", () =>
  Effect.gen(function* () {
    const shell = pendingShellResults([shellResult("r1", "ls", "$ ls\n[exit 0]")]);
    const captured: OrchestrationV2ServerCommand[] = [];
    const archived = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) => {
        captured.push(command);
        return Effect.succeed({ storedEvents: [] } as never);
      },
      hasReceipt: () => Effect.succeed(false),
      hasAcceptedReceipt: () => Effect.succeed(false),
      getThreadShell: () =>
        Effect.succeed({ archivedAt: "2026-12-09T00:00:00.000Z", deletedAt: null } as never),
      getThreadRecords: noPendingRuntimeRequests,
    });
    yield* serverSend("archived").pipe(Effect.provide(Layer.merge(archived, shell.layer)));
    expect(captured).toEqual([]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "slash_command_does_not_claim: a `/compact` in flight leaves the results to the server's send",
  () =>
    Effect.gen(function* () {
      const result = shellResult("r1", "ls", "$ ls\n[exit 0]");
      const shell = pendingShellResults([result]);
      const captured: OrchestrationV2ServerCommand[] = [];
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holding = Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: (command) => {
          captured.push(command);
          return command.commandId === "compact"
            ? Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as({ storedEvents: [] } as never),
              )
            : Effect.succeed({ storedEvents: [] } as never);
        },
        hasReceipt: () => Effect.succeed(false),
        hasAcceptedReceipt: () => Effect.succeed(false),
        getThreadShell: () => Effect.succeed(OPEN_THREAD_SHELL),
        getThreadRecords: noPendingRuntimeRequests,
      });
      const compact = yield* dispatchCommand(shellMessage("compact", "/compact")).pipe(
        Effect.provide(Layer.merge(holding, shell.layer)),
        Effect.forkChild,
      );
      yield* Deferred.await(entered);
      yield* serverSend("after-compact").pipe(Effect.provide(Layer.merge(holding, shell.layer)));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(compact);
      expect(captured.map((command) => command.commandId)).toEqual([
        "compact",
        "shell-command:after-compact",
      ]);
      expect(shell.pending.get("thread-shell")).toEqual([]);
    }).pipe(Effect.provide(layerIntakeTest)),
);
