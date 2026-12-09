import { assert, describe, it } from "@effect/vitest";
import { type ModUiNode, type ModUiUpdate, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ModUiState from "./ModUiState.ts";

const THREAD = ThreadId.make("thread-mod-ui");
const FLOW = "matt-flow:matt-flow";

type Request = { readonly subtype: string; readonly [key: string]: unknown };
class FakeCliError extends Schema.TaggedError<FakeCliError>()("FakeCliError", {
  message: Schema.String,
}) {}
type Answer = (request: Request) => Effect.Effect<unknown, FakeCliError>;

const buttonTree = (handle: number, label = "go"): ModUiNode => ({
  type: "Box",
  props: {},
  children: [
    { type: "Button", props: { key: "k", label }, press: { plugin: "matt-flow", handle } },
  ],
});

const defaultAnswer: Answer = (request) => {
  switch (request.subtype) {
    case "ui_attach":
      return Effect.succeed({ surfaces: ["desktop"] });
    case "ui_render":
      return Effect.succeed({ tree: buttonTree(1), hooked: true });
    case "ui_press":
      return Effect.succeed({ handled: true, element: "k" });
    case "ui_close":
      return Effect.succeed({ closed: true });
    case "ui_panes":
      return Effect.succeed({
        panes: [],
        shown_id: null,
        focused_id: null,
        focus_requested_id: null,
      });
    default:
      return Effect.fail(new FakeCliError({ message: `unexpected ${request.subtype}` }));
  }
};

/** A Claude query that records the control requests it is sent. */
const makeFakeQuery = () => {
  const requests: Array<Request> = [];
  let answer: Answer = defaultAnswer;
  const query: ModUiState.ModUiQuery = {
    request: (request) =>
      Effect.suspend(() => {
        requests.push(request);
        return answer(request);
      }),
  };
  return {
    query,
    requests,
    of: (subtype: string) => requests.filter((request) => request.subtype === subtype),
    answerWith: (next: Answer) => {
      answer = next;
    },
  };
};

const panesPush = (
  panes: ReadonlyArray<{ id: string; plugin: string; title: string }>,
  focusRequested: string | null = null,
) => ({
  type: "system",
  subtype: "ui_panes",
  panes,
  shown_id: panes.at(-1)?.id ?? null,
  focused_id: null,
  focus_requested_id: focusRequested,
});
const FLOW_PANE = { id: "matt-flow", plugin: "matt-flow", title: "Flow" };
const statusPush = (plugin: string, text: string | null) => ({
  type: "system",
  subtype: "ui_status",
  plugin,
  text,
});
const invalidatePush = (instances?: ReadonlyArray<string>) => ({
  type: "system",
  subtype: "ui_invalidate",
  event: "ui.render",
  ...(instances === undefined ? {} : { instances }),
});

/** A hub with one attached query for THREAD. */
const setup = Effect.gen(function* () {
  const hub = ModUiState.make();
  const fake = makeFakeQuery();
  yield* hub.startQuery(THREAD, fake.query, { replacing: false });
  yield* hub.attach(THREAD, fake.query);
  return { hub, fake };
});

/** Subscribes and returns the snapshot plus a pull for later batches. */
const subscribe = Effect.fnUntraced(function* (hub: ModUiState.ModUiHub["Service"]) {
  const pull = yield* Stream.toPull(hub.subscribe(THREAD));
  const [snapshot] = yield* pull;
  if (snapshot?.type !== "snapshot") throw new Error("expected a snapshot first");
  return { snapshot, pull };
});

const renders = (fake: ReturnType<typeof makeFakeQuery>) => fake.of("ui_render");

const view = (
  hub: ModUiState.ModUiHub["Service"],
  viewerId: string,
  bodyColumns: number,
  bodyRows: number,
  paneKey = FLOW,
) => hub.paneView({ threadId: THREAD, viewerId, paneKey, bodyColumns, bodyRows });

const captureLogs = () => {
  const lines: Array<string> = [];
  const layer = Layer.mergeAll(
    Logger.layer(
      [
        Logger.make(({ message }) => {
          lines.push(String(Array.isArray(message) ? message[0] : message));
        }),
      ],
      { mergeWithExisting: false },
    ),
    Layer.succeed(References.MinimumLogLevel, "Debug"),
  );
  return { lines, layer };
};

const latestOf = <T extends ModUiUpdate["type"]>(
  batch: ReadonlyArray<ModUiUpdate>,
  type: T,
): Extract<ModUiUpdate, { type: T }> | undefined =>
  batch.findLast((update): update is Extract<ModUiUpdate, { type: T }> => update.type === type);

describe("ModUiState statuses", () => {
  it.effect("keeps a status that arrives before the attach answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = ModUiState.make();
        const fake = makeFakeQuery();
        const attachAnswer = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_attach" ? Deferred.await(attachAnswer) : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, fake.query, { replacing: false });
        yield* hub.push(THREAD, fake.query, statusPush("p", "2 waiting"));
        yield* hub.attach(THREAD, fake.query);
        const { snapshot } = yield* subscribe(hub);
        assert.deepStrictEqual(snapshot.statuses, { p: "2 waiting" });
      }),
    ),
  );

  it.effect("clears a plugin's status on a null text", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, statusPush("p", "a"));
        yield* hub.push(THREAD, fake.query, statusPush("q", "b"));
        yield* hub.push(THREAD, fake.query, statusPush("p", null));
        const { snapshot } = yield* subscribe(hub);
        assert.deepStrictEqual(snapshot.statuses, { q: "b" });
      }),
    ),
  );

  it.effect("sends only statuses on a status tick, never the stored tree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const bigTree = {
          type: "Box",
          children: Array.from({ length: 1000 }, (_, index) => `line ${index} ${"x".repeat(90)}`),
        };
        fake.answerWith((request) =>
          request.subtype === "ui_render"
            ? Effect.succeed({ tree: bigTree })
            : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot, pull } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 60, 30);
        yield* pull;
        for (let tick = 0; tick < 10; tick++) {
          yield* hub.push(THREAD, fake.query, statusPush("p", `tick ${tick}`));
          const batch = yield* pull;
          assert.deepStrictEqual(
            batch.map((update) => update.type),
            ["statuses"],
          );
          assert.isBelow(JSON.stringify(batch).length, 200);
        }
      }),
    ),
  );
});

describe("ModUiState mod commands", () => {
  const WAVES = { name: "waves", description: "Show the Waves pane" };
  const FLOW_COMMAND = { name: "flow", description: "Show the Flow pane" };
  const OTHER = ThreadId.make("thread-mod-ui-other");

  it.effect("lists the commands the thread's query registered, and a later query's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.commands(THREAD, fake.query, [WAVES]);
        const { snapshot, pull } = yield* subscribe(hub);
        assert.deepStrictEqual(snapshot.commands, [WAVES]);
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.commands(THREAD, next.query, [WAVES, FLOW_COMMAND]);
        assert.deepStrictEqual(latestOf(yield* pull, "roster")?.commands, [WAVES, FLOW_COMMAND]);
      }),
    ),
  );

  it.effect(
    "keeps the commands while paused, since the next turn's process registers them again",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake } = yield* setup;
          yield* hub.commands(THREAD, fake.query, [WAVES]);
          yield* hub.endQuery(THREAD, fake.query);
          assert.deepStrictEqual((yield* subscribe(hub)).snapshot.commands, [WAVES]);
        }),
      ),
  );

  it.effect("gives a resumed thread the latest query's commands until its own report", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.commands(THREAD, fake.query, [WAVES]);
        yield* hub.endQuery(THREAD, fake.query);
        const other = makeFakeQuery();
        yield* hub.startQuery(OTHER, other.query, { replacing: false });
        yield* hub.commands(OTHER, other.query, [FLOW_COMMAND]);
        yield* hub.startQuery(THREAD, makeFakeQuery().query, { replacing: false });
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.commands, [FLOW_COMMAND]);
      }),
    ),
  );

  it.effect("gives a thread with no query yet the commands the latest query registered", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = ModUiState.make();
        const pull = yield* Stream.toPull(hub.subscribe(OTHER));
        const [first] = yield* pull;
        assert.deepStrictEqual(first?.type === "snapshot" ? first.commands : null, []);
        const fake = makeFakeQuery();
        yield* hub.startQuery(THREAD, fake.query, { replacing: false });
        yield* hub.commands(THREAD, fake.query, [WAVES]);
        assert.deepStrictEqual(latestOf(yield* pull, "roster")?.commands, [WAVES]);
      }),
    ),
  );

  it.effect("drops commands from a query that is not the current one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const next = makeFakeQuery();
        yield* hub.startQuery(THREAD, next.query, { replacing: true });
        yield* hub.commands(THREAD, fake.query, [WAVES]);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.commands, []);
      }),
    ),
  );
});

describe("ModUiState roster", () => {
  it.effect("lists an opened pane in the snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        assert.deepStrictEqual(snapshot.panes, [
          { key: FLOW, plugin: "matt-flow", id: "matt-flow", title: "Flow" },
        ]);
        assert.isFalse(snapshot.paused);
      }),
    ),
  );

  it.effect("reveals a pane the mod opens or shows, and not one it already showed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const probe = { id: "probe", plugin: "probe", title: "Probe" };
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot, pull } = yield* subscribe(hub);
        assert.strictEqual(snapshot.reveal?.key, FLOW);
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE, probe]));
        const opened = latestOf(yield* pull, "roster")?.reveal;
        assert.strictEqual(opened?.key, "probe:probe");
        yield* hub.push(THREAD, fake.query, {
          ...panesPush([FLOW_PANE, probe]),
          shown_id: FLOW_PANE.id,
        });
        const shownAgain = latestOf(yield* pull, "roster")?.reveal;
        assert.strictEqual(shownAgain?.key, FLOW);
        assert.notStrictEqual(shownAgain?.seq, opened?.seq);
        yield* hub.push(THREAD, fake.query, statusPush("p", "x"));
        yield* hub.push(THREAD, fake.query, {
          ...panesPush([FLOW_PANE, probe]),
          shown_id: FLOW_PANE.id,
          focus_requested_id: null,
          rows: 1,
        });
        assert.strictEqual((yield* subscribe(hub)).snapshot.reveal?.seq, shownAgain?.seq);
      }),
    ),
  );

  it.effect("reveals no known pane when a new process ends a pause with another shown", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const probe = { id: "probe", plugin: "probe", title: "Probe" };
        yield* hub.push(THREAD, fake.query, {
          ...panesPush([FLOW_PANE, probe]),
          shown_id: FLOW_PANE.id,
        });
        const before = (yield* subscribe(hub)).snapshot.reveal;
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        // The new process reopened both panes at startup and showed the other one last.
        next.answerWith((request) =>
          request.subtype === "ui_panes"
            ? Effect.succeed(panesPush([FLOW_PANE, probe]))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        yield* hub.attachSettled(THREAD);
        const after = (yield* subscribe(hub)).snapshot;
        assert.isFalse(after.paused);
        assert.deepStrictEqual(after.reveal, before);
      }),
    ),
  );

  it.effect(
    "keeps a resumed process's first roster from revealing a known pane after a close",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake } = yield* setup;
          const probe = { id: "probe", plugin: "probe", title: "Probe" };
          const other = { id: "other", plugin: "other", title: "Other" };
          yield* hub.push(THREAD, fake.query, {
            ...panesPush([FLOW_PANE, probe, other]),
            shown_id: FLOW_PANE.id,
          });
          const before = (yield* subscribe(hub)).snapshot.reveal;
          yield* hub.endQuery(THREAD, fake.query);
          const next = makeFakeQuery();
          next.answerWith((request) =>
            request.subtype === "ui_panes"
              ? Effect.fail(new FakeCliError({ message: "no roster" }))
              : defaultAnswer(request),
          );
          yield* hub.startQuery(THREAD, next.query, { replacing: false });
          yield* hub.attach(THREAD, next.query);
          yield* hub.attachSettled(THREAD);
          yield* hub.close({ threadId: THREAD, paneKey: "other:other" });
          yield* hub.push(THREAD, next.query, panesPush([FLOW_PANE, probe]));
          assert.deepStrictEqual((yield* subscribe(hub)).snapshot.reveal, before);
        }),
      ),
  );

  it.effect("reveals no known pane when a roster read fails and the new process pushes later", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const probe = { id: "probe", plugin: "probe", title: "Probe" };
        yield* hub.push(THREAD, fake.query, {
          ...panesPush([FLOW_PANE, probe]),
          shown_id: FLOW_PANE.id,
        });
        const before = (yield* subscribe(hub)).snapshot.reveal;
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        next.answerWith((request) =>
          request.subtype === "ui_panes"
            ? Effect.fail(new FakeCliError({ message: "no roster" }))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        yield* hub.attachSettled(THREAD);
        yield* hub.push(THREAD, next.query, panesPush([FLOW_PANE, probe]));
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.reveal, before);
      }),
    ),
  );

  it.effect("shows the first 16 of 20 panes and logs the rest", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs = captureLogs();
        const { hub, fake } = yield* setup;
        const panes = Array.from({ length: 20 }, (_, index) => ({
          id: `p${index}`,
          plugin: "many",
          title: `P${index}`,
        }));
        yield* hub.push(THREAD, fake.query, panesPush(panes)).pipe(Effect.provide(logs.layer));
        const { snapshot } = yield* subscribe(hub);
        assert.deepStrictEqual(
          snapshot.panes.map((pane) => pane.id),
          panes.slice(0, 16).map((pane) => pane.id),
        );
        assert.isTrue(logs.lines.some((line) => line.includes("pane-cap")));
      }),
    ),
  );

  it.effect("keeps one pane per plugin and id", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        // The CLI refuses a second mod's open of a held id, so the roster names it once.
        yield* hub.push(
          THREAD,
          fake.query,
          panesPush([
            { id: "x", plugin: "A", title: "X" },
            { id: "x", plugin: "A", title: "X again" },
          ]),
        );
        const { snapshot } = yield* subscribe(hub);
        assert.deepStrictEqual(
          snapshot.panes.map((pane) => pane.key),
          ["A:x"],
        );
      }),
    ),
  );

  it.effect("removes a pane the mod closed and adds it back when the mod reopens it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { pull } = yield* subscribe(hub);
        yield* hub.push(THREAD, fake.query, panesPush([]));
        assert.deepStrictEqual(latestOf(yield* pull, "roster")?.panes, []);
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        assert.deepStrictEqual(
          latestOf(yield* pull, "roster")?.panes.map((pane) => pane.key),
          [FLOW],
        );
      }),
    ),
  );

  it.effect("names a focus request only once attached", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = ModUiState.make();
        const fake = makeFakeQuery();
        const attachAnswer = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_attach" ? Deferred.await(attachAnswer) : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, fake.query, { replacing: false });
        yield* hub.attach(THREAD, fake.query);
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE], "matt-flow"));
        assert.isNull((yield* subscribe(hub)).snapshot.focusRequested);
        assert.isFalse(yield* hub.isAttached(THREAD, fake.query));

        yield* Deferred.succeed(attachAnswer, { surfaces: ["desktop"] });
        yield* hub.attachSettled(THREAD);
        assert.isTrue(yield* hub.isAttached(THREAD, fake.query));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE], "matt-flow"));
        assert.strictEqual((yield* subscribe(hub)).snapshot.focusRequested, FLOW);
        assert.lengthOf(fake.of("ui_pane_focus"), 0);
      }),
    ),
  );

  it.effect("waits for a slow attach answer without a second attach", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = ModUiState.make();
        const fake = makeFakeQuery();
        fake.answerWith((request) =>
          request.subtype === "ui_attach"
            ? Effect.sleep("6 seconds").pipe(Effect.as({ surfaces: ["desktop"] }))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, fake.query, { replacing: false });
        yield* hub.attach(THREAD, fake.query);
        yield* TestClock.adjust("5 seconds");
        assert.isFalse(yield* hub.isAttached(THREAD, fake.query));
        yield* TestClock.adjust("1 second");
        yield* hub.attachSettled(THREAD);
        assert.isTrue(yield* hub.isAttached(THREAD, fake.query));
        assert.lengthOf(fake.of("ui_attach"), 1);
        assert.deepStrictEqual(fake.of("ui_attach")[0], {
          subtype: "ui_attach",
          surface: "desktop",
          client_id: "t3",
        });
      }),
    ),
  );

  it.effect("leaves the query unattached after an attach error", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = ModUiState.make();
        const fake = makeFakeQuery();
        fake.answerWith((request) =>
          request.subtype === "ui_attach"
            ? Effect.fail(new FakeCliError({ message: "ui_attach: surface must be" }))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, fake.query, { replacing: false });
        yield* hub.attach(THREAD, fake.query);
        yield* hub.attachSettled(THREAD);
        assert.isFalse(yield* hub.isAttached(THREAD, fake.query));
      }),
    ),
  );
});

describe("ModUiState rendering", () => {
  it.effect("renders nothing while no client shows the pane", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* subscribe(hub);
        yield* TestClock.adjust("1 minute");
        yield* hub.push(THREAD, fake.query, invalidatePush());
        assert.lengthOf(renders(fake), 0);
      }),
    ),
  );

  it.effect("renders a shown pane at its size with every pane prop", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot, pull } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 60, 30);
        assert.deepStrictEqual(renders(fake), [
          {
            subtype: "ui_render",
            surface: "desktop",
            client_id: "t3",
            component: "Pane",
            instance_id: "matt-flow",
            props: {
              title: "Flow",
              isFocused: false,
              bodyColumns: 60,
              placement: "dock",
              scroll: { offset: 0, bodyRows: 30 },
              view: {},
            },
          },
        ]);
        const pane = latestOf(yield* pull, "pane");
        assert.strictEqual(pane?.pane, FLOW);
        assert.deepStrictEqual(pane?.tree, { status: "ok", tree: buttonTree(1) });
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.trees[FLOW], {
          status: "ok",
          tree: buttonTree(1),
        });
      }),
    ),
  );

  it.effect("folds invalidates during a render into one follow-up", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_render" && renders(fake).length === 1
            ? Deferred.await(gate)
            : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 60, 30);
        for (let index = 0; index < 3; index++) {
          yield* hub.push(THREAD, fake.query, invalidatePush());
        }
        assert.lengthOf(renders(fake), 1);
        yield* Deferred.succeed(gate, { tree: buttonTree(1) });
        yield* hub.renderSettled(THREAD, FLOW);
        assert.lengthOf(renders(fake), 2);
      }),
    ),
  );

  it.effect("renders only the instances an invalidate names", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(
          THREAD,
          fake.query,
          panesPush([
            { id: "a", plugin: "m", title: "A" },
            { id: "b", plugin: "m", title: "B" },
          ]),
        );
        const { snapshot } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 40, 20, "m:a");
        yield* view(hub, snapshot.viewerId, 40, 20, "m:b");
        assert.lengthOf(renders(fake), 2);
        yield* hub.push(THREAD, fake.query, invalidatePush(["a"]));
        assert.deepStrictEqual(
          renders(fake).map((request) => request.instance_id),
          ["a", "b", "a"],
        );
      }),
    ),
  );

  it.effect("renders at the most recent view's size for every viewer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const web = yield* subscribe(hub);
        const desktop = yield* subscribe(hub);
        yield* view(hub, web.snapshot.viewerId, 60, 30);
        yield* view(hub, desktop.snapshot.viewerId, 120, 40);
        fake.answerWith((request) =>
          request.subtype === "ui_render"
            ? Effect.succeed({ tree: buttonTree(9) })
            : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, invalidatePush());
        const last = renders(fake).at(-1);
        assert.deepStrictEqual(last?.props, {
          title: "Flow",
          isFocused: false,
          bodyColumns: 120,
          placement: "dock",
          scroll: { offset: 0, bodyRows: 40 },
          view: {},
        });
        for (const client of [web, desktop]) {
          assert.deepStrictEqual(latestOf(yield* client.pull, "pane")?.tree, {
            status: "ok",
            tree: buttonTree(9),
          });
        }
      }),
    ),
  );

  it.effect("folds a size change during a render into one follow-up at the new size", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_render" && renders(fake).length === 1
            ? Deferred.await(gate)
            : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 60, 30);
        yield* view(hub, snapshot.viewerId, 70, 30);
        yield* view(hub, snapshot.viewerId, 80, 30);
        assert.lengthOf(renders(fake), 1);
        yield* Deferred.succeed(gate, { tree: buttonTree(1) });
        yield* hub.renderSettled(THREAD, FLOW);
        assert.deepStrictEqual(
          renders(fake).map((request) => (request.props as { bodyColumns: number }).bodyColumns),
          [60, 80],
        );
      }),
    ),
  );

  it.effect("treats a pane under 10 columns or 3 rows as hidden", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 8, 30);
        yield* view(hub, snapshot.viewerId, 60, 2);
        assert.lengthOf(renders(fake), 0);
      }),
    ),
  );

  it.effect("keeps rendering while another viewer still shows the pane", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const clientB = yield* subscribe(hub);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const clientA = yield* subscribe(hub);
            yield* view(hub, clientA.snapshot.viewerId, 60, 30);
          }),
        );
        yield* view(hub, clientB.snapshot.viewerId, 60, 30);
        const before = renders(fake).length;
        yield* hub.push(THREAD, fake.query, invalidatePush());
        assert.strictEqual(renders(fake).length, before + 1);
      }),
    ),
  );

  it.effect("stops rendering when the last viewer's subscription ends", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* subscribe(hub);
            yield* view(hub, client.snapshot.viewerId, 60, 30);
          }),
        );
        const before = renders(fake).length;
        yield* hub.push(THREAD, fake.query, invalidatePush());
        assert.strictEqual(renders(fake).length, before);
      }),
    ),
  );

  it.effect("sends a reconnecting client the full state and renders on its view", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, statusPush("p", "a"));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* subscribe(hub);
            yield* view(hub, first.snapshot.viewerId, 60, 30);
          }),
        );
        const again = yield* subscribe(hub);
        assert.deepStrictEqual(again.snapshot.statuses, { p: "a" });
        assert.deepStrictEqual(
          again.snapshot.panes.map((pane) => pane.key),
          [FLOW],
        );
        assert.deepStrictEqual(again.snapshot.trees[FLOW], { status: "ok", tree: buttonTree(1) });
        const before = renders(fake).length;
        yield* view(hub, again.snapshot.viewerId, 50, 20);
        assert.strictEqual(renders(fake).length, before + 1);
        assert.deepInclude(renders(fake).at(-1)?.props, { bodyColumns: 50 });
      }),
    ),
  );

  it.effect("drops a late answer of a timed-out render once a newer one was sent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        fake.answerWith((request) => {
          if (request.subtype !== "ui_render") return defaultAnswer(request);
          return renders(fake).length === 1
            ? Effect.sleep("6 seconds").pipe(Effect.as({ tree: buttonTree(1, "old") }))
            : Effect.sleep("500 millis").pipe(Effect.as({ tree: buttonTree(2, "new") }));
        });
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 60, 30);
        yield* hub.push(THREAD, fake.query, invalidatePush());
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("500 millis");
        yield* TestClock.adjust("500 millis");
        yield* hub.renderSettled(THREAD, FLOW);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.trees[FLOW], {
          status: "ok",
          tree: buttonTree(2, "new"),
        });
      }),
    ),
  );

  it.effect("keeps the last tree and logs when a render fails or times out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs = captureLogs();
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 60, 30);
        fake.answerWith((request) =>
          request.subtype === "ui_render"
            ? Effect.fail(new FakeCliError({ message: "boom" }))
            : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, invalidatePush()).pipe(Effect.provide(logs.layer));
        fake.answerWith((request) =>
          request.subtype === "ui_render" ? Effect.never : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, invalidatePush()).pipe(Effect.provide(logs.layer));
        yield* TestClock.adjust("5 seconds");
        yield* hub.renderSettled(THREAD, FLOW);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.trees[FLOW], {
          status: "ok",
          tree: buttonTree(1),
        });
        assert.lengthOf(
          logs.lines.filter((line) => line.includes("render-failed")),
          2,
        );
      }),
    ),
  );

  it.effect("drops a render answer for a pane the mod closed meanwhile", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_render" ? Deferred.await(gate) : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 60, 30);
        yield* hub.push(THREAD, fake.query, panesPush([]));
        yield* Deferred.succeed(gate, { tree: buttonTree(1) });
        yield* hub.renderSettled(THREAD, FLOW);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.trees, {});
      }),
    ),
  );

  it.effect("draws an engine answer as an empty box", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        fake.answerWith((request) =>
          request.subtype === "ui_render"
            ? Effect.succeed({ tree: { type: "engine", ref: 0 }, hooked: false })
            : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        yield* view(hub, snapshot.viewerId, 60, 30);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.trees[FLOW], {
          status: "ok",
          tree: { type: "Unknown" },
        });
      }),
    ),
  );

  it.effect("marks only an oversized, too deep or malformed tree invalid", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        let deep: unknown = { type: "Text", children: ["bottom"] };
        for (let level = 0; level < 100; level++) deep = { type: "Box", children: [deep] };
        const trees: Record<string, unknown> = {
          big: { type: "Text", children: ["x".repeat(300 * 1024)] },
          deep,
          bad: { type: "Box", children: "not a list" },
          fine: { type: "Text", children: ["ok"] },
        };
        fake.answerWith((request) =>
          request.subtype === "ui_render"
            ? Effect.succeed({ tree: trees[request.instance_id as string] })
            : defaultAnswer(request),
        );
        const ids = Object.keys(trees);
        yield* hub.push(
          THREAD,
          fake.query,
          panesPush(ids.map((id) => ({ id, plugin: "m", title: id }))),
        );
        const { snapshot } = yield* subscribe(hub);
        for (const id of ids) yield* view(hub, snapshot.viewerId, 60, 30, `m:${id}`);
        const { trees: stored } = (yield* subscribe(hub)).snapshot;
        assert.deepStrictEqual(stored["m:big"], { status: "invalid" });
        assert.deepStrictEqual(stored["m:deep"], { status: "invalid" });
        assert.deepStrictEqual(stored["m:bad"], { status: "invalid" });
        assert.deepStrictEqual(stored["m:fine"], {
          status: "ok",
          tree: { type: "Text", children: ["ok"] },
        });
      }),
    ),
  );

  it.effect("bounds a render storm to one render in flight and one follow-up per pane", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        let rendered = 0;
        fake.answerWith((request) =>
          request.subtype === "ui_render"
            ? Effect.sleep("300 millis").pipe(
                Effect.as({ tree: { type: "Text", children: [`frame ${++rendered}`] } }),
              )
            : defaultAnswer(request),
        );
        yield* hub.push(
          THREAD,
          fake.query,
          panesPush([
            { id: "a", plugin: "m", title: "A" },
            { id: "b", plugin: "m", title: "B" },
          ]),
        );
        const clients = [yield* subscribe(hub), yield* subscribe(hub), yield* subscribe(hub)];
        for (const client of clients) {
          yield* view(hub, client.snapshot.viewerId, 60, 30, "m:a");
          yield* view(hub, client.snapshot.viewerId, 60, 30, "m:b");
        }
        let maxInFlight = 0;
        for (let tick = 0; tick < 600; tick++) {
          yield* hub.push(THREAD, fake.query, invalidatePush());
          maxInFlight = Math.max(maxInFlight, yield* hub.rendersInFlight(THREAD));
          yield* TestClock.adjust("100 millis");
        }
        yield* TestClock.adjust("1 second");
        yield* hub.renderSettled(THREAD, "m:a");
        yield* hub.renderSettled(THREAD, "m:b");
        assert.isAtMost(maxInFlight, 2);
        // 60 s of 300 ms renders, two panes: one render at a time per pane.
        assert.isAtMost(renders(fake).length, 2 * (60_000 / 300 + 2));
        const stored = (yield* subscribe(hub)).snapshot.trees;
        for (const client of clients) {
          const batch = yield* client.pull;
          const panes = batch.filter((update) => update.type === "pane");
          assert.lengthOf(panes, 2);
          for (const update of panes) {
            if (update.type === "pane") assert.deepStrictEqual(update.tree, stored[update.pane]);
          }
        }
      }),
    ),
  );
});

describe("ModUiState presses", () => {
  const shownPane = Effect.gen(function* () {
    const { hub, fake } = yield* setup;
    yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
    const client = yield* subscribe(hub);
    yield* view(hub, client.snapshot.viewerId, 60, 30);
    return { hub, fake, client };
  });
  const press = (hub: ModUiState.ModUiHub["Service"], handle = 1) =>
    hub.press({ threadId: THREAD, paneKey: FLOW, plugin: "matt-flow", handle, key: "k" });

  it.effect("forwards a button press with its plugin, handle and key", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* shownPane;
        yield* press(hub);
        assert.deepStrictEqual(fake.of("ui_press"), [
          {
            subtype: "ui_press",
            plugin: "matt-flow",
            handle: 1,
            key: "k",
            surface: "desktop",
            client_id: "t3",
          },
        ]);
      }),
    ),
  );

  it.effect("renders again after a stale press", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* shownPane;
        fake.answerWith((request) =>
          request.subtype === "ui_press"
            ? Effect.succeed({ handled: false })
            : defaultAnswer(request),
        );
        const before = renders(fake).length;
        yield* press(hub);
        assert.strictEqual(renders(fake).length, before + 1);
      }),
    ),
  );

  it.effect("renders once for a handled press whose invalidate came first", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* shownPane;
        fake.answerWith((request) =>
          request.subtype === "ui_press"
            ? hub.push(THREAD, fake.query, invalidatePush()).pipe(Effect.as({ handled: true }))
            : defaultAnswer(request),
        );
        const before = renders(fake).length;
        yield* press(hub);
        assert.strictEqual(renders(fake).length, before + 1);
      }),
    ),
  );

  it.effect("folds a stale press during a render into one follow-up", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* shownPane;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) => {
          if (request.subtype === "ui_press") return Effect.succeed({ handled: false });
          if (request.subtype === "ui_render" && renders(fake).length === 2) {
            return Deferred.await(gate);
          }
          return defaultAnswer(request);
        });
        yield* hub.push(THREAD, fake.query, invalidatePush());
        assert.lengthOf(renders(fake), 2);
        yield* press(hub);
        yield* press(hub);
        assert.lengthOf(renders(fake), 2);
        yield* Deferred.succeed(gate, { tree: buttonTree(1) });
        yield* hub.renderSettled(THREAD, FLOW);
        assert.lengthOf(renders(fake), 3);
      }),
    ),
  );

  it.effect("sends one press for a double click", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* shownPane;
        fake.answerWith((request) =>
          request.subtype === "ui_press"
            ? Effect.sleep("100 millis").pipe(Effect.as({ handled: true }))
            : defaultAnswer(request),
        );
        yield* press(hub);
        yield* TestClock.adjust("30 millis");
        yield* press(hub);
        assert.lengthOf(fake.of("ui_press"), 1);
      }),
    ),
  );

  it.effect("does not forward a handle missing from the current tree and renders again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* shownPane;
        const before = renders(fake).length;
        yield* press(hub, 42);
        assert.lengthOf(fake.of("ui_press"), 0);
        assert.strictEqual(renders(fake).length, before + 1);
      }),
    ),
  );

  it.effect("logs a press that times out and changes nothing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const logs = captureLogs();
        const { hub, fake } = yield* shownPane;
        fake.answerWith((request) =>
          request.subtype === "ui_press" ? Effect.never : defaultAnswer(request),
        );
        yield* press(hub).pipe(Effect.provide(logs.layer));
        yield* TestClock.adjust("5 seconds");
        yield* hub.pressSettled(THREAD);
        assert.isTrue(logs.lines.some((line) => line.includes("press-failed")));
        yield* press(hub);
        assert.lengthOf(fake.of("ui_press"), 2);
      }),
    ),
  );
});

describe("ModUiState reopened panes", () => {
  it.effect("keeps rendering a pane the mod closes and reopens between two client pulls", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        // The client sees only the coalesced roster, which still lists the pane.
        yield* hub.push(THREAD, fake.query, panesPush([]));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const before = renders(fake).length;
        yield* hub.push(THREAD, fake.query, invalidatePush());
        assert.isAbove(renders(fake).length, before);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.trees[FLOW], {
          status: "ok",
          tree: buttonTree(1),
        });
      }),
    ),
  );

  it.effect("drops a render answer that belongs to a pane closed and reopened since", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_render" && renders(fake).length === 1
            ? Deferred.await(gate)
            : request.subtype === "ui_render"
              ? Effect.succeed({ tree: buttonTree(2, "new") })
              : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* hub.push(THREAD, fake.query, panesPush([]));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* Deferred.succeed(gate, { tree: buttonTree(1, "old") });
        yield* hub.renderSettled(THREAD, FLOW);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.trees[FLOW], {
          status: "ok",
          tree: buttonTree(2, "new"),
        });
      }),
    ),
  );

  it.effect("keeps a reopened pane when a late close answer arrives", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_close" ? Deferred.await(gate) : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const closing = yield* hub
          .close({ threadId: THREAD, paneKey: FLOW })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* hub.push(THREAD, fake.query, panesPush([]));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* Deferred.succeed(gate, { closed: true });
        yield* Fiber.join(closing);
        assert.deepStrictEqual(
          (yield* subscribe(hub)).snapshot.panes.map((pane) => pane.key),
          [FLOW],
        );
      }),
    ),
  );
});

describe("ModUiState tree bounds", () => {
  it.effect("measures the tree cap in UTF-8 bytes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        // 100 000 three-byte characters: under 256 K characters, over 256 KB.
        const tree = { type: "Text", children: ["\u20ac".repeat(100_000)] };
        fake.answerWith((request) =>
          request.subtype === "ui_render" ? Effect.succeed({ tree }) : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.trees[FLOW], { status: "invalid" });
      }),
    ),
  );
});

describe("ModUiState closing", () => {
  const close = (hub: ModUiState.ModUiHub["Service"]) =>
    hub.close({ threadId: THREAD, paneKey: FLOW });

  it.effect("sends ui_close and removes the pane on every client when closed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const a = yield* subscribe(hub);
        const b = yield* subscribe(hub);
        yield* close(hub);
        assert.deepStrictEqual(fake.of("ui_close"), [
          { subtype: "ui_close", id: "matt-flow", surface: "desktop", client_id: "t3" },
        ]);
        for (const client of [a, b]) {
          assert.deepStrictEqual(latestOf(yield* client.pull, "roster")?.panes, []);
        }
      }),
    ),
  );

  it.effect("keeps the pane when the close is refused or fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        fake.answerWith((request) =>
          request.subtype === "ui_close"
            ? Effect.succeed({ closed: false })
            : defaultAnswer(request),
        );
        yield* close(hub);
        fake.answerWith((request) =>
          request.subtype === "ui_close"
            ? Effect.fail(new FakeCliError({ message: "gone" }))
            : defaultAnswer(request),
        );
        yield* close(hub);
        assert.deepStrictEqual(
          (yield* subscribe(hub)).snapshot.panes.map((pane) => pane.key),
          [FLOW],
        );
      }),
    ),
  );
});

describe("ModUiState query life cycle", () => {
  it.effect("keeps the last view read-only when the query ends", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, statusPush("p", "a"));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* hub.endQuery(THREAD, fake.query);
        const { snapshot } = yield* subscribe(hub);
        assert.isTrue(snapshot.paused);
        assert.deepStrictEqual(snapshot.statuses, { p: "a" });
        assert.deepStrictEqual(
          snapshot.panes.map((pane) => pane.key),
          [FLOW],
        );
        assert.deepStrictEqual(snapshot.trees[FLOW], { status: "ok", tree: buttonTree(1) });
      }),
    ),
  );

  it.effect("sends nothing while paused", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* hub.endQuery(THREAD, fake.query);
        const before = fake.requests.length;
        yield* view(hub, client.snapshot.viewerId, 90, 40);
        yield* hub.press({
          threadId: THREAD,
          paneKey: FLOW,
          plugin: "matt-flow",
          handle: 1,
          key: "k",
        });
        yield* hub.close({ threadId: THREAD, paneKey: FLOW });
        assert.strictEqual(fake.requests.length, before);
      }),
    ),
  );

  // The CLI pushes a roster after an attach only when it changed, so a process with no panes sends none.
  it.effect("reads the roster after attach, so a paused view clears without a push", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        yield* hub.attachSettled(THREAD);
        assert.deepStrictEqual(next.of("ui_panes"), [{ subtype: "ui_panes", client_id: "t3" }]);
        const { snapshot } = yield* subscribe(hub);
        assert.isFalse(snapshot.paused);
        assert.deepStrictEqual(snapshot.panes, []);
      }),
    ),
  );

  it.effect("lets the next query's roster after attach take over the paused view", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, statusPush("p", "a"));
        yield* hub.push(THREAD, fake.query, statusPush("q", "b"));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* hub.endQuery(THREAD, fake.query);

        const next = makeFakeQuery();
        next.answerWith((request) =>
          request.subtype === "ui_panes"
            ? Effect.succeed(panesPush([FLOW_PANE]))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        // Before the attach answer, the paused view stays.
        yield* hub.push(THREAD, next.query, panesPush([]));
        assert.isTrue((yield* subscribe(hub)).snapshot.paused);
        yield* hub.push(THREAD, next.query, statusPush("p", "c"));
        yield* hub.attach(THREAD, next.query);
        yield* hub.push(THREAD, next.query, panesPush([FLOW_PANE]));
        const { snapshot } = yield* subscribe(hub);
        assert.isFalse(snapshot.paused);
        assert.deepStrictEqual(snapshot.statuses, { p: "c", q: "b" });
        assert.lengthOf(renders(next), 1);
      }),
    ),
  );

  it.effect("empties the state when a query replaces the live one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, statusPush("p", "a"));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        const next = makeFakeQuery();
        yield* hub.startQuery(THREAD, next.query, { replacing: true });
        const emptied = yield* subscribe(hub);
        assert.deepStrictEqual(emptied.snapshot.statuses, {});
        assert.deepStrictEqual(emptied.snapshot.panes, []);
        assert.deepStrictEqual(emptied.snapshot.trees, {});
        yield* hub.push(THREAD, next.query, statusPush("q", "b"));
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.statuses, { q: "b" });
      }),
    ),
  );

  it.effect("drops pushes and answers from a query that is not the current one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_render" ? Deferred.await(gate) : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        const next = makeFakeQuery();
        yield* hub.startQuery(THREAD, next.query, { replacing: true });
        yield* hub.push(THREAD, fake.query, statusPush("old", "x"));
        yield* Deferred.succeed(gate, { tree: buttonTree(1) });
        yield* hub.renderSettled(THREAD, FLOW);
        const { snapshot } = yield* subscribe(hub);
        assert.deepStrictEqual(snapshot.statuses, {});
        assert.deepStrictEqual(snapshot.trees, {});
      }),
    ),
  );

  it.effect("drops a render cut short by the CLI's death and pauses", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        fake.answerWith((request) =>
          request.subtype === "ui_render" ? Deferred.await(gate) : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, invalidatePush());
        yield* hub.endQuery(THREAD, fake.query);
        yield* Deferred.succeed(gate, { tree: buttonTree(7) });
        yield* hub.renderSettled(THREAD, FLOW);
        const { snapshot } = yield* subscribe(hub);
        assert.isTrue(snapshot.paused);
        assert.deepStrictEqual(snapshot.trees[FLOW], { status: "ok", tree: buttonTree(1) });
      }),
    ),
  );

  it.effect("empties the state on clear", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, statusPush("p", "a"));
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const { pull } = yield* subscribe(hub);
        yield* hub.endQuery(THREAD, fake.query);
        yield* hub.clear(THREAD, { endsQuery: true });
        const batch = yield* pull;
        assert.deepStrictEqual(latestOf(batch, "roster")?.panes, []);
        assert.isFalse(latestOf(batch, "roster")?.paused);
        assert.deepStrictEqual(latestOf(batch, "statuses")?.statuses, {});
      }),
    ),
  );
});

// Reproductions from ready-check round 1 (931eae20f).

describe("breakit-a concurrency", () => {
  const NEW_PANE = { id: "other", plugin: "matt-flow", title: "Other" };

  it.effect("A: a render in flight across a query end swallows the next query's render", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_render" ? Deferred.await(gate) : defaultAnswer(request),
        );
        yield* hub.push(THREAD, fake.query, invalidatePush());
        yield* hub.endQuery(THREAD, fake.query);
        // The web client sends hidden while paused, and its view again once unpaused.
        yield* hub.paneView({
          threadId: THREAD,
          viewerId: client.snapshot.viewerId,
          paneKey: FLOW,
          hidden: true,
        });
        const next = makeFakeQuery();
        next.answerWith((request) =>
          request.subtype === "ui_panes"
            ? Effect.succeed(panesPush([FLOW_PANE]))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        yield* hub.attachSettled(THREAD);
        assert.isFalse((yield* subscribe(hub)).snapshot.paused);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        // The dead process's render fails afterwards.
        yield* Deferred.fail(gate, new FakeCliError({ message: "process exited" }));
        yield* hub.renderSettled(THREAD, FLOW);
        assert.lengthOf(renders(next), 1, "the next query never rendered the shown pane");
      }),
    ),
  );

  it.effect("B: a failed roster read after attach leaves the view paused for the whole query", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        next.answerWith((request) =>
          request.subtype === "ui_panes"
            ? Effect.fail(new FakeCliError({ message: "timeout" }))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        yield* hub.attachSettled(THREAD);
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* hub.push(THREAD, next.query, invalidatePush());
        assert.isFalse(client.snapshot.paused, "live, attached query still shown as paused");
      }),
    ),
  );

  it.effect("C: a roster read answered after a newer push overwrites it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        const read = yield* Deferred.make<unknown, FakeCliError>();
        next.answerWith((request) =>
          request.subtype === "ui_panes" ? Deferred.await(read) : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        // The mod opens a second pane; its push is handled before the read's answer resumes.
        yield* hub.push(THREAD, next.query, panesPush([FLOW_PANE, NEW_PANE]));
        yield* Deferred.succeed(read, panesPush([FLOW_PANE]));
        yield* hub.attachSettled(THREAD);
        const { snapshot } = yield* subscribe(hub);
        assert.deepStrictEqual(
          snapshot.panes.map((pane) => pane.id),
          ["matt-flow", "other"],
        );
      }),
    ),
  );

  it.effect("E: after a replacing query, a still-shown pane never renders again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        const next = makeFakeQuery();
        yield* hub.startQuery(THREAD, next.query, { replacing: true });
        yield* hub.attach(THREAD, next.query);
        yield* hub.attachSettled(THREAD);
        // The client's roster pull folds [] and [FLOW] into one roster, so its tab never remounts.
        yield* hub.push(THREAD, next.query, panesPush([FLOW_PANE]));
        yield* hub.push(THREAD, next.query, invalidatePush());
        yield* hub.renderSettled(THREAD, FLOW);
        assert.isAtLeast(renders(next).length, 1, "shown pane not rendered by the new query");
      }),
    ),
  );

  it.effect("F: a press stuck on the ended query blocks the same handle on the next one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        const client = yield* subscribe(hub);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        const stuck = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_press" ? Deferred.await(stuck) : defaultAnswer(request),
        );
        const press = () =>
          hub.press({ threadId: THREAD, paneKey: FLOW, plugin: "matt-flow", handle: 1, key: "k" });
        yield* press();
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        next.answerWith((request) =>
          request.subtype === "ui_panes"
            ? Effect.succeed(panesPush([FLOW_PANE]))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        yield* hub.attachSettled(THREAD);
        yield* hub.renderSettled(THREAD, FLOW);
        assert.lengthOf(renders(next), 1);
        yield* press();
        assert.lengthOf(next.of("ui_press"), 1, "press on the live query was swallowed");
      }),
    ),
  );
});

describe("breakit-a attach failure", () => {
  it.effect("G: an attach error while paused keeps the old view over the new query's roster", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* setup;
        yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        next.answerWith((request) =>
          request.subtype === "ui_attach"
            ? Effect.fail(new FakeCliError({ message: "attach refused" }))
            : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        yield* hub.attachSettled(THREAD);
        yield* hub.push(
          THREAD,
          next.query,
          panesPush([{ id: "other", plugin: "matt-flow", title: "Other" }]),
        );
        const { snapshot } = yield* subscribe(hub);
        assert.deepStrictEqual(
          snapshot.panes.map((pane) => pane.id),
          ["other"],
        );
      }),
    ),
  );
});

const shown = Effect.gen(function* () {
  const { hub, fake } = yield* setup;
  yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
  const client = yield* subscribe(hub);
  return { hub, fake, client };
});
const pressH1 = (hub: ModUiState.ModUiHub["Service"]) =>
  hub.press({ threadId: THREAD, paneKey: FLOW, plugin: "matt-flow", handle: 1, key: "k" });

describe("repro-b double counting", () => {
  it.effect("B1 a repeated same-size view during the first render sends one ui_render", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake, client } = yield* shown;
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        fake.answerWith((request) =>
          request.subtype === "ui_render" && renders(fake).length === 1
            ? Deferred.await(gate)
            : defaultAnswer(request),
        );
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* Deferred.succeed(gate, { tree: buttonTree(1) });
        yield* hub.renderSettled(THREAD, FLOW);
        assert.lengthOf(renders(fake), 1);
      }),
    ),
  );

  it.effect(
    "B2 ModPane's view, hidden, same view (its 150 ms re-measure) sends one ui_render",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake, client } = yield* shown;
          const id = client.snapshot.viewerId;
          yield* view(hub, id, 60, 30);
          yield* hub.renderSettled(THREAD, FLOW);
          yield* hub.paneView({ threadId: THREAD, viewerId: id, paneKey: FLOW, hidden: true });
          yield* view(hub, id, 60, 30);
          yield* hub.renderSettled(THREAD, FLOW);
          assert.lengthOf(renders(fake), 1);
        }),
      ),
  );

  it.effect("B3 two clicks 30 ms apart send one ui_press when the CLI answers fast", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake, client } = yield* shown;
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* hub.renderSettled(THREAD, FLOW);
        fake.answerWith((request) =>
          request.subtype === "ui_press"
            ? Effect.sleep("5 millis").pipe(Effect.as({ handled: true }))
            : defaultAnswer(request),
        );
        yield* pressH1(hub);
        yield* TestClock.adjust("30 millis");
        yield* hub.pressSettled(THREAD);
        yield* pressH1(hub);
        assert.lengthOf(fake.of("ui_press"), 1);
      }),
    ),
  );
});

describe("repro-b time", () => {
  it.effect("B5 after the 120-column viewer leaves, renders use the remaining 60-column view", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake, client } = yield* shown;
        yield* view(hub, client.snapshot.viewerId, 60, 30);
        yield* hub.renderSettled(THREAD, FLOW);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const desktop = yield* subscribe(hub);
            yield* view(hub, desktop.snapshot.viewerId, 120, 40);
            yield* hub.renderSettled(THREAD, FLOW);
          }),
        );
        yield* hub.push(THREAD, fake.query, invalidatePush());
        yield* hub.renderSettled(THREAD, FLOW);
        assert.deepInclude(renders(fake).at(-1)?.props, { bodyColumns: 60 });
      }),
    ),
  );

  it.effect(
    "B6 a render still pending on the ended query does not swallow the next query's render",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake, client } = yield* shown;
          yield* view(hub, client.snapshot.viewerId, 60, 30);
          yield* hub.renderSettled(THREAD, FLOW);
          const gate = yield* Deferred.make<unknown, FakeCliError>();
          fake.answerWith((request) =>
            request.subtype === "ui_render" ? Deferred.await(gate) : defaultAnswer(request),
          );
          yield* hub.push(THREAD, fake.query, invalidatePush());
          yield* hub.endQuery(THREAD, fake.query);
          const next = makeFakeQuery();
          next.answerWith((request) =>
            request.subtype === "ui_panes"
              ? Effect.succeed(panesPush([FLOW_PANE]))
              : defaultAnswer(request),
          );
          yield* hub.startQuery(THREAD, next.query, { replacing: false });
          yield* hub.attach(THREAD, next.query);
          yield* hub.attachSettled(THREAD);
          // The dead CLI never answers; the old request times out at 5 s.
          yield* TestClock.adjust("6 seconds");
          yield* hub.renderSettled(THREAD, FLOW);
          assert.isFalse((yield* subscribe(hub)).snapshot.paused);
          assert.lengthOf(renders(next), 1, "the next query never rendered the shown pane");
        }),
      ),
  );
});

describe("repro-b bounds", () => {
  const answerTree = (tree: unknown) =>
    Effect.gen(function* () {
      const { hub, fake, client } = yield* shown;
      fake.answerWith((request) =>
        request.subtype === "ui_render" ? Effect.succeed({ tree }) : defaultAnswer(request),
      );
      yield* view(hub, client.snapshot.viewerId, 60, 30);
      yield* hub.renderSettled(THREAD, FLOW);
      return (yield* subscribe(hub)).snapshot.trees[FLOW];
    });
  const nested = (levels: number, leaf: unknown) => {
    let node: unknown = { type: "Box", children: leaf === undefined ? [] : [leaf] };
    for (let level = 1; level < levels; level++) node = { type: "Box", children: [node] };
    return node;
  };

  it.effect("B9 a tree exactly 64 node levels deep with a text leaf draws", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tree = yield* answerTree(nested(64, "x"));
        assert.strictEqual(tree?.status, "ok");
      }),
    ),
  );
});

// Reproductions from ready-check round 2 (155df2d2e).

describe("r2 ported", () => {
  const answerTree = (tree: unknown) =>
    Effect.gen(function* () {
      const { hub, fake, client } = yield* shown;
      fake.answerWith((request) =>
        request.subtype === "ui_render" ? Effect.succeed({ tree }) : defaultAnswer(request),
      );
      yield* view(hub, client.snapshot.viewerId, 60, 30);
      yield* hub.renderSettled(THREAD, FLOW);
      return (yield* subscribe(hub)).snapshot.trees[FLOW];
    });
  const nested = (levels: number, leaf: unknown) => {
    let node: unknown = { type: "Box", children: leaf === undefined ? [] : [leaf] };
    for (let level = 1; level < levels; level++) node = { type: "Box", children: [node] };
    return node;
  };
  it.effect("B7 a 200000-level tree shows the invalid notice", () =>
    Effect.scoped(
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* answerTree(nested(200_000, "x")), { status: "invalid" });
      }),
    ),
  );
});

describe("r2 attack", () => {
  it.effect(
    "N1 after the 120-column viewer hides the tab, renders use the remaining 60-column view",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake, client } = yield* shown;
          yield* view(hub, client.snapshot.viewerId, 60, 30);
          yield* hub.renderSettled(THREAD, FLOW);
          const desktop = yield* subscribe(hub);
          yield* view(hub, desktop.snapshot.viewerId, 120, 40);
          yield* hub.renderSettled(THREAD, FLOW);
          yield* hub.paneView({
            threadId: THREAD,
            viewerId: desktop.snapshot.viewerId,
            paneKey: FLOW,
            hidden: true,
          });
          yield* hub.push(THREAD, fake.query, invalidatePush());
          yield* hub.renderSettled(THREAD, FLOW);
          assert.deepInclude(renders(fake).at(-1)?.props, { bodyColumns: 60 });
        }),
      ),
  );

  it.effect(
    "N2 after the 120-column viewer leaves, the 60-column viewer gets a tree at its size without an invalidate",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake, client } = yield* shown;
          yield* view(hub, client.snapshot.viewerId, 60, 30);
          yield* hub.renderSettled(THREAD, FLOW);
          yield* Effect.scoped(
            Effect.gen(function* () {
              const desktop = yield* subscribe(hub);
              yield* view(hub, desktop.snapshot.viewerId, 120, 40);
              yield* hub.renderSettled(THREAD, FLOW);
            }),
          );
          yield* hub.renderSettled(THREAD, FLOW);
          assert.deepInclude(renders(fake).at(-1)?.props, { bodyColumns: 60 });
        }),
      ),
  );

  it.effect(
    "N3 an attach error while paused leaves the old panes unpaused but every press dropped",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake, client } = yield* shown;
          yield* view(hub, client.snapshot.viewerId, 60, 30);
          yield* hub.renderSettled(THREAD, FLOW);
          yield* hub.endQuery(THREAD, fake.query);
          const next = makeFakeQuery();
          next.answerWith((request) =>
            request.subtype === "ui_attach"
              ? Effect.fail(new FakeCliError({ message: "attach refused" }))
              : defaultAnswer(request),
          );
          yield* hub.startQuery(THREAD, next.query, { replacing: false });
          yield* hub.attach(THREAD, next.query);
          yield* hub.attachSettled(THREAD);
          const after = (yield* subscribe(hub)).snapshot;
          yield* pressH1(hub);
          yield* hub.pressSettled(THREAD);
          // Expected by Design 3 / 5: either still paused (buttons disabled) or the press is sent.
          assert.isTrue(
            after.paused || next.of("ui_press").length === 1,
            `paused=${after.paused} tree=${after.trees[FLOW]?.status} presses=${next.of("ui_press").length}`,
          );
        }),
      ),
  );

  it.effect("N4 a clear during the paused attach's roster read is not undone by that read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { hub, fake } = yield* shown;
        yield* hub.push(THREAD, fake.query, statusPush("p", "a"));
        yield* hub.endQuery(THREAD, fake.query);
        const next = makeFakeQuery();
        const gate = yield* Deferred.make<unknown, FakeCliError>();
        next.answerWith((request) =>
          request.subtype === "ui_panes" ? Deferred.await(gate) : defaultAnswer(request),
        );
        yield* hub.startQuery(THREAD, next.query, { replacing: false });
        yield* hub.attach(THREAD, next.query);
        yield* hub.clear(THREAD, { endsQuery: true });
        yield* Deferred.succeed(gate, panesPush([FLOW_PANE]));
        yield* hub.attachSettled(THREAD);
        assert.deepStrictEqual((yield* subscribe(hub)).snapshot.panes, []);
      }),
    ),
  );
});

// Reproductions from ready-check round 3 (c6bcb36b4).

describe("r3 attack", () => {
  it.effect(
    "N5 a status pushed by the old CLI between clear and its close does not survive as paused state",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake } = yield* shown;
          yield* hub.push(THREAD, fake.query, statusPush("p", "a"));
          yield* hub.clear(THREAD, { endsQuery: true });
          yield* hub.push(THREAD, fake.query, statusPush("p", "b"));
          yield* hub.push(THREAD, fake.query, panesPush([FLOW_PANE]));
          yield* hub.endQuery(THREAD, fake.query);
          const after = (yield* subscribe(hub)).snapshot;
          assert.deepStrictEqual(
            { statuses: after.statuses, panes: after.panes.length },
            { statuses: {}, panes: 0 },
            `paused=${after.paused}`,
          );
        }),
      ),
  );

  it.effect(
    "N8 a clear after a failed paused attach leaves no enabled buttons that drop presses",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { hub, fake } = yield* shown;
          yield* hub.endQuery(THREAD, fake.query);
          const next = makeFakeQuery();
          next.answerWith((request) =>
            request.subtype === "ui_attach"
              ? Effect.fail(new FakeCliError({ message: "attach refused" }))
              : defaultAnswer(request),
          );
          yield* hub.startQuery(THREAD, next.query, { replacing: false });
          yield* hub.attach(THREAD, next.query);
          yield* hub.attachSettled(THREAD);
          yield* hub.clear(THREAD, { endsQuery: true });
          yield* hub.push(THREAD, next.query, panesPush([FLOW_PANE]));
          const after = (yield* subscribe(hub)).snapshot;
          assert.isTrue(
            after.panes.length === 0 || after.paused,
            `paused=${after.paused} panes=${after.panes.length}`,
          );
        }),
      ),
  );
});
