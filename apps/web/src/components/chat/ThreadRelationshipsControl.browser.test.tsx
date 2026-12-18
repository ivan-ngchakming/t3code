import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type OrchestrationV2ThreadFamily,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  relatedShells: [] as unknown[],
  remoteShells: new Map<string, { title: string }>(),
  connectedEnvironment: null as EnvironmentId | null,
  family: null as OrchestrationV2ThreadFamily | null,
  familyQuery: {},
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  threadTitles: {} as Record<string, string>,
  archivedThreads: [] as unknown[],
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false }
      : {
          data: atom === state.familyQuery ? state.family : state.threadTitles,
          isSuccess: true,
          isPending: false,
        }) as never,
}));

vi.mock(import("../../state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadFamily: () => state.familyQuery as never,
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useReopenedRemoteTasks: () => new Set(),
  useQuietThreadShell: ((ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    ref ? (state.remoteShells.get(`${ref.environmentId}/${ref.threadId}`) ?? null) : null) as never,
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() =>
    state.projection === null
      ? []
      : [(state.projection as { thread: unknown }).thread, ...state.relatedShells]) as never,
  useProjects: (() => []) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
  useAnyEnvironmentHiding: (() => false) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  // The click rule reads the client setting, whose module asks for these.
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironment: ((id: EnvironmentId | null) =>
    id !== null && id === state.connectedEnvironment
      ? { label: "Linked machine", connection: { phase: "connected" } }
      : null) as never,
  useEnvironmentProviders: () => state.providers,
}));
vi.mock(import("../../state/peerLinks"), () => ({
  peerLinkEnvironment: { readThread: {} } as never,
  useLinkedEnvironments: (() => new Map()) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archivedThreads } }],
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () =>
    state.commandSucceeds
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(new Error("Connection lost")))) as never,
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ToastProvider } from "../ui/toast";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.commandSucceeds = false;
  state.relatedShells = [];
  state.remoteShells.clear();
  state.connectedEnvironment = null;
  state.family = null;
  state.providers = new Map();
  state.threadTitles = { source: "Source" };
  state.archivedThreads = [];
  state.projection = {
    thread: {
      id: threadId,
      title: "Fork",
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [{ id: "session", status: "ready" }],
  };
}

it.each([["merge", "Could not merge back"]])(
  "clears the previous %s error after a successful retry",
  async (action, title) => {
    setup();
    await using screen = await render(
      <ToastProvider timeout={0}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={threadId}
          showLineage
          showSideChats
        />
      </ToastProvider>,
      { router: "/environment/fork" },
    );

    const runAction = async () => {
      if (action === "merge") {
        await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
      } else {
        await screen.getByRole("button", { name: "More thread actions" }).click();
        await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
      }
    };

    await runAction();
    await expect.element(page.getByText(title, { exact: true })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/environment/fork");

    state.commandSucceeds = true;
    await runAction();

    await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe(
        action === "merge" ? "/environment/source" : "/environment/fork",
      );
    });
    if (action === "disconnect") {
      await expect
        .element(screen.getByRole("button", { name: "More thread actions" }))
        .toBeEnabled();
    }
  },
);

it("opens an idle child beside the thread, and in its place with the modifier", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("omitted-child");
  const environmentId = EnvironmentId.make("local");
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title: "Idle child",
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const child = screen.getByRole("button", { name: /Idle child/ });
  await expect.element(child).toBeEnabled();
  const panelRef = scopeThreadRef(environmentId, projection.thread.id);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
  await child.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "thread:omitted-child",
    surfaces: [{ kind: "thread", threadId: childId }],
  });
  expect(screen.router?.state.location.pathname).toBe("/");
  // Idle children can be omitted from the shell; the route loads the child's own detail.
  await child.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local/omitted-child"),
  );
  expect(panel().surfaces).toHaveLength(1);
});

const sessionShell = (id: string, input: Record<string, unknown> = {}) => ({
  id: ThreadId.make(id),
  title: `Session ${id}`,
  projectId: "project",
  forkedFrom: null,
  archivedAt: null,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  ...input,
});

it("lists the sessions a thread started, newest first, archived ones under Previous sessions", async () => {
  setup();
  const starter = sessionShell("starter", { title: "Orchestrator" });
  const launchedBy = (id: string, createdAt: string, input: Record<string, unknown> = {}) =>
    sessionShell(id, {
      createdAt: DateTime.makeUnsafe(createdAt),
      lineage: {
        rootThreadId: id,
        parentThreadId: null,
        relationshipToParent: null,
        launchedBy: starter.id,
      },
      ...input,
    });
  state.projection = {
    thread: starter,
    runs: [],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [],
  };
  state.relatedShells = [
    launchedBy("working", "2026-12-18T10:00:00.000Z"),
    launchedBy("idle", "2026-12-18T11:00:00.000Z"),
    sessionShell("side", {
      lineage: {
        rootThreadId: "working",
        parentThreadId: "working",
        relationshipToParent: "fork",
        sideChat: true,
      },
    }),
  ];
  state.archivedThreads = [
    launchedBy("archived", "2026-12-18T09:00:00.000Z", {
      archivedAt: DateTime.makeUnsafe("2026-12-18T12:00:00.000Z"),
    }),
  ];
  // Archived threads stay known to the title lookup; only deleted ones drop out.
  state.threadTitles = { archived: "Session archived" };
  state.remoteShells.set("environment/working", {
    title: "Session working",
    runtime: { status: "running" },
  } as never);
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={starter.id}
      showLineage
      showSideChats
    />,
    { router: "/environment/starter" },
  );

  const sessions = screen.container.querySelector("[data-thread-sessions-panel]");
  await expect.element(page.getByText("Sessions", { exact: true })).toBeVisible();
  const rows = () =>
    [...(sessions?.querySelectorAll("li") ?? [])].map((row) => row.textContent ?? "");
  expect(rows()).toEqual([
    expect.stringContaining("Session idle"),
    expect.stringContaining("Session working"),
  ]);
  expect(rows()[1]).toContain("Working");
  expect(screen.container.textContent).not.toContain("Session side");
  expect(screen.container.textContent).not.toContain("Session archived");

  await screen.getByRole("button", { name: /Previous sessions/ }).click();
  await expect.element(screen.getByRole("button", { name: /Session archived/ })).toBeVisible();

  await screen.getByRole("button", { name: /Session idle/ }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/environment/idle"));
});

it("links a launched thread to the thread that started it while that thread exists", async () => {
  setup();
  const starter = sessionShell("starter", { title: "Orchestrator" });
  const launched = sessionShell("launched", {
    lineage: {
      rootThreadId: "launched",
      parentThreadId: null,
      relationshipToParent: null,
      launchedBy: starter.id,
    },
  });
  state.projection = {
    thread: launched,
    runs: [],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [],
  };
  state.threadTitles = {};

  const renderPanel = () =>
    render(
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={launched.id}
        showLineage
        showSideChats
      />,
      { router: "/environment/launched" },
    );

  state.relatedShells = [starter];
  {
    await using screen = await renderPanel();
    await expect.element(page.getByText("Started by", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: /Orchestrator/ }).click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/environment/starter"),
    );
  }

  // Archived: its snapshot still opens it.
  state.relatedShells = [];
  state.archivedThreads = [
    { ...starter, archivedAt: DateTime.makeUnsafe("2026-12-18T12:00:00.000Z") },
  ];
  state.threadTitles = { starter: "Orchestrator" };
  {
    await using screen = await renderPanel();
    await expect.element(screen.getByRole("button", { name: /Orchestrator/ })).toBeVisible();
  }

  // Deleted: the title lookup no longer knows it.
  state.archivedThreads = [];
  state.threadTitles = {};
  {
    await using screen = await renderPanel();
    await expect.element(page.getByText("Started by", { exact: true })).not.toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("Orchestrator");
  }
});
