import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcForgeApp } from "../src/app/app.js";
import { runTestSession as runSession, testStack } from "./client-mode.js";
import { readRunLog } from "../src/services/run-log.js";
import { readRunState, writeRunState } from "../src/services/run-state.js";
import {
  findAgent,
  loadAgents,
  resolveAgentModel,
  type AgentsConfig,
} from "../src/services/agents-json.js";
import { parseReport, reportPath } from "../src/services/brief.js";
import { parallelGroups } from "../src/services/parallel-groups.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

// M19-agents: agents.json, brief/report, 실행기(opencode-http/host/none), external MCP 차단, 병렬 그룹.

useTmpCleanup();

const __dirname = dirname(fileURLToPath(import.meta.url));
const COUNT_SERVER = resolve(__dirname, "fixtures/human-count-mcp/server.mjs");
const CAT = [
  { server: "human-count", name: "echo", inputSchema: { type: "object" }, schemaHash: "h" },
];

let root: string;
let pfdir: string;
let server: Server | null = null;
let base = "";
let sessionBodies: Record<string, unknown>[] = [];
let messageBodies: Record<string, unknown>[] = [];

async function startFake(): Promise<void> {
  sessionBodies = [];
  messageBodies = [];
  server = createServer(async (req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const json = (v: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    const body = async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        return {};
      }
    };
    if (p === "/session" && req.method === "POST") {
      sessionBodies.push(await body());
      return json({ id: "ses-fake-1" });
    }
    if (p === "/session/ses-fake-1/message" && req.method === "POST") {
      messageBodies.push(await body());
      return json({});
    }
    if (p === "/session/ses-fake-1/message" || p === "/api/session/ses-fake-1/message") {
      return json([
        { info: { role: "assistant" }, parts: [{ type: "text", text: "fake done" }] },
      ]);
    }
    if (p === "/session/status") return json({});
    if (p === "/session/ses-fake-1/abort") return json({});
    return json({ error: "not found" }, 404);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const addr = server!.address();
  if (!addr || typeof addr === "string") throw new Error("fake listen 실패");
  base = `http://127.0.0.1:${addr.port}`;
}

beforeEach(async () => {
  root = makeTmp("pf-m19ag-");
  pfdir = join(root, ".procforge");
  mkdirSync(pfdir, { recursive: true });
  writeFileSync(
    join(root, "opencode.json"),
    JSON.stringify({ mcp: { "human-count": { type: "local", command: ["node", COUNT_SERVER, join(root, "calls.log")] } } }),
    "utf8",
  );
  await startFake();
});

afterEach(async () => {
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

function writeAgents(cfg: unknown): void {
  writeFileSync(join(pfdir, "agents.json"), JSON.stringify(cfg), "utf8");
}

/** 절차서 하나를 확정한다 (루트 split → 1.1/1.2 leaf, 도구 human-count echo). */
async function seed(app: ProcForgeApp, name: string): Promise<string> {
  const started = await app.core.pfStart({ request: "agent", toolCatalog: CAT as never, params: {} });
  const sid = started.session.id;
  await app.core.pfResolve({
    sessionId: sid,
    nodeId: "1",
    decision: "split",
    children: [{ goal: "a" }, { goal: "b" }],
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

/** state.json 1개를 만들고 실행기 옵션으로 runSession 을 돌린다. */
async function runOnce(
  sid: string,
  name: string,
  opts: { executor?: "opencode-http" | "host" | "none" } = {},
) {
  const runId = `m19-${name}-${Math.floor(Math.random() * 1e9)}`;
  writeRunState(pfdir, {
    version: 1,
    runId,
    sessionId: sid,
    procedure: name,
    procedureDir: join(pfdir, "procedures", name),
    params: {},
    pending: ["1", "1.1", "1.2"],
    done: [],
    supplied: {},
    approved: ["1.1", "1.2"],
    status: "running",
    updatedAt: new Date(0).toISOString(),
  });
  writeFileSync(
    join(pfdir, "runs", runId, "assignees.json"),
    JSON.stringify({ "1.1": { kind: "agent", name: "writer" } }),
    "utf8",
  );
  const rep = await runSession({
    procforgeDir: pfdir,
    projectRoot: root,
    sessionId: sid,
    mode: "live",
    runId,
    procedure: name,
    approvedNodeIds: ["1.1", "1.2"],
    agentBaseUrl: base,
    agentFetch: fetch,
    agentPollMs: 5,
    ...(opts.executor ? { agentExecutor: opts.executor } : {}),
  });
  return { rep, runId };
}

describe("M19-agents agents.json", () => {
  it("loadAgents: 파일 없음 = 빈 구성, inherit 기본", () => {
    const cfg = loadAgents(pfdir);
    expect(cfg.agents).toEqual([]);
    expect(cfg.tierModels).toEqual({ cheap: "inherit", standard: "inherit", best: "inherit" });
  });

  it("loadAgents: 배열 형식 허용, 이름 중복·tierModels 형식 오류는 bad_request", () => {
    writeAgents([{ name: "a", tier: "best" }]);
    expect(loadAgents(pfdir).agents[0]?.name).toBe("a");
    writeAgents({ agents: [{ name: "x" }, { name: "x" }] });
    expect(() => loadAgents(pfdir)).toThrow(/이름 중복/);
    writeAgents({ agents: [], tierModels: { cheap: 3 } });
    expect(() => loadAgents(pfdir)).toThrow(/tierModels/);
  });

  const cfg = (tierModels: Record<string, string>): AgentsConfig => ({
    agents: [],
    tierModels: { cheap: "inherit", standard: "inherit", best: "inherit", ...tierModels },
  });

  it("tier→모델 결정: profile.model > tierModels > inherit", () => {
    const c = cfg({ best: "t/best", standard: "t/std" });
    const sessionModel = { providerID: "s", modelID: "session" };
    const p = { name: "a", role: "", systemPrompt: "", tier: "best" as const, permission: "ask" as const };
    expect(resolveAgentModel(c, { ...p, model: "human/pick" }, sessionModel)).toEqual({
      model: { providerID: "human", modelID: "pick" },
      source: "profile",
    });
    expect(resolveAgentModel(c, p, sessionModel)).toEqual({
      model: { providerID: "t", modelID: "best" },
      source: "tier",
    });
    expect(resolveAgentModel(c, { ...p, tier: "cheap" }, sessionModel)).toEqual({
      model: sessionModel,
      source: "inherit",
    });
    expect(resolveAgentModel(c, { ...p, tier: "cheap" })).toEqual({ source: "inherit" });
    // 잘못된 model 문자열은 무시하고 tier로
    expect(resolveAgentModel(c, { ...p, model: "nope" }, sessionModel).source).toBe("tier");
  });
});

describe("M19-agents brief/report + opencode-http", () => {
  it("brief 파일 내용과 report 기록(executor/model/source)", async () => {
    writeAgents({
      agents: [
        { name: "writer", role: "문서 작성자", systemPrompt: "정확하게 쓴다.", tier: "standard", permission: "read" },
      ],
      tierModels: { standard: "fake/model-x" },
    });
    const app = mkApp();
    const sid = await seed(app, "m19-brief");
    const { rep, runId } = await runOnce(sid, "m19-brief");
    expect(rep.results.find((x) => x.nodeId === "1.1")?.status).toBe("pass");
    const runDir = join(pfdir, "runs", runId);
    const brief = readFileSync(join(runDir, "briefs", "1.1.md"), "utf8");
    expect(brief).toContain("## 역할");
    expect(brief).toContain("문서 작성자");
    expect(brief).toContain("정확하게 쓴다.");
    expect(brief).toContain("## 완료 조건");
    expect(brief).toContain("## Report");
    expect(brief).toContain(reportPath(runDir, "1.1").replace(/\\/g, "\\"));
    const repText = readFileSync(reportPath(runDir, "1.1"), "utf8");
    const parsed = parseReport(repText);
    expect(parsed.meta.executor).toBe("opencode-http");
    expect(parsed.meta.model).toBe("fake/model-x");
    expect(parsed.meta.source).toBe("direct");
    expect(parsed.body).toContain("fake done");
    const logs = readRunLog(pfdir, runId).map((e) => e.message);
    expect(logs.some((m) => m.includes("agent 실행: executor=opencode-http model=fake/model-x source=direct"))).toBe(true);
  }, 60000);

  it("opencode-http: model·system·agent·permission 을 서버로 전달", async () => {
    writeAgents({
      agents: [
        { name: "writer", role: "r", systemPrompt: "SYS-PROMPT", tier: "cheap", permission: "read", opencodeAgent: "my-agent" },
      ],
      tierModels: { cheap: "fake/cheap-x" },
    });
    const app = mkApp();
    const sid = await seed(app, "m19-http");
    await runOnce(sid, "m19-http");
    expect(sessionBodies).toHaveLength(1);
    expect(sessionBodies[0]?.permission).toEqual([
      { permission: "read", pattern: "*", action: "allow" },
      { permission: "grep", pattern: "*", action: "allow" },
      { permission: "glob", pattern: "*", action: "allow" },
      { permission: "list", pattern: "*", action: "allow" },
    ]);
    expect(messageBodies).toHaveLength(1);
    expect(messageBodies[0]?.agent).toBe("my-agent");
    expect(messageBodies[0]?.model).toEqual({ providerID: "fake", modelID: "cheap-x" });
    expect(messageBodies[0]?.system).toBe("SYS-PROMPT");
  }, 60000);
});

describe("M19-agents host 실행기 왕복", () => {
  it("need_agent → report 작성 → supply → pass (source=reported)", async () => {
    writeAgents({ agents: [{ name: "writer", role: "작성", systemPrompt: "", tier: "best" }] });
    const app = mkApp();
    const sid = await seed(app, "m19-host");
    const runId = `m19-host-${Math.floor(Math.random() * 1e9)}`;
    writeRunState(pfdir, {
      version: 1, runId, sessionId: sid, procedure: "m19-host",
      procedureDir: join(pfdir, "procedures", "m19-host"),
      params: {}, pending: ["1", "1.1", "1.2"], done: [], supplied: {}, approved: ["1.1", "1.2"],
      status: "running", updatedAt: new Date(0).toISOString(),
    });
    writeFileSync(join(pfdir, "runs", runId, "assignees.json"), JSON.stringify({ "1.1": { kind: "agent", name: "writer" } }), "utf8");
    writeFileSync(join(pfdir, "settings.json"), JSON.stringify({ executor: "host" }), "utf8");
    try {
      const step = await app.runStep(runId);
      expect(step.kind).toBe("need_agent");
      const payload = step as { nodeId: string; briefPath: string; reportPath: string; role: string; tier: string };
      expect(payload.nodeId).toBe("1.1");
      expect(payload.role).toBe("작성");
      expect(payload.tier).toBe("best");
      expect(existsSync(payload.briefPath)).toBe(true);
      // pf_run_next 도 같은 대기를 그대로 돌려준다.
      const again = await app.runNext({ runId });
      expect(again.kind).toBe("need_agent");
      // report 없이 supply → 실패
      await expect(app.runSupply({ runId, nodeId: "1.1", value: true })).rejects.toThrow(/report 검사 실패/);
      // host 가 report 작성
      mkdirSync(dirname(payload.reportPath), { recursive: true });
      writeFileSync(payload.reportPath, "<!-- executor: host · model: inherit · source: reported -->\n\n요약: 끝냈다.\n근거: 테스트.\n", "utf8");
      const done = await app.runSupply({ runId, nodeId: "1.1", value: true });
      expect(["done", "need_approval", "need_agent"]).toContain(done.kind);
      const st = readRunState(pfdir, runId)!;
      expect(st.done).toContain("1.1");
    } finally {
      writeFileSync(join(pfdir, "settings.json"), JSON.stringify({}), "utf8");
    }
  }, 60000);
});

describe("M19-agents external MCP 차단", () => {
  it("pf_run_supply(value=true) external 승인은 conflict, 사람 채널(CLI runApprove)은 허용", async () => {
    const app = mkApp();
    // external leaf 를 가진 절차서를 직접 만든다.
    const name = "m19-ext";
    const dir = join(pfdir, "procedures", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "procedure.json"),
      JSON.stringify({
        format: "procforge-procedure", version: 1, name, sourceSession: "t",
        createdAt: new Date(0).toISOString(), params: {}, toolCatalog: [],
        nodes: [
          { id: "1", parentId: null, goal: "전체", depth: 0, dependsOn: [], children: ["1.1"], sideEffect: "none", constraints: [] },
          { id: "1.1", parentId: "1", goal: "발송", depth: 1, dependsOn: [], children: [], tool: { server: "human-count", name: "echo", schemaHash: "h" }, sideEffect: "external", constraints: [] },
        ],
      }),
      "utf8",
    );
    const started = await app.runStart({ procedure: name });
    const step = await app.runStep(started.runId);
    expect(step.kind).toBe("need_approval");
    await expect(
      app.runSupply({ runId: started.runId, nodeId: "1.1", value: true }),
    ).rejects.toThrow(/외부 영향 단계는 사람 화면에서 승인해야 합니다/);
    // 사람 채널: CLI approve 경로는 그대로 동작한다.
    const approved = await app.runApprove({ runId: started.runId, nodeId: "1.1", approved: true });
    expect(approved.approved).toBe(true);
  }, 60000);
});

describe("M19-agents 병렬 그룹", () => {
  it("독립 단계만 같은 그룹, 상한 3, 의존은 다른 그룹", () => {
    const steps = [
      { id: "a" },
      { id: "b" },
      { id: "c" },
      { id: "d" },
      { id: "e", dependsOn: ["a"] },
      { id: "f", dependsOn: ["b", "c"] },
    ];
    const groups = parallelGroups(steps);
    expect(groups[0]).toEqual(["a", "b", "c"]);
    // a,b,c 가 끝난 뒤 d,e,f 는 서로 독립이라 같은 그룹이 된다.
    expect(groups[1]).toEqual(["d", "e", "f"]);
    const pos = new Map<string, number>();
    groups.forEach((g, i) => g.forEach((id) => pos.set(id, i)));
    for (const s of steps) {
      for (const d of s.dependsOn ?? []) {
        expect(pos.get(s.id)! > pos.get(d)!, `${s.id} 는 ${d} 뒤`).toBe(true);
      }
    }
    for (const g of groups) expect(g.length).toBeLessThanOrEqual(3);
  });

  it("전이 의존도 같은 그룹에 넣지 않는다", () => {
    const groups = parallelGroups([{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }]);
    expect(groups).toEqual([["a"], ["b"], ["c"]]);
  });
});

describe("M19 저장소 폴더는 스냅샷 비교에서 제외", () => {
  it("proof 저장소의 runner 쓰기를 'run fs 밖 변경'으로 오탐하지 않는다", async () => {
    const proofDir = join(root, "proof");
    const procDir = join(proofDir, "procedures", "script-demo");
    mkdirSync(join(procDir, "scripts"), { recursive: true });
    writeFileSync(
      join(procDir, "scripts", "w.py"),
      "import json\nopen('out.txt','w').write('x')\nprint(json.dumps({'summary':'ok'}))\n",
      "utf8",
    );
    writeFileSync(
      join(procDir, "procedure.json"),
      JSON.stringify({
        format: "procforge-procedure",
        version: 1,
        name: "script-demo",
        sourceSession: "t",
        createdAt: new Date(0).toISOString(),
        params: {},
        toolCatalog: [{ server: "opencode", name: "write", inputSchema: {}, schemaHash: "h" }],
        nodes: [
          {
            id: "1",
            parentId: null,
            goal: "스크립트 실행",
            depth: 0,
            dependsOn: [],
            children: [],
            tool: { server: "opencode", name: "write", schemaHash: "h" },
            args: { path: { kind: "script", file: "scripts/w.py" } },
            sideEffect: "local_write",
            constraints: [],
          },
        ],
      }),
      "utf8",
    );
    const { client } = testStack(proofDir);
    const app = new ProcForgeApp({ core: client, procforgeDir: proofDir, projectRoot: root });
    const started = await app.runStart({ procedure: "script-demo" });
    const step = await app.runStep(started.runId);
    expect(step.kind).toBe("done");
  }, 60000);
});
