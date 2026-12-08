import { compareNodeIds } from "@proof/shared/ids.js";
import type { NodeIteration, NodeLogEvent } from "./node-log.js";

export const STALL_WARN_MS = 120000;

export type AssigneeView = { kind: string; name?: string };
export type ProcedureNodeView = {
  id: string;
  parentId: string | null;
  goal: string;
  kind?: string;
  isLeaf: boolean;
  timeoutMs?: number;
};
export type NodesSummary = { leaves: number; done: number; percent: number | null };

export type RunNodeView = {
  nodeId: string;
  status: string;
  assignee: AssigneeView;
  goal: string;
  parentId?: string | null;
  kind: string;
  isLeaf: boolean;
  orphan: boolean;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  detail?: string;
  /** M16-U-fix: agent 성공 출력 */
  output?: { text: string; sessionId: string };
  /** M17-0: 승인 대기 시 화면 승인 버튼용 */
  approvalHash?: string;
  revision?: number;
  stalled: boolean;
  reason?: string;
  stallWarn?: { sinceMs: number };
  iteration?: NodeIteration;
  iterations?: RunNodeView[];
};

/**
 * M16-1: log.ndjson의 node_* 줄이 있으면 그걸 기준으로, 없으면 report.json
 * results로 대신 할 일 상태를 만든다 (M16 이전 run 호환).
 */
export function buildRunNodes(input: {
  events: NodeLogEvent[];
  results: {
    nodeId: string;
    status: string;
    detail?: string;
    output?: { text: string; sessionId: string };
  }[];
  runAlive: boolean;
  runStatus: string;
  assignees: Record<string, AssigneeView>;
  procedureNodes: ProcedureNodeView[];
  nowMs?: number;
}): RunNodeView[] {
  const byNode = new Map<string, RunNodeView>();
  for (const n of input.procedureNodes) {
    byNode.set(n.id, {
      nodeId: n.id,
      status: "ready",
      assignee: input.assignees[n.id] ?? { kind: "tool" },
      goal: n.goal,
      parentId: n.parentId,
      kind: n.kind ?? "leaf",
      isLeaf: n.isLeaf,
      orphan: false,
      stalled: false,
    });
  }
  for (const e of input.events) {
    const cur =
      byNode.get(e.nodeId) ??
      ({
        nodeId: e.nodeId,
        status: "ready",
        assignee: input.assignees[e.nodeId] ?? { kind: "tool" },
        goal: "(현재 절차서에 없음)",
        kind: "leaf",
        isLeaf: false,
        orphan: true,
        stalled: false,
      } satisfies RunNodeView);
    if (e.kind === "node_start") {
      cur.status = "running";
      if (cur.startedAt === undefined) cur.startedAt = e.at;
      cur.stalled = false;
      delete cur.reason;
    } else if (e.kind === "node_end") {
      cur.status = e.status;
      cur.endedAt = e.at;
      cur.durationMs = e.durationMs;
      cur.stalled = false;
      delete cur.reason;
    } else {
      cur.status = "waiting";
      cur.reason = e.reason;
      cur.stalled = false;
    }
    if (e.iteration !== undefined) cur.iteration = e.iteration;
    byNode.set(e.nodeId, cur);
  }
  const eventIds = new Set(input.events.map((e) => e.nodeId));
  for (const r of input.results) {
    const existing = byNode.get(r.nodeId);
    if (existing) {
      if (!eventIds.has(r.nodeId)) existing.status = r.status;
      if (r.detail !== undefined) existing.detail = r.detail;
      if (r.output !== undefined) existing.output = r.output;
      continue;
    }
    byNode.set(r.nodeId, {
      nodeId: r.nodeId,
      status: r.status,
      assignee: input.assignees[r.nodeId] ?? { kind: "tool" },
      goal: "(현재 절차서에 없음)",
      kind: "leaf",
      isLeaf: false,
      orphan: true,
      stalled: false,
      ...(r.detail !== undefined ? { detail: r.detail } : {}),
      ...(r.output !== undefined ? { output: r.output } : {}),
    });
  }
  // 반복 노드는 최상위에서 빼고 부모의 iterations[]로 묶는다 (nodeId 형식은 그대로).
  const top = new Map<string, RunNodeView>();
  for (const v of byNode.values()) {
    if (v.iteration === undefined) {
      top.set(v.nodeId, v);
      continue;
    }
    const parentId = v.iteration.parent;
    let parent = top.get(parentId);
    if (!parent) {
      parent = {
        nodeId: parentId,
        status: byNode.get(parentId)?.status ?? "ready",
        assignee: input.assignees[parentId] ?? { kind: "tool" },
        goal: byNode.get(parentId)?.goal ?? "(현재 절차서에 없음)",
        parentId: byNode.get(parentId)?.parentId ?? null,
        kind: byNode.get(parentId)?.kind ?? "leaf",
        isLeaf: byNode.get(parentId)?.isLeaf ?? false,
        orphan: byNode.get(parentId)?.orphan ?? true,
        stalled: false,
      };
      top.set(parentId, parent);
    }
    parent.iterations = [...(parent.iterations ?? []), v].sort(
      (a, b) => (a.iteration?.index ?? 0) - (b.iteration?.index ?? 0),
    );
  }
  const out = [...top.values()];
  const applyStall = (v: RunNodeView): void => {
    if (v.stalled || v.endedAt !== undefined || v.reason !== undefined) {
      for (const child of v.iterations ?? []) applyStall(child);
      return;
    }
    const terminal = ["done", "failed", "cancelled"].includes(input.runStatus);
    if (v.startedAt !== undefined && !input.runAlive && !terminal) {
      v.status = "stalled";
      v.stalled = true;
      v.reason = "기록 끊김";
    }
    for (const child of v.iterations ?? []) applyStall(child);
  };
  for (const v of out) applyStall(v);

  const now = input.nowMs ?? Date.now();
  const thresholds = new Map(input.procedureNodes.map((n) => [n.id, n.timeoutMs]));
  const applyWarn = (v: RunNodeView): void => {
    if (v.stalled || v.endedAt !== undefined || v.startedAt === undefined) {
      for (const child of v.iterations ?? []) applyWarn(child);
      return;
    }
    const timeoutMs = thresholds.get(v.nodeId);
    const sinceMs = timeoutMs !== undefined ? Math.floor(timeoutMs * 0.8) : STALL_WARN_MS;
    if (now - Date.parse(v.startedAt) >= sinceMs) v.stallWarn = { sinceMs };
    for (const child of v.iterations ?? []) applyWarn(child);
  };
  for (const v of out) applyWarn(v);
  return out.sort((a, b) => compareNodeIds(a.nodeId, b.nodeId));
}

/** M16-3: leaf 기준 진행률. leaf가 없으면 percent는 null. */
export function summarizeNodes(nodes: RunNodeView[]): NodesSummary {
  const leaves = nodes.filter((n) => n.isLeaf && !n.orphan);
  const done = leaves.filter((n) => n.status === "pass").length;
  return {
    leaves: leaves.length,
    done,
    percent: leaves.length === 0 ? null : Math.round((done * 100) / leaves.length),
  };
}
