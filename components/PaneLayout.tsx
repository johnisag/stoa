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
}: {
  layout: PaneLayoutType;
  path: number[];
  renderPane: (paneId: string) => React.ReactNode;
  onResizeSplit: (path: number[], sizes: number[]) => void;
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
      {layout.children.map((child, index) => (
        <Fragment key={childPanelId(child)}>
          <Panel id={childPanelId(child)} minSize="15%" className="h-full">
            <LayoutRenderer
              layout={child}
              path={[...path, index]}
              renderPane={renderPane}
              onResizeSplit={onResizeSplit}
            />
          </Panel>
          {index < layout.children.length - 1 && (
            <Separator
              className={` ${orientation === "horizontal" ? "w-0.5 cursor-col-resize" : "h-0.5 cursor-row-resize"} bg-border hover:bg-primary/40 active:bg-primary/60 rounded-full transition-colors`}
            />
          )}
        </Fragment>
      ))}
    </Group>
  );
}

export function PaneLayout({
  renderPane,
}: {
  renderPane: (paneId: string) => React.ReactNode;
}) {
  const { state, isMobile, focusedPaneId, resizeSplit } = usePanes();

  // On mobile: only render the focused pane (single pane mode). The logical
  // PaneState (all panes, tabs, and session identities) is left untouched.
  if (isMobile) {
    return <div className="h-full w-full">{renderPane(focusedPaneId)}</div>;
  }

  // On desktop: render full layout tree with splits. Divider sizes are stored
  // on state.layout.sizes and persisted to localStorage by PaneProvider.
  return (
    <div className="h-full w-full">
      <LayoutRenderer
        layout={state.layout}
        path={[]}
        renderPane={renderPane}
        onResizeSplit={resizeSplit}
      />
    </div>
  );
}
