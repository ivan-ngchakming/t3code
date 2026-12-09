import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";
import { ServerProviderSlashCommand } from "./server.ts";

/**
 * Claude Code mod UI (panes and status lines) drawn by T3. The CLI side of this is
 * `@internal` in Claude Code, so the server keeps these shapes stable for clients.
 */

/** `<plugin>:<paneId>`; a pane is identified by both. */
export const ModUiPaneKey = Schema.String;
export type ModUiPaneKey = typeof ModUiPaneKey.Type;

export const modUiPaneKey = (plugin: string, paneId: string): ModUiPaneKey => `${plugin}:${paneId}`;

export const MOD_UI_NODE_TYPES = [
  "Box",
  "Text",
  "Button",
  "Link",
  "Code",
  "Markdown",
  "Svg",
  "Progress",
] as const;
/** Every other node type the CLI sends arrives as `Unknown` and draws as an empty box. */
export const ModUiNodeType = Schema.Literals([...MOD_UI_NODE_TYPES, "Unknown"]);
export type ModUiNodeType = typeof ModUiNodeType.Type;

export const ModUiPressStamp = Schema.Struct({ plugin: Schema.String, handle: Schema.Number });
export type ModUiPressStamp = typeof ModUiPressStamp.Type;

export interface ModUiNode {
  readonly type: ModUiNodeType;
  readonly props?: { readonly [key: string]: unknown };
  readonly press?: ModUiPressStamp;
  readonly children?: ReadonlyArray<ModUiNode | string>;
}
export const ModUiNode = Schema.Struct({
  type: ModUiNodeType,
  props: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  press: Schema.optionalKey(ModUiPressStamp),
  children: Schema.optionalKey(
    Schema.Array(
      Schema.Union([Schema.String, Schema.suspend((): Schema.Codec<ModUiNode> => ModUiNode)]),
    ),
  ),
});

/** `invalid`: the tree was too large, too deep or not a tree; the pane shows a notice. */
export const ModUiPaneTree = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ok"), tree: ModUiNode }),
  Schema.Struct({ status: Schema.Literal("invalid") }),
]);
export type ModUiPaneTree = typeof ModUiPaneTree.Type;

export const ModUiPane = Schema.Struct({
  key: ModUiPaneKey,
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
});
export type ModUiPane = typeof ModUiPane.Type;

/** Non-empty status text per plugin. */
export const ModUiStatuses = Schema.Record(Schema.String, Schema.String);
export type ModUiStatuses = typeof ModUiStatuses.Type;

/**
 * Slash commands mods register in a session; the machine's command probe runs without hooks,
 * so it never lists them.
 */
export const ModUiCommands = Schema.Array(ServerProviderSlashCommand);
export type ModUiCommands = typeof ModUiCommands.Type;

/**
 * The pane a mod last opened, or showed within one process; clients select its tab when `seq`
 * changes. A new process's roster after a pause reveals only panes it adds.
 */
export const ModUiReveal = Schema.Struct({ key: ModUiPaneKey, seq: Schema.Number });
export type ModUiReveal = typeof ModUiReveal.Type;

// `reveal` and `commands` are optional so a client and server one fork build apart still decode.
const RosterFields = {
  panes: Schema.Array(ModUiPane),
  reveal: Schema.optionalKey(Schema.NullOr(ModUiReveal)),
  commands: Schema.optionalKey(ModUiCommands),
  /** A pane the mod asked to focus; clients select its tab. */
  focusRequested: Schema.NullOr(ModUiPaneKey),
  /** The CLI ended: the last view is kept read-only until the next turn. */
  paused: Schema.Boolean,
};

/** The first message is a snapshot; later ones each carry one changed part. */
export const ModUiUpdate = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    /** Names this subscription in `paneView`; its views end with it. */
    viewerId: Schema.String,
    statuses: ModUiStatuses,
    ...RosterFields,
    trees: Schema.Record(ModUiPaneKey, ModUiPaneTree),
  }),
  Schema.Struct({ type: Schema.Literal("statuses"), statuses: ModUiStatuses }),
  Schema.Struct({ type: Schema.Literal("roster"), ...RosterFields }),
  Schema.Struct({ type: Schema.Literal("pane"), pane: ModUiPaneKey, tree: ModUiPaneTree }),
]);
export type ModUiUpdate = typeof ModUiUpdate.Type;

export const ModUiSubscribeInput = Schema.Struct({ threadId: ThreadId });
export type ModUiSubscribeInput = typeof ModUiSubscribeInput.Type;

export const ModUiPaneViewInput = Schema.Union([
  Schema.Struct({
    threadId: ThreadId,
    viewerId: Schema.String,
    paneKey: ModUiPaneKey,
    bodyColumns: Schema.Int,
    bodyRows: Schema.Int,
  }),
  Schema.Struct({
    threadId: ThreadId,
    viewerId: Schema.String,
    paneKey: ModUiPaneKey,
    hidden: Schema.Literal(true),
  }),
]);
export type ModUiPaneViewInput = typeof ModUiPaneViewInput.Type;

export const ModUiPressInput = Schema.Struct({
  threadId: ThreadId,
  paneKey: ModUiPaneKey,
  plugin: Schema.String,
  handle: Schema.Number,
  key: Schema.optionalKey(Schema.String),
});
export type ModUiPressInput = typeof ModUiPressInput.Type;

export const ModUiCloseInput = Schema.Struct({ threadId: ThreadId, paneKey: ModUiPaneKey });
export type ModUiCloseInput = typeof ModUiCloseInput.Type;

export const MOD_UI_WS_METHODS = {
  subscribe: "modUi.subscribe",
  paneView: "modUi.paneView",
  press: "modUi.press",
  close: "modUi.close",
} as const;
