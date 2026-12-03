import { describe, it, expect, beforeEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcForgeApp } from "../src/app/app.js";
import { createUiServer } from "../src/app/ui-server.js";
import { testStack } from "./client-mode.js";
import { readRunState } from "../src/services/run-state.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

useTmpCleanup();

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(__dirname, "fixtures/fake-ppt-mcp/server.mjs");
const CAT = [
  { server: "fake-ppt", name: "echo", inputSchema: { type: "object" }, schemaHash: "h" },
];

let root: string;
let pfdir: string;

beforeEach(() => {
  root = makeTmp("pf-m16-contract-");
  pfdir = join(root, ".procforge");
  mkdirSync(pfdir, { recursive: true });
  writeFileSync(
    join(root, "opencode.json"),
    JSON.stringify({ mcp: { "fake-ppt": { type: "local", command: ["node", SERVER] } } }),
    "utf8",
  );
});

async function mkApp() {
  const { client } = testStack(pfdir);
  return new ProcForgeApp({ core: client, procforgeDir: pfdir, projectRoot: root });
}

async function mkProcedure(app: ProcForgeApp, name: string) {
  const started = await app.core.pfStart({
    request: "contract",
    toolCatalog: CAT as never,
    params: { who: "alice" },
  });
  const sid = started.session.id;
  await app.core.pfResolve({
    sessionId: sid,
    nodeId: "1",
    decision: "split",
    children: [{ goal: "x1" }, { goal: "x2" }],
  });
  for (const id of ["1.1", "1.2"]) {
    await app.core.pfReport({
      sessionId: sid,
      nodeId: id,
      tool: { server: "fake-ppt", name: "echo" },
      args: { note: "hi" },
      resultSummary: "ok",
      resultJson: { note: "hi" },
      selfVerdict: "pass",
      selfReason: "ok",
    });
    await app.core.pfResolve({
      sessionId: sid,
      nodeId: id,
      decision: "leaf",
      tool: { server: "fake-ppt", name: "echo" },
      argSpecs: { note: { kind: "fixed", value: "hi" } } as never,
    });
  }
  await app.finalize({ sessionId: sid, name });
}

async function waitStatus(runId: string, want: string) {
  for (let i = 0; i < 400; i++) {
    if (readRunState(pfdir, runId)?.status === want) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`status ${want} 미도달`);
}

describe("M16 UI API 계약(HTTP)", () => {
  it("모든 라우트의 응답 키 집합", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-contract");
    const srv = await createUiServer({ app });
    try {
      const call = async (
        path: string,
        opts: { method?: string; body?: unknown; token?: boolean } = {},
      ) => {
        const res = await fetch(`${srv.url}${path}`, {
          method: opts.method ?? "GET",
          headers: {
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(opts.token === false ? {} : { "x-procforge-token": srv.token }),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };
      const keys = (o: Record<string, unknown>) => Object.keys(o).sort();

      const put = await call("/api/procedures/m16-contract/assignees", {
        method: "PUT",
        body: { assignees: { "1.1": { kind: "human" } } },
      });
      expect(put.status).toBe(200);
      expect(keys(put.json)).toEqual(["assignees", "saved"]);

      const saved = await call("/api/procedures/m16-contract/assignees");
      expect(saved.status).toBe(200);
      expect(keys(saved.json)).toEqual(["1.1"]);

      const procs = await call("/api/procedures");
      expect(procs.status).toBe(200);
      const proc = (procs.json.procedures as Record<string, unknown>[])[0];
      expect(keys(proc)).toEqual(["assignees", "lastRun", "leaves", "name", "needsReapproval", "params"]);

      const started = await call("/api/runs", {
        method: "POST",
        body: { procedure: "m16-contract", params: {} },
      });
      expect(started.status).toBe(200);
      expect(keys(started.json)).toEqual(["params", "procedure", "runId", "sessionId"]);
      const runId = started.json.runId as string;
      await waitStatus(runId, "suspended");

      const active = await call("/api/runs/active");
      expect(active.status).toBe(200);
      const activeRow = (active.json as unknown as Record<string, unknown>[])[0];
      expect(keys(activeRow)).toEqual(["procedure", "runId", "status", "waiting"]);

      const list = await call("/api/runs?procedure=m16-contract&limit=2");
      expect(list.status).toBe(200);
      const row = (list.json.runs as Record<string, unknown>[])[0];
      expect(keys(row)).toEqual(["endedAt", "procedure", "runId", "startedAt", "status"]);

      const info = await call(`/api/runs/${runId}`);
      expect(info.status).toBe(200);
      expect(keys(info.json)).toEqual([
        "params", "procedure", "results", "runId", "sessionId", "status", "suspended", "waiting",
      ]);

      const nodes = await call(`/api/runs/${runId}/nodes`);
      expect(nodes.status).toBe(200);
      expect(keys(nodes.json)).toEqual(["nodes", "runId", "summary"]);
      expect(keys(nodes.json.summary as Record<string, unknown>)).toEqual(["done", "leaves", "percent"]);
      const node = (nodes.json.nodes as Record<string, unknown>[]).find((n) => n.nodeId === "1.1");
      expect(keys(node as Record<string, unknown>)).toEqual([
        "assignee", "goal", "isLeaf", "kind", "nodeId", "orphan", "stalled", "status",
      ].concat(Object.keys(node as Record<string, unknown>).filter((k) => ["endedAt", "startedAt", "reason", "detail", "durationMs", "parentId", "iteration", "iterations"].includes(k))).sort());
      for (const n of nodes.json.nodes as Record<string, unknown>[]) {
        expect(["map", "until", "group", "leaf"]).toContain(n.kind);
      }
      expect((nodes.json.nodes as Record<string, unknown>[]).find((n) => n.nodeId === "1")?.kind).toBe("group");

      const fb = await call(`/api/runs/${runId}/nodes/1.1/feedback`, {
        method: "POST",
        body: { verdict: "pass", text: "ok" },
      });
      expect(fb.status).toBe(200);
      expect(keys(fb.json)).toEqual(["ok"]);
      await waitStatus(runId, "done");

      const cancel = await call(`/api/runs/${runId}/cancel`, { method: "POST", body: {} });
      expect(cancel.status).toBe(200);
      expect(keys(cancel.json)).toEqual(["cancelled", "failed", "killed", "runId"]);
    } finally {
      await srv.close();
    }
  }, 120000);

  it("대표 오류 코드", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-contract-err");
    const srv = await createUiServer({ app });
    try {
      const call = async (
        path: string,
        opts: { method?: string; body?: unknown; token?: boolean } = {},
      ) => {
        const res = await fetch(`${srv.url}${path}`, {
          method: opts.method ?? "GET",
          headers: {
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(opts.token === false ? {} : { "x-procforge-token": srv.token }),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };
      expect((await call("/api/runs", { method: "POST", body: { procedure: "없음" } })).status).toBe(400);
      expect((await call("/api/runs?limit=0")).status).toBe(400);
      expect((await call("/api/runs?before=no-such")).status).toBe(400);
      expect((await call("/api/runs/no-such/nodes")).status).toBe(404);
      expect(
        (
          await call("/api/procedures/m16-contract-err/assignees", {
            method: "PUT",
            body: { "1.1": { kind: "tool" } },
          })
        ).status,
      ).toBe(400);
      const started = await call("/api/runs", {
        method: "POST",
        body: { procedure: "m16-contract-err", params: {} },
      });
      const runId = started.json.runId as string;
      await waitStatus(runId, "done");
      expect(
        (
          await call(`/api/runs/${runId}/nodes/1.1/feedback`, {
            method: "POST",
            body: { verdict: "pass" },
          })
        ).status,
      ).toBe(409);
      expect(
        (await call("/api/procedures/m16-contract-err/assignees", { token: false })).status,
      ).toBe(401);
      expect(
        (
          await call(`/api/runs/${runId}/feedback`, { method: "POST", body: {} })
        ).status,
      ).toBe(404);
    } finally {
      await srv.close();
    }
  }, 120000);
});
