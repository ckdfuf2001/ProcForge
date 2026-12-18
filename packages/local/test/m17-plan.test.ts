import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app/bootstrap.js";
import { testStack } from "./client-mode.js";
import { ProcForgeApp } from "../src/app/app.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

useTmpCleanup();

let root: string;
let pfdir: string;
let server: Server | null = null;
let base = "";
let modelSeen = "";
let aborts = 0;
let mode: "ok" | "badjson" | "fail" | "fenced" | "surround" | "formatempty" | "freelimit" = "ok";
let busy = false;
let msgGets = 0;
let postBodies: string[] = [];
let pendingPermissions: { id: string; sessionID: string }[] = [];
let pendingQuestions: { id: string; sessionID: string; questions: { options: { label: string }[] }[] }[] = [];
let permissionReplies = 0;
let questionReplies = 0;

const TREE = {
  goal: "날짜 쓰기",
  children: [
    { goal: "파일 쓰기", assignee: { kind: "tool" } },
    { goal: "확인", assignee: { kind: "tool" } },
  ],
};

beforeEach(async () => {
  root = makeTmp("pf-plan-");
  pfdir = join(root, ".procforge");
  mkdirSync(pfdir, { recursive: true });
  mode = "ok";
  busy = false;
  aborts = 0;
  modelSeen = "";
  msgGets = 0;
  postBodies = [];
  pendingPermissions = [];
  pendingQuestions = [];
  permissionReplies = 0;
  questionReplies = 0;
  server = createServer(async (req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const json = (v: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(v));
    };
    if (p === "/session") return json({ id: "ses-plan-1" });
    if (p === "/permission") return json(pendingPermissions);
    if (p.startsWith("/permission/") && p.endsWith("/reply") && req.method === "POST") {
      permissionReplies += 1;
      pendingPermissions = pendingPermissions.filter((x) => !p.includes(x.id));
      return json({});
    }
    if (p === "/question") return json(pendingQuestions);
    if (p.startsWith("/question/") && p.endsWith("/reply") && req.method === "POST") {
      questionReplies += 1;
      pendingQuestions = pendingQuestions.filter((x) => !p.includes(x.id));
      return json({});
    }
    if (p === "/session/ses-plan-1/message" && req.method === "POST") {
      postBodies.push(text);
      try {
        const b = JSON.parse(text) as { model?: { providerID?: string; modelID?: string } };
        if (b.model) modelSeen = `${b.model.providerID}/${b.model.modelID}`;
      } catch {
        // 무시
      }
      return json({});
    }
    if (p === "/session/ses-plan-1/message" || p === "/api/session/ses-plan-1/message") {
      if (mode === "fail") {
        return json([{ info: { role: "assistant" }, parts: [{ type: "text", text: "실패 응답" }] }]);
      }
      if (mode === "badjson") {
        return json([{ info: { role: "assistant" }, parts: [{ type: "text", text: "그냥 문장입니다" }] }]);
      }
      if (mode === "fenced") {
        return json([
          {
            info: { role: "assistant" },
            parts: [
              {
                type: "text",
                text: "참고 {설명} 입니다.\n```json\n" + JSON.stringify(TREE, null, 2) + "\n```",
              },
            ],
          },
        ]);
      }
      if (mode === "formatempty") {
        msgGets += 1;
        return msgGets === 1
          ? json([{ info: { role: "assistant" }, parts: [] }])
          : json([{ info: { role: "assistant" }, parts: [{ type: "text", text: JSON.stringify(TREE) }] }]);
      }
      if (mode === "surround") {
        return json([
          {
            info: { role: "assistant" },
            parts: [
              {
                type: "text",
                text: `설명을 먼저 씁니다.\n${JSON.stringify(TREE)}\n그리고 뒤 설명 {중괄호} 포함.`,
              },
            ],
          },
        ]);
      }
      return json([
        { info: { role: "assistant" }, parts: [{ type: "text", text: JSON.stringify(TREE) }] },
      ]);
    }
    if (p === "/session/ses-plan-1/abort") {
      aborts += 1;
      return json({});
    }
    if (p === "/session/status") {
      if (mode === "freelimit") {
        return json({
          "ses-plan-1": {
            type: "retry",
            message: "Free usage exceeded, subscribe to Go",
            action: { reason: "free_tier_limit" },
          },
        });
      }
      return json(busy ? { "ses-plan-1": { type: "busy" } } : {});
    }
    return json({});
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const addr = server!.address();
  if (!addr || typeof addr === "string") throw new Error("listen failed");
  base = `http://127.0.0.1:${addr.port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server!.close(() => r()));
  server = null;
});

function mkApp(): ProcForgeApp {
  const { app } = createApp({ procforgeDir: pfdir, projectRoot: root });
  return app;
}

async function waitStatus(app: ProcForgeApp, planId: string): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const rec = await app.getPlan({ planId });
    if (rec.status !== "running") return rec.status;
    await new Promise((r) => setTimeout(r, 50));
  }
  return "running";
}

describe("M17-2 plan", () => {
  it("정상 JSON으로 ready + 모델 전달", async () => {
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("ready");
    const rec = await app.getPlan({ planId });
    expect(rec.tree?.goal).toBe("날짜 쓰기");
    expect(modelSeen).toBe("opencode/build-max");
  }, 30000);

  it("깨진 JSON 후 재요청 성공", async () => {
    // 첫 응답만 깨진 JSON, 두 번째는 정상 (서버가 호출 횟수로 분기)
    let count = 0;
    const old = server!;
    await new Promise<void>((r) => old.close(() => r()));
    server = createServer((req, res) => {
      const p = new URL(req.url ?? "/", "http://x").pathname;
      res.writeHead(200, { "content-type": "application/json" });
      const end = (v: unknown) => res.end(JSON.stringify(v));
      if (p === "/session") return end({ id: "ses-plan-1" });
      if (p === "/session/ses-plan-1/message" && req.method === "POST") return end({});
      if (p === "/session/ses-plan-1/message" || p === "/api/session/ses-plan-1/message") {
        count += 1;
        const text = count === 1 ? "문장만 있습니다" : JSON.stringify(TREE);
        return end([{ info: { role: "assistant" }, parts: [{ type: "text", text }] }]);
      }
      if (p === "/session/status") return end({});
      return end({});
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const addr = server!.address() as { port: number };
    base = `http://127.0.0.1:${addr.port}`;
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("ready");
    expect(count).toBeGreaterThanOrEqual(2);
  }, 30000);

  it("재요청도 실패면 failed", async () => {
    mode = "badjson";
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("failed");
    const rec = await app.getPlan({ planId });
    expect(rec.error).toContain("계획 생성 실패");
  }, 30000);

  it("취소 시 abort 1회", async () => {
    busy = true;
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    for (let i = 0; i < 100 && !(await app.getPlan({ planId })).sessionId; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await app.cancelPlan({ planId });
    expect(aborts).toBe(1);
    expect((await app.getPlan({ planId })).status).toBe("cancelled");
    busy = false;
  }, 30000);

  it("펜스 포함 응답을 파싱한다", async () => {
    mode = "fenced";
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("ready");
    expect((await app.getPlan({ planId })).tree?.goal).toBe("날짜 쓰기");
  }, 30000);

  it("앞뒤 설명문이 있어도 JSON만 추출한다", async () => {
    mode = "surround";
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("ready");
    expect((await app.getPlan({ planId })).tree?.goal).toBe("날짜 쓰기");
  }, 30000);

  it("format 응답이 비면 무 format으로 1회 재요청해 성공", async () => {
    mode = "formatempty";
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("ready");
    expect(postBodies).toHaveLength(2);
    expect(postBodies[0]).toContain('"format"');
    expect(postBodies[1]).not.toContain('"format"');
  }, 30000);

  it("타임아웃이면 failed + 응답 시간 초과 + 진단 필드", async () => {
    busy = true;
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { generatePlanTree } = await import("../src/services/plan.js");
    const planId = "timeout-plan";
    const rec = {
      planId,
      status: "running" as const,
      request: "hello.txt에 날짜 쓰기",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await generatePlanTree(pfdir, rec, { fetchImpl: fetch, timeoutMs: 50 });
    const raw = JSON.parse(readFileSync(join(pfdir, "plans", `${planId}.json`), "utf8")) as {
      status: string;
      error?: string;
    };
    expect(raw.status).toBe("failed");
    expect(raw.error).toContain("응답 시간 초과");
    const diag = raw as { lastPartTypes?: unknown; sessionStatus?: unknown };
    expect(Array.isArray(diag.lastPartTypes)).toBe(true);
    expect(typeof diag.sessionStatus).toBe("string");
    busy = false;
  }, 30000);

  it("동시 실행은 conflict", async () => {
    busy = true;
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    await expect(app.createPlan({ request: "다른 요청" })).rejects.toMatchObject({ code: "conflict" });
    await app.cancelPlan({ planId });
    busy = false;
  }, 30000);

  it("저장 후 절차서가 생기고 실행 가능", async () => {
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("ready");
    const rec = await app.getPlan({ planId });
    const saved = await app.savePlan({ planId, tree: rec.tree!, name: "date-write" });
    expect(saved.name).toBe("date-write");
    expect(existsSync(join(pfdir, "procedures", "date-write", "procedure.json"))).toBe(true);
    const run = await app.uiRun({ procedure: "date-write", params: {} });
    for (let i = 0; i < 200; i++) {
      const nodes = await app.listRunNodes({ runId: run.runId });
      if (nodes.summary.percent === 100) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const nodes = await app.listRunNodes({ runId: run.runId });
    expect(nodes.summary.percent).toBe(100);
  }, 60000);

  it("무료 한도면 즉시 failed (5초 이내)", async () => {
    mode = "freelimit";
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const t = Date.now();
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("failed");
    expect(Date.now() - t).toBeLessThan(5000);
    expect((await app.getPlan({ planId })).error).toContain("무료 사용 한도 초과");
  }, 30000);

  it("permission은 거절하고 계속한다", async () => {
    pendingPermissions = [{ id: "per1", sessionID: "ses-plan-1" }];
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("ready");
    expect(permissionReplies).toBe(1);
    expect((await app.getPlan({ planId })).permissionRejects).toBe(1);
  }, 30000);

  it("question은 가정하고 진행으로 답한 뒤 계속한다", async () => {
    pendingQuestions = [
      { id: "q1", sessionID: "ses-plan-1", questions: [{ options: [{ label: "가정해서 진행" }] }] },
    ];
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기" });
    expect(await waitStatus(app, planId)).toBe("ready");
    expect(questionReplies).toBe(1);
    expect((await app.getPlan({ planId })).questionAnswers).toBe(1);
  }, 30000);

  it("전달된 model이 settings보다 우선한다", async () => {
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const { planId } = await app.createPlan({ request: "hello.txt에 날짜 쓰기", model: "openrouter/other-model" });
    expect(await waitStatus(app, planId)).toBe("ready");
    expect(modelSeen).toBe("openrouter/other-model");
  }, 30000);
});
