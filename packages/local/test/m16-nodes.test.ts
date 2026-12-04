import { describe, it, expect, beforeEach } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcForgeApp } from "../src/app/app.js";
import { createUiServer } from "../src/app/ui-server.js";
import { testStack } from "./client-mode.js";
import { listChildren } from "../src/app/run-control.js";
import { readRunState } from "../src/services/run-state.js";
import { appendNodeLog, readNodeEvents } from "../src/services/node-log.js";
import { buildRunNodes, STALL_WARN_MS } from "../src/services/node-view.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

useTmpCleanup();

const __dirname = dirname(fileURLToPath(import.meta.url));
const ECHO_CAT = [
  { server: "fake-ppt", name: "echo", inputSchema: { type: "object" }, schemaHash: "h" },
  { server: "human-count", name: "echo", inputSchema: { type: "object" }, schemaHash: "h" },
];
const COUNT_SERVER = resolve(__dirname, "fixtures/human-count-mcp/server.mjs");

let root: string;
let pfdir: string;
let counter: string;
beforeEach(() => {
  root = makeTmp("pf-m16-nodes-");
  pfdir = join(root, ".procforge");
  mkdirSync(pfdir, { recursive: true });
  counter = join(root, "calls.log");
  const serverMjs = resolve(__dirname, "fixtures/fake-ppt-mcp/server.mjs");
  writeFileSync(
    join(root, "opencode.json"),
    JSON.stringify({
      mcp: {
        "fake-ppt": { type: "local", command: ["node", serverMjs] },
        "human-count": { type: "local", command: ["node", COUNT_SERVER, counter] },
      },
    }),
    "utf8",
  );
});

function mkSlowProc(pfdir: string, name: string): void {
  const dir = join(pfdir, "procedures", name);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(
    join(dir, "scripts", "job.py"),
    "import time\ntime.sleep(10)\nprint('{\"ok\": true}')\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "procedure.json"),
    JSON.stringify({
      format: "procforge-procedure",
      version: 1,
      name,
      sourceSession: "s",
      createdAt: new Date(0).toISOString(),
      params: {},
      toolCatalog: ECHO_CAT,
      tree: { rootId: "1", nodes: [] },
      nodes: [
        {
          id: "1",
          parentId: null,
          goal: "g",
          depth: 0,
          children: [],
          tool: { server: "fake-ppt", name: "echo", schemaHash: "h" },
          args: { script: { kind: "script", file: "scripts/job.py", runtime: "python" } },
          sideEffect: "external",
          dependsOn: [],
          constraints: [],
        },
      ],
    }),
  );
}

async function buildMapProcedure(app: ProcForgeApp, name = "m16-map") {
  const client = app.core;
  const started = await client.pfStart({
    request: "map",
    params: {},
    toolCatalog: ECHO_CAT as never,
  });
  const sid = started.session.id;
  const items = [
    { id: "a", v: 10 },
    { id: "b", v: 11 },
    { id: "c", v: 12 },
  ];
  const tool = { server: "fake-ppt", name: "echo" };
  await client.pfResolve({
    sessionId: sid,
    nodeId: "1",
    decision: "split",
    children: [{ goal: "목록" }, { goal: "항목 처리", dependsOn: ["1.1"] }],
  });
  await client.pfReport({
    sessionId: sid,
    nodeId: "1.1",
    tool,
    args: { snapshot: { items } },
    resultSummary: "3 items",
    resultJson: { snapshot: { items } },
    selfVerdict: "pass",
    selfReason: "ok",
  });
  await client.pfResolve({
    sessionId: sid,
    nodeId: "1.1",
    decision: "leaf",
    tool,
    argSpecs: { snapshot: { kind: "fixed", value: { items } } } as never,
  });
  const templateSpecs = {
    snapshot: { kind: "var", ref: "${item}" },
    title: { kind: "var", ref: "${item.id}" },
  } as never;
  const probe = items.slice(0, 2).map((it) => ({ item: it, v: it.v }));
  const reportMap = () =>
    client.pfReport({
      sessionId: sid,
      nodeId: "1.2",
      tool,
      args: { snapshot: items[0], title: items[0].id },
      resultSummary: "map probe",
      resultJson: probe,
      selfVerdict: "pass",
      selfReason: "ok",
    });
  await reportMap();
  await client.pfEditNode({
    sessionId: sid,
    nodeId: "1.2",
    addConstraints: [{ id: "c-n", kind: "count", spec: { min: 1 }, source: "human" }],
    map: {
      over: "$1.1.output.snapshot.items",
      as: "item",
      maxItems: 10,
      policy: { kind: "all" },
      template: {
        tool,
        args: templateSpecs,
        constraints: [{ id: "c-v", kind: "numeric_match", spec: { path: "snapshot.v", min: 0 }, source: "human" }],
      },
    } as never,
  });
  await reportMap();
  await client.pfResolve({
    sessionId: sid,
    nodeId: "1.2",
    decision: "leaf",
    tool,
    argSpecs: templateSpecs,
  });
  await app.finalize({ sessionId: sid, name });
}

async function expectBadRequest(
  p: Promise<unknown>,
  app?: ProcForgeApp,
): Promise<void> {
  let started: { runId?: string } | undefined;
  try {
    started = (await p) as { runId?: string } | undefined;
  } catch (e) {
    if (
      (e as { code?: unknown }).code === "bad_request" ||
      /bad_request/.test(String(e))
    ) {
      return;
    }
    throw e;
  }
  if (app && started?.runId) {
    await app.uiRunCancel({ runId: started.runId });
    for (let i = 0; i < 200; i++) {
      const st = readRunState(pfdir, started.runId);
      if (st && ["done", "failed", "cancelled"].includes(st.status)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error("expected bad_request but run started");
}

async function mkApp() {
  const { client } = testStack(pfdir);
  return new ProcForgeApp({ core: client, procforgeDir: pfdir, projectRoot: root });
}

async function mkProcedure(name: string, opts: { leaves?: number; external?: boolean; toolServer?: string } = {}) {
  const app = await mkApp();
  const leaves = opts.leaves ?? 2;
  const started = await app.core.pfStart({
    request: "r",
    toolCatalog: ECHO_CAT as never,
    params: { who: "alice" },
  });
  const sid = started.session.id;
  const tool = { server: opts.toolServer ?? "fake-ppt", name: "echo" };
  await app.core.pfResolve({
    sessionId: sid,
    nodeId: "1",
    decision: "split",
    children: Array.from({ length: leaves }, (_, i) => ({ goal: `x${i + 1}` })),
  });
  for (let i = 1; i <= leaves; i++) {
    await app.core.pfReport({
      sessionId: sid,
      nodeId: `1.${i}`,
      tool,
      args: { note: "hi" },
      resultSummary: "ok",
      resultJson: { note: "hi" },
      selfVerdict: "pass",
      selfReason: "ok",
    });
    await app.core.pfResolve({
      sessionId: sid,
      nodeId: `1.${i}`,
      decision: "leaf",
      tool,
      argSpecs: { note: { kind: "fixed", value: "hi" } } as never,
      ...(opts.external ? { sideEffect: "external" } : {}),
    });
  }
  await app.finalize({ sessionId: sid, name });
  return app;
}

async function waitStatus(runId: string, want: string) {
  for (let i = 0; i < 400; i++) {
    const st = readRunState(pfdir, runId);
    if (st?.status === want) return st;
    await new Promise((r) => setTimeout(r, 50));
  }
  return readRunState(pfdir, runId);
}

function toolCalls(): number {
  if (!existsSync(counter)) return 0;
  return readFileSync(counter, "utf8").split("\n").filter((l) => l === "call").length;
}

function normalizeReport(raw: string): string {
  return raw
    .replace(/"(runId|sessionId)":\s*"[^"]+"/g, '"$1": "X"')
    .replace(/"at":\s*"[^"]+"/g, '"at": "TIME"')
    .replace(/"durationMs":\s*\d+/g, '"durationMs": 0')
    .trim();
}

describe("M16-1 노드 할 일 기록/API", () => {
  it("① 2노드 pass: start/end 짝이 맞고 API 결과 pass", async () => {
    const app = await mkProcedure("m16-two");
    const run = await app.uiRun({ procedure: "m16-two", params: { who: "x" } });
    expect((await waitStatus(run.runId, "done"))?.status).toBe("done");
    const events = readNodeEvents(pfdir, run.runId).filter((x) => x.event.nodeId === "1.1");
    expect(events.map((x) => x.event.kind)).toEqual(["node_start", "node_end"]);
    const nodes = (await app.listRunNodes({ runId: run.runId })).nodes;
    expect(nodes.find((n) => n.nodeId === "1.1")).toMatchObject({
      status: "pass",
      stalled: false,
    });
    expect(nodes.find((n) => n.nodeId === "1.2")?.status).toBe("pass");
  }, 60000);

  it("② 실행 중 취소: running → cancelled, 짝이 닫힘", async () => {
    mkSlowProc(pfdir, "m16-cancel");
    const app = await mkApp();
    const run = await app.uiRun({ procedure: "m16-cancel" });
    for (let i = 0; i < 100 && listChildren(pfdir, run.runId).length === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(listChildren(pfdir, run.runId).length).toBeGreaterThan(0);
    await app.uiRunCancel({ runId: run.runId });
    expect((await waitStatus(run.runId, "cancelled"))?.status).toBe("cancelled");
    const nodes = (await app.listRunNodes({ runId: run.runId })).nodes;
    expect(nodes.some((n) => n.status === "cancelled")).toBe(true);
    for (const n of nodes) {
      if (n.status === "cancelled") expect(n.endedAt).toBeTypeOf("string");
    }
    const kinds = readNodeEvents(pfdir, run.runId).map((x) => x.event.kind);
    expect(kinds.filter((k) => k === "node_start").length).toBe(
      kinds.filter((k) => k === "node_end" || k === "node_wait").length,
    );
  }, 60000);

  it("③ 승인 대기: waiting", async () => {
    const app = await mkProcedure("m16-wait", { leaves: 1, external: true });
    const run = await app.uiRun({ procedure: "m16-wait", params: { who: "x" } });
    const st = await waitStatus(run.runId, "suspended");
    expect(st?.status).toBe("suspended");
    const nodes = (await app.listRunNodes({ runId: run.runId })).nodes;
    expect(nodes.find((n) => n.nodeId === "1.1")).toMatchObject({ status: "waiting" });
    expect(
      readNodeEvents(pfdir, run.runId).some(
        (x) => x.event.kind === "node_wait" && x.event.reason === "need_approval",
      ),
    ).toBe(true);
  }, 60000);

  it("④ M16 이전 run(log에 node 줄 없음): report.json으로 대신", async () => {
    const app = await mkProcedure("m16-old");
    const run = await app.uiRun({ procedure: "m16-old", params: { who: "x" } });
    expect((await waitStatus(run.runId, "done"))?.status).toBe("done");
    const logPath = join(pfdir, "runs", run.runId, "log.ndjson");
    const stripped = readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => !line.includes("node_event "))
      .join("\n");
    writeFileSync(logPath, stripped, "utf8");
    const nodes = (await app.listRunNodes({ runId: run.runId })).nodes;
    expect(nodes.find((n) => n.nodeId === "1.1")?.status).toBe("pass");
    expect(nodes.find((n) => n.nodeId === "1.1")?.startedAt).toBeUndefined();
  }, 60000);

  it("⑤ report.json 정규화 비교가 golden과 같고 API 상태와 results가 일치", async () => {
    const app = await mkProcedure("m16-report");
    const a = await app.uiRun({ procedure: "m16-report", params: { who: "x" } });
    expect((await waitStatus(a.runId, "done"))?.status).toBe("done");
    const rawA = readFileSync(join(pfdir, "runs", a.runId, "report.json"), "utf8");
    const golden = readFileSync(resolve(__dirname, "fixtures/m16-report-golden.json"), "utf8").replace(/\r\n/g, "\n");
    expect(normalizeReport(rawA)).toBe(normalizeReport(golden));
    const eventsRaw = readFileSync(
      join(pfdir, "runs", "by-procedure", "m16-report", "events.ndjson"),
      "utf8",
    );
    expect(eventsRaw).not.toContain("node_event");
    const rep = JSON.parse(rawA) as { results: { nodeId: string; status: string }[] };
    const nodes = (await app.listRunNodes({ runId: a.runId })).nodes;
    for (const r of rep.results) {
      expect(nodes.find((n) => n.nodeId === r.nodeId)?.status).toBe(r.status);
    }
  }, 60000);

  it("⑨ override가 절차서 human 값보다 우선(동작) + 잘못된 입력은 각 메시지", async () => {
    const app = await mkApp();
    await mkProcedure("m16-assignee-valid", { toolServer: "human-count", leaves: 1 });
    writeFileSync(
      join(pfdir, "procedures", "m16-assignee-valid", "assignees.json"),
      JSON.stringify({ "1.1": { kind: "human" } }),
      "utf8",
    );
    const run = await app.uiRun({
      procedure: "m16-assignee-valid",
      params: {},
      assigneeOverrides: { "1.1": { kind: "tool" } },
    });
    expect((await waitStatus(run.runId, "done"))?.status).toBe("done");
    expect(toolCalls()).toBe(1);
    const recorded = JSON.parse(
      readFileSync(join(pfdir, "runs", run.runId, "assignees.json"), "utf8"),
    ) as Record<string, { kind: string }>;
    expect(recorded["1.1"]).toEqual({ kind: "tool" });
    expect((await app.listRunNodes({ runId: run.runId })).nodes.find((n) => n.nodeId === "1.1")?.assignee).toEqual({ kind: "tool" });
    const badCases = [
      {
        name: "m16-bad-id",
        overrides: { "1.2.1": { kind: "tool" } },
        msg: /assigneeOverrides 노드가 절차서에 없다/,
      },
      {
        name: "m16-bad-agent-name",
        overrides: { "1.1": { kind: "agent" } },
        msg: /agent 담당자는 name\(1~64자\) 필수/,
      },
      {
        name: "m16-bad-human-ref",
        overrides: { "1.1": { kind: "human" } },
        msg: /다른 노드가 참조하는 노드/,
      },
      {
        name: "m16-bad-human-map",
        overrides: { "1.2": { kind: "human" } },
        msg: /map\/until 노드/,
      },
      {
        name: "m16-bad-agent",
        overrides: { "1.1": { kind: "agent", name: "build" } },
        msg: /agent 담당은 아직 지원하지 않음\(M16-6\)/,
      },
    ];
    for (const c of badCases) {
      await buildMapProcedure(app, c.name);
      await expect(
        app.uiRun({ procedure: c.name, params: {}, assigneeOverrides: c.overrides }),
      ).rejects.toThrow(c.msg);
    }
  }, 120000);

  it("⑩ HTTP POST /api/runs 경유 human override가 기록되고 API에 waiting으로 보임", async () => {
    const app = await mkApp();
    await mkProcedure("m16-http-human", { toolServer: "human-count" });
    const srv = await createUiServer({ app });
    try {
      const res = await fetch(`${srv.url}/api/runs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-procforge-token": srv.token,
        },
        body: JSON.stringify({
          procedure: "m16-http-human",
          params: {},
          assigneeOverrides: { "1.1": { kind: "human" } },
        }),
      });
      expect(res.status).toBe(200);
      const started = (await res.json()) as { runId: string };
      const recorded = JSON.parse(
        readFileSync(join(pfdir, "runs", started.runId, "assignees.json"), "utf8"),
      ) as Record<string, { kind: string }>;
      expect(recorded["1.1"]).toEqual({ kind: "human" });
      expect((await waitStatus(started.runId, "suspended"))?.status).toBe("suspended");
      expect((await app.listRunNodes({ runId: started.runId })).nodes.find((n) => n.nodeId === "1.1")).toMatchObject({
        status: "waiting",
        reason: "need_human",
      });
      await app.uiRunCancel({ runId: started.runId });
      await waitStatus(started.runId, "cancelled");
    } finally {
      await srv.close();
    }
  }, 120000);

  it("⑪ 끊긴 run의 반복 하나 → stalled(기록 끊김)", async () => {
    const runId = "m16-stall-iter";
    const runDir = join(pfdir, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        version: 1,
        runId,
        sessionId: "s",
        procedure: "ghost",
        params: {},
        pending: [],
        done: [],
        supplied: {},
        approved: [],
        status: "ready",
        updatedAt: new Date().toISOString(),
      }),
    );
    appendNodeLog(pfdir, runId, {
      kind: "node_start",
      nodeId: "1.2.1",
      at: new Date().toISOString(),
      iteration: { parent: "1.2", index: 1, total: 3 },
    });
    const app = await mkApp();
    const nodes = (await app.listRunNodes({ runId })).nodes;
    expect(nodes.some((n) => n.nodeId === "1.2.1")).toBe(false);
    expect(nodes.find((n) => n.nodeId === "1.2")?.iterations?.[0]).toMatchObject({
      nodeId: "1.2.1",
      status: "stalled",
      stalled: true,
      reason: "기록 끊김",
    });
  }, 30000);

  it("⑧ map 3항목: 최상위에 반복 id 없음, 부모 iterations 길이 3, 상태 일치", async () => {
    const app = await mkApp();
    await buildMapProcedure(app);
    const run = await app.uiRun({ procedure: "m16-map", params: {} });
    expect((await waitStatus(run.runId, "done"))?.status).toBe("done");
    const nodes = (await app.listRunNodes({ runId: run.runId })).nodes;
    expect(nodes.some((n) => /^1\.2\.\d+$/.test(n.nodeId))).toBe(false);
    const parent = nodes.find((n) => n.nodeId === "1.2");
    expect(parent?.iterations).toHaveLength(3);
    expect(parent?.iterations?.map((i) => i.status)).toEqual(["pass", "pass", "pass"]);
    expect(parent?.status).toBe("pass");
    expect(
      readNodeEvents(pfdir, run.runId).filter((x) => x.event.iteration !== undefined).length,
    ).toBeGreaterThan(0);
  }, 120000);

  it("⑦ 프로세스 없는 ready run의 node_start만 있으면 stalled", async () => {
    const runId = "m16-stall-ready";
    const runDir = join(pfdir, "runs", runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        version: 1,
        runId,
        sessionId: "s",
        procedure: "ghost",
        params: {},
        pending: [],
        done: [],
        supplied: {},
        approved: [],
        status: "ready",
        updatedAt: new Date().toISOString(),
      }),
    );
    appendNodeLog(pfdir, runId, {
      kind: "node_start",
      nodeId: "1.1",
      at: new Date().toISOString(),
    });
    const app = await mkApp();
    const nodes = (await app.listRunNodes({ runId })).nodes;
    expect(nodes.find((n) => n.nodeId === "1.1")).toMatchObject({
      status: "stalled",
      stalled: true,
      reason: "기록 끊김",
    });
  }, 30000);

  it("⑥ 목록이 최신 순 + limit/before 동작", async () => {
    const app = await mkProcedure("m16-list");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const run = await app.uiRun({ procedure: "m16-list", params: { who: "x" } });
      expect((await waitStatus(run.runId, "done"))?.status).toBe("done");
      ids.push(run.runId);
    }
    const first = await app.listRuns({ procedure: "m16-list", limit: 2 });
    expect(first.runs.map((r) => r.runId)).toEqual([ids[2], ids[1]]);
    const second = await app.listRuns({
      procedure: "m16-list",
      limit: 2,
      before: ids[2],
    });
    expect(second.runs.map((r) => r.runId)).toEqual([ids[1], ids[0]]);
    await expect(app.listRuns({ limit: 201 })).rejects.toThrow(/limit/);
    await expectBadRequest(app.listRuns({ before: "no-such-run-id" }));
  }, 60000);

  it("⑫ 시작 직후 nodes에 모든 leaf가 ready, goal 있음, percent 0", async () => {
    const app = await mkApp();
    await mkProcedure("m16-tree-ready");
    const started = await app.runStart({ procedure: "m16-tree-ready", params: {} });
    const view = await app.listRunNodes({ runId: started.runId });
    const leaves = view.nodes.filter((n) => n.isLeaf && !n.orphan);
    expect(leaves.map((n) => n.nodeId).sort()).toEqual(["1.1", "1.2"]);
    for (const n of leaves) {
      expect(n.status).toBe("ready");
      expect(n.goal).toBeTruthy();
      expect(n.kind).toBe("leaf");
      expect(n.orphan).toBe(false);
    }
    expect(view.nodes.find((n) => n.nodeId === "1")?.kind).toBe("group");
    expect(view.summary).toEqual({ leaves: 2, done: 0, percent: 0 });
  }, 60000);

  it("⑬ 2 leaf 중 1개 pass → percent 50", async () => {
    const app = await mkApp();
    await mkProcedure("m16-tree-half");
    const started = await app.runStart({ procedure: "m16-tree-half", params: {} });
    const at = new Date().toISOString();
    appendNodeLog(pfdir, started.runId, { kind: "node_start", nodeId: "1.1", at });
    appendNodeLog(pfdir, started.runId, {
      kind: "node_end",
      nodeId: "1.1",
      status: "pass",
      at,
      durationMs: 0,
    });
    const view = await app.listRunNodes({ runId: started.runId });
    expect(view.summary).toEqual({ leaves: 2, done: 1, percent: 50 });
  }, 60000);

  it("⑭ 현재 절차서에 없는 기록 노드는 orphan", async () => {
    const app = await mkApp();
    await mkProcedure("m16-orphan");
    const started = await app.runStart({ procedure: "m16-orphan", params: {} });
    const at = new Date().toISOString();
    appendNodeLog(pfdir, started.runId, { kind: "node_start", nodeId: "9.9", at });
    appendNodeLog(pfdir, started.runId, {
      kind: "node_end",
      nodeId: "9.9",
      status: "pass",
      at,
      durationMs: 0,
    });
    const view = await app.listRunNodes({ runId: started.runId });
    const orphan = view.nodes.find((n) => n.nodeId === "9.9");
    expect(orphan).toMatchObject({ orphan: true, goal: "(현재 절차서에 없음)" });
  }, 60000);

  it("⑮ 멈춤 경고: timeout 80% 기준 전에는 없고 초과하면 stallWarn", () => {
    const base = Date.parse("2026-12-04T00:00:00.000Z");
    const events = [
      { kind: "node_start" as const, nodeId: "1.1", at: new Date(base).toISOString() },
    ];
    const input = {
      events,
      results: [],
      runAlive: true,
      runStatus: "running",
      assignees: {},
      procedureNodes: [
        { id: "1.1", parentId: "1", goal: "g", isLeaf: true, timeoutMs: 10000 },
      ],
    };
    const before = buildRunNodes({ ...input, nowMs: base + 7999 });
    expect(before[0]?.stallWarn).toBeUndefined();
    const after = buildRunNodes({ ...input, nowMs: base + 8000 });
    expect(after[0]?.stallWarn).toEqual({ sinceMs: 8000 });
    const noTimeout = buildRunNodes({
      ...input,
      procedureNodes: [{ id: "1.1", parentId: "1", goal: "g", isLeaf: true }],
      nowMs: base + STALL_WARN_MS,
    });
    expect(noTimeout[0]?.stallWarn).toEqual({ sinceMs: STALL_WARN_MS });
  });
});
