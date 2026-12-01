import { compareNodeIds } from "@proof/shared/ids.js";
import type { NodeLogEvent } from "./node-log.js";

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
      cur.startedAt = e.at;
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
    byNode.set(e.nodeId, cur);
  }
  for (const r of input.results) {
    if (byNode.has(r.nodeId)) continue;
    byNode.set(r.nodeId, {
      nodeId: r.nodeId,
      status: r.status,
      assignee: input.assignees[r.nodeId] ?? { kind: "tool" },
      stalled: false,
      ...(r.detail !== undefined ? { detail: r.detail } : {}),
    });
  }
  const out = [...byNode.values()];
  for (const v of out) {
    if (v.stalled || v.endedAt !== undefined || v.reason !== undefined) continue;
    const terminal = ["done", "failed", "cancelled"].includes(input.runStatus);
    if (v.startedAt !== undefined && !input.runAlive && !terminal) {
      v.status = "stalled";
      v.stalled = true;
      v.reason = "기록 끊김";
    }
  }
  return out.sort((a, b) => compareNodeIds(a.nodeId, b.nodeId));
}
