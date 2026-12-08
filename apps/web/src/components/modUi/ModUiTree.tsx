import type { ModUiNode, ModUiPaneTree, ModUiPressStamp } from "@t3tools/contracts";
import DOMPurify from "dompurify";
import { useGT } from "gt-react";
import type { CSSProperties, ReactNode } from "react";

import { cn } from "../../lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";

/**
 * Draws a Claude Code mod's element tree. Only the node types below draw; strings reach the
 * DOM as text, never as HTML. Ink lays these out in character cells, so sizes and spacing are
 * `ch` across and line heights (`lh`) down.
 */

type Props = { readonly [key: string]: unknown };

const NAMED_COLORS: Readonly<Record<string, string>> = {
  red: "--color-error-foreground",
  redBright: "--color-error-foreground",
  error: "--color-error-foreground",
  green: "--color-success-foreground",
  greenBright: "--color-success-foreground",
  success: "--color-success-foreground",
  yellow: "--color-warning-foreground",
  yellowBright: "--color-warning-foreground",
  warning: "--color-warning-foreground",
  blue: "--color-info-foreground",
  blueBright: "--color-info-foreground",
  cyan: "--color-info-foreground",
  cyanBright: "--color-info-foreground",
  info: "--color-info-foreground",
  suggestion: "--color-info-foreground",
  magenta: "--color-primary",
  magentaBright: "--color-primary",
  claude: "--color-primary",
  permission: "--color-primary",
  gray: "--color-muted-foreground",
  grey: "--color-muted-foreground",
  blackBright: "--color-muted-foreground",
  subtle: "--color-muted-foreground",
  inactive: "--color-muted-foreground",
  secondaryText: "--color-muted-foreground",
  white: "--color-foreground",
  whiteBright: "--color-foreground",
  black: "--color-foreground",
  text: "--color-foreground",
};
const RAW_COLOR = /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla)\([\d\s.,%/]+\))$/i;

function color(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const token = NAMED_COLORS[value];
  if (token !== undefined) return `var(${token})`;
  return RAW_COLOR.test(value) ? value : undefined;
}

const across = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value)
    ? `${value}ch`
    : typeof value === "string" && /^\d+(\.\d+)?%$/.test(value)
      ? value
      : undefined;
const down = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value)
    ? `${value}lh`
    : typeof value === "string" && /^\d+(\.\d+)?%$/.test(value)
      ? value
      : undefined;

/** Ink's `padding`, `paddingX`, `paddingTop`... (or margin) as cell-sized sides. */
function sides(props: Props, prefix: "padding" | "margin"): CSSProperties {
  const all = props[prefix];
  const x = props[`${prefix}X`] ?? all;
  const y = props[`${prefix}Y`] ?? all;
  const style: Record<string, string | undefined> = {
    [`${prefix}Top`]: down(props[`${prefix}Top`] ?? y),
    [`${prefix}Bottom`]: down(props[`${prefix}Bottom`] ?? y),
    [`${prefix}Left`]: across(props[`${prefix}Left`] ?? x),
    [`${prefix}Right`]: across(props[`${prefix}Right`] ?? x),
  };
  return Object.fromEntries(Object.entries(style).filter(([, value]) => value !== undefined));
}

const pick = <T extends string>(value: unknown, allowed: ReadonlyArray<T>): T | undefined =>
  allowed.includes(value as T) ? (value as T) : undefined;

const FLEX_ALIGN = ["flex-start", "center", "flex-end", "stretch", "baseline"] as const;
const FLEX_JUSTIFY = [
  "flex-start",
  "center",
  "flex-end",
  "space-between",
  "space-around",
  "space-evenly",
] as const;

function boxStyle(props: Props): CSSProperties {
  const gap = props.gap;
  return {
    display: props.display === "none" ? "none" : "flex",
    flexDirection:
      pick(props.flexDirection, ["row", "column", "row-reverse", "column-reverse"]) ?? "row",
    flexWrap: pick(props.flexWrap, ["wrap", "nowrap", "wrap-reverse"]),
    flexGrow: typeof props.flexGrow === "number" ? props.flexGrow : undefined,
    flexShrink: typeof props.flexShrink === "number" ? props.flexShrink : undefined,
    alignItems: pick(props.alignItems, FLEX_ALIGN),
    alignSelf: pick(props.alignSelf, ["auto", ...FLEX_ALIGN]),
    justifyContent: pick(props.justifyContent, FLEX_JUSTIFY),
    columnGap: across(props.columnGap ?? gap),
    rowGap: down(props.rowGap ?? gap),
    width: across(props.width),
    height: down(props.height),
    minWidth: across(props.minWidth),
    minHeight: down(props.minHeight),
    ...sides(props, "padding"),
    ...sides(props, "margin"),
    ...(typeof props.borderStyle === "string"
      ? {
          border: `1px solid ${color(props.borderColor) ?? "var(--color-border)"}`,
          borderRadius: props.borderStyle === "round" ? "0.5ch" : undefined,
          opacity: props.borderDimColor === true ? 0.8 : undefined,
        }
      : {}),
    backgroundColor: color(props.backgroundColor),
    overflow:
      props.overflow === "hidden" || props.overflowX === "hidden" || props.overflowY === "hidden"
        ? "hidden"
        : undefined,
    minInlineSize: 0,
  };
}

const WEIGHTS: Readonly<Record<string, number>> = {
  regular: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
};

function textStyle(props: Props): CSSProperties {
  const truncates = typeof props.wrap === "string" && props.wrap.startsWith("truncate");
  const decorations = [
    props.underline === true ? "underline" : null,
    props.strikethrough === true ? "line-through" : null,
  ].filter((value) => value !== null);
  const foreground = color(props.color);
  const background = color(props.backgroundColor);
  return {
    color: props.inverse === true ? background : foreground,
    backgroundColor:
      props.inverse === true ? (foreground ?? "var(--color-foreground)") : background,
    fontWeight:
      typeof props.weight === "string"
        ? WEIGHTS[props.weight]
        : props.bold === true
          ? 700
          : undefined,
    fontStyle: props.italic === true ? "italic" : undefined,
    textDecorationLine: decorations.length > 0 ? decorations.join(" ") : undefined,
    opacity: props.dimColor === true ? 0.6 : undefined,
    whiteSpace: truncates || props.wrap === "clip" ? "pre" : "pre-wrap",
    overflowWrap: "anywhere",
    overflow: truncates || props.wrap === "clip" ? "hidden" : undefined,
    textOverflow: truncates ? "ellipsis" : undefined,
    minWidth: 0,
  };
}

function safeHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}

let purifier: ReturnType<typeof DOMPurify> | null = null;

/** Shown as an image, so nothing in it runs or loads; sanitized as T3 does for diagrams. */
function svgImageSource(source: string): string {
  purifier ??= DOMPurify(window);
  const clean = purifier.sanitize(source, {
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "image", "foreignObject", "style", "script"],
    USE_PROFILES: { svg: true, svgFilters: true },
  });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(clean)}`;
}

const MAX_SVG_CHARS = 128 * 1024;

interface DrawContext {
  readonly paused: boolean;
  readonly onPress: (stamp: ModUiPressStamp, key: string | undefined) => void;
}

function drawChildren(node: ModUiNode, context: DrawContext): ReactNode {
  return node.children?.map((child, position) =>
    typeof child === "string" ? (
      child
    ) : (
      // oxlint-disable-next-line react/no-array-index-key -- A mod's tree has no ids; Ink keys siblings by position too.
      <ModUiElement key={position} node={child} context={context} />
    ),
  );
}

function textOf(node: ModUiNode): string {
  return (node.children ?? [])
    .map((child) => (typeof child === "string" ? child : textOf(child)))
    .join("");
}

function ModUiElement({ node, context }: { node: ModUiNode; context: DrawContext }): ReactNode {
  const props: Props = node.props ?? {};
  switch (node.type) {
    case "Box":
      return (
        <div data-mod-ui-box="" style={boxStyle(props)}>
          {drawChildren(node, context)}
        </div>
      );
    case "Text":
      return <span style={textStyle(props)}>{drawChildren(node, context)}</span>;
    case "Button": {
      const press = node.press;
      const key = typeof props.key === "string" ? props.key : undefined;
      const label = node.children?.length
        ? drawChildren(node, context)
        : typeof props.label === "string"
          ? props.label
          : key;
      return (
        <Button
          type="button"
          size="cell"
          variant={props.variant === "primary" ? "default" : "outline"}
          disabled={context.paused || press === undefined}
          onClick={press === undefined ? undefined : () => context.onPress(press, key)}
          className="self-start"
        >
          {label}
        </Button>
      );
    }
    case "Link": {
      const href = safeHref(props.href);
      const label = node.children?.length
        ? drawChildren(node, context)
        : typeof props.label === "string"
          ? props.label
          : typeof props.href === "string"
            ? props.href
            : null;
      return href === null ? (
        <span>{label}</span>
      ) : (
        <a href={href} target="_blank" rel="noopener noreferrer" className="underline">
          {label}
        </a>
      );
    }
    case "Code":
      return (
        <pre className="m-0 overflow-x-auto whitespace-pre">
          <code>{typeof props.source === "string" ? props.source : textOf(node)}</code>
        </pre>
      );
    case "Markdown":
      return (
        <div className={cn("min-w-0", props.dimColor === true && "opacity-60")}>
          <ChatMarkdown
            text={typeof props.text === "string" ? props.text : textOf(node)}
            cwd={undefined}
            parseRawHtml={false}
          />
        </div>
      );
    case "Svg":
      return typeof props.source === "string" && props.source.length <= MAX_SVG_CHARS ? (
        <img
          alt={typeof props.alt === "string" ? props.alt : ""}
          src={svgImageSource(props.source)}
          className="max-w-full self-start"
        />
      ) : null;
    case "Progress": {
      const max = typeof props.max === "number" && props.max > 0 ? props.max : 1;
      const value = typeof props.value === "number" ? Math.min(Math.max(props.value, 0), max) : 0;
      const label = typeof props.label === "string" ? props.label : "";
      return (
        <div className="flex items-center gap-2">
          <span>{label}</span>
          <progress aria-label={label} value={value} max={max} className="h-[0.5lh] flex-1" />
          {typeof props.valueText === "string" ? <span>{props.valueText}</span> : null}
        </div>
      );
    }
    case "Unknown":
      return <div data-mod-ui-unknown="" className="flex" />;
  }
}

export function ModUiTree(props: {
  readonly tree: ModUiPaneTree | undefined;
  readonly paused: boolean;
  readonly onPress: DrawContext["onPress"];
}) {
  const gt = useGT();
  return (
    <div className="flex min-h-0 flex-col gap-2 font-mono text-xs leading-5">
      {props.paused ? (
        <p className="text-muted-foreground">{gt`Paused until the next turn`}</p>
      ) : null}
      {props.tree === undefined ? null : props.tree.status === "invalid" ? (
        <p className="text-muted-foreground">{gt`This pane is too large or invalid to draw`}</p>
      ) : (
        <div className={cn("min-w-0", props.paused && "opacity-70")}>
          <ModUiElement
            node={props.tree.tree}
            context={{ paused: props.paused, onPress: props.onPress }}
          />
        </div>
      )}
    </div>
  );
}
