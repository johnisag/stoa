"use client";

import { Fragment } from "react";
import {
  Panel,
  Group,
  Separator,
  type Layout as GroupSizes,
} from "react-resizable-panels";
import type { PaneLayout as PaneLayoutType } from "@/lib/panes";
import { usePanes } from "@/contexts/PaneContext";

function firstLeafPaneId(layout: PaneLayoutType): string {
  if (layout.type === "leaf") return layout.paneId;
  return firstLeafPaneId(layout.children[0]);
}

function subtreeContainsPane(layout: PaneLayoutType, paneId: string): boolean {
  if (layout.type === "leaf") return layout.paneId === paneId;
  return layout.children.some((child) => subtreeContainsPane(child, paneId));
}

/** Stable panel id within its Group, surviving sibling reorders/closes. */
function childPanelId(child: PaneLayoutType): string {
  const kind = child.type === "leaf" ? "leaf" : "branch";
  return `${kind}-${firstLeafPaneId(child)}`;
}

function LayoutRenderer({
  layout,
  path,
  renderPane,
  onResizeSplit,
  isMobile,
  focusedPaneId,
}: {
  layout: PaneLayoutType;
  path: number[];
  renderPane: (paneId: string) => React.ReactNode;
  onResizeSplit: (path: number[], sizes: number[]) => void;
  isMobile: boolean;
  focusedPaneId: string;
}) {
  if (layout.type === "leaf") {
    return <>{renderPane(layout.paneId)}</>;
  }

  const orientation = layout.direction;
  const fallbackSize = 100 / layout.children.length;
  const defaultLayout: GroupSizes = {};
  for (let index = 0; index < layout.children.length; index++) {
    defaultLayout[childPanelId(layout.children[index])] =
      layout.sizes[index] ?? fallbackSize;
  }

  const handleLayoutChange = (next: GroupSizes) => {
    const sizes = layout.children.map((child) => next[childPanelId(child)]);
    onResizeSplit(path, sizes);
  };

  return (
    <Group
      orientation={orientation}
      className="h-full"
      defaultLayout={defaultLayout}
      onLayoutChange={handleLayoutChange}
    >
      {layout.children.map((child, index) => {
        // On phone, keep every leaf's Pane mounted (same React + DOM ancestors)
        // while showing only the focused pane at full width. `hidden` is applied
        // to the outer Panel track (Panel `className` only reaches inner div), and
        // flex-grow sizing then gives the single visible Panel 100% of the group.
        const hiddenOnMobile =
          isMobile && !subtreeContainsPane(child, focusedPaneId);
        return (
          <Fragment key={childPanelId(child)}>
            <Panel
              id={childPanelId(child)}
              minSize="15%"
              className="h-full"
              hidden={hiddenOnMobile}
            >
              <LayoutRenderer
                layout={child}
                path={[...path, index]}
                renderPane={renderPane}
                onResizeSplit={onResizeSplit}
                isMobile={isMobile}
                focusedPaneId={focusedPaneId}
              />
            </Panel>
            {index < layout.children.length - 1 && (
              <Separator
                hidden={isMobile}
                className={`${isMobile ? "hidden" : ""}${
                  orientation === "horizontal"
                    ? "w-0.5 cursor-col-resize"
                    : "h-0.5 cursor-row-resize"
                } bg-border hover:bg-primary/40 active:bg-primary/60 rounded-full transition-colors`}
              />
            )}
          </Fragment>
        );
      })}
    </Group>
  );
}

export function PaneLayout({
  renderPane,
}: {
  renderPane: (paneId: string) => React.ReactNode;
}) {
  const { state, isMobile, focusedPaneId, resizeSplit } = usePanes();

  // Logical PaneState (all panes, tabs, session identities, divider sizes) is
  // left untouched by viewport crossings. On phone only focusedPaneId is visible
  // (non-focused panels carry `hidden`), never an unmounted or duplicated tree.
  return (
    <div className="h-full w-full">
      <LayoutRenderer
        layout={state.layout}
        path={[]}
        renderPane={renderPane}
        onResizeSplit={resizeSplit}
        isMobile={isMobile}
        focusedPaneId={focusedPaneId}
      />
    </div>
  );
}
