import { modUiPaneKey, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";

import { observeResize } from "../../lib/observeResize";
import type { ModPaneSurface } from "../../rightPanelStore";
import { modUiEnvironment } from "../../state/modUi";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { ModUiTree } from "./ModUiTree";

const RESIZE_DEBOUNCE_MS = 150;

interface Cells {
  readonly bodyColumns: number;
  readonly bodyRows: number;
}

/** Whole character cells in `element`'s content box, measured with `probe` (one `0` in the tree's font). */
function measureCells(element: HTMLElement, probe: HTMLElement): Cells {
  const cell = probe.getBoundingClientRect();
  const style = getComputedStyle(element);
  // clientWidth leaves out the scrollbar; the padding is not drawable either.
  const width =
    element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height =
    element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  return {
    bodyColumns: cell.width > 0 ? Math.floor(width / cell.width) : 0,
    bodyRows: cell.height > 0 ? Math.floor(height / cell.height) : 0,
  };
}

const sameCells = (left: Cells | null, right: Cells) =>
  left?.bodyColumns === right.bodyColumns && left.bodyRows === right.bodyRows;

/** A Claude Code mod's pane as a right-panel tab. The server renders it only while shown. */
export function ModPane(props: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly surface: ModPaneSurface;
  readonly shown: boolean;
}) {
  const { environmentId, surface, shown } = props;
  const threadId = props.threadRef.threadId;
  const paneKey = modUiPaneKey(surface.plugin, surface.paneId);
  const view = useEnvironmentQuery(
    modUiEnvironment.view({ environmentId, input: { threadId } }),
  ).data;
  const sendPaneView = useAtomCommand(modUiEnvironment.paneView, { reportFailure: false });
  const press = useAtomCommand(modUiEnvironment.press, { reportFailure: false });
  const bodyRef = useRef<HTMLDivElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const [cells, setCells] = useState<Cells | null>(null);
  const viewerId = view?.viewerId ?? null;
  const paused = view?.paused ?? false;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measures the panel with a ResizeObserver, an external system.
  useEffect(() => {
    const body = bodyRef.current;
    const probe = probeRef.current;
    if (!shown || body === null || probe === null) return;
    // A resize within the same cell count keeps the object, so the view is not sent again.
    const measure = () => {
      const next = measureCells(body, probe);
      setCells((current) => (sameCells(current, next) ? current : next));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = observeResize(body, () => {
      clearTimeout(timer);
      timer = setTimeout(measure, RESIZE_DEBOUNCE_MS);
    });
    measure();
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [shown]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tells the server this subscription shows the pane at this size, and that it stopped.
  useEffect(() => {
    if (viewerId === null || paused) return;
    const target = { threadId, viewerId, paneKey };
    if (!shown || cells === null) {
      void sendPaneView({ environmentId, input: { ...target, hidden: true } });
      return;
    }
    void sendPaneView({ environmentId, input: { ...target, ...cells } });
    return () => {
      void sendPaneView({ environmentId, input: { ...target, hidden: true } });
    };
  }, [environmentId, threadId, viewerId, paneKey, shown, cells, paused, sendPaneView]);

  return (
    <div ref={bodyRef} className="relative h-full min-h-0 overflow-auto p-2">
      <span
        ref={probeRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute font-mono text-xs leading-5"
      >
        0
      </span>
      <ModUiTree
        tree={view?.trees[paneKey]}
        paused={paused}
        onPress={(stamp, key) => {
          void press({
            environmentId,
            input: {
              threadId,
              paneKey,
              plugin: stamp.plugin,
              handle: stamp.handle,
              ...(key === undefined ? {} : { key }),
            },
          });
        }}
      />
    </div>
  );
}
