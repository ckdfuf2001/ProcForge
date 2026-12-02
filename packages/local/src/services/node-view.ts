import { compareNodeIds } from "@proof/shared/ids.js";
import type { NodeIteration, NodeLogEvent } from "./node-log.js";

export type AssigneeView = { kind: string; name?: string };

export type RunNodeView = {
  nodeId: string;
  status: string;
  assignee: AssigneeView;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  detail?: string;
  stalled: boolean;
  reason?: string;
  iteration?: NodeIteration;
  iterations?: RunNodeView[];
};

/**
 * M16-1: log.ndjson의 node_* 줄이 있으면 그걸 기준으로, 없으면 report.json
 * results로 대신 할 일 상태를 만든다 (M16 이전 run 호환).
 */
export function buildRunNodes(input: {
  events: NodeLogEvent[];
  results: { nodeId: string; status: string; detail?: string }[];
  runAlive: boolean;
  runStatus: string;
  assignees: Record<string, AssigneeView>;
}): RunNodeView[] {
  const byNode = new Map<string, RunNodeView>();
  for (const e of input.events) {
    const cur =
      byNode.get(e.nodeId) ??
      ({
        nodeId: e.nodeId,
        status: "ready",
        assignee: input.assignees[e.nodeId] ?? { kind: "tool" },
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
  for (const r of input.results) {
    const existing = byNode.get(r.nodeId);
    if (existing) {
      if (r.detail !== undefined) existing.detail = r.detail;
      continue;
    }
    byNode.set(r.nodeId, {
      nodeId: r.nodeId,
      status: r.status,
      assignee: input.assignees[r.nodeId] ?? { kind: "tool" },
      stalled: false,
      ...(r.detail !== undefined ? { detail: r.detail } : {}),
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
  return out.sort((a, b) => compareNodeIds(a.nodeId, b.nodeId));
}
