import { describe, it, expect, beforeEach } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProcForgeApp } from "../src/app/app.js";
import { buildServer, TOOL_NAMES, PROOF_RULE } from "../src/server.js";
import { readRunLog } from "../src/services/run-log.js";
import { readRunState } from "../src/services/run-state.js";
import { testStack } from "./client-mode.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

// M19-fix: F1 baseUrl 경고, F2 bash+script 불일치 수정 왕복, F3 규칙·hint 문구.

useTmpCleanup();

let root: string;
let pfdir: string;
let app: ProcForgeApp;

const CAT = [
  { server: "opencode", name: "bash", inputSchema: { type: "object" }, schemaHash: "h" },
];

beforeEach(() => {
  root = makeTmp("pf-m19fix-");
  pfdir = join(root, ".procforge");
  const { client } = testStack(pfdir);
  app = new ProcForgeApp({ core: client, procforgeDir: pfdir, projectRoot: root });
});

async function linked() {
  const server = buildServer({ app, procforgeDir: pfdir });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test", version: "0.0.0" });
  await server.connect(st);
  await mcp.connect(ct);
  return {
    mcp,
    close: async () => {
      await mcp.close();
      await server.close();
    },
  };
}

function textOf(r: unknown): string {
  return (r as { content: { text: string }[] }).content[0]!.text;
}

async function callOk(mcp: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await mcp.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name}: ${textOf(r)}`);
  return r.structuredContent as Record<string, unknown>;
}

describe("M19-fix F1 baseUrl 미설정 경고", () => {
  function writeScriptProcedure(name: string): void {
    const dir = join(pfdir, "procedures", name);
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts", "w.py"), "import json\nprint(json.dumps({'summary':'ok'}))\n");
    writeFileSync(
      join(dir, "procedure.json"),
      JSON.stringify({
        format: "procforge-procedure",
        version: 1,
        name,
        sourceSession: "t",
        createdAt: new Date(0).toISOString(),
        params: {},
        toolCatalog: [{ server: "opencode", name: "write", inputSchema: {}, schemaHash: "h" }],
        nodes: [
          {
            id: "1",
            parentId: null,
            goal: "스크립트",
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
    );
  }

  it("settings 에 baseUrl 이 없으면 log·STATUS.md 에 1줄, 있으면 없음", async () => {
    writeScriptProcedure("warn-demo");
    const first = await app.runStart({ procedure: "warn-demo" });
    await app.runStep(first.runId);
    const logs = readRunLog(pfdir, first.runId).map((e) => e.message);
    expect(logs.filter((m) => m === "opencode 주소 미설정 — 기본 5552 사용")).toHaveLength(1);
    const md = readFileSync(join(pfdir, "runs", first.runId, "STATUS.md"), "utf8");
    expect(md).toContain("opencode 주소 미설정 — 기본 5552 사용");

    writeFileSync(
      join(pfdir, "settings.json"),
      JSON.stringify({ llm: { provider: "opencode", baseUrl: "http://127.0.0.1:5553" } }),
    );
    const second = await app.runStart({ procedure: "warn-demo" });
    await app.runStep(second.runId);
    const logs2 = readRunLog(pfdir, second.runId).map((e) => e.message);
    expect(logs2.some((m) => m.includes("opencode 주소 미설정"))).toBe(false);
    const md2 = readFileSync(join(pfdir, "runs", second.runId, "STATUS.md"), "utf8");
    expect(md2).not.toContain("opencode 주소 미설정");
  }, 60000);
});

describe("M19-fix F2 MCP 분해 → finalize → run → done 왕복", () => {
  it("bash+script 로 확정한 leaf 가 live run 에서 실행된다", async () => {
    const { mcp, close } = await linked();
    try {
      const started = await callOk(mcp, "pf_start", { request: "fix roundtrip", toolCatalog: CAT });
      const sid = started.sessionId as string;
      await callOk(mcp, "pf_next", { sessionId: sid });
      await callOk(mcp, "pf_report", {
        sessionId: sid,
        nodeId: "1",
        tool: { server: "opencode", name: "bash" },
        args: { command: "python scripts/1.py" },
        resultSummary: "ok",
        selfVerdict: "pass",
        selfReason: "ok",
      });
      // F3 hint: allowBash 없이 bash 는 거부 + 구체 hint.
      const bad = await mcp.callTool({
        name: "pf_confirm_leaf",
        arguments: {
          sessionId: sid,
          nodeId: "1",
          tool: { server: "opencode", name: "bash" },
          argSpecs: { command: { kind: "fixed", value: "python scripts/1.py" } },
        },
      });
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toContain("allowBash:true");
      expect(textOf(bad)).toContain('"kind":"script"');
      // 스크립트 인자 + allowBash 로 확정 (실사용에서 모델이 한 그대로).
      await callOk(mcp, "pf_confirm_leaf", {
        sessionId: sid,
        nodeId: "1",
        tool: { server: "opencode", name: "bash" },
        argSpecs: { command: { kind: "script", file: "scripts/1.py", runtime: "python" } },
        allowBash: true,
      });
      // finalize 는 projectRoot 기준 스크립트 파일을 요구한다 (절차서로 복사된다).
      mkdirSync(join(root, "scripts"), { recursive: true });
      writeFileSync(
        join(root, "scripts", "1.py"),
        "import json\nopen('out.txt','w').write('x')\nprint(json.dumps({'summary':'ok'}))\n",
      );
      const fin = await callOk(mcp, "pf_finalize", { sessionId: sid, name: "m19fix-roundtrip" });
      expect(fin.name).toBe("m19fix-roundtrip");
      const run = await callOk(mcp, "pf_run_start", { procedure: "m19fix-roundtrip" });
      const runId = run.runId as string;
      const step = await callOk(mcp, "pf_run_next", { runId });
      expect(step.kind).toBe("done");
      expect(readRunState(pfdir, runId)?.status).toBe("done");
    } finally {
      await close();
    }
  }, 120000);
});

describe("M19-fix F3 규칙 문구", () => {
  it("pf_find·pf_run_start 설명에 핵심 규칙이 들어 있다", async () => {
    const { mcp, close } = await linked();
    try {
      const { tools } = await mcp.listTools();
      expect(tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
      for (const name of ["pf_find", "pf_run_start"]) {
        const d = tools.find((t) => t.name === name)?.description ?? "";
        expect(d, name).toContain(PROOF_RULE);
        expect(d, name).toContain("사용자 확인");
        expect(d, name).toContain("직접 대신하지 말고");
      }
    } finally {
      await close();
    }
  });
});
