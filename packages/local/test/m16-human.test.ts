import { describe, it, expect, beforeEach } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcForgeApp } from "../src/app/app.js";
import { createUiServer } from "../src/app/ui-server.js";
import { testStack } from "./client-mode.js";
import { readRunState } from "../src/services/run-state.js";
import { readNodeEvents } from "../src/services/node-log.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

useTmpCleanup();

const __dirname = dirname(fileURLToPath(import.meta.url));
const COUNT_SERVER = resolve(__dirname, "fixtures/human-count-mcp/server.mjs");
const CAT = [
  { server: "human-count", name: "echo", inputSchema: { type: "object" }, schemaHash: "h" },
];

let root: string;
let pfdir: string;
let counter: string;

beforeEach(() => {
  root = makeTmp("pf-human-");
  pfdir = join(root, ".procforge");
  mkdirSync(pfdir, { recursive: true });
  counter = join(root, "calls.log");
  writeFileSync(
    join(root, "opencode.json"),
    JSON.stringify({
      mcp: { "human-count": { type: "local", command: ["node", COUNT_SERVER, counter] } },
    }),
    "utf8",
  );
});

async function mkApp() {
  const { client } = testStack(pfdir);
  return new ProcForgeApp({ core: client, procforgeDir: pfdir, projectRoot: root });
}

async function mkProcedure(app: ProcForgeApp, name: string, external = false) {
  const started = await app.core.pfStart({
    request: "human",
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
      tool: { server: "human-count", name: "echo" },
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
      tool: { server: "human-count", name: "echo" },
      argSpecs: { note: { kind: "fixed", value: "hi" } } as never,
      ...(external ? { sideEffect: "external" as const } : {}),
    });
  }
  await app.finalize({ sessionId: sid, name });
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

async function expectConflict(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (e) {
    if ((e as { code?: unknown }).code === "conflict" || /conflict/.test(String(e))) return;
    throw e;
  }
  throw new Error("expected conflict");
}

describe("M16-2 human 할 일", () => {
  it("① human 할 일에서 멈춤: API waiting, reason need_human, 도구 호출 0회", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-wait");
    await app.saveAssignees({
      procedure: "m16-human-wait",
      assignees: { "1.1": { kind: "human" } },
    });
    const run = await app.uiRun({ procedure: "m16-human-wait", params: {} });
    expect((await waitStatus(run.runId, "suspended"))?.status).toBe("suspended");
    const nodes = (await app.listRunNodes({ runId: run.runId })).nodes;
    expect(nodes.find((n) => n.nodeId === "1.1")).toMatchObject({
      status: "waiting",
      reason: "need_human",
    });
    expect(toolCalls()).toBe(0);
  }, 60000);

  it("② 통과 제출 → 이어서 진행 → run done, 그 할 일 pass", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-pass");
    await app.saveAssignees({
      procedure: "m16-human-pass",
      assignees: { "1.1": { kind: "human" } },
    });
    const run = await app.uiRun({ procedure: "m16-human-pass", params: {} });
    await waitStatus(run.runId, "suspended");
    expect(await app.submitFeedback({
      runId: run.runId,
      nodeId: "1.1",
      verdict: "pass",
      text: "좋습니다",
    })).toEqual({ ok: true });
    expect((await waitStatus(run.runId, "done"))?.status).toBe("done");
    expect((await app.listRunNodes({ runId: run.runId })).nodes.find((n) => n.nodeId === "1.1")?.status).toBe("pass");
  }, 60000);

  it("③ 반려 제출 → 그 할 일 fail(detail 사람 반려), run failed", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-reject");
    await app.saveAssignees({
      procedure: "m16-human-reject",
      assignees: { "1.1": { kind: "human" } },
    });
    const run = await app.uiRun({ procedure: "m16-human-reject", params: {} });
    await waitStatus(run.runId, "suspended");
    await app.submitFeedback({
      runId: run.runId,
      nodeId: "1.1",
      verdict: "reject",
      text: "다시 해주세요",
    });
    expect((await waitStatus(run.runId, "failed"))?.status).toBe("failed");
    const nodes = (await app.listRunNodes({ runId: run.runId })).nodes;
    const node = nodes.find((n) => n.nodeId === "1.1");
    expect(node?.status).toBe("fail");
    expect(node?.detail).toContain("사람 반려: 다시 해주세요");
  }, 60000);

  it("④ 중복 제출 conflict, 기다리지 않는 할 일 제출 conflict", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-conflict");
    await app.saveAssignees({
      procedure: "m16-human-conflict",
      assignees: { "1.1": { kind: "human" } },
    });
    const run = await app.uiRun({ procedure: "m16-human-conflict", params: {} });
    await waitStatus(run.runId, "suspended");
    await app.submitFeedback({ runId: run.runId, nodeId: "1.1", verdict: "pass", text: "ok" });
    await expectConflict(
      app.submitFeedback({ runId: run.runId, nodeId: "1.1", verdict: "pass", text: "again" }),
    );
    await expectConflict(
      app.submitFeedback({ runId: run.runId, nodeId: "1.2", verdict: "pass", text: "no" }),
    );
  }, 60000);

  it("⑤ 기다리는 중 취소 → node_end cancelled, API cancelled", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-cancel");
    await app.saveAssignees({
      procedure: "m16-human-cancel",
      assignees: { "1.1": { kind: "human" } },
    });
    const run = await app.uiRun({ procedure: "m16-human-cancel", params: {} });
    await waitStatus(run.runId, "suspended");
    await app.uiRunCancel({ runId: run.runId });
    expect((await waitStatus(run.runId, "cancelled"))?.status).toBe("cancelled");
    const events = readNodeEvents(pfdir, run.runId).filter((x) => x.event.nodeId === "1.1");
    expect(events.map((x) => x.event.kind)).toEqual(["node_start", "node_wait", "node_end"]);
    expect(events.at(-1)?.event).toMatchObject({ kind: "node_end", status: "cancelled" });
    expect((await app.listRunNodes({ runId: run.runId })).nodes.find((n) => n.nodeId === "1.1")?.status).toBe("cancelled");
  }, 60000);

  it("⑥ 저장(PUT) 후 새 run이 human으로 동작 + procedure.json hash 불변 + 승인 유효", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-save");
    const procFile = join(pfdir, "procedures", "m16-human-save", "procedure.json");
    const before = readFileSync(procFile, "utf8");
    const approvalsFile = join(pfdir, "approvals.json");
    const approvalsBefore = existsSync(approvalsFile) ? readFileSync(approvalsFile, "utf8") : "";
    const saved = await app.saveAssignees({
      procedure: "m16-human-save",
      assignees: { "1.1": { kind: "human" } },
    });
    expect(saved).toEqual({ saved: true, assignees: { "1.1": { kind: "human" } } });
    expect(readFileSync(procFile, "utf8")).toBe(before);
    expect(existsSync(approvalsFile) ? readFileSync(approvalsFile, "utf8") : "").toBe(approvalsBefore);
    const run = await app.uiRun({ procedure: "m16-human-save", params: {} });
    expect((await waitStatus(run.runId, "suspended"))?.status).toBe("suspended");
    expect((await app.listRunNodes({ runId: run.runId })).nodes.find((n) => n.nodeId === "1.1")?.status).toBe("waiting");
  }, 60000);

  it("⑦ agent 담당 → 시작 거부(메시지 일치)", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-agent");
    writeFileSync(
      join(pfdir, "procedures", "m16-human-agent", "assignees.json"),
      JSON.stringify({ "1.1": { kind: "agent", name: "build" } }),
      "utf8",
    );
    await expect(app.uiRun({ procedure: "m16-human-agent", params: {} })).rejects.toThrow(
      /agent 담당은 아직 지원하지 않음\(M16-6\)/,
    );
  }, 60000);

  it("⑧ HTTP 경유 feedback 1회(실제 라우트)", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-http");
    await app.saveAssignees({
      procedure: "m16-human-http",
      assignees: { "1.1": { kind: "human" } },
    });
    const run = await app.uiRun({ procedure: "m16-human-http", params: {} });
    await waitStatus(run.runId, "suspended");
    const srv = await createUiServer({ app });
    try {
      const res = await fetch(`${srv.url}/api/runs/${run.runId}/nodes/1.1/feedback`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-procforge-token": srv.token },
        body: JSON.stringify({ verdict: "pass", text: "http" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect((await waitStatus(run.runId, "done"))?.status).toBe("done");
    } finally {
      await srv.close();
    }
  }, 60000);

  it("⑨ 대기 중 PUT 저장은 실행 스냅샷에 영향 없음(1.2 tool 호출 1회)", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-snapshot");
    await app.saveAssignees({
      procedure: "m16-snapshot",
      assignees: { "1.1": { kind: "human" }, "1.2": { kind: "tool" } },
    });
    const run = await app.uiRun({ procedure: "m16-snapshot", params: {} });
    expect((await waitStatus(run.runId, "suspended"))?.status).toBe("suspended");
    await app.saveAssignees({
      procedure: "m16-snapshot",
      assignees: { "1.1": { kind: "human" }, "1.2": { kind: "human" } },
    });
    await app.submitFeedback({ runId: run.runId, nodeId: "1.1", verdict: "pass", text: "go" });
    expect((await waitStatus(run.runId, "done"))?.status).toBe("done");
    expect(toolCalls()).toBe(1);
    expect((await app.listRunNodes({ runId: run.runId })).nodes.find((n) => n.nodeId === "1.2")?.assignee).toEqual({ kind: "tool" });
  }, 60000);

  it("⑩ 승인 대기 run에 피드백 제출 → conflict, 파일 생성 0", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-approval-wait", true);
    const run = await app.uiRun({ procedure: "m16-approval-wait", params: {} });
    expect((await waitStatus(run.runId, "suspended"))?.status).toBe("suspended");
    await expectConflict(
      app.submitFeedback({ runId: run.runId, nodeId: "1.1", verdict: "pass", text: "no" }),
    );
    expect(existsSync(join(pfdir, "runs", run.runId, "feedback"))).toBe(false);
  }, 60000);

  it("⑪ 토큰 없이 PUT/feedback → 401, 파일 생성 0", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-no-token");
    await app.saveAssignees({
      procedure: "m16-no-token",
      assignees: { "1.1": { kind: "human" } },
    });
    const run = await app.uiRun({ procedure: "m16-no-token", params: {} });
    await waitStatus(run.runId, "suspended");
    const srv = await createUiServer({ app });
    try {
      const fb = await fetch(`${srv.url}/api/runs/${run.runId}/nodes/1.1/feedback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verdict: "pass" }),
      });
      expect(fb.status).toBe(401);
      const put = await fetch(`${srv.url}/api/procedures/m16-no-token/assignees`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ assignees: { "1.1": { kind: "tool" } } }),
      });
      expect(put.status).toBe(401);
      expect(
        JSON.parse(
          readFileSync(join(pfdir, "procedures", "m16-no-token", "assignees.json"), "utf8"),
        ) as unknown,
      ).toEqual({ "1.1": { kind: "human" } });
      expect(existsSync(join(pfdir, "runs", run.runId, "feedback"))).toBe(false);
      expect(existsSync(join(pfdir, "procedures", "m16-approval-wait", "assignees.json"))).toBe(false);
    } finally {
      await srv.close();
    }
  }, 60000);

  it("⑫ need_human 승인 거부 + pf_run_next 안내문", async () => {
    const app = await mkApp();
    await mkProcedure(app, "m16-human-next");
    await app.saveAssignees({
      procedure: "m16-human-next",
      assignees: { "1.1": { kind: "human" } },
    });
    const run = await app.uiRun({ procedure: "m16-human-next", params: {} });
    await waitStatus(run.runId, "suspended");
    await expectConflict(
      app.runApprove({ runId: run.runId, nodeId: "1.1", approved: true }),
    );
    await expect(
      app.uiRunApprove({
        runId: run.runId,
        nodeId: "1.1",
        approvalHash: "x",
        approved: true,
        expectedRevision: 0,
      }),
    ).rejects.toThrow(/사람 대기 할 일은 승인 대상이 아님/);
    const next = await app.runNext({ runId: run.runId });
    if (next.kind !== "need_human") throw new Error(`need_human 아님: ${next.kind}`);
    expect(next.instruction).toContain(`/api/runs/${run.runId}/nodes/1.1/feedback`);
  }, 60000);
});
