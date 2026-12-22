import { describe, expect, it } from "vitest";
import {
  setPendingMyStoaConversation,
  subscribePendingMyStoaConversation,
  takePendingMyStoaConversation,
} from "@/lib/my-stoa-intake";

describe("my-stoa-intake", () => {
  it("hands a conversation over once", () => {
    expect(takePendingMyStoaConversation()).toBeNull();
    setPendingMyStoaConversation("c1");
    expect(takePendingMyStoaConversation()).toBe("c1");
    expect(takePendingMyStoaConversation()).toBeNull();
  });

  it("notifies a mounted consumer and stops after unsubscribe", () => {
    const arrivals: string[] = [];
    const unsubscribe = subscribePendingMyStoaConversation(() => {
      const id = takePendingMyStoaConversation();
      if (id) arrivals.push(id);
    });
    setPendingMyStoaConversation("live");
    unsubscribe();
    setPendingMyStoaConversation("later");
    expect(arrivals).toEqual(["live"]);
    expect(takePendingMyStoaConversation()).toBe("later");
  });
});
