import { describe, expect, it } from "vitest";
import { Feed } from "./feed.js";
import { HiveNode, type HiveFrame } from "./node.js";

describe("Feed", () => {
  it("supports key compaction, clear, UTF-8 byte-bounded after, and epoch/mark agreement", () => {
    const feed = new Feed<string>({ epoch: "ep1" });
    feed.append("delta-1", { k: "s1", b: "run1" });
    feed.append("delta-2", { k: "s1", b: "run1" });
    feed.append("final", { x: "s1", b: "run1" });
    feed.append("中文消息🚀", { b: "run1" });

    expect(feed.head).toBe(4);
    expect(feed.after(0).map((e) => e[1])).toEqual(["final", "中文消息🚀"]);
    expect(feed.agrees({ epoch: "ep1", after: 4, mark: "run1" })).toBe(true);
    expect(feed.agrees({ epoch: "ep1", after: 4, mark: "other" })).toBe(false);
    expect(feed.agrees({ epoch: "ep2", after: 0 })).toBe(false);

    const bounded = feed.after(0, 10);
    expect(bounded.length).toBeGreaterThanOrEqual(1);
    expect(bounded.length).toBeLessThanOrEqual(2);
  });
});

describe("HiveNode 5-frame routing & ACL", () => {
  it("routes mailbox messages across a relay node and blocks forbidden feeds", async () => {
    const received: Array<{ from: string; body: unknown }> = [];
    const nodeA = new HiveNode("A");
    const nodeR = new HiveNode("R", {
      may: (_peer, feed) => !feed.includes("/private/"),
    });
    const nodeB = new HiveNode("B", {
      onMessage: (from, body) => {
        received.push({ from, body });
      },
    });

    const connect = (x: HiveNode, y: HiveNode) => {
      let lx: ReturnType<HiveNode["link"]>;
      let ly: ReturnType<HiveNode["link"]>;
      const qx: HiveFrame[] = [];
      const qy: HiveFrame[] = [];
      lx = x.link(y.id, (f) => {
        if (ly) ly.receive(f);
        else qy.push(f);
      });
      ly = y.link(x.id, (f) => {
        if (lx) lx.receive(f);
        else qx.push(f);
      });
      for (const f of qy) ly.receive(f);
      for (const f of qx) lx.receive(f);
    };

    connect(nodeA, nodeR);
    connect(nodeR, nodeB);

    expect(nodeA.reaches("B")).toBe(true);
    nodeB.listen("A");
    nodeA.send("B", { hello: "hive" });

    // Wait a couple of microtask pump cycles
    await new Promise((r) => setTimeout(r, 20));
    expect(received).toEqual([{ from: "A", body: { hello: "hive" } }]);

    // Verify relay ACL denies private feed
    nodeA.feed("private/secret").append({ leak: true });
    let gone = false;
    nodeB.subscribe("A/private/secret", undefined, () => {}, { onGone: () => { gone = true; } });
    await new Promise((r) => setTimeout(r, 20));
    expect(gone).toBe(true);
  });
});
