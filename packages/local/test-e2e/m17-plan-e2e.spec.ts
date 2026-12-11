import { createServer } from "node:http";
import { test, expect, type Page } from "@playwright/test";
import { setup, type Harness } from "./harness.js";
import { cleanRegisteredTmp } from "@proof/shared/tmp.js";

test.afterAll(() => cleanRegisteredTmp());

let h: Harness;
test.afterEach(async () => {
  await h?.close();
});

async function visit(page: Page) {
  await page.goto(`${h.ui.url}/`);
  await expect(page.getByRole("heading", { name: "Proof" })).toBeVisible();
  await page.getByRole("button", { name: "할 일", exact: true }).click();
  await expect(page.getByTestId("pf-todo-board")).toBeVisible();
}

test("새 할 일 → 미리보기 → 저장 → 실행 100%", async ({ page }) => {
  const fake = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    res.writeHead(200, { "content-type": "application/json" });
    if (p === "/session") return res.end(JSON.stringify({ id: "ses-plan" }));
    if (p === "/session/status") return res.end(JSON.stringify({}));
    if (p === "/session/ses-plan/message" && req.method === "POST") return res.end("{}");
    if (p === "/session/ses-plan/message" || p === "/api/session/ses-plan/message") {
      return res.end(
        JSON.stringify([
          {
            info: { role: "assistant" },
            parts: [
              {
                type: "text",
                text: JSON.stringify({
                  goal: "날짜 쓰기",
                  assumptions: ["파일은 새로 만든다"],
                  children: [
                    { goal: "파일 쓰기", assignee: { kind: "tool" } },
                    { goal: "확인", assignee: { kind: "tool" } },
                  ],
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
