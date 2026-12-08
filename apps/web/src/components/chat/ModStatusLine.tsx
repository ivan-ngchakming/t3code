import type { ModUiStatuses } from "@t3tools/contracts";

import { cn } from "../../lib/utils";
import { modStatusText } from "../modUi/modUi.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Claude Code mods' `$.ui.status` lines, under the composer; dimmer while the CLI is paused. */
export function ModStatusLine(props: {
  readonly statuses: ModUiStatuses;
  readonly paused: boolean;
}) {
  const text = modStatusText(props.statuses);
  if (text === null) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            data-mod-status-line=""
            data-paused={props.paused ? "true" : undefined}
            className={cn(
              "mx-auto w-full min-w-0 max-w-(--chat-content-max-width) truncate px-1 pt-1 text-muted-foreground text-xs",
              props.paused && "opacity-60",
            )}
          />
        }
      >
        {text}
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-md whitespace-pre-wrap">
        {text}
      </TooltipPopup>
    </Tooltip>
  );
}
