import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPortError, startUi } from "../src/cli-main.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

useTmpCleanup();

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, "..", "dist", "cli.js");

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

function seedProcedure(dir: string, name: string): void {
  mkdirSync(join(dir, ".procforge", "procedures", name), { recursive: true });
  writeFileSync(
    join(dir, ".procforge", "procedures", name, "procedure.json"),
    JSON.stringify({
      format: "procforge-procedure",
      version: 1,
      name,
      sourceSession: "s",
      createdAt: new Date(0).toISOString(),
      params: {},
      toolCatalog: [],
      tree: { rootId: "1", nodes: [] },
      nodes: [{
        id: "1", parentId: null, goal: "g", depth: 0, children: [],
        dependsOn: [], sideEffect: "none", constraints: [],
      }],
    }),
    "utf8",
  );
}

describe("M16-U ui CLI", () => {
  it("① --port 고정", async () => {
    const port = await freePort();
    const dir = makeTmp("pf-cli-port-");
    writeFileSync(join(dir, "opencode.json"), "{}", "utf8");
    const ui = await startUi({
      port,
      projectRoot: dir,
      procforgeDir: join(dir, ".procforge"),
      readOnly: false,
    });
    try {
      expect(new URL(ui.url).port).toBe(String(port));
      expect((await fetch(`${ui.url}api/procedures`)).status).toBe(200);
    } finally {
      await ui.close();
    }
  }, 30000);

  it("② 사용 중인 포트면 exit 1과 메시지", async () => {
    const port = await freePort();
    const held = createServer();
    await new Promise<void>((r) => held.listen(port, "127.0.0.1", () => r()));
    try {
      const r = spawnSync(process.execPath, [CLI, "ui", "--port", String(port)], {
        encoding: "utf8",
        timeout: 20000,
      });
      expect(r.status).toBe(1);
      expect(String(r.stderr)).toContain(`포트 ${port} 사용 중`);
    } finally {
      await new Promise<void>((r) => held.close(() => r()));
    }
  }, 30000);

  it("③ --dir 폴더의 작업이 GET /api/procedures에 보임", async () => {
    const dir = makeTmp("pf-cli-dir-");
    writeFileSync(join(dir, "opencode.json"), "{}", "utf8");
    seedProcedure(dir, "cli-dir-proc");
    const ui = await startUi({
      port: 0,
      projectRoot: dir,
      procforgeDir: join(dir, ".procforge"),
      readOnly: false,
    });
    try {
      const body = (await (await fetch(`${ui.url}api/procedures`)).json()) as {
        procedures: { name: string }[];
      };
      expect(body.procedures.map((p) => p.name)).toContain("cli-dir-proc");
      expect(ui.projectRoot).toBe(dir);
    } finally {
      await ui.close();
    }
  }, 30000);

  it("⑤ '사용 중'이 들어간 다른 오류는 포트 오류가 아니다", () => {
    expect(isPortError(new Error("포트 5600 사용 중"), 5600)).toBe(true);
    expect(isPortError(new Error("포트 5600 사용 중 (다른 원인)"), 5600)).toBe(false);
    expect(isPortError(new Error("작업 폴더 사용 중"), 5600)).toBe(false);
  });

  it("④ --open은 주입 함수로 1회 호출", async () => {
    const dir = makeTmp("pf-cli-open-");
    writeFileSync(join(dir, "opencode.json"), "{}", "utf8");
    const opened: string[] = [];
    const ui = await startUi({
      port: 0,
      projectRoot: dir,
      procforgeDir: join(dir, ".procforge"),
      readOnly: false,
      open: true,
      openImpl: (url) => opened.push(url),
    });
    try {
      expect(opened).toHaveLength(1);
      expect(opened[0]).toBe(ui.url.replace(/\/$/, ""));
    } finally {
      await ui.close();
    }
  }, 30000);
});
