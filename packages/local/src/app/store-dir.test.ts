import { describe, it, expect } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolveStoreDir, detectDuplicateStores } from "./store-dir.js";
import { createApp } from "./bootstrap.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "../../test/tmp-hooks.js";

// M9-tmp2: tmp 정리는 등록 역순으로 가장 나중에 돈다.
useTmpCleanup();


// M7-1-6: 저장소 위치 단일화.

describe("store-dir", () => {
  it("우선순위: flag > PROCFORGE_DIR > 기존 .procforge > proof", () => {
    const cwd = makeTmp("pf-sd-");
    const dir = makeTmp("pf-sddir-");
    // M19: 기본값은 <cwd>/proof. 기존 .procforge 가 있으면 그대로 쓴다 (하위 호환).
    expect(resolveStoreDir({ cwd })).toBe(join(cwd, "proof"));
    mkdirSync(join(cwd, ".procforge"));
    expect(resolveStoreDir({ cwd })).toBe(join(cwd, ".procforge"));
    expect(
      resolveStoreDir({
        cwd,
        env: { PROCFORGE_DIR: join(dir, "custom") } as NodeJS.ProcessEnv,
      }),
    ).toBe(join(dir, "custom"));
    expect(
      resolveStoreDir({
        flag: join(dir, "flag"),
        cwd,
        env: { PROCFORGE_DIR: dir } as NodeJS.ProcessEnv,
      }),
    ).toBe(join(dir, "flag"));
  });

  it("cwd가 달라도 PROCFORGE_DIR이면 같은 저장소", () => {
    const dir = makeTmp("pf-sddir-");
    const a = makeTmp("pf-sda-");
    const b = makeTmp("pf-sdb-");
    const env = { PROCFORGE_DIR: dir } as NodeJS.ProcessEnv;
    expect(resolveStoreDir({ cwd: a, env })).toBe(
      resolveStoreDir({ cwd: b, env }),
    );
    expect(resolveStoreDir({ cwd: a, env })).toBe(dir);
  });

  it("기본값이면 경고 없음, 다른 곳 + 기본값에 세션 있으면 경고", () => {
    const root = makeTmp("pf-sdroot-");
    const other = makeTmp("pf-sdother-");
    expect(detectDuplicateStores(root, join(root, ".procforge"))).toBeNull();
    expect(detectDuplicateStores(root, other)).toBeNull();
    mkdirSync(join(root, ".procforge", "sessions", "s1"), { recursive: true });
    const w = detectDuplicateStores(root, other);
    expect(w).toMatch(/저장소가 2곳/);
    expect(w).toContain(other);
  });

  it("pf_start 응답에 실제 저장소 경로", async () => {
    const root = makeTmp("pf-sdapp-");
    const pfdir = join(root, ".procforge");
    const { app } = createApp({ procforgeDir: pfdir, projectRoot: root });
    const out = await app.start({ request: "r", toolCatalog: [] });
    expect(out.storeDir).toBe(pfdir);
  }, 30000);
});
