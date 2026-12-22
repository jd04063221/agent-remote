import { describe, expect, it } from "vitest";
import { Pipeline } from "./pipeline.js";

describe("Pipeline (waterfall middleware chain)", () => {
  it("runs middlewares in registration order", async () => {
    const trace: string[] = [];
    await new Pipeline<string>()
      .use(async (p, next) => {
        trace.push("a:in");
        await next();
        trace.push("a:out");
      })
      .use(async (_p, next) => {
        trace.push("b");
        await next();
      })
      .use(async () => {
        trace.push("c");
      })
      .run("x");
    expect(trace).toEqual(["a:in", "b", "c", "a:out"]);
  });

  it("short-circuits when a middleware does not call next()", async () => {
    const trace: string[] = [];
    await new Pipeline<string>()
      .use(async () => {
        trace.push("gate");
      })
      .use(async () => {
        trace.push("never");
      })
      .run("x");
    expect(trace).toEqual(["gate"]);
  });

  it("lets a middleware mutate the shared payload before continuing", async () => {
    const payload = { value: 0 };
    await new Pipeline<typeof payload>()
      .use(async (p, next) => {
        p.value = 41;
        await next();
        p.value += 1;
      })
      .use(async (p) => {
        p.value *= 2;
      })
      .run(payload);
    // 41 → 末级 *2 = 82 → 前置中间件的后置处理 +1 = 83
    expect(payload.value).toBe(83);
  });

  it("rejects calling next() twice in one middleware", async () => {
    await expect(
      new Pipeline<string>()
        .use(async (_p, next) => {
          await next();
          await next();
        })
        .use(async () => {})
        .run("x"),
    ).rejects.toThrow(/next\(\) called more than once/);
  });

  it("rejects calling next() after the chain tail has returned", async () => {
    await expect(
      new Pipeline<string>()
        .use(async (_p, next) => {
          await next();
          await next();
        })
        .run("x"),
    ).rejects.toThrow(/more than once/);
  });
});
