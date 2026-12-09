import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import { appendUserInputAttachmentPaths } from "../provider/userInputAttachments.ts";
import {
  AuthProvidersManageScope,
  type ChatAttachment,
  type CommandId,
  type MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2Command,
  type ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "./Orchestrator.ts";

import {
  attachShellCommandResults,
  isSlashCommand,
  ShellCommandDelivery,
} from "../shellCommand/ShellCommandDelivery.ts";
import * as AttachmentClaims from "./AttachmentClaims.ts";
import { isProviderSignOutPrompt } from "./CommandPolicy.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// These failures precede commitCommand; generic dispatch errors can follow commits and remain ambiguous.
function dispatchWasNotAccepted(
  error: Orchestrator.OrchestratorV2Error | ThreadManagement.ThreadManagementError,
) {
  switch (error._tag) {
    case "OrchestratorCommandRejectedError":
    case "OrchestratorThreadAlreadyExistsError":
    case "OrchestratorProjectionError":
    case "OrchestratorProviderAdapterError":
    case "OrchestratorCommandPreviouslyRejectedError":
    case "OrchestratorCommandIdConflictError":
    case "OrchestratorSubagentThreadReadOnlyError":
    case "OrchestratorThreadMovedError":
    case "OrchestratorThreadAboveModeLimitError":
    case "OrchestratorProviderSelectionBusyError":
    case "OrchestratorRuntimeModeAboveCeilingError":
    case "ThreadManagementProviderInstanceDisabledError":
    case "ThreadManagementWorktreeRestoreError":
      return true;
    default:
      return false;
  }
}
const isOrchestratorError = Schema.is(Orchestrator.OrchestratorV2Error);
const isThreadManagementError = Schema.is(ThreadManagement.ThreadManagementError);

const releaseUnusedClaims = Effect.fn("ThreadMessageIntake.releaseUnusedClaims")(function* (
  claimedPaths: ReadonlyArray<string>,
  accepted: ReadonlyArray<ChatAttachment>,
) {
  if (claimedPaths.length === 0) return;
  const config = yield* ServerConfig.ServerConfig;
  const retained = new Set(
    accepted.flatMap((attachment) => {
      const path = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      return path ? [path, `${path}.txt`] : [];
    }),
  );
  yield* AttachmentClaims.releaseClaimedAttachments(
    claimedPaths.filter((path) => !retained.has(path)),
  );
});

/**
 * A guest message goes out with the files the guest attached, never ones a client names. They
 * are already the thread's attachments. A message no longer waiting gets none; the orchestrator
 * then refuses or replays the send.
 */
const withGuestAttachments = Effect.fn("ThreadMessageIntake.withGuestAttachments")(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) {
  if (command.guestMessageId === undefined) return command;
  const threads = yield* ThreadManagement.ThreadManagementService;
  // Only the thread record is needed; the window keeps the read small.
  const { projection } = yield* threads
    .getThreadSnapshotWindow(command.threadId, { rowLimit: 1 })
    .pipe(
      Effect.mapError(
        (cause) =>
          new AttachmentClaims.AttachmentClaimError({
            message: "Failed to read the guest message.",
            cause,
          }),
      ),
    );
  const message = projection.thread.guestShare?.messages.find(
    (candidate) => candidate.id === command.guestMessageId && candidate.status === "pending",
  );
  return { ...command, attachments: message?.attachments ?? [] };
});

/**
 * For a caller without `providers:manage`. An edit that omits `attachments` keeps the queued
 * ones, so `/logout` signs out only when the queued message has none. The edit goes on with
 * the files read here, so an edit racing this one cannot strip them afterwards.
 */
export const withQueuedAttachmentsOnSignOutText = Effect.fn(
  "ThreadMessageIntake.withQueuedAttachmentsOnSignOutText",
)(function* (command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>) {
  if (
    command.attachments !== undefined ||
    !isProviderSignOutPrompt({ text: command.text, attachments: [] })
  ) {
    return command;
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  // A retry of an accepted edit replays its receipt, even after its run left the queue.
  if (yield* threads.hasReceipt(command.commandId)) return command;
  const { runs } = yield* threads.getThreadRecords(command.threadId, ["runs"], {
    runIds: [command.runId],
  });
  const queuedRun = runs.find((run) => run.id === command.runId && run.status === "queued");
  const attachments =
    queuedRun === undefined
      ? []
      : ((yield* threads.getMessagesById(command.threadId, [queuedRun.userMessageId])).get(
          queuedRun.userMessageId,
        )?.attachments ?? []);
  if (attachments.length === 0) return yield* rpcAuthorizationError(AuthProvidersManageScope);
  return { ...command, attachments };
});

/**
 * Messages carrying `!` results right now, by commandId. A retry waits for the attempt before it,
 * so the receipt it finds is never a concurrent attempt's. Claims live in this process only.
 */
const shellDeliveriesInFlight = new Map<string, Deferred.Deferred<void>>();

/**
 * `sender.managesProviders` is whether the caller holds `providers:manage`. RPC authorization
 * has already checked every command whose payload shows a provider sign-out; a queued edit
 * that keeps its attachments is the one case decided here.
 */
export const dispatchCommand = Effect.fn("ThreadMessageIntake.dispatchCommand")(function* (
  incoming: OrchestrationV2Command,
  sender: { readonly managesProviders: boolean },
) {
  const command =
    incoming.type === "message.dispatch"
      ? yield* withGuestAttachments(incoming)
      : incoming.type === "queued-run.edit" && !sender.managesProviders
        ? yield* withQueuedAttachmentsOnSignOutText(incoming)
        : incoming;
  const threads = yield* ThreadManagement.ThreadManagementService;
  if (command.type === "runtime-request.respond" && command.attachmentsByQuestionId) {
    const config = yield* ServerConfig.ServerConfig;
    const incomingByQuestionId = command.attachmentsByQuestionId;
    yield* AttachmentClaims.validateAttachmentLimits(Object.values(incomingByQuestionId).flat());
    const claimedPaths: string[] = [];
    const prepared = yield* Effect.gen(function* () {
      const attachmentsByQuestionId: import("@t3tools/contracts").UserInputAttachments = {};
      for (const [questionId, attachments] of Object.entries(incomingByQuestionId)) {
        const claimed = yield* AttachmentClaims.claimPendingAttachments({
          threadId: command.threadId,
          attachments,
        });
        claimedPaths.push(...claimed.claimedPaths);
        Object.defineProperty(attachmentsByQuestionId, questionId, {
          value: claimed.attachments,
          enumerable: true,
        });
      }
      // An answer by message carries its files as message attachments, not paths in its text.
      const { runtimeRequests } = yield* threads
        .getThreadRecords(command.threadId, ["runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AttachmentClaims.AttachmentClaimError({
                message: "Failed to read the question.",
                cause,
              }),
          ),
        );
      const answersByMessage =
        runtimeRequests.find((request) => request.id === command.requestId)?.responseCapability
          .type === "message";
      const answers = answersByMessage
        ? (command.answers ?? {})
        : yield* appendUserInputAttachmentPaths({
            answers: command.answers ?? {},
            attachmentsByQuestionId,
            attachmentsDir: config.attachmentsDir,
          }).pipe(
            Effect.mapError(
              (cause) => new AttachmentClaims.AttachmentClaimError({ message: cause.issue }),
            ),
          );
      return { answers, attachmentsByQuestionId };
    }).pipe(Effect.onError(() => AttachmentClaims.releaseClaimedAttachments(claimedPaths)));
    return yield* threads
      .dispatch({
        ...command,
        answers: prepared.answers,
        attachmentsByQuestionId: prepared.attachmentsByQuestionId,
      })
      .pipe(
        Effect.tap((result) => {
          // Replayed receipts refer to the first answer; release this attempt's unused copies only with a resolved item.
          // Missing questionAnswer means no accepted attachments; missing resolution leaves delivery ambiguous.
          const answeredItems = result.storedEvents.flatMap(({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_input_request" &&
            event.payload.requestId === command.requestId
              ? [event.payload]
              : [],
          );
          return answeredItems.length > 0
            ? releaseUnusedClaims(
                claimedPaths,
                answeredItems.flatMap((item) =>
                  item.questionAnswer === undefined
                    ? []
                    : Object.values(item.questionAnswer.attachmentsByQuestionId).flat(),
                ),
              )
            : Effect.void;
        }),
        Effect.tapError((error) =>
          dispatchWasNotAccepted(error)
            ? AttachmentClaims.releaseClaimedAttachments(claimedPaths)
            : Effect.void,
        ),
      );
  }
  if (
    command.type !== "message.dispatch" &&
    (command.type !== "queued-run.edit" || command.attachments === undefined)
  )
    return yield* threads.dispatch(command);
  // An accepted edit's retry replays its receipt even if a later cleanup removed its files.
  if (command.type === "queued-run.edit" && !(yield* threads.hasReceipt(command.commandId))) {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    // A stale view can keep a file that another client's edit dropped and deleted.
    for (const attachment of command.attachments ?? []) {
      if (AttachmentClaims.attachmentIsPendingUpload(attachment)) continue;
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (
        path !== null &&
        !(yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)))
      ) {
        return yield* new AttachmentClaims.AttachmentClaimError({
          message: `Attachment '${attachment.name}' cannot be sent: attachment not found.`,
        });
      }
    }
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: command.threadId,
    attachments: command.attachments ?? [],
  });
  const context = command.context
    ? remapComposerContextAttachments(
        command.context,
        command.attachments ?? [],
        claimed.attachments,
      )
    : undefined;
  const eligible =
    command.type === "message.dispatch" &&
    command.guestMessageId === undefined &&
    context?.guest === undefined &&
    // A slash command never carries them, so its claim would only hold back the server's send.
    !isSlashCommand(command.text);
  return yield* withShellCommandResults(
    { threadId: command.threadId, commandId: command.commandId, text: command.text, context },
    { eligible },
    (message) =>
      threads
        .dispatch({
          ...command,
          text: message.text,
          attachments: claimed.attachments,
          ...(message.context ? { context: message.context } : {}),
        })
        .pipe(
          Effect.tap((result) =>
            releaseUnusedClaims(
              claimed.claimedPaths,
              result.storedEvents.flatMap(({ event }) =>
                event.type === "message.updated" ? event.payload.attachments : [],
              ),
            ),
          ),
          Effect.tapError((error) =>
            dispatchWasNotAccepted(error)
              ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
              : Effect.void,
          ),
        ),
  );
});

/**
 * Sends a message that carries the thread's pending `!` results. They are claimed, not taken:
 * they leave only once the server has recorded the message that carries them. `dispatch` gets
 * the message with the results attached and the ids of those it carries.
 */
const withShellCommandResults = Effect.fnUntraced(function* <
  A extends { readonly replayed?: true } | undefined,
  E,
  R,
>(
  message: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly text: string;
    readonly context: OrchestrationMessageContext | undefined;
  },
  options: { readonly eligible: boolean },
  dispatch: (
    message: {
      readonly text: string;
      readonly context: OrchestrationMessageContext | undefined;
    },
    delivered: ReadonlyArray<string>,
  ) => Effect.Effect<A, E, R>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shellCommands = yield* ShellCommandDelivery;
  let claims = false;
  const claimId = message.commandId;
  const turn = Deferred.makeUnsafe<void>();
  // The empty-slot check and the take are one synchronous step; only the waiting is interruptible.
  const takeTurn = (
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      const earlier = shellDeliveriesInFlight.get(claimId);
      if (earlier === undefined) {
        shellDeliveriesInFlight.set(claimId, turn);
        claims = true;
        return Effect.void;
      }
      return restore(Deferred.await(earlier)).pipe(Effect.andThen(takeTurn(restore)));
    });
  const freeTurn = Effect.sync(() => {
    if (shellDeliveriesInFlight.get(claimId) !== turn) return;
    shellDeliveriesInFlight.delete(claimId);
    Deferred.doneUnsafe(turn, Exit.void);
  });
  let delivered: ReadonlyArray<string> = [];
  const deliver = Effect.acquireUseRelease(
    Effect.suspend(() =>
      claims ? shellCommands.claim(message.threadId, claimId) : Effect.succeed([]),
    ),
    Effect.fnUntraced(function* (pending) {
      // A retry of a recorded message replays its receipt, which already carried its results.
      const replay = pending.length > 0 && (yield* threads.hasReceipt(message.commandId));
      const attached = attachShellCommandResults(message, replay ? [] : pending);
      delivered = attached.delivered;
      return yield* dispatch(attached, attached.delivered);
    }),
    (_pending, exit) =>
      !claims
        ? Effect.void
        : Effect.gen(function* () {
            // A replayed receipt is the first attempt's message, which did not carry this claim.
            const replayed = Exit.isSuccess(exit) && exit.value?.replayed === true;
            // A failure after the server accepted the message still delivered its results; a
            // refused message leaves a receipt too, but carried nothing.
            const recorded =
              !replayed &&
              ((Exit.isSuccess(exit) && exit.value !== undefined) ||
                (Exit.isFailure(exit) && (yield* threads.hasAcceptedReceipt(message.commandId))));
            yield* shellCommands.settle(message.threadId, claimId, {
              delivered: recorded ? delivered : [],
              // A message the agent reads settles the dropped note; a slash command does not.
              read: recorded && !isSlashCommand(message.text),
            });
          }),
  );
  return yield* Effect.uninterruptibleMask((restore) =>
    (options.eligible ? takeTurn(restore) : Effect.void).pipe(
      Effect.andThen(restore(deliver)),
      Effect.ensuring(freeTurn),
    ),
  );
});

/**
 * The server's own send of a finished `!` run: a user message from the person who ran it, with
 * no text and the thread's pending results as its only context. It queues behind a running turn
 * or queued messages. Sends nothing when no result is left to carry (discarded, or another
 * message took them first).
 */
export const sendShellCommandResults = Effect.fn("ThreadMessageIntake.sendShellCommandResults")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
  }) {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return yield* withShellCommandResults(
      { threadId: input.threadId, commandId: input.commandId, text: "", context: undefined },
      { eligible: true },
      Effect.fnUntraced(function* (message, delivered) {
        if (delivered.length === 0) return undefined;
        // An archive or move clears the results, but not a copy this send already took.
        const shell = yield* threads.getThreadShell(input.threadId);
        const closed =
          shell === null ||
          shell.archivedAt !== null ||
          shell.deletedAt !== null ||
          shell.handoff?.state === "departing" ||
          shell.handoff?.state === "departed";
        if (closed) return undefined;
        return yield* threads.dispatch({
          type: "message.dispatch",
          commandId: input.commandId,
          threadId: input.threadId,
          messageId: input.messageId,
          text: message.text,
          attachments: [],
          ...(message.context ? { context: message.context } : {}),
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "server",
        });
      }),
    );
  },
);

export const sendToThread = Effect.fn("ThreadMessageIntake.sendToThread")(function* (
  input: ThreadManagement.ThreadManagementSendInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const claimed = yield* AttachmentClaims.claimPendingAttachments(input);
  return yield* threads.sendToThread({ ...input, attachments: claimed.attachments }).pipe(
    Effect.tap((result) => releaseUnusedClaims(claimed.claimedPaths, result.message.attachments)),
    Effect.tapError((error) =>
      dispatchWasNotAccepted(error)
        ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
        : Effect.void,
    ),
  );
});

export const launchThread = Effect.fn("ThreadMessageIntake.launchThread")(function* (
  input: ThreadLaunch.ThreadLaunchInput,
) {
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  yield* AttachmentClaims.validateAttachmentLimits(input.initialMessage?.attachments ?? []);
  if (!input.initialMessage?.attachments.some(AttachmentClaims.attachmentIsPendingUpload)) {
    return yield* launches.launch(input);
  }
  if (input.threadId === undefined) {
    return yield* new AttachmentClaims.AttachmentClaimError({
      message: "Uploaded attachments need a thread id at launch.",
    });
  }
  const claimed = yield* AttachmentClaims.claimPendingAttachments({
    threadId: input.threadId,
    attachments: input.initialMessage.attachments,
  });
  return yield* launches
    .launch({
      ...input,
      initialMessage: {
        ...input.initialMessage,
        attachments: claimed.attachments,
        ...(input.initialMessage.context
          ? {
              context: remapComposerContextAttachments(
                input.initialMessage.context,
                input.initialMessage.attachments,
                claimed.attachments,
              ),
            }
          : {}),
      },
    })
    .pipe(
      Effect.tap((result) =>
        releaseUnusedClaims(
          claimed.claimedPaths,
          result.projection.messages.flatMap((message) => message.attachments),
        ),
      ),
      Effect.tapError((error) => {
        if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
          return AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths);
        }
        // Project/receipt reads precede dispatch; create-thread errors can wrap post-message reads and prove nothing alone.
        const notAccepted =
          error.operation === "resolve-project" ||
          error.operation === "read-receipt" ||
          ((error.operation === "create-thread" || error.operation === "dispatch-message") &&
            (isOrchestratorError(error.cause) || isThreadManagementError(error.cause)) &&
            // Projection errors under create-thread can occur after the message commit.
            (error.operation !== "create-thread" ||
              error.cause._tag !== "OrchestratorProjectionError") &&
            dispatchWasNotAccepted(error.cause));
        return notAccepted
          ? AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths)
          : Effect.void;
      }),
    );
});
