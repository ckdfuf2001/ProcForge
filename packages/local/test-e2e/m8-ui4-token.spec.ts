import { request as httpRequest } from "node:http";
import { test, expect } from "@playwright/test";
import { setup, seedTwoLeaves, seedSlowProcedure, type Harness } from "./harness.js";
import { cleanRegisteredTmp } from "@proof/shared/tmp.js";

test.afterAll(() => {
  cleanRegisteredTmp();
});

let h: Harness;
test.afterEach(async () => {
  await h?.close();
});

test("(1) 토큰 없이 GET·POST 200", async () => {
  h = await setup();
  await seedSlowProcedure(h, "no-token-proc");
  const get = await fetch(`${h.ui.url}/api/procedures`);
  expect(get.status).toBe(200);
  const post = await fetch(`${h.ui.url}/api/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ procedure: "no-token-proc", params: {} }),
  });
  expect(post.status).toBe(200);
  const started = (await post.json()) as { runId: string };
  await fetch(`${h.ui.url}/api/runs/${started.runId}/cancel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
});

test("(2) 잘못된 Origin → 403", async () => {
  h = await setup();
  const res = await fetch(`${h.ui.url}/api/procedures`, {
    headers: { origin: "http://evil.example" },
  });
  expect(res.status).toBe(403);
  await expect(res.text()).resolves.toContain("forbidden origin");
});

test("(3) 잘못된 Host → 403", async () => {
  h = await setup();
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: Number(new URL(h.ui.url).port),
        path: "/api/procedures",
        headers: { host: "evil.example" },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
  expect(status).toBe(403);
});

test("(4) #t=xxx 옛 주소로 열어도 화면 정상", async ({ page }) => {
  h = await setup();
  const sid = await seedTwoLeaves(h);
  await page.goto(`${h.ui.url}/#t=xxx`);
  await expect(page.getByRole("heading", { name: "Proof", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "세션", exact: true }).click();
  await expect(page.getByRole("button", { name: sid.slice(0, 8), exact: true })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
});
