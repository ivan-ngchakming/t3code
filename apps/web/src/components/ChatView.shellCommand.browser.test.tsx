import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type ShellCommandRunInput,
  type ShellCommandStreamEvent,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// Drafts outlive a test, so each test opens its own thread.
let THREAD = ThreadId.make("thread-shell-mode");

/** The environment's `!` commands: records each run and lets the test push stream events. */
function fakeShellCommands() {
  const runs: ShellCommandRunInput[] = [];
  const queues = new Set<Queue.Queue<ShellCommandStreamEvent>>();
  const subscribe = answerRpc(WS_METHODS.shellCommandSubscribe, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<ShellCommandStreamEvent>();
        yield* Queue.offer(queue, { type: "snapshot", active: null, pending: [], dropped: 0 });
        queues.add(queue);
        yield* Effect.addFinalizer(() => Effect.sync(() => queues.delete(queue)));
        return Stream.fromQueue(queue);
      }),
    ),
  );
  const run = answerRpc(WS_METHODS.shellCommandRun, (input: ShellCommandRunInput) =>
    Effect.sync(() => {
      runs.push(input);
    }),
  );
  return {
    runs,
    emit: (event: ShellCommandStreamEvent) => {
      for (const queue of queues) Queue.offerUnsafe(queue, event);
    },
    [Symbol.dispose]: () => {
      subscribe[Symbol.dispose]();
      run[Symbol.dispose]();
    },
  };
}

async function openThread(
  name: string,
  sendShortcut: "enter" | "mod-enter" = "enter",
  shellResultsSendOnFinish = true,
) {
  THREAD = ThreadId.make(`thread-shell-${name}`);
  await using stack = new AsyncDisposableStack();
  stack.use(installFakeEnvironment([threadWithHistory(THREAD, 1)], { acceptCommands: true }));
  const shell = stack.use(fakeShellCommands());
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    sendShortcut,
    shellResultsSendOnFinish,
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${THREAD}`] }),
  );
  await router.load();
  stack.use(await render(<AppRoot router={router} />, { router: false }));
  await expect.element(page.getByText(`Answer 0 for ${THREAD}.`)).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  return { app: stack.move(), shell, editor };
}

const badge = () => page.getByTestId("composer-shell-mode-badge");
const draft = () =>
  useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, THREAD));
const insertText = (text: string) => cdp().send("Input.insertText", { text });

it("enters_shell_mode_on_bang, shell_mode_text_is_literal and enter_runs_command", async () => {
  const { app, shell, editor } = await openThread("run");
  await using _app = app;
  await userEvent.keyboard("!");
  await expect.element(badge()).toBeVisible();
  await expect.element(editor).toHaveTextContent("");
  await userEvent.keyboard("/usr/bin/env npm i x@1 **a**");
  await expect.element(editor).toHaveTextContent("/usr/bin/env npm i x@1 **a**");
  // No slash or mention menu opens in shell mode.
  expect(page.getByRole("listbox").query()).toBeNull();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(shell.runs).toEqual([
      { threadId: THREAD, command: "/usr/bin/env npm i x@1 **a**", sendOnFinish: true },
    ]),
  );
  await expect.element(badge()).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("");
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
  shell.emit({
    type: "result-added",
    result: {
      resultId: "r1",
      command: "echo hi",
      finishedAt: "2026-12-08T00:00:00.000Z",
      end: { type: "exit", code: 0 },
      record: "$ echo hi\nhi\n[exit 0]",
    },
    dropped: 0,
  });
  await expect.element(page.getByText("!echo hi")).toBeVisible();
  await expect.element(page.getByText("Goes to the agent with your next message")).toBeVisible();
});

it("leaves_shell_mode and bang_inside_text_is_text", async () => {
  const { app, editor } = await openThread("leave");
  await using _app = app;
  await userEvent.keyboard("!");
  await expect.element(badge()).toBeVisible();
  await userEvent.keyboard("{Backspace}");
  await expect.element(badge()).not.toBeInTheDocument();
  await userEvent.keyboard("!ls");
  await expect.element(badge()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(badge()).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("ls");
  await userEvent.keyboard("{Control>}a{/Control}{Backspace}hi!");
  await expect.element(editor).toHaveTextContent("hi!");
  expect(badge().query()).toBeNull();
});

it("paste_bang_enters_shell_mode", async () => {
  const { app, editor } = await openThread("paste");
  await using _app = app;
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "!ls -la");
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(badge()).toBeVisible();
  await expect.element(editor).toHaveTextContent("ls -la");
});

it("ime_bang_no_shell_mode: a `!` committed by an IME stays text", async () => {
  const { app, editor } = await openThread("ime");
  await using _app = app;
  const target = editor.element().querySelector("[contenteditable]") ?? editor.element();
  target.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
  await insertText("!");
  target.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "!" }));
  await expect.element(editor).toHaveTextContent("!");
  expect(badge().query()).toBeNull();
});

it("shell_mode_respects_send_shortcut: with Cmd+Enter to send, Enter adds a line", async () => {
  const { app, shell } = await openThread("shortcut", "mod-enter");
  await using _app = app;
  await userEvent.keyboard("!echo a{Enter}echo b");
  expect(shell.runs).toEqual([]);
  await vi.waitFor(() => expect(draft()?.prompt).toBe("echo a\necho b"));
  await userEvent.keyboard("{ControlOrMeta>}{Enter}{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(shell.runs).toEqual([
      { threadId: THREAD, command: "echo a\necho b", sendOnFinish: true },
    ]),
  );
});

it("shell_mode_placeholder_clear_of_badge: empty shell mode shows only the shell placeholder, after the `$`", async () => {
  const { app } = await openThread("placeholder");
  await using _app = app;
  await userEvent.keyboard("!");
  await expect.element(badge()).toBeVisible();
  const placeholder = page.getByText("Run a shell command");
  await expect.element(placeholder).toBeVisible();
  expect(page.getByText("Ask anything", { exact: false }).query()).toBeNull();
  // The `$` sits over the start of the line, so the placeholder is inset like the typed text.
  const text = [...document.querySelectorAll<HTMLElement>(".text-placeholder")].find(
    (element) => element.textContent === "Run a shell command",
  );
  expect(text?.classList.contains("ps-4")).toBe(true);
});
