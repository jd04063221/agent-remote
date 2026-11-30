import crypto from "node:crypto";
import http from "node:http";
import type { McpJsonRpcHandler } from "./mcp-handler.js";
import type { ToolExecutionContext } from "./tools.js";

/**
 * Ephemeral local loopback HTTP MCP server used for zero-install SSH (`-R`) reverse tunnels
 * and local direct-process sessions, protected by a per-session 256-bit Bearer token.
 */
export class LocalHttpMcpServer {
  readonly bearerToken: string;
  private readonly handler: McpJsonRpcHandler;
  private readonly ctxFactory: () => ToolExecutionContext;
  private server?: http.Server;
  private port = 0;

  constructor(handler: McpJsonRpcHandler, ctxFactory: () => ToolExecutionContext) {
    this.handler = handler;
    this.ctxFactory = ctxFactory;
    this.bearerToken = crypto.randomBytes(32).toString("hex");
  }

  async start(bindHost = "127.0.0.1"): Promise<{ port: number; url: string; token: string }> {
    this.server = http.createServer((req, res) => {
      void this.onRequest(req, res);
    });
    // Node.js defaults `requestTimeout` to 300s; disable it so long-running scripts and
    // delegated subagents over local/SSH HTTP MCP never get forcibly disconnected at 5 minutes.
    this.server.requestTimeout = 0;
    this.server.timeout = 0;
    await new Promise<void>((resolve) => {
      this.server!.listen(0, bindHost, () => resolve());
    });
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return {
      port: this.port,
      url: `http://${bindHost}:${this.port}/mcp`,
      token: this.bearerToken,
    };
  }

  getPort(): number {
    return this.port;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 1_500);
      timer.unref?.();
      try {
        server.close(finish);
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        server.unref?.();
      } catch {
        finish();
      }
    });
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const auth = req.headers.authorization ?? "";
      const expected = `Bearer ${this.bearerToken}`;
      const aBuf = Buffer.from(auth);
      const bBuf = Buffer.from(expected);
      if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("unauthorized");
        }
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > 20 * 1024 * 1024) {
          if (!res.headersSent && !res.destroyed) {
            res.writeHead(413, { "Content-Type": "text/plain" });
            res.end("payload too large");
          }
          return;
        }
        chunks.push(buf);
      }
      const body = Buffer.concat(chunks).toString("utf8");

      const headers: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (
          lower === "authorization" ||
          lower === "__proto__" ||
          lower === "constructor" ||
          lower === "prototype"
        ) {
          continue;
        }
        if (typeof v === "string") headers[k] = v;
      }

      const ctx = this.ctxFactory();
      const out = await this.handler.handleRpc(
        {
          rpcId: crypto.randomUUID(),
          sessionId: ctx.sessionId,
          method: req.method ?? "POST",
          path: req.url ?? "/mcp",
          headers,
          body,
        },
        ctx,
      );

      if (!res.headersSent && !res.destroyed) {
        res.writeHead(out.status || 200, out.headers);
        res.end(out.body);
      }
    } catch {
      // Aborted client connection or write-after-close must never crash the Hub process.
      if (!res.headersSent && !res.destroyed) {
        try {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Local HTTP MCP request failed" }));
        } catch {
          // ignore
        }
      }
    }
  }
}
