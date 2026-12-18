import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcForgeApp } from "../src/app/app.js";
import { runTestSession as runSession, testStack } from "./client-mode.js";
import { readRunLog } from "../src/services/run-log.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

useTmpCleanup();

const __dirname = dirname(fileURLToPath(import.meta.url));
const COUNT_SERVER = resolve(__dirname, "fixtures/human-count-mcp/server.mjs");
const CAT = [
  { server: "human-count", name: "echo", inputSchema: { type: "object" }, schemaHash: "h" },
];

type Gate = { open: boolean; waiters: (() => void)[] };
const makeGate = (): Gate => ({ open: true, waiters: [] });
function waitGate(g: Gate): Promise<void> {
  if (g.open) return Promise.resolve();
  return new Promise<void>((r) => g.waiters.push(r));
}
function releaseGate(g: Gate): void {
  g.open = true;
  for (const w of g.waiters.splice(0)) w();
}
async function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > until) throw new Error("조건 대기 초과");
    await new Promise((r) => setTimeout(r, 20));
  }
}

type ServerMode = "ok" | "fail" | "noagent" | "unauth";
let root: string;
let pfdir: string;
let server: Server | null = null;
let base = "";
let mode: ServerMode = "ok";
let calls: string[] = [];
let prompts: string[] = [];
let aborts = 0;
let cancelFlag = false;
let createGate: Gate;
let busyGate: Gate;
let abortStatus = 200;

async function startFake(): Promise<void> {
  calls = [];
  prompts = [];
  aborts = 0;
  cancelFlag = false;
  createGate = makeGate();
  busyGate = makeGate();
  abortStatus = 200;
  server = createServer(async (req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    calls.push(`${req.method} ${p}`);
    const json = (v: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    if (p === "/agent") {
      if (mode === "noagent") return json({ error: "down" }, 500);
      return json([{ name: "build", description: "builder" }]);
    }
    if (p === "/session" && req.method === "POST") {
      if (mode === "unauth") return json({ error: "unauthorized" }, 401);
      await waitGate(createGate);
      return json({ id: "ses-agent-1" });
    }
    if (p === "/session/ses-agent-1/message" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          parts?: { type?: string; text?: string }[];
        };
        const text = body.parts?.find((x) => x.type === "text")?.text;
        if (typeof text === "string") prompts.push(text);
      } catch {
        // 본문 파싱 실패는 무시한다.
      }
      if (mode === "fail") return json({ error: "boom" }, 500);
      return json({});
    }
    if (p === "/session/ses-agent-1/message" || p === "/api/session/ses-agent-1/message") {
      return json([
        { info: { role: "user" }, parts: [] },
        { info: { role: "assistant" }, parts: [{ type: "text", text: "agent done" }] },
      ]);
    }
    if (p === "/session/ses-agent-1/abort") {
      aborts += 1;
      if (abortStatus !== 200) return json({ error: "abort failed" }, abortStatus);
      return json({});
    }
    if (p === "/session/status") {
      if (!busyGate.open) return json({ "ses-agent-1": { type: "busy" } });
      return json({});
    }
    return json({ error: "not found" }, 404);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const addr = server!.address();
  if (!addr || typeof addr === "string") throw new Error("fake listen 실패");
  base = `http://127.0.0.1:${addr.port}`;
}

beforeEach(async () => {
  root = makeTmp("pf-agent-");
  pfdir = join(root, ".procforge");
  mkdirSync(pfdir, { recursive: true });
  writeFileSync(
    join(root, "opencode.json"),
    JSON.stringify({ mcp: { "human-count": { type: "local", command: ["node", COUNT_SERVER, join(root, "calls.log")] } } }),
    "utf8",
  );
  mode = "ok";
  await startFake();
});

afterEach(async () => {
  releaseGate(createGate);
  releaseGate(busyGate);
  await new Promise<void>((r) => server!.close(() => r()));
  server = null;
});

function mkApp(): ProcForgeApp {
  const { client } = testStack(pfdir);
  return new ProcForgeApp({
    core: client,
    procforgeDir: pfdir,
    projectRoot: root,
    agent: { baseUrl: base, fetchImpl: fetch, pollMs: 5 },
  });
}

async function seed(
  app: ProcForgeApp,
  name: string,
  ref = false,
  params: Record<string, string> = {},
): Promise<string> {
  const started = await app.core.pfStart({ request: "agent", toolCatalog: CAT as never, params });
  const sid = started.session.id;
  await app.core.pfResolve({
    sessionId: sid,
    nodeId: "1",
    decision: "split",
    children: [{ goal: "a" }, { goal: "b", ...(ref ? { dependsOn: ["1.1"] } : {}) }],
  });
  for (const id of ["1.1", "1.2"]) {
    await app.core.pfReport({
      sessionId: sid,
      nodeId: id,
      tool: { server: "human-count", name: "echo" },
      args: {},
      resultSummary: "ok",
      selfVerdict: "pass",
      selfReason: "ok",
    });
    await app.core.pfResolve({
      sessionId: sid,
      nodeId: id,
      decision: "leaf",
      tool: { server: "human-count", name: "echo" },
      argSpecs: {},
    });
  }
  await app.finalize({ sessionId: sid, name });
  return sid;
}

async function run(
  sid: string,
  name: string,
  opts: { approved?: boolean; timeoutMs?: number; params?: Record<string, string> } = {},
) {
  const runId = `agent-${name}-${Math.floor(Math.random() * 1e9)}`;
  mkdirSync(join(pfdir, "runs", runId), { recursive: true });
  writeFileSync(
    join(pfdir, "runs", runId, "assignees.json"),
    JSON.stringify({ "1.1": { kind: "agent", name: "build" } }),
    "utf8",
  );
  writeFileSync(
    join(pfdir, "runs", runId, "state.json"),
    JSON.stringify({
      version: 1,
      runId,
      sessionId: sid,
      procedure: name,
      params: opts.params ?? {},
      pending: ["1", "1.1", "1.2"],
      done: [],
      supplied: {},
      approved: opts.approved === false ? [] : ["1.1", "1.2"],
      status: "running",
      updatedAt: new Date(0).toISOString(),
    }),
    "utf8",
  );
  return runSession({
    procforgeDir: pfdir,
    projectRoot: root,
    sessionId: sid,
    mode: "live",
    runId,
    procedure: name,
    params: opts.params ?? {},
    ...(opts.approved === false ? {} : { approvedNodeIds: ["1.1", "1.2"] }),
    agentBaseUrl: base,
    agentFetch: fetch,
    agentPollMs: 5,
    ...(opts.timeoutMs !== undefined ? { agentTimeoutMs: opts.timeoutMs } : {}),
    isRunCancelled: () => cancelFlag,
  });
}

describe("M16-6 agent 담당", () => {
  it("① 성공이면 pass + output.text + log에 세션 줄", async () => {
    const app = mkApp();
    const sid = await seed(app, "agent-ok");
    const rep = await run(sid, "agent-ok");
    const r = rep.results.find((x) => x.nodeId === "1.1")!;
    expect(r.status).toBe("pass");
    expect(r.output?.text).toBe("agent done");
    expect(r.output?.sessionId).toBe("ses-agent-1");
    const logs = readRunLog(pfdir, rep.runId).map((e) => e.message);
    expect(logs).toContain("agent 세션: ses-agent-1");
  }, 30000);

  it("② 서버가 500이면 fail 'agent 실패'", async () => {
    mode = "fail";
    const app = mkApp();
    const sid = await seed(app, "agent-fail");
    const rep = await run(sid, "agent-fail");
    const r = rep.results.find((x) => x.nodeId === "1.1")!;
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("agent 실패");
  }, 30000);

  it("③-a 메시지 처리 중 타임아웃 → fail 'agent 타임아웃', abort 1회", async () => {
    busyGate.open = false;
    const app = mkApp();
    const sid = await seed(app, "agent-timeout-a");
    const rep = await run(sid, "agent-timeout-a", { timeoutMs: 200 });
    const r = rep.results.find((x) => x.nodeId === "1.1")!;
    expect(r.status).toBe("fail");
    expect(r.detail).toBe("agent 타임아웃");
    expect(aborts).toBe(1);
    releaseGate(busyGate);
  }, 30000);

  it("③-b 세션 생성 보류 중 타임아웃 → 즉시 fail, gate 해제 후 abort 1회, 메시지 0회", async () => {
    createGate.open = false;
    const app = mkApp();
    const sid = await seed(app, "agent-timeout-b");
    const rep = await run(sid, "agent-timeout-b", { timeoutMs: 200 });
    const r = rep.results.find((x) => x.nodeId === "1.1")!;
    expect(r.status).toBe("fail");
    expect(r.detail).toBe("agent 타임아웃");
    expect(calls.filter((c) => c.startsWith("POST /session/ses-agent-1/message"))).toHaveLength(0);
    releaseGate(createGate);
    await waitFor(() => aborts === 1);
    expect(aborts).toBe(1);
  }, 30000);

  it("④-a 메시지 처리 중 취소 → abort 1회 + node_end cancelled", async () => {
    busyGate.open = false;
    cancelFlag = true;
    const app = mkApp();
    const sid = await seed(app, "agent-cancel-a");
    const rep = await run(sid, "agent-cancel-a");
    expect(aborts).toBe(1);
    const logs = readRunLog(pfdir, rep.runId).map((e) => e.message);
    expect(logs.some((m) => m.includes('"kind":"node_end"') && m.includes('"status":"cancelled"'))).toBe(true);
    releaseGate(busyGate);
  }, 30000);

  it("④-b 세션 생성 보류 중 취소 → 즉시 cancelled, gate 해제 후 abort 1회, 메시지 0회", async () => {
    createGate.open = false;
    cancelFlag = true;
    const app = mkApp();
    const sid = await seed(app, "agent-cancel-b");
    const rep = await run(sid, "agent-cancel-b");
    expect(rep.results.find((x) => x.nodeId === "1.1")?.status).toBe("cancelled");
    expect(calls.filter((c) => c.startsWith("POST /session/ses-agent-1/message"))).toHaveLength(0);
    releaseGate(createGate);
    await waitFor(() => aborts === 1);
    expect(aborts).toBe(1);
  }, 30000);

  it("⑤ 서버 연결 불가면 fail, 메시지 단언", async () => {
    const app = mkApp();
    const sid = await seed(app, "agent-down");
    const runId = `agent-down-${Math.floor(Math.random() * 1e9)}`;
    mkdirSync(join(pfdir, "runs", runId), { recursive: true });
    writeFileSync(
      join(pfdir, "runs", runId, "assignees.json"),
      JSON.stringify({ "1.1": { kind: "agent", name: "build" } }),
      "utf8",
    );
    const rep = await runSession({
      procforgeDir: pfdir,
      projectRoot: root,
      sessionId: sid,
      mode: "live",
      runId,
      procedure: "agent-down",
      approvedNodeIds: ["1.1", "1.2"],
      agentBaseUrl: "http://127.0.0.1:1",
      agentFetch: fetch,
      agentPollMs: 5,
    });
    const r = rep.results.find((x) => x.nodeId === "1.1")!;
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("agent 실패:");
  }, 30000);

  it("⑥ 승인 안 된 agent 노드는 게이트에서 멈추고 가짜 서버 호출 0회", async () => {
    const app = mkApp();
    const sid = await seed(app, "agent-gate");
    const before = calls.length;
    const rep = await run(sid, "agent-gate", { approved: false });
    const r = rep.results.find((x) => x.nodeId === "1.1")!;
    expect(r.status).toBe("suspended");
    expect(r.detail).toBe("need_approval");
    expect(calls.length).toBe(before);
  }, 30000);

  it("⑦ GET /api/agents 정상과 실패(빈 배열 + reason)", async () => {
    const app = mkApp();
    expect(await app.listAgents()).toEqual({ agents: [{ name: "build" }] });
    mode = "noagent";
    const failed = await app.listAgents();
    expect(failed.agents).toEqual([]);
    expect(failed.reason).toContain("agent 목록 실패");
  }, 30000);

  it("⑧ 참조 제한 위반은 검증 오류", async () => {
    const app = mkApp();
    const sid = await seed(app, "agent-ref", true);
    await expect(
      app.uiRun({ procedure: "agent-ref", params: {}, assigneeOverrides: { "1.1": { kind: "agent", name: "build" } } }),
    ).rejects.toThrow(/agent 담당자는 다른 노드가 참조하는 노드/);
    expect(sid).toBeTruthy();
  }, 30000);

  it("⑨ 401 응답이면 fail 'agent 실패: 인증 필요(401)'", async () => {
    mode = "unauth";
    const app = mkApp();
    const sid = await seed(app, "agent-unauth");
    const rep = await run(sid, "agent-unauth");
    const r = rep.results.find((x) => x.nodeId === "1.1")!;
    expect(r.status).toBe("fail");
    expect(r.detail).toBe("agent 실패: 인증 필요(401)");
  }, 30000);

  it("⑪ 프롬프트에 절차서·상위 goal·노드 goal·입력·지시문", async () => {
    const app = mkApp();
    const sid = await seed(app, "agent-prompt", false, { who: "world" });
    const rep = await run(sid, "agent-prompt", { params: { who: "world" } });
    expect(rep.results.find((x) => x.nodeId === "1.1")?.status).toBe("pass");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("절차서: agent-prompt");
    expect(prompts[0]).toContain("상위 목표: 1: agent");
    expect(prompts[0]).toContain("노드 1.1: a");
    expect(prompts[0]).toContain('입력: {"who":"world"}');
    expect(prompts[0]).toContain("질문하지 말고 주어진 정보로 작업을 끝까지 수행하고, 결과를 마지막에 요약하라.");
  }, 30000);

  it("⑫ 노드 API에 output.text가 보임", async () => {
    const app = mkApp();
    const sid = await seed(app, "agent-output");
    const rep = await run(sid, "agent-output");
    const node = (await app.listRunNodes({ runId: rep.runId })).nodes.find((n) => n.nodeId === "1.1");
    expect(node?.output?.text).toBe("agent done");
    expect(node?.output?.sessionId).toBe("ses-agent-1");
    expect(calls).toContain("GET /api/session/ses-agent-1/message");
  }, 30000);

  it("⑩ abort가 500이어도 결과 그대로 + log에 'agent abort 실패' 1줄", async () => {
    busyGate.open = false;
    abortStatus = 500;
    const app = mkApp();
    const sid = await seed(app, "agent-abort-fail");
    const rep = await run(sid, "agent-abort-fail", { timeoutMs: 200 });
    const r = rep.results.find((x) => x.nodeId === "1.1")!;
    expect(r.status).toBe("fail");
    expect(r.detail).toBe("agent 타임아웃");
    expect(aborts).toBe(1);
    const logs = readRunLog(pfdir, rep.runId).map((e) => e.message);
    expect(logs.filter((m) => m.includes("agent abort 실패: abort 500"))).toHaveLength(1);
    releaseGate(busyGate);
  }, 30000);
});
