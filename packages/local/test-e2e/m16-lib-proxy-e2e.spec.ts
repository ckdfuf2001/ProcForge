import { test, expect, type Page } from "@playwright/test";
import { setup, CATALOG, TOOL, type Harness } from "./harness.js";
import { createUiProxy } from "./proxy.js";
import { cleanRegisteredTmp } from "@proof/shared/tmp.js";

test.afterAll(() => cleanRegisteredTmp());

let h: Harness;
test.afterEach(async () => {
  await h?.close();
});

async function seedProcedure(h: Harness, name: string, human = false) {
  const s = await h.app.core.pfStart({
    request: "프록시 할 일",
    toolCatalog: CATALOG as never,
    params: {},
  });
  const sid = s.session.id;
  await h.app.core.pfResolve({
    sessionId: sid,
    nodeId: "1",
    decision: "split",
    children: [{ goal: "첫 할 일" }, { goal: "둘째 할 일" }],
  });
  for (const id of ["1.1", "1.2"]) {
    await h.app.core.pfReport({
      sessionId: sid,
      nodeId: id,
      tool: TOOL,
      args: { note: "hi" },
      resultSummary: "ok",
      resultJson: { note: "hi" },
      selfVerdict: "pass",
      selfReason: "ok",
    });
    await h.app.core.pfResolve({
      sessionId: sid,
      nodeId: id,
      decision: "leaf",
      tool: TOOL,
      argSpecs: { note: { kind: "fixed", value: "hi" } } as never,
    });
  }
  await h.app.finalize({ sessionId: sid, name });
  if (human) {
    await h.app.saveAssignees({ procedure: name, assignees: { "1.1": { kind: "human" } } });
  }
}

async function visitProxy(page: Page, url: string) {
  await page.goto(`${url}/?apiBase=/api/procforge`);
  await expect(page.getByRole("heading", { name: "Proof", exact: true })).toBeVisible();
  await page.locator("nav").getByRole("button", { name: "할 일" }).click();
  await expect(page.getByTestId("pf-todo-board")).toBeVisible();
}

test("M16-5 프록시 ① 실행 → 모든 leaf → 100%", async ({ page }) => {
  h = await setup();
  await seedProcedure(h, "proxy-basic");
  const proxy = await createUiProxy(h);
  try {
    await visitProxy(page, proxy.url);
    await page.getByTestId("pf-todo-start").click();
    await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 20000 });
    await expect(page.getByTestId("pf-todo-tree")).not.toContainText("ready");
  } finally {
    await proxy.close();
  }
});

test("M16-5 프록시 ② 사람 대기 → 피드백 통과", async ({ page }) => {
  h = await setup();
  await seedProcedure(h, "proxy-human", true);
  const proxy = await createUiProxy(h);
  try {
    await visitProxy(page, proxy.url);
    await page.getByTestId("pf-todo-procedure").selectOption("proxy-human");
    await page.getByTestId("pf-todo-start").click();
    await expect(page.getByTestId("pf-todo-tree")).toContainText("사람 대기", { timeout: 15000 });
    await page.getByTestId("pf-todo-feedback-text").fill("프록시 승인");
    await page.getByTestId("pf-todo-pass").click();
    await expect(page.getByTestId("pf-todo-progress")).toContainText("(100%)", { timeout: 20000 });
  } finally {
    await proxy.close();
  }
});
