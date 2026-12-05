import { createServer, type Server } from "node:http";
import type { Harness } from "./harness.js";

/** M16-5: /api/procforge/* → 실제 ui-server 로 전달하는 e2e 프록시. */
export async function createUiProxy(h: Harness): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const target = new URL(h.ui.url);
  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname.startsWith("/api/procforge")
        ? "/api" + url.pathname.slice("/api/procforge".length) + url.search
        : url.pathname + url.search;
      const headers: Record<string, string> = { host: `127.0.0.1:${target.port}` };
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string" && !["host", "origin", "connection"].includes(k)) headers[k] = v;
      }
      const method = req.method ?? "GET";
      const body =
        method === "GET" || method === "HEAD"
          ? undefined
          : await new Promise<Buffer>((resolve, reject) => {
              const chunks: Buffer[] = [];
              req.on("data", (c: Buffer) => chunks.push(c));
              req.on("end", () => resolve(Buffer.concat(chunks)));
              req.on("error", reject);
            });
      const up = await fetch(`${target.origin}${path || "/"}`, { method, headers, body });
      const outHeaders: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (["content-encoding", "transfer-encoding", "connection"].includes(k)) continue;
        if (typeof v === "string") {
          outHeaders[k.toLowerCase()] = v;
        } else if (Array.isArray(v)) {
          outHeaders[k.toLowerCase()] = v;
        }
      }
      if (!outHeaders["content-type"]) {
        const ct = up.headers.get("content-type");
        if (ct) outHeaders["content-type"] = ct;
      }
      res.writeHead(up.status, outHeaders);
      res.end(Buffer.from(await up.arrayBuffer()));
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e) }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
