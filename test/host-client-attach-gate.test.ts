/**
 * Regression for HostClient.attach pre-response output duplication (Tier 2).
 *
 * All browser sockets share ONE HostClient / ONE daemon connection per key. On
 * re-attach when a daemon subscription already exists, `host.ts` serializes the
 * snapshot and replies with `res` synchronously — while `output` frames emitted
 * BEFORE `serialize()` are already queued ahead of `res` on the daemon socket.
 * Previously HostClient added the new listener to `outputListeners` immediately,
 * so those pre-snapshot bytes were delivered to the new listener even though
 * they were ALREADY represented in the snapshot. Once `AttachSession` replays
 * buffered post-response chunks after `reset` + `snapshot`, pre-response bytes
 * duplicated content (`AAA` in snapshot + `AAA` replayed). Conversely,
 * `output("BBB")` arriving in the SAME socket chunk AFTER `res` is post-snapshot
 * live output and must NOT be dropped either.
 *
 * Boundary contract: gate HostClient's per-attach listener on whether that
 * attach's `res` frame has been received (`res` and post-res `output` frames
 * are delivered synchronously in order by the decoder).
 */
import { describe, it, expect } from "vitest";
import { HostClient } from "@/lib/session-backend/pty/host-client";
import { HostTransport } from "@/lib/session-backend/pty/transport";
import { AttachSession } from "@/lib/session-backend/pty/attach-session";
import {
  createDecoder,
  type ClientMessage,
  type HostMessage,
} from "@/lib/session-backend/pty/protocol";

function fakeHostClient() {
  const client = new HostClient();
  const sent: ClientMessage[] = [];
  let onSend: ((msg: ClientMessage) => void) | null = null;
  const decode = createDecoder<ClientMessage>((m) => {
    sent.push(m);
    onSend?.(m);
  });
  const socket = {
    destroyed: false,
    write: (buf: Buffer) => {
      decode(buf);
      return true;
    },
  };
  const access = client as unknown as {
    socket: unknown;
    negotiatedSocket: unknown;
    route: (msg: HostMessage) => void;
  };
  access.socket = socket;
  access.negotiatedSocket = socket;
  return {
    client,
    sent,
    route: (msg: HostMessage) => access.route(msg),
    setOnSend: (fn: ((m: ClientMessage) => void) | null) => {
      onSend = fn;
    },
  };
}

describe("HostClient.attach — pre-response output boundary", () => {
  it("drops pre-response output (already in snapshot) and delivers post-response same-chunk output once", async () => {
    const h = fakeHostClient();
    const out1: string[] = [];
    const out2: string[] = [];

    // Viewer 1 establishes an existing shared daemon subscription.
    h.setOnSend((m) => {
      if (m.t === "attach") {
        h.route({
          t: "res",
          id: m.id,
          ok: true,
          value: { snapshot: "SNAP1" },
        });
      }
    });
    const r1 = await h.client.attach(
      "claude-1",
      (d) => out1.push(d),
      () => {}
    );
    expect(r1.snapshot).toBe("SNAP1");
    h.setOnSend(null);

    // Viewer 2 attaches while the shared daemon subscription already exists.
    // Capture its attach request id without auto-replying.
    let attachReqId = -1;
    h.setOnSend((m) => {
      if (m.t === "attach") attachReqId = m.id;
    });
    const p2 = h.client.attach(
      "claude-1",
      (d) => out2.push(d),
      () => {}
    );
    await new Promise((r) => setTimeout(r, 0)); // flush ensureConnected microtasks
    expect(attachReqId).toBeGreaterThan(0);

    // Frames emitted BEFORE daemon serialize() reach the socket ahead of `res`.
    h.route({ t: "output", key: "claude-1", data: "AAA" });
    expect(out2).toEqual([]); // must NOT be delivered before snapshot

    // Single TCP chunk: [res(snapshot containing AAA), output(BBB)] — decoder
    // routes `res` (resolving promise) and `output(BBB)` synchronously in order.
    h.route({
      t: "res",
      id: attachReqId,
      ok: true,
      value: { snapshot: "AAA" },
    });
    h.route({ t: "output", key: "claude-1", data: "BBB" });

    const r2 = await p2;
    expect(r2.snapshot).toBe("AAA");
    // `AAA` is already in snapshot; `BBB` arrived post-response and must survive.
    expect(out2).toEqual(["BBB"]);

    // Viewer 1's stream is unaffected (saw both live outputs, still subscribed).
    expect(out1).toEqual(["AAA", "BBB"]);

    r1.detach();
    r2.detach();
  });

  it("through HostTransport + AttachSession: snapshot renders once, BBB exactly once, in reset→snapshot→BBB order", async () => {
    const h = fakeHostClient();
    const transport = new HostTransport();
    (transport as unknown as { client: HostClient }).client = h.client;

    const events: string[] = [];
    const s = new AttachSession(transport, {
      output: (d) => events.push(`out:${d}`),
      exit: (c) => events.push(`exit:${c}`),
      error: (m) => events.push(`error:${m}`),
      reset: () => events.push("reset"),
      close: () => events.push("close"),
    });

    let attachReqId = -1;
    h.setOnSend((m) => {
      if (m.t === "attach") attachReqId = m.id;
    });
    const p = s.attach("claude-1"); // no spawn → skips client.spawn
    await new Promise((r) => setTimeout(r, 0)); // flush ensureConnected microtasks
    expect(attachReqId).toBeGreaterThan(0);

    h.route({ t: "output", key: "claude-1", data: "AAA" }); // pre-serialize → in snapshot
    h.route({
      t: "res",
      id: attachReqId,
      ok: true,
      value: { snapshot: "AAA" },
    });
    h.route({ t: "output", key: "claude-1", data: "BBB" }); // post-response, same chunk
    await p;

    expect(events).toEqual(["reset", "out:AAA", "out:BBB"]);

    // Subsequent live output streams straight through once.
    h.route({ t: "output", key: "claude-1", data: "CCC" });
    expect(events).toEqual(["reset", "out:AAA", "out:BBB", "out:CCC"]);
    s.detach();
  });
});

describe("HostClient.resubscribeAll — snapshot before same-chunk post-res output", () => {
  it("pushes reset+snapshot synchronously before [C1, C2] in one [res, C1, C2] decoder turn", async () => {
    const h = fakeHostClient();
    const received: string[] = [];

    // Initial attach establishes subscription and listener.
    h.setOnSend((m) => {
      if (m.t === "attach") {
        h.route({ t: "res", id: m.id, ok: true, value: { snapshot: "INIT" } });
      }
    });
    await h.client.attach(
      "claude-r",
      (d) => received.push(d),
      () => {}
    );
    h.setOnSend(null);
    received.length = 0;

    // Trigger resubscribeAll (daemon socket reconnect path); capture its request id.
    const resubP = (
      h.client as unknown as {
        resubscribeAll(): Promise<void>;
      }
    ).resubscribeAll();
    const attachReq = h.sent.filter((m) => m.t === "attach").pop();
    expect(attachReq).toBeDefined();

    // Simulate ONE socket chunk carrying [res, output(C1), output(C2)]:
    // decoder routes all three synchronously in one turn before microtasks run.
    h.route({
      t: "res",
      id: (attachReq as { id: number }).id,
      ok: true,
      value: { snapshot: "SNAP" },
    });
    h.route({ t: "output", key: "claude-r", data: "C1" });
    h.route({ t: "output", key: "claude-r", data: "C2" });

    await resubP;
    expect(received).toEqual(["\x1bcSNAP", "C1", "C2"]);
  });
});
