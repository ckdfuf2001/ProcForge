import { describe, it, expect } from "vitest";
import { createTodoApi } from "./api.js";
import { labelFor, STATUS_LABELS, UNKNOWN_LABEL, assigneeLabel } from "./labels.js";

const ENGLISH = [
  "ready", "running", "pass", "fail", "cancelled", "waiting", "stalled", "skipped",
  "need_human", "need_approval", "need_generated", "tool", "agent", "human",
];

describe("M16 라벨", () => {
  it("전 상태와 모르는 값", () => {
    expect(labelFor({ status: "ready" })).toBe("대기");
    expect(labelFor({ status: "running" })).toBe("실행 중");
    expect(labelFor({ status: "pass" })).toBe("통과");
    expect(labelFor({ status: "fail" })).toBe("실패");
    expect(labelFor({ status: "cancelled" })).toBe("취소");
    expect(labelFor({ status: "stalled" })).toBe("멈춤 의심");
    expect(labelFor({ status: "skipped" })).toBe("건너뜀");
    expect(labelFor({ status: "waiting", reason: "need_human" })).toBe("사람 대기");
    expect(labelFor({ status: "waiting", reason: "need_approval" })).toBe("승인 대기");
    expect(labelFor({ status: "waiting", reason: "need_generated" })).toBe("생성값 대기");
    expect(labelFor({ status: "waiting" })).toBe(UNKNOWN_LABEL);
    expect(labelFor({ status: "mystery" })).toBe(UNKNOWN_LABEL);
    expect(Object.values(STATUS_LABELS)).toHaveLength(7);
  });

  it("화면 라벨에 영문 원래 상태 문자열이 없다", () => {
    const labels = [
      ...Object.values(STATUS_LABELS),
      labelFor({ status: "waiting", reason: "need_human" }),
      labelFor({ status: "waiting", reason: "need_approval" }),
      labelFor({ status: "waiting", reason: "need_generated" }),
      assigneeLabel("tool"), assigneeLabel("agent", "build"), assigneeLabel("human"),
    ];
    for (const label of labels) {
      for (const raw of ENGLISH) expect(label.toLowerCase()).not.toContain(raw);
    }
  });
});

describe("M16 API 클라이언트", () => {
  it("apiBase 접두사로 요청하고 절대 URL을 거부한다", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return {
        ok: true,
        status: 200,
        json: async () => ({ procedures: [] }),
      } as Response;
    }) as typeof fetch;
    const api = createTodoApi("/api/procforge", { fetchImpl });
    await api.procedures();
    expect(urls).toHaveLength(1);
    expect(urls[0]).toBe("/api/procforge/procedures");
    expect(urls[0].startsWith("/api/procforge")).toBe(true);
    expect(() => createTodoApi("http://x/api", { fetchImpl })).toThrow(/상대 경로/);
    expect(() => createTodoApi("//evil/api", { fetchImpl })).toThrow(/상대 경로/);
  });

  it("모든 M16 라우트를 apiBase 아래로 호출한다", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    }) as typeof fetch;
    const api = createTodoApi("/api/procforge", { fetchImpl });
    await api.startRun("p", {}, { "1.1": { kind: "human" } });
    await api.cancelRun("r1");
    await api.activeRuns();
    await api.listRuns({ procedure: "p", limit: 2, before: "r0" });
    await api.runInfo("r1");
    await api.nodes("r1");
    await api.feedback("r1", "1.1", "pass", "ok");
    await api.getAssignees("p");
    await api.putAssignees("p", { "1.1": { kind: "human" } });
    expect(urls).toEqual([
      'POST /api/procforge/runs',
      'POST /api/procforge/runs/r1/cancel',
      'GET /api/procforge/runs/active',
      'GET /api/procforge/runs?procedure=p&limit=2&before=r0',
      'GET /api/procforge/runs/r1',
      'GET /api/procforge/runs/r1/nodes',
      'POST /api/procforge/runs/r1/nodes/1.1/feedback',
      'GET /api/procforge/procedures/p/assignees',
      'PUT /api/procforge/procedures/p/assignees',
    ]);
  });
});
