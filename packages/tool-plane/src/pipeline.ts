/**
 * 泛型洋葱中间件链（Waterfall 的 TS 版）。
 *
 * 语义：中间件按注册顺序进入；调用 next() 表示放行到下一级，不调用即短路；
 * next() 在同一中间件内只允许调用一次（重复调用直接抛错，把逻辑错误暴露在开发期）；
 * 调用 next() 之后仍可继续执行，从而实现 pre/post 双层拦截。
 *
 * 设计来源：dsh-go/pkg/waterfall —— 同一套原语服务所有“多级拦截”场景，
 * 避免为每个拦截点各写一套链式调用代码。
 */

export type NextFn = () => Promise<void>;

export type Middleware<T> = (payload: T, next: NextFn) => Promise<void>;

export class Pipeline<T> {
  private readonly middlewares: Array<Middleware<T>>;

  constructor(middlewares: Array<Middleware<T>> = []) {
    this.middlewares = [...middlewares];
  }

  /** 构建期追加；返回自身便于链式装配。 */
  use(...middlewares: Array<Middleware<T>>): this {
    this.middlewares.push(...middlewares);
    return this;
  }

  async run(payload: T): Promise<void> {
    let entered = -1;
    const dispatch = async (index: number): Promise<void> => {
      if (index <= entered) {
        throw new Error("pipeline: next() called more than once in the same middleware");
      }
      entered = index;
      const middleware = this.middlewares[index];
      if (!middleware) return;
      await middleware(payload, () => dispatch(index + 1));
    };
    await dispatch(0);
  }
}
