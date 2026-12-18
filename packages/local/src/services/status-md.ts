import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicFile } from "../fsutil.js";
import type { RunState } from "./run-state.js";
import { readRunLog } from "../services/run-log.js";
import { isLlmBaseUrlConfigured } from "./llm-settings.js";

// M19-core: runs/<id>/STATUS.md - 사람이 읽는 체크리스트.
// state.json 이 바뀔 때마다 writeRunState 가 재생성한다.
// UI·에이전트가 기대는 파일·필드 계약은 docs/state-format.md.
// 실패해도 실행을 막지 않는다 (state.json 이 진짜 상태다).

type StepNode = { id: string; goal: string };

function procedureJsonPath(procforgeDir: string, state: RunState): string {
  const dir = state.procedureDir ?? join(procforgeDir, "procedures", state.procedure);
  return join(dir, "procedure.json");
}

/** 실행 단위(자식 없는 노드) 목록. 절차서 파일이 없으면 빈 목록. */
function loadSteps(procforgeDir: string, state: RunState): StepNode[] {
  const file = procedureJsonPath(procforgeDir, state);
  if (!existsSync(file)) return [];
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as {
      nodes?: { id?: unknown; goal?: unknown; children?: unknown }[];
    };
    return (doc.nodes ?? [])
      .filter((n) => typeof n.id === "string" && Array.isArray(n.children) && n.children.length === 0)
      .map((n) => ({ id: n.id as string, goal: typeof n.goal === "string" ? n.goal : "" }));
  } catch {
    return [];
  }
}

/** 노드별 소요 시간: 로그의 첫 줄 ~ 마지막 줄 (없으면 생략). */
function nodeDurationsMs(procforgeDir: string, runId: string): Map<string, number> {
  const first = new Map<string, number>();
  const last = new Map<string, number>();
  for (const e of readRunLog(procforgeDir, runId)) {
    if (!e.nodeId) continue;
    const t = Date.parse(e.at);
    if (!Number.isFinite(t)) continue;
    if (!first.has(e.nodeId)) first.set(e.nodeId, t);
    last.set(e.nodeId, t);
  }
  const out = new Map<string, number>();
  for (const [id, t0] of first) {
    const t1 = last.get(id) ?? t0;
    out.set(id, Math.max(0, t1 - t0));
  }
  return out;
}

function fmtDuration(ms: number): string {
  if (ms <= 0) return "";
  const s = ms / 1000;
  if (s >= 10) return `${Math.round(s)}s`;
  return `${s.toFixed(1).replace(/\.0$/, "")}s`;
}

const WAIT_LABEL: Record<string, string> = {
  need_approval: "승인",
  need_generated: "생성값",
  need_human: "사람 확인",
};

export function renderStatusMd(procforgeDir: string, state: RunState): string {
  const steps = loadSteps(procforgeDir, state);
  const done = new Set(state.done ?? []);
  const resultOf = new Map((state.results ?? []).map((r) => [r.nodeId, r.status]));
  const durations = nodeDurationsMs(procforgeDir, state.runId);
  const total = steps.length > 0 ? steps.length : (state.results ?? []).length;
  const finished = steps.length > 0
    ? steps.filter((s) => done.has(s.id)).length
    : done.size;
  const lines: string[] = [];
  lines.push(`# Run ${state.procedure} ${state.runId.slice(0, 8)}`);
  lines.push("");
  lines.push(`상태: ${state.status} · 진행 ${finished}/${total}`);
  lines.push(`세션: ${state.sessionId}`);
  if (state.hostSessionId) lines.push(`채팅 세션: ${state.hostSessionId}`);
  if (state.suspended) {
    const label = WAIT_LABEL[state.suspended.kind] ?? state.suspended.kind;
    lines.push(`대기: 노드 ${state.suspended.nodeId} (${label})`);
  }
  if (state.failedNodeId) lines.push(`실패: 노드 ${state.failedNodeId}`);
  lines.push(`갱신: ${state.updatedAt}`);
  // M19-fix F1: 기본 5552 로 떨어지면 사람이 바로 보게 남긴다.
  if (!isLlmBaseUrlConfigured(procforgeDir)) {
    lines.push("opencode 주소 미설정 — 기본 5552 사용");
  }
  lines.push("");
  if (steps.length === 0) {
    lines.push("(절차서 노드 정보 없음)");
  }
  for (const s of steps) {
    const dur = durations.has(s.id) ? fmtDuration(durations.get(s.id) ?? 0) : "";
    const suffix = dur ? ` (${dur})` : "";
    if (done.has(s.id)) {
      lines.push(`- [x] ${s.id} ${s.goal}${suffix}`);
      continue;
    }
    let note = "";
    if (state.suspended?.nodeId === s.id) {
      note = ` - 대기: ${WAIT_LABEL[state.suspended.kind] ?? state.suspended.kind}`;
    } else {
      const st = resultOf.get(s.id);
      if (st === "fail") note = " - 실패";
      else if (st && st !== "pass" && st !== "skipped") note = ` - ${st}`;
    }
    lines.push(`- [ ] ${s.id} ${s.goal}${suffix}${note}`);
  }
  return `${lines.join("\n")}\n`;
}

export function statusMdPath(procforgeDir: string, runId: string): string {
  return join(procforgeDir, "runs", runId, "STATUS.md");
}

export function writeStatusMd(procforgeDir: string, state: RunState): void {
  writeAtomicFile(statusMdPath(procforgeDir, state.runId), renderStatusMd(procforgeDir, state));
}
