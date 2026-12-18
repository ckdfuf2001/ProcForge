import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProcForgeApp } from "../src/app/app.js";
import { buildServer, TOOL_NAMES, READ_ONLY_TOOLS } from "../src/server.js";
import { resolveStoreDir, ensureProofDir } from "../src/app/store-dir.js";
import { resolveDirs } from "../src/app/cli-args.js";
import { readRunState, writeRunState } from "../src/services/run-state.js";
import { appendRunLog } from "../src/services/run-log.js";
import { testStack } from "./client-mode.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

// M19-core: pf_find, 폴더 우선순위, .git/info/exclude, STATUS.md, hostSessionId.

useTmpCleanup();

let root: string;
let pfdir: string;
let app: ProcForgeApp;

function writeProcedure(
  name: string,
  goals: string[],
  params: Record<string, { type: string; required?: boolean; description: string }> = {},
): void {
  const dir = join(pfdir, "procedures", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "procedure.json"),
    JSON.stringify({
      format: "procforge-procedure",
      version: 1,
      name,
      sourceSession: "test",
      createdAt: new Date(0).toISOString(),
      params,
      toolCatalog: [],
      nodes: goals.map((goal, i) => ({
        id: i === 0 ? "1" : `1.${i}`,
        parentId: i === 0 ? null : "1",
        goal,
        depth: i === 0 ? 0 : 1,
        dependsOn: [],
        children: i === 0 ? goals.slice(1).map((_, j) => `1.${j + 1}`) : [],
        sideEffect: "none",
        constraints: [],
      })),
    }),
  );
}

function writeLatest(name: string, runId: string, at: string, status = "done"): void {
  const dir = join(pfdir, "runs", "by-procedure", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "latest.json"), JSON.stringify({ runId, status, at }));
}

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

beforeEach(() => {
  root = makeTmp("pf-m19core-");
  pfdir = join(root, ".procforge");
  const { client } = testStack(pfdir);
  app = new ProcForgeApp({ core: client, procforgeDir: pfdir, projectRoot: root });
});

describe("M19-core pf_find", () => {
  it("도구 목록에 추가되고 읽기 전용이다 (22개 고정)", async () => {
    expect(TOOL_NAMES).toHaveLength(22);
    expect(TOOL_NAMES).toContain("pf_find");
    expect((READ_ONLY_TOOLS as readonly string[]).includes("pf_find")).toBe(true);
    const { mcp, close } = await linked();
    try {
      const list = await mcp.listTools();
      expect(list.tools.map((t) => t.name)).toEqual([...TOOL_NAMES]);
      const find = list.tools.find((t) => t.name === "pf_find");
      expect(find?.annotations?.readOnlyHint).toBe(true);
    } finally {
      await close();
    }
  });

  it("이름·목표 키워드로 점수 정렬, 한글 2글자 묶음도 매칭", async () => {
    writeProcedure("monthly-report", [
      "9월 월간 보고서 만들기",
      "데이터 집계하기",
      "엑셀 작성하기",
    ]);
    writeProcedure("slack-notify", ["슬랙 알림 보내기"]);
    writeLatest("monthly-report", "run-1", "2026-11-03T00:00:00.000Z", "done");
    const r = await app.findProcedures({ query: "월간 보고서" });
    expect(r.results[0]?.name).toBe("monthly-report");
    expect(r.results[0]?.lastRun).toEqual({ status: "done", at: "2026-11-03T00:00:00.000Z" });
    expect(r.results[0]?.steps).toBe(2);
    expect(r.results[0]?.goal).toBe("9월 월간 보고서 만들기");
    // 띄어쓰기 없는 질의도 2글자 묶음으로 매칭된다.
    const r2 = await app.findProcedures({ query: "월간보고" });
    expect(r2.results[0]?.name).toBe("monthly-report");
    // 영어 이름 일부
    const r3 = await app.findProcedures({ query: "slack" });
    expect(r3.results[0]?.name).toBe("slack-notify");
    expect(r3.results.every((x) => x.score > 0)).toBe(true);
  });

  it("limit 기본 3·최대 5 로 자른다", async () => {
    for (let i = 1; i <= 7; i++) writeProcedure(`report-${i}`, [`보고서 만들기 ${i}`]);
    const def = await app.findProcedures({ query: "보고서" });
    expect(def.results).toHaveLength(3);
    expect(def.total).toBe(7);
    const five = await app.findProcedures({ query: "보고서", limit: 5 });
    expect(five.results).toHaveLength(5);
    const nine = await app.findProcedures({ query: "보고서", limit: 9 });
    expect(nine.results).toHaveLength(5);
  });

  it("params 는 이름·필수 여부만 돌려준다", async () => {
    writeProcedure("with-params", ["월간보고서"], {
      month: { type: "string", required: true, description: "기준 월" },
      note: { type: "string", description: "메모" },
    });
    const r = await app.findProcedures({ query: "월간보고서" });
    expect(r.results[0]?.params).toEqual([
      { name: "month", required: true },
      { name: "note", required: false },
    ]);
  });
});

describe("M19-core pf_run_start", () => {
  it("없는 절차서는 pf_find 안내 + 비슷한 이름을 hint 로 준다", async () => {
    writeProcedure("monthly-report", ["9월 월간보고서 만들기"]);
    const { mcp, close } = await linked();
    try {
      const r = await mcp.callTool({
        name: "pf_run_start",
        arguments: { procedure: "monthly-reprot" },
      });
      expect(r.isError).toBe(true);
      const text = (r.content as { text: string }[])[0]!.text;
      expect(text).toContain("not_found");
      expect(text).toContain("pf_find");
      expect(text).toContain("monthly-report");
    } finally {
      await close();
    }
  });

  it("hostSessionId 를 state.json 에 기록한다", async () => {
    writeProcedure("solo", ["한 단계"]);
    const started = await app.runStart({ procedure: "solo", hostSessionId: "ses_host123" });
    expect(readRunState(pfdir, started.runId)?.hostSessionId).toBe("ses_host123");
    const started2 = await app.runStart({ procedure: "solo" });
    expect(readRunState(pfdir, started2.runId)?.hostSessionId).toBeUndefined();
  });
});

describe("M19-core 폴더 우선순위", () => {
  it("PROOF_DIR > 기존 .procforge > proof", () => {
    const cwd = makeTmp("pf-m19dir-");
    expect(resolveStoreDir({ cwd, env: {} })).toBe(join(cwd, "proof"));
    mkdirSync(join(cwd, ".procforge"));
    expect(resolveStoreDir({ cwd, env: {} })).toBe(join(cwd, ".procforge"));
    expect(resolveStoreDir({ cwd, env: { PROOF_DIR: join(cwd, "envproof") } })).toBe(
      join(cwd, "envproof"),
    );
    expect(
      resolveStoreDir({ cwd, env: { PROCFORGE_DIR: join(cwd, "envlegacy") } }),
    ).toBe(join(cwd, "envlegacy"));
  });

  it("--dir 도 같은 규칙 (PROOF_DIR 우선), --procforge-dir 는 최우선", () => {
    const d = makeTmp("pf-m19dir2-");
    expect(resolveDirs({ dir: d }, {}).procforgeDir).toBe(join(d, "proof"));
    mkdirSync(join(d, ".procforge"));
    expect(resolveDirs({ dir: d }, {}).procforgeDir).toBe(join(d, ".procforge"));
    expect(
      resolveDirs({ dir: d }, { PROOF_DIR: join(d, "envproof") }).procforgeDir,
    ).toBe(join(d, "envproof"));
    expect(
      resolveDirs({ dir: d, "procforge-dir": join(d, "flagged") }, { PROOF_DIR: join(d, "envproof") })
        .procforgeDir,
    ).toBe(join(d, "flagged"));
  });
});

describe("M19-core .git/info/exclude", () => {
  function readExclude(repo: string): string {
    return readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
  }

  it("proof 폴더를 만들면 /proof/ 1줄, 두 번 호출해도 중복 없음", () => {
    const repo = makeTmp("pf-m19repo-");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "exclude"), "# git exclude\n");
    ensureProofDir(join(repo, "proof"));
    ensureProofDir(join(repo, "proof"));
    const text = readExclude(repo);
    expect(text.split(/\r?\n/).filter((l) => l === "/proof/")).toHaveLength(1);
    expect(existsSync(join(repo, "proof"))).toBe(true);
  });

  it("이미 있으면 그대로 두고, 중첩 경로는 상대 경로를 쓴다", () => {
    const repo = makeTmp("pf-m19repo2-");
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "exclude"), "/proof/\n");
    ensureProofDir(join(repo, "proof"));
    expect(readExclude(repo)).toBe("/proof/\n");
    ensureProofDir(join(repo, "sub", "mystore"));
    expect(readExclude(repo)).toContain("/proof/");
    expect(readExclude(repo)).toContain("/sub/mystore/");
  });

  it("git 레포 밖이면 exclude 를 만들지 않는다", () => {
    const plain = makeTmp("pf-m19plain-");
    ensureProofDir(join(plain, "proof"));
    expect(existsSync(join(plain, "proof"))).toBe(true);
    expect(existsSync(join(plain, ".git"))).toBe(false);
  });
});

describe("M19-core STATUS.md", () => {
  function baseState(runId: string) {
    return {
      version: 1 as const,
      runId,
      sessionId: "ses_x",
      procedure: "three-steps",
      procedureDir: join(pfdir, "procedures", "three-steps"),
      params: {},
      pending: [],
      done: [] as string[],
      supplied: {},
      approved: [] as string[],
      status: "ready" as const,
      updatedAt: new Date().toISOString(),
    };
  }

  it("state.json 이 바뀔 때마다 체크리스트를 재생성한다", () => {
    writeProcedure("three-steps", ["전체", "표 읽기", "메일 발송", "저장"]);
    const runId = "11111111-2222-3333-4444-555555555555";
    const st = baseState(runId);
    writeRunState(pfdir, { ...st, done: ["1.1"], status: "suspended", suspended: { nodeId: "1.2", kind: "need_approval" }, results: [{ nodeId: "1.1", status: "pass" }] });
    const mdPath = join(pfdir, "runs", runId, "STATUS.md");
    let md = readFileSync(mdPath, "utf8");
    expect(md).toContain("진행 1/3");
    expect(md).toContain("- [x] 1.1 표 읽기");
    expect(md).toContain("- [ ] 1.2 메일 발송 - 대기: 승인");
    expect(md).toContain("- [ ] 1.3 저장");
    writeRunState(pfdir, { ...st, done: ["1.1", "1.2", "1.3"], status: "done" });
    md = readFileSync(mdPath, "utf8");
    expect(md).toContain("진행 3/3");
    expect(md).toContain("- [x] 1.2 메일 발송");
    expect(md).not.toContain("대기: 승인");
  });

  it("로그가 있으면 소요 시간을 붙인다", () => {
    writeProcedure("timed", ["전체", "한 단계"]);
    const runId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    writeRunState(pfdir, {
      version: 1,
      runId,
      sessionId: "ses_y",
      procedure: "timed",
      procedureDir: join(pfdir, "procedures", "timed"),
      params: {},
      pending: [],
      done: ["1.1"],
      supplied: {},
      approved: [],
      status: "running",
      updatedAt: new Date().toISOString(),
    });
    appendRunLog(pfdir, runId, { level: "info", nodeId: "1.1", message: "start", at: "2026-12-18T00:00:00.000Z" });
    appendRunLog(pfdir, runId, { level: "info", nodeId: "1.1", message: "end", at: "2026-12-18T00:00:03.000Z" });
    // 상태가 한 번 더 바뀌면 STATUS.md 가 다시 그려진다.
    writeRunState(pfdir, {
      version: 1,
      runId,
      sessionId: "ses_y",
      procedure: "timed",
      procedureDir: join(pfdir, "procedures", "timed"),
      params: {},
      pending: [],
      done: ["1.1"],
      supplied: {},
      approved: [],
      status: "done",
      updatedAt: new Date().toISOString(),
    });
    expect(readFileSync(join(pfdir, "runs", runId, "STATUS.md"), "utf8")).toContain("(3s)");
  });
});
