// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MessageList } from "@/components/views/MyStoaView/MessageList";
import { msg } from "./my-stoa-fixtures";

afterEach(cleanup);

function renderList(messages: ReturnType<typeof msg>[]) {
  return render(
    <MessageList
      conversationId="c1"
      messages={messages}
      resultsByActionId={new Map()}
      generating={false}
      canceling={false}
      onCancel={vi.fn()}
      onRetry={vi.fn()}
      onSelectTurnContext={vi.fn()}
      hasMore={true}
      loadingEarlier={false}
      onLoadEarlier={vi.fn()}
    />
  );
}

describe("MessageList scroll ownership", () => {
  it("preserves position on prepend and scrolls only for a new latest message", () => {
    const newest = msg({ id: "newest", sequence: 2, body: { text: "new" } });
    const view = renderList([newest]);
    const log = screenLog(view.container);
    let height = 500;
    Object.defineProperty(log, "scrollHeight", {
      configurable: true,
      get: () => height,
    });

    // A referentially different poll with the same ids records the current
    // height without moving the reader.
    view.rerender(listElement([newest]));
    log.scrollTop = 120;
    height = 900;
    const older = msg({ id: "older", sequence: 1, body: { text: "old" } });
    view.rerender(listElement([older, newest]));
    expect(log.scrollTop).toBe(520); // 120 + (900 - 500)

    const latest = msg({ id: "latest", sequence: 3, body: { text: "latest" } });
    height = 1000;
    view.rerender(listElement([older, newest, latest]));
    expect(log.scrollTop).toBe(1000);
  });
});

function screenLog(container: HTMLElement): HTMLDivElement {
  const log = container.querySelector('[role="log"]');
  if (!(log instanceof HTMLDivElement)) throw new Error("message log missing");
  return log;
}

function listElement(messages: ReturnType<typeof msg>[]) {
  return (
    <MessageList
      conversationId="c1"
      messages={messages}
      resultsByActionId={new Map()}
      generating={false}
      canceling={false}
      onCancel={vi.fn()}
      onRetry={vi.fn()}
      onSelectTurnContext={vi.fn()}
      hasMore={true}
      loadingEarlier={false}
      onLoadEarlier={vi.fn()}
    />
  );
}
