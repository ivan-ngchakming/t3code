import {
  MOD_UI_NODE_TYPES,
  type ModUiCloseInput,
  type ModUiCommands,
  type ModUiNode,
  type ModUiPane,
  type ModUiPaneKey,
  type ModUiPaneTree,
  type ModUiPaneViewInput,
  type ModUiReveal,
  type ModUiPressInput,
  type ModUiStatuses,
  type ModUiUpdate,
  modUiPaneKey,
  type ThreadId,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/**
 * Claude Code mod panes and status lines per thread, in memory only. The CLI's `ui_*`
 * protocol is `@internal`: parse leniently; a button's handle goes stale after a redraw.
 */

/** The live Claude query of a thread, as the hub talks to it. */
export interface ModUiQuery {
  readonly request: (request: {
    readonly subtype: "ui_attach" | "ui_panes" | "ui_render" | "ui_press" | "ui_close";
    readonly [key: string]: unknown;
  }) => Effect.Effect<unknown, { readonly _tag: string }>;
}

const CLIENT = { surface: "desktop", client_id: "t3" } as const;
const REQUEST_TIMEOUT = "5 seconds";
const MAX_PANES = 16;
const MAX_TREE_JSON_BYTES = 256 * 1024;
const MAX_TREE_DEPTH = 64;
const MIN_COLUMNS = 10;
const MIN_ROWS = 3;
/** A second click on the same button within this window is part of a double click. */
const DOUBLE_CLICK_MS = 300;

interface Size {
  readonly bodyColumns: number;
  readonly bodyRows: number;
}

interface PaneRender {
  /**
   * The pane's render loop, one per query: a request while it runs sets `again` instead of
   * starting another. A loop whose query ended is superseded by the next query's.
   */
  loop: { readonly query: ModUiQuery } | null;
  fiber: Fiber.Fiber<void> | null;
  again: boolean;
  /** Something changed while no render could run; the next view or attach renders. */
  stale: boolean;
  /** The size of the most recent view still open, which every render uses. */
  size: Size | null;
  sentSize: Size | null;
  /** Each handle's last press: its query, its time, and whether the CLI still holds it. */
  readonly pressed: Map<
    string,
    { readonly query: ModUiQuery; readonly at: number; pending: boolean }
  >;
}

interface Subscriber {
  readonly viewerId: string;
  /** Each shown pane's size, with the order of its view among every viewer's. */
  readonly views: Map<ModUiPaneKey, { readonly size: Size; readonly seq: number }>;
  statuses: boolean;
  roster: boolean;
  readonly panes: Set<ModUiPaneKey>;
  readonly wake: Queue.Queue<void>;
}

interface ThreadState {
  query: ModUiQuery | null;
  attached: boolean;
  attachFiber: Fiber.Fiber<void> | null;
  /** The attach answered an error: the query's roster still shows, read-only. */
  attachFailed: boolean;
  paused: boolean;
  statuses: Map<string, string>;
  /** Null until this thread's query reports its commands; the latest query's stand in. */
  commands: ModUiCommands | null;
  panes: ReadonlyArray<ModUiPane>;
  shown: ModUiPaneKey | null;
  /** No roster from the current query yet: its `shown_id` is not the mod showing a pane. */
  newProcess: boolean;
  reveal: ModUiReveal | null;
  focusRequested: ModUiPaneKey | null;
  trees: Map<ModUiPaneKey, ModUiPaneTree>;
  readonly renders: Map<ModUiPaneKey, PaneRender>;
  /** Bumped per applied roster, so an older roster read cannot overwrite a newer push. */
  rosterVersion: number;
  readonly presses: Set<Deferred.Deferred<void>>;
  readonly subscribers: Set<Subscriber>;
}

/** One per server: the Claude adapter, the orchestrator and the WebSocket handlers share it. */
export class ModUiHub extends Context.Service<
  ModUiHub,
  {
    /** A new live query; `replacing` empties the view instead of keeping a paused one. */
    readonly startQuery: (
      threadId: ThreadId,
      query: ModUiQuery,
      options: { readonly replacing: boolean },
    ) => Effect.Effect<void>;
    /** Sends `ui_attach`; the query counts as attached from its success answer. */
    readonly attach: (threadId: ThreadId, query: ModUiQuery) => Effect.Effect<void>;
    readonly isAttached: (threadId: ThreadId, query: ModUiQuery) => Effect.Effect<boolean>;
    /** The slash commands mods registered in the query's session. */
    readonly commands: (
      threadId: ThreadId,
      query: ModUiQuery,
      commands: ModUiCommands,
    ) => Effect.Effect<void>;
    /** A `system` message whose subtype starts with `ui_`. */
    readonly push: (threadId: ThreadId, query: ModUiQuery, message: unknown) => Effect.Effect<void>;
    /** The query's process ended: keep the last view read-only until the next query. */
    readonly endQuery: (threadId: ThreadId, query: ModUiQuery) => Effect.Effect<void>;
    /** Empties the view; `endsQuery` when the live CLI is ending too, so its last pushes drop. */
    readonly clear: (
      threadId: ThreadId,
      options: { readonly endsQuery: boolean },
    ) => Effect.Effect<void>;
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<ModUiUpdate>;
    readonly paneView: (input: ModUiPaneViewInput) => Effect.Effect<void>;
    readonly press: (input: ModUiPressInput) => Effect.Effect<void>;
    readonly close: (input: ModUiCloseInput) => Effect.Effect<void>;
    /** Milestones for tests and callers that must wait on in-flight requests. */
    readonly attachSettled: (threadId: ThreadId) => Effect.Effect<void>;
    readonly renderSettled: (threadId: ThreadId, paneKey: ModUiPaneKey) => Effect.Effect<void>;
    readonly pressSettled: (threadId: ThreadId) => Effect.Effect<void>;
    readonly rendersInFlight: (threadId: ThreadId) => Effect.Effect<number>;
  }
>()("t3/orchestration-v2/ModUiState/ModUiHub") {}

interface RawNode {
  readonly type: string;
  readonly props?: { readonly [key: string]: unknown };
  readonly press?: { readonly plugin: string; readonly handle: number };
  readonly children?: ReadonlyArray<RawNode | string | number>;
}
const RawNode: Schema.Codec<RawNode> = Schema.Struct({
  type: Schema.String,
  props: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  press: Schema.optionalKey(Schema.Struct({ plugin: Schema.String, handle: Schema.Number })),
  children: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.String,
        Schema.Number,
        Schema.suspend((): Schema.Codec<RawNode> => RawNode),
      ]),
    ),
  ),
});
const decodeRawNode = Schema.decodeUnknownOption(RawNode);
const KNOWN_TYPES: ReadonlySet<string> = new Set(MOD_UI_NODE_TYPES);

function treeDepth(value: unknown, depth = 1): number {
  if (depth > MAX_TREE_DEPTH || !Predicate.isObject(value) || !Array.isArray(value.children)) {
    return depth;
  }
  let deepest = depth;
  for (const child of value.children) {
    if (!Predicate.isObject(child)) continue;
    deepest = Math.max(deepest, treeDepth(child, depth + 1));
    if (deepest > MAX_TREE_DEPTH) return deepest;
  }
  return deepest;
}

function normalizeNode(node: RawNode): ModUiNode {
  if (!KNOWN_TYPES.has(node.type)) return { type: "Unknown" };
  return {
    type: node.type as ModUiNode["type"],
    ...(node.props === undefined ? {} : { props: node.props }),
    ...(node.press === undefined ? {} : { press: node.press }),
    ...(node.children === undefined
      ? {}
      : {
          children: node.children.map((child) =>
            typeof child === "string"
              ? child
              : typeof child === "number"
                ? String(child)
                : normalizeNode(child),
          ),
        }),
  };
}

/** Bounds and shape-checks a render answer's tree; a failure replaces only that pane. */
function paneTreeFromAnswer(answer: unknown): ModUiPaneTree {
  const tree = Predicate.isObject(answer) ? answer.tree : undefined;
  if (
    treeDepth(tree) > MAX_TREE_DEPTH ||
    Buffer.byteLength(JSON.stringify(tree ?? null)) > MAX_TREE_JSON_BYTES
  ) {
    return { status: "invalid" };
  }
  const decoded = decodeRawNode(tree);
  return decoded._tag === "Some"
    ? { status: "ok", tree: normalizeNode(decoded.value) }
    : { status: "invalid" };
}

function treeHoldsPress(node: ModUiNode | string, plugin: string, handle: number): boolean {
  if (typeof node === "string") return false;
  if (node.press?.plugin === plugin && node.press.handle === handle) return true;
  return (node.children ?? []).some((child) => treeHoldsPress(child, plugin, handle));
}

function rosterFromPush(message: Record<string, unknown>): {
  readonly panes: ReadonlyArray<ModUiPane>;
  readonly dropped: number;
} {
  const entries = Array.isArray(message.panes) ? message.panes : [];
  const panes: Array<ModUiPane> = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!Predicate.isObject(entry)) continue;
    const { id, plugin, title } = entry;
    if (typeof id !== "string" || typeof plugin !== "string") continue;
    const key = modUiPaneKey(plugin, id);
    if (seen.has(key)) continue;
    seen.add(key);
    panes.push({ key, plugin, id, title: typeof title === "string" && title ? title : id });
  }
  return { panes: panes.slice(0, MAX_PANES), dropped: Math.max(0, panes.length - MAX_PANES) };
}

const sameSize = (left: Size | null, right: Size | null) =>
  left?.bodyColumns === right?.bodyColumns && left?.bodyRows === right?.bodyRows;

export const make = (): ModUiHub["Service"] => {
  const threads = new Map<ThreadId, ThreadState>();
  let nextViewer = 0;
  let nextViewSeq = 0;
  let nextRevealSeq = 0;
  // Mods load from the user's settings, so a thread with no query yet most likely gets these.
  let latestCommands: ModUiCommands = [];

  const stateOf = (threadId: ThreadId): ThreadState => {
    let state = threads.get(threadId);
    if (state === undefined) {
      state = {
        query: null,
        attached: false,
        attachFiber: null,
        attachFailed: false,
        paused: false,
        statuses: new Map(),
        commands: null,
        panes: [],
        shown: null,
        newProcess: true,
        reveal: null,
        focusRequested: null,
        trees: new Map(),
        renders: new Map(),
        rosterVersion: 0,
        presses: new Set(),
        subscribers: new Set(),
      };
      threads.set(threadId, state);
    }
    return state;
  };

  const notify = (
    state: ThreadState,
    part: {
      readonly statuses?: true;
      readonly roster?: true;
      readonly pane?: ModUiPaneKey;
    },
  ) => {
    for (const subscriber of state.subscribers) {
      if (part.statuses) subscriber.statuses = true;
      if (part.roster) subscriber.roster = true;
      if (part.pane !== undefined) subscriber.panes.add(part.pane);
      Queue.offerUnsafe(subscriber.wake, undefined);
    }
  };

  const statusesOf = (state: ThreadState): ModUiStatuses =>
    Object.fromEntries([...state.statuses].toSorted(([a], [b]) => a.localeCompare(b)));
  const commandsOf = (state: ThreadState) => state.commands ?? latestCommands;
  const rosterOf = (state: ThreadState) => ({
    panes: state.panes,
    reveal: state.reveal,
    commands: commandsOf(state),
    focusRequested: state.focusRequested,
    paused: state.paused,
  });

  const isShown = (state: ThreadState, paneKey: ModUiPaneKey) =>
    [...state.subscribers].some((subscriber) => subscriber.views.has(paneKey));
  /** The size of the most recent view of the pane still open, if any. */
  const latestView = (state: ThreadState, paneKey: ModUiPaneKey): Size | null => {
    let latest: { readonly size: Size; readonly seq: number } | undefined;
    for (const subscriber of state.subscribers) {
      const view = subscriber.views.get(paneKey);
      if (view !== undefined && (latest === undefined || view.seq > latest.seq)) latest = view;
    }
    return latest?.size ?? null;
  };
  const canRequest = (state: ThreadState) =>
    state.query !== null && state.attached && !state.paused;

  // Per-render helpers run inside the operation that asked for the render, under its span.
  const renderOnce = Effect.fnUntraced(function* (
    state: ThreadState,
    loop: NonNullable<PaneRender["loop"]>,
    pane: ModUiPane,
    render: PaneRender,
  ) {
    const size = render.size;
    if (size === null) return;
    render.sentSize = size;
    render.stale = false;
    const answer = yield* loop.query
      .request({
        subtype: "ui_render",
        ...CLIENT,
        component: "Pane",
        instance_id: pane.id,
        props: {
          title: pane.title,
          isFocused: false,
          bodyColumns: size.bodyColumns,
          placement: "dock",
          scroll: { offset: 0, bodyRows: size.bodyRows },
          view: {},
        },
      })
      .pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.logDebug("mod-ui.render-failed", { pane: pane.key, cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
    if (answer === undefined) {
      render.stale = true;
      return;
    }
    // A render of an ended query, or of a pane closed since (even one reopened), is dropped.
    if (
      state.query !== loop.query ||
      render.loop !== loop ||
      state.renders.get(pane.key) !== render
    ) {
      return;
    }
    state.trees.set(pane.key, paneTreeFromAnswer(answer));
    notify(state, { pane: pane.key });
  });

  const requestRender = Effect.fn("ModUiHub.requestRender")(function* (
    state: ThreadState,
    paneKey: ModUiPaneKey,
  ) {
    const query = state.query;
    const render = state.renders.get(paneKey);
    if (render === undefined) return;
    if (query === null || !canRequest(state) || !isShown(state, paneKey) || render.size === null) {
      render.stale = true;
      return;
    }
    if (render.loop?.query === query) {
      render.again = true;
      return;
    }
    const loop = { query };
    render.loop = loop;
    render.again = false;
    const fiber = yield* Effect.gen(function* () {
      do {
        render.again = false;
        if (render.loop !== loop || state.query !== query || !isShown(state, paneKey)) break;
        const current = state.panes.find((listed) => listed.key === paneKey);
        if (current === undefined || state.renders.get(paneKey) !== render) break;
        yield* renderOnce(state, loop, current, render);
      } while (render.again);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (render.loop !== loop) return;
          render.loop = null;
          render.fiber = null;
        }),
      ),
      Effect.forkDetach({ startImmediately: true }),
    );
    if (render.loop === loop) render.fiber = fiber;
  });

  // A view that ends hands the size to the most recent view still open.
  const followViews = (state: ThreadState, paneKey: ModUiPaneKey) =>
    Effect.suspend(() => {
      const render = state.renders.get(paneKey);
      const size = latestView(state, paneKey);
      if (render === undefined || size === null || sameSize(render.size, size)) return Effect.void;
      render.size = size;
      return sameSize(render.sentSize, size) ? Effect.void : requestRender(state, paneKey);
    });

  const renderShown = (state: ThreadState, keys: Iterable<ModUiPaneKey>) =>
    Effect.forEach(keys, (key) => requestRender(state, key), { discard: true });

  const reset = (state: ThreadState) => {
    state.rosterVersion++;
    state.paused = false;
    state.statuses = new Map();
    state.commands = null;
    state.panes = [];
    state.shown = null;
    state.reveal = null;
    state.focusRequested = null;
    state.trees = new Map();
    state.renders.clear();
    notify(state, { statuses: true, roster: true });
  };

  // Runs inside the push, close or attach that brought the roster, under that span.
  // `fromCli`: false for T3's own roster after a close, which is not the process's first.
  const applyRoster = Effect.fnUntraced(function* (
    state: ThreadState,
    message: Record<string, unknown>,
    fromCli = true,
  ) {
    // A paused view waits for the next query's roster after its attach.
    if (state.paused && !state.attached && !state.attachFailed) return;
    const { panes, dropped } = rosterFromPush(message);
    if (dropped > 0) yield* Effect.logDebug("mod-ui.pane-cap", { dropped });
    const wasPaused = state.paused;
    const previous = new Set(state.panes.map((pane) => pane.key));
    state.rosterVersion++;
    state.panes = panes;
    // Without an attach nothing can be pressed, so a paused view stays read-only.
    state.paused = state.paused && !state.attached;
    const shown = panes.find((pane) => pane.id === message.shown_id)?.key ?? null;
    const revealed =
      !state.newProcess && shown !== null && shown !== state.shown
        ? shown
        : panes.findLast((pane) => !previous.has(pane.key))?.key;
    if (revealed !== undefined) state.reveal = { key: revealed, seq: ++nextRevealSeq };
    state.shown = shown;
    if (fromCli) state.newProcess = false;
    const focusId = message.focus_requested_id;
    const focused = panes.find((pane) => pane.id === focusId);
    state.focusRequested = state.attached && focused !== undefined ? focused.key : null;
    const listed = new Set(panes.map((pane) => pane.key));
    for (const key of state.trees.keys()) if (!listed.has(key)) state.trees.delete(key);
    for (const key of state.renders.keys()) if (!listed.has(key)) state.renders.delete(key);
    for (const pane of panes) {
      if (!state.renders.has(pane.key)) {
        state.renders.set(pane.key, {
          loop: null,
          fiber: null,
          again: false,
          stale: true,
          pressed: new Map(),
          // A pane reopened under the same key keeps the views its tab still holds.
          size: latestView(state, pane.key),
          sentSize: null,
        });
      }
    }
    notify(state, { roster: true });
    yield* renderShown(
      state,
      panes.map((pane) => pane.key).filter((key) => wasPaused || !previous.has(key)),
    );
  });

  const settle = (fiber: Fiber.Fiber<unknown> | null) =>
    fiber === null ? Effect.void : Fiber.await(fiber).pipe(Effect.asVoid);

  return {
    startQuery: (threadId, query, { replacing }) =>
      Effect.sync(() => {
        const state = stateOf(threadId);
        if (replacing) reset(state);
        else if (state.commands !== null) {
          // Until this process reports, the latest query's list stands in, not the last process's.
          state.commands = null;
          notify(state, { roster: true });
        }
        state.newProcess = true;
        state.query = query;
        state.attached = false;
        state.attachFailed = false;
        state.attachFiber = null;
      }),

    attach: Effect.fn("ModUiHub.attach")(function* (threadId, query) {
      const state = stateOf(threadId);
      if (state.query !== query) return;
      // Fail open: a paused view that cannot learn this process's roster shows it as it comes.
      const unpause = Effect.suspend(() => {
        if (state.query !== query || !state.paused) return Effect.void;
        state.paused = false;
        notify(state, { roster: true });
        return renderShown(state, state.renders.keys());
      });
      const fiber = yield* query.request({ subtype: "ui_attach", ...CLIENT }).pipe(
        Effect.flatMap(() =>
          Effect.gen(function* () {
            if (state.query !== query) return;
            state.attached = true;
            if (!state.paused) {
              yield* renderShown(state, state.renders.keys());
              return;
            }
            if (state.panes.length === 0 && state.statuses.size === 0) return yield* unpause;
            // A paused view waits for this process's roster, which the CLI pushes after an
            // attach only when it changed: read it.
            const version = state.rosterVersion;
            const roster = yield* query
              .request({ subtype: "ui_panes", client_id: CLIENT.client_id })
              .pipe(
                Effect.timeout(REQUEST_TIMEOUT),
                Effect.catchCause((cause) =>
                  Effect.logDebug("mod-ui.roster-read-failed", { cause }).pipe(
                    Effect.as(undefined),
                  ),
                ),
              );
            if (state.query !== query || state.rosterVersion !== version) return;
            if (Predicate.isObject(roster)) yield* applyRoster(state, roster);
            else yield* unpause;
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logDebug("mod-ui.attach-failed", { cause }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (state.query === query) state.attachFailed = true;
              }),
            ),
          ),
        ),
        Effect.forkDetach({ startImmediately: true }),
      );
      state.attachFiber = fiber;
    }),

    isAttached: (threadId, query) =>
      Effect.sync(() => {
        const state = stateOf(threadId);
        return state.query === query && state.attached;
      }),

    commands: (threadId, query, commands) =>
      Effect.sync(() => {
        const state = stateOf(threadId);
        if (state.query !== query) return;
        const same = (left: ModUiCommands) => JSON.stringify(left) === JSON.stringify(commands);
        const ownChanged = !same(commandsOf(state));
        const latestChanged = !same(latestCommands);
        state.commands = commands;
        latestCommands = commands;
        if (ownChanged) notify(state, { roster: true });
        if (!latestChanged) return;
        for (const other of threads.values()) {
          if (other !== state && other.commands === null) notify(other, { roster: true });
        }
      }),

    push: Effect.fn("ModUiHub.push")(function* (threadId, query, message) {
      const state = stateOf(threadId);
      if (state.query !== query || !Predicate.isObject(message)) return;
      switch (message.subtype) {
        case "ui_status": {
          if (typeof message.plugin !== "string") return;
          const text = typeof message.text === "string" ? message.text : "";
          if ((state.statuses.get(message.plugin) ?? "") === text) return;
          if (text.length === 0) state.statuses.delete(message.plugin);
          else state.statuses.set(message.plugin, text);
          notify(state, { statuses: true });
          return;
        }
        case "ui_panes":
          return yield* applyRoster(state, message);
        case "ui_invalidate": {
          const instances = Array.isArray(message.instances) ? message.instances : undefined;
          yield* renderShown(
            state,
            state.panes
              .filter((pane) => instances === undefined || instances.includes(pane.id))
              .map((pane) => pane.key),
          );
          return;
        }
      }
    }),

    endQuery: (threadId, query) =>
      Effect.sync(() => {
        const state = stateOf(threadId);
        if (state.query !== query) return;
        state.query = null;
        state.attached = false;
        state.paused = true;
        notify(state, { roster: true });
      }),

    clear: (threadId, { endsQuery }) =>
      Effect.sync(() => {
        const state = stateOf(threadId);
        reset(state);
        if (endsQuery) {
          state.query = null;
          state.attached = false;
        }
        if (state.query === null && state.subscribers.size === 0) threads.delete(threadId);
      }),

    subscribe: (threadId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const state = stateOf(threadId);
          const subscriber: Subscriber = {
            viewerId: `viewer-${++nextViewer}`,
            views: new Map(),
            statuses: false,
            roster: false,
            panes: new Set(),
            wake: yield* Queue.sliding<void>(1),
          };
          state.subscribers.add(subscriber);
          const takeBatch = (): Effect.Effect<Arr.NonEmptyReadonlyArray<ModUiUpdate>> =>
            Queue.take(subscriber.wake).pipe(
              Effect.flatMap(() => {
                const batch: Array<ModUiUpdate> = [];
                if (subscriber.statuses) {
                  batch.push({ type: "statuses", statuses: statusesOf(state) });
                }
                if (subscriber.roster) batch.push({ type: "roster", ...rosterOf(state) });
                for (const pane of subscriber.panes) {
                  const tree = state.trees.get(pane);
                  if (tree !== undefined) batch.push({ type: "pane", pane, tree });
                }
                subscriber.statuses = false;
                subscriber.roster = false;
                subscriber.panes.clear();
                // A pane that closed before this pull leaves nothing to send; wait for the next.
                return Arr.isReadonlyArrayNonEmpty(batch) ? Effect.succeed(batch) : takeBatch();
              }),
            );
          let first = true;
          const pull = Effect.suspend(() => {
            if (!first) return takeBatch();
            first = false;
            return Effect.succeed(
              Arr.of<ModUiUpdate>({
                type: "snapshot",
                viewerId: subscriber.viewerId,
                statuses: statusesOf(state),
                ...rosterOf(state),
                trees: Object.fromEntries(state.trees),
              }),
            );
          });
          return Stream.fromPull(Effect.succeed(pull)).pipe(
            Stream.ensuring(
              Effect.suspend(() => {
                state.subscribers.delete(subscriber);
                // Drafts subscribe too; forget a thread that never had anything to show.
                if (
                  state.query === null &&
                  state.subscribers.size === 0 &&
                  state.commands === null &&
                  state.panes.length === 0 &&
                  state.statuses.size === 0 &&
                  threads.get(threadId) === state
                ) {
                  threads.delete(threadId);
                }
                return Effect.forEach(subscriber.views.keys(), (key) => followViews(state, key), {
                  discard: true,
                });
              }),
            ),
          );
        }),
      ),

    paneView: Effect.fn("ModUiHub.paneView")(function* (input) {
      const state = stateOf(input.threadId);
      const subscriber = [...state.subscribers].find(
        (candidate) => candidate.viewerId === input.viewerId,
      );
      const render = state.renders.get(input.paneKey);
      if (subscriber === undefined || render === undefined) return;
      if ("hidden" in input || input.bodyColumns < MIN_COLUMNS || input.bodyRows < MIN_ROWS) {
        subscriber.views.delete(input.paneKey);
        return yield* followViews(state, input.paneKey);
      }
      const size = { bodyColumns: input.bodyColumns, bodyRows: input.bodyRows };
      subscriber.views.set(input.paneKey, { size, seq: ++nextViewSeq });
      render.size = size;
      const resized = !sameSize(render.sentSize, size);
      if (resized || render.stale) {
        yield* requestRender(state, input.paneKey);
      }
    }),

    press: Effect.fn("ModUiHub.press")(function* (input) {
      const state = stateOf(input.threadId);
      const query = state.query;
      const render = state.renders.get(input.paneKey);
      if (query === null || !canRequest(state) || render === undefined) return;
      const tree = state.trees.get(input.paneKey);
      if (tree?.status !== "ok" || !treeHoldsPress(tree.tree, input.plugin, input.handle)) {
        yield* requestRender(state, input.paneKey);
        return;
      }
      const pressKey = `${input.plugin}\u0000${input.handle}`;
      const now = yield* Clock.currentTimeMillis;
      // Handles are per process, so only a press on this query can make this one a repeat.
      const last = render.pressed.get(pressKey);
      if (last?.query === query && (last.pending || now - last.at < DOUBLE_CLICK_MS)) return;
      const entry = { query, at: now, pending: true };
      render.pressed.set(pressKey, entry);
      const settled = yield* Deferred.make<void>();
      state.presses.add(settled);
      yield* query
        .request({
          subtype: "ui_press",
          plugin: input.plugin,
          handle: input.handle,
          ...(input.key === undefined ? {} : { key: input.key }),
          ...CLIENT,
        })
        .pipe(
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.flatMap((answer) =>
            Predicate.isObject(answer) && answer.handled === false && state.query === query
              ? requestRender(state, input.paneKey)
              : Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.logDebug("mod-ui.press-failed", { pane: input.paneKey, cause }),
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              entry.pending = false;
              state.presses.delete(settled);
              return Deferred.succeed(settled, undefined);
            }),
          ),
          Effect.forkDetach({ startImmediately: true }),
        );
    }),

    close: Effect.fn("ModUiHub.close")(function* (input) {
      const state = stateOf(input.threadId);
      const query = state.query;
      const pane = state.panes.find((listed) => listed.key === input.paneKey);
      if (query === null || !canRequest(state) || pane === undefined) return;
      const answer = yield* query.request({ subtype: "ui_close", id: pane.id, ...CLIENT }).pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.logDebug("mod-ui.close-failed", { pane: pane.key, cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
      // A roster pushed since (the CLI sends one after a close) already says what is open.
      if (!Predicate.isObject(answer) || answer.closed !== true || !state.panes.includes(pane)) {
        return;
      }
      const panes = state.panes.filter((listed) => listed.key !== pane.key);
      yield* applyRoster(
        state,
        {
          panes,
          shown_id: panes.find((listed) => listed.key === state.shown)?.id ?? null,
          focus_requested_id: null,
        },
        false,
      );
    }),

    attachSettled: (threadId) => settle(stateOf(threadId).attachFiber),
    renderSettled: (threadId, paneKey) =>
      settle(stateOf(threadId).renders.get(paneKey)?.fiber ?? null),
    pressSettled: (threadId) =>
      Effect.forEach([...stateOf(threadId).presses], Deferred.await, { discard: true }),
    rendersInFlight: (threadId) =>
      Effect.sync(
        () => [...stateOf(threadId).renders.values()].filter((render) => render.loop).length,
      ),
  };
};

export const layer = Layer.sync(ModUiHub, make);
