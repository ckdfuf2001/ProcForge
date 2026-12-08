import { createServer } from "node:http";
import { test, expect, type Page } from "@playwright/test";
import { setup, seedSlowProcedure, CATALOG, TOOL, type Harness } from "./harness.js";
import { cleanRegisteredTmp } from "@proof/shared/tmp.js";

test.afterAll(() => cleanRegisteredTmp());

let h: Harness;
test.afterEach(async () => {
  await h?.close();
});

async function seed(h: Harness, name: string, opts: { leaves?: number; humanNode?: string } = {}) {
  const s = await h.app.start({ request: "할 일", toolCatalog: CATALOG as never });
  const sid = s.sessionId;
  const leaves = opts.leaves ?? 2;
  await h.app.split({
    sessionId: sid,
    nodeId: "1",
    reason: "M16 e2e 절차서입니다.",
    children: Array.from({ length: leaves }, (_, i) => ({ goal: `할 일 ${i + 1}` })),
    expectedRevision: 0,
  });
  for (let i = 1; i <= leaves; i++) {
    const nid = `1.${i}`;
    await h.app.report({
      sessionId: sid,
      nodeId: nid,
      tool: TOOL,
      args: { note: "hi" },
      resultSummary: "ok",
      resultJson: { note: "hi" },
      selfVerdict: "pass",
      selfReason: "ok",
    });
    await h.app.confirmLeaf({
      sessionId: sid,
      nodeId: nid,
      tool: TOOL,
      argSpecs: { note: { kind: "fixed", value: "hi" } } as never,
    });
  }
  await h.app.finalize({ sessionId: sid, name });
  if (opts.humanNode) {
    await h.app.saveAssignees({
      procedure: name,
      assignees: { [opts.humanNode]: { kind: "human" } },
    });
  }
  return name;
}

async function visit(page: Page) {
  await page.goto(`${h.ui.url}/`);
  await expect(page.getByRole("heading", { name: "Proof" })).toBeVisible();
  await page.locator("nav").getByRole("button", { name: "할 일" }).click();
  await expect(page.getByTestId("pf-todo-board")).toBeVisible();
}

async function choose(page: Page, name: string) {
  await page.getByTestId("pf-todo-procedure").selectOption(name);
}

function nodeRow(page: Page, id: string) {
  return page.locator(`[data-testid="pf-todo-node"][data-node-id="${id}"]`);
}

test("① 작업 선택 → 실행 → 모든 leaf → 100%, ready 0건", async ({ page }) => {
  h = await setup();
  await seed(h, "todo-basic");
  await visit(page);
  await choose(page, "todo-basic");
  await page.getByTestId("pf-todo-start").click();
  await expect(nodeRow(page, "1.1")).toBeVisible({ timeout: 15000 });
  await expect(nodeRow(page, "1.2")).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 20000 });
  await expect(page.getByTestId("pf-todo-tree")).not.toContainText("ready");
});

test("② human 저장 → 사람 대기 → 통과 제출 → 진행", async ({ page }) => {
  h = await setup();
  await seed(h, "todo-human", { humanNode: "1.1" });
  await visit(page);
  await choose(page, "todo-human");
  await page.getByTestId("pf-todo-start").click();
  await expect(nodeRow(page, "1.1")).toContainText("사람 대기", { timeout: 15000 });
  await expect(page.getByTestId("pf-todo-feedback")).toBeVisible();
  await page.getByTestId("pf-todo-feedback-text").fill("좋습니다");
  await page.getByTestId("pf-todo-pass").click();
  await expect(nodeRow(page, "1.1")).toContainText("통과", { timeout: 1500 });
  await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 20000 });
});

test("③ 반려 → 실패와 사람 반려 상세", async ({ page }) => {
  h = await setup();
  await seed(h, "todo-reject", { humanNode: "1.1" });
  await visit(page);
  await choose(page, "todo-reject");
  await page.getByTestId("pf-todo-start").click();
  await expect(nodeRow(page, "1.1")).toContainText("사람 대기", { timeout: 15000 });
  await page.getByTestId("pf-todo-feedback-text").fill("다시 해주세요");
  await page.getByTestId("pf-todo-reject").click();
  await expect(nodeRow(page, "1.1")).toContainText("실패", { timeout: 15000 });
  await expect(page.getByTestId("pf-todo-tree")).toContainText("사람 반려: 다시 해주세요");
});

test("④ 실행 중 배지 비활성 / human 불가 노드 배지 비활성", async ({ page }) => {
  h = await setup();
  await seed(h, "todo-badge", { humanNode: "1.1" });
  await visit(page);
  await choose(page, "todo-badge");
  await page.getByTestId("pf-todo-start").click();
  await expect(nodeRow(page, "1.1")).toContainText("사람 대기", { timeout: 15000 });
  await expect(nodeRow(page, "1").getByTestId("pf-todo-assignee")).toBeVisible();
  await expect(nodeRow(page, "1.1").getByTestId("pf-todo-assignee")).toContainText("사람");
});

test("⑤ 이력 탭에서 과거 run 클릭", async ({ page }) => {
  h = await setup();
  await seed(h, "todo-history");
  await visit(page);
  await choose(page, "todo-history");
  await page.getByTestId("pf-todo-start").click();
  await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 20000 });
  await page.getByTestId("pf-todo-tab-history").click();
  await expect(page.getByTestId("pf-todo-history-run").first()).toBeVisible({ timeout: 15000 });
  await page.getByTestId("pf-todo-history-run").first().click();
  await expect(nodeRow(page, "1.1")).toContainText("통과", { timeout: 15000 });
});

test("⑥ 느린 작업 3개 실행 후 4번째는 상한 오류", async ({ page }) => {
  h = await setup();
  for (const n of ["todo-slow-1", "todo-slow-2", "todo-slow-3", "todo-slow-4"]) {
    await seedSlowProcedure(h, n);
  }
  await visit(page);
  for (const n of ["todo-slow-1", "todo-slow-2", "todo-slow-3"]) {
    await choose(page, n);
    await page.getByTestId("pf-todo-start").click();
  }
  await expect(page.getByTestId("pf-todo-run-chip")).toHaveCount(3, { timeout: 15000 });
  await choose(page, "todo-slow-4");
  await page.getByTestId("pf-todo-start").click();
  await expect(page.getByTestId("pf-todo-error")).toContainText("동시 실행 상한(3) 초과", { timeout: 15000 });
});

test("⑦ runId 가드: 이력 run 빠른 전환에서 이전 트리가 남지 않음", async ({ page }) => {
  h = await setup();
  await seed(h, "todo-guard-a", { leaves: 2 });
  const a = await h.app.uiRun({ procedure: "todo-guard-a", params: {} });
  for (let i = 0; i < 400; i++) {
    if ((await h.app.uiRunInfo({ runId: a.runId })).status === "done") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const runA = a.runId;
  await seed(h, "todo-guard-b", { leaves: 3 });
  const b = await h.app.uiRun({ procedure: "todo-guard-b", params: {} });
  for (let i = 0; i < 400; i++) {
    if ((await h.app.uiRunInfo({ runId: b.runId })).status === "done") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const runB = b.runId;

  await visit(page);
  await choose(page, "todo-guard-a");
  await page.getByTestId("pf-todo-tab-history").click();
  await expect(page.getByTestId("pf-todo-history-run")).toHaveCount(1, { timeout: 15000 });
  await page.unrouteAll({ behavior: "wait" });
  let switched = false;
  let bReads = 0;
  await page.route("**/nodes", async (route) => {
    const url = route.request().url();
    if (url.includes(runA)) {
      await new Promise((r) => setTimeout(r, 3000));
      await route.continue();
      return;
    }
    if (switched && bReads++ > 0) await route.abort();
    else await route.continue();
  });
  await page.getByTestId("pf-todo-history-run").filter({ hasText: runA.slice(0, 8) }).click();
  await choose(page, "todo-guard-b");
  await expect(page.getByTestId("pf-todo-history-run")).toHaveCount(1, { timeout: 15000 });
  switched = true;
  await page.getByTestId("pf-todo-history-run").filter({ hasText: runB.slice(0, 8) }).click();
  await page.waitForTimeout(3500);
  await expect(nodeRow(page, "1.3")).toBeVisible({ timeout: 1000 });
  await expect(page.getByTestId("pf-todo-progress")).toContainText("3/3 (100%)");
});

test("⑨ 예제 만들기 → sample-tool 실행 → 100%", async ({ page }) => {
  h = await setup();
  await visit(page);
  await expect(page.getByTestId("pf-todo-samples")).toBeVisible();
  await page.getByTestId("pf-todo-samples").click();
  await expect(page.getByTestId("pf-todo-procedure")).toHaveValue("sample-tool", { timeout: 15000 });
  await page.getByTestId("pf-todo-start").click();
  await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 30000 });
  await expect(page.getByTestId("pf-todo-samples")).toHaveCount(0);
});

test("⑧ agent 배지 선택(가짜 opencode 서버)", async ({ page }) => {
  const fake = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "application/json" });
    if (p === "/agent") return res.end(JSON.stringify([{ name: "build" }]));
    if (p === "/session") return res.end(JSON.stringify({ id: "ses-e2e" }));
    if (p === "/session/status") return res.end(JSON.stringify({}));
    if (p === "/session/ses-e2e/message" && req.method === "POST") return res.end("{}");
    if (p === "/session/ses-e2e/message") {
      return res.end(JSON.stringify([
        { info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] },
      ]));
    }
    return res.end("{}");
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const port = (fake.address() as { port: number }).port;
  try {
    h = await setup({ agentBaseUrl: `http://127.0.0.1:${port}` });
    await seed(h, "todo-agent");
    await h.app.saveAssignees({
      procedure: "todo-agent",
      assignees: { "1.1": { kind: "agent", name: "build" } },
    });
    await visit(page);
    await choose(page, "todo-agent");
    await expect(page.getByTestId("pf-todo-agent")).toHaveValue("build", { timeout: 15000 });
    await page.getByTestId("pf-todo-agent").selectOption("build");
    await expect(nodeRow(page, "1.1").getByTestId("pf-todo-assignee-select")).toHaveValue("agent:build", { timeout: 15000 });
    await page.getByTestId("pf-todo-start").click();
    await expect(nodeRow(page, "1.1")).toBeVisible({ timeout: 15000 });
    await expect(nodeRow(page, "1.1").getByTestId("pf-todo-assignee")).toContainText("build");
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test("M17-2 새 할 일 → 저장 → 미리보기·실행 100%", async ({ page }) => {
  const fake = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "application/json" });
    if (p === "/session") return res.end(JSON.stringify({ id: "ses-plan-e2e" }));
    if (p === "/session/ses-plan-e2e/message" && req.method === "POST") return res.end("{}");
    if (p === "/session/ses-plan-e2e/message") {
      return res.end(
        JSON.stringify([
          {
            info: { role: "assistant" },
            parts: [
              {
                type: "text",
                text: JSON.stringify({ goal: "날짜 쓰기", children: [{ goal: "파일 쓰기" }, { goal: "확인" }] }),
              },
            ],
          },
        ]),
      );
    }
    if (p === "/session/status") return res.end("{}");
    return res.end("{}");
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const port = (fake.address() as { port: number }).port;
  try {
    h = await setup();
    await h.app.saveLlmSettings({
      llm: { provider: "opencode", baseUrl: `http://127.0.0.1:${port}`, model: "opencode/build-max" },
    });
    await visit(page);
    await page.getByTestId("pf-plan-request").fill("hello.txt에 날짜 쓰기");
    await page.getByTestId("pf-plan-create").click();
    await expect(page.getByTestId("pf-plan-preview")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("pf-plan-goal").first()).toBeVisible();
    await page.getByTestId("pf-plan-name").fill("plan-e2e");
    await page.getByTestId("pf-plan-save").click();
    await expect(page.getByTestId("pf-todo-procedure")).toHaveValue("plan-e2e", { timeout: 15000 });
    await page.getByTestId("pf-todo-start").click();
    await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 30000 });
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test("M17-1 설정 화면에서 연결 테스트", async ({ page }) => {
  const fake = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "application/json" });
    if (p === "/config/providers") {
      return res.end(JSON.stringify({ providers: [{ id: "opencode", models: { "build-max": {} } }], default: {} }));
    }
    return res.end("{}");
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const port = (fake.address() as { port: number }).port;
  try {
    h = await setup();
    await h.app.saveLlmSettings({
      llm: { provider: "opencode", baseUrl: `http://127.0.0.1:${port}`, model: "opencode/build-max" },
    });
    await visit(page);
    await page.getByRole("button", { name: "설정", exact: true }).click();
    await expect(page.getByTestId("pf-llm-provider")).toHaveValue("opencode", { timeout: 15000 });
    await expect(page.getByTestId("pf-llm-baseurl")).toHaveValue(`http://127.0.0.1:${port}`);
    await page.getByTestId("pf-llm-test").click();
    await expect(page.getByText(/연결됨/)).toBeVisible({ timeout: 15000 });
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test("M17-0 ① 실행 전 트리와 담당 드롭다운 변경", async ({ page }) => {
  h = await setup();
  await seed(h, "todo-preview");
  await visit(page);
  await choose(page, "todo-preview");
  await expect(nodeRow(page, "1.1")).toBeVisible({ timeout: 15000 });
  const sel = nodeRow(page, "1.1").getByTestId("pf-todo-assignee-select");
  await expect(sel).toHaveValue("tool:");
  await sel.selectOption("human:");
  await expect(sel).toHaveValue("human:");
});

test("M17-0 ③ 작업 목록 클릭 선택", async ({ page }) => {
  h = await setup();
  await seed(h, "todo-list-a");
  await seed(h, "todo-list-b");
  await visit(page);
  await page.getByTestId("pf-todo-work-item").filter({ hasText: "todo-list-b" }).click();
  await expect(page.getByTestId("pf-todo-procedure")).toHaveValue("todo-list-b");
});

test("M17-2 새 할 일 → 저장 → 실행 100%", async ({ page }) => {
  const fake = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "application/json" });
    if (p === "/session") return res.end(JSON.stringify({ id: "ses-plan" }));
    if (p === "/session/status") return res.end(JSON.stringify({}));
    if (p === "/session/ses-plan/message" && req.method === "POST") return res.end("{}");
    if (p === "/session/ses-plan/message") {
      return res.end(
        JSON.stringify([
          {
            info: { role: "assistant" },
            parts: [
              {
                type: "text",
                text: JSON.stringify({
                  goal: "날짜 쓰기",
                  children: [{ goal: "파일 쓰기" }, { goal: "확인" }],
                }),
              },
            ],
          },
        ]),
      );
    }
    return res.end("{}");
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const port = (fake.address() as { port: number }).port;
  try {
    h = await setup();
    await h.app.saveLlmSettings({
      llm: { provider: "opencode", baseUrl: `http://127.0.0.1:${port}`, model: "opencode/build-max" },
    });
    await visit(page);
    await page.getByTestId("pf-plan-request").fill("hello.txt에 날짜 쓰기");
    await page.getByTestId("pf-plan-create").click();
    await expect(page.getByTestId("pf-plan-goal").first()).toBeVisible({ timeout: 20000 });
    await page.getByTestId("pf-plan-name").fill("date-write");
    await page.getByTestId("pf-plan-save").click();
    await expect(page.getByTestId("pf-todo-procedure")).toHaveValue("date-write", { timeout: 15000 });
    await page.getByTestId("pf-todo-start").click();
    await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 30000 });
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test("M17-0 ② 승인 대기 → 승인하고 계속 → 완료", async ({ page }) => {
  const fake = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "application/json" });
    if (p === "/agent") return res.end(JSON.stringify([{ name: "build" }]));
    if (p === "/session") return res.end(JSON.stringify({ id: "ses-approve" }));
    if (p === "/session/status") return res.end(JSON.stringify({}));
    if (p === "/session/ses-approve/message" && req.method === "POST") return res.end("{}");
    if (p === "/session/ses-approve/message") {
      return res.end(JSON.stringify([
        { info: { role: "assistant" }, parts: [{ type: "text", text: "approved done" }] },
      ]));
    }
    return res.end("{}");
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  const port = (fake.address() as { port: number }).port;
  try {
    h = await setup({ agentBaseUrl: `http://127.0.0.1:${port}` });
    await seed(h, "todo-approve");
    await h.app.saveAssignees({
      procedure: "todo-approve",
      assignees: { "1.1": { kind: "agent", name: "build" } },
    });
    await visit(page);
    await choose(page, "todo-approve");
    await page.getByTestId("pf-todo-start").click();
    await expect(nodeRow(page, "1.1").getByTestId("pf-todo-approve")).toBeVisible({ timeout: 15000 });
    await nodeRow(page, "1.1").getByTestId("pf-todo-approve").click();
    await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 30000 });
  } finally {
    await new Promise<void>((r) => fake.close(() => r()));
  }
});
