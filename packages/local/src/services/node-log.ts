import { appendRunLog, readRunLog, type RunLogEntry } from "./run-log.js";

// M16-1: 노드 할 일 상태를 log.ndjson에 남긴다.
// 기존 줄 형식 {seq, at, level, nodeId?, message}을 그대로 유지하고,
// message 앞에 기계 판독 접두를 붙인 JSON으로 이벤트를 담는다.
export const NODE_EVENT_PREFIX = "node_event ";

export type NodeIteration = { parent: string; index: number; total?: number };

type WithIteration<T> = T & { iteration?: NodeIteration };

export type NodeLogEvent =
  | WithIteration<{ kind: "node_start"; nodeId: string; at: string }>
  | WithIteration<{
      kind: "node_end";
      nodeId: string;
      status: string;
      at: string;
      durationMs: number;
    }>
  | WithIteration<{ kind: "node_wait"; nodeId: string; reason: string; at: string }>;

export function appendNodeLog(
  procforgeDir: string,
  runId: string,
  event: NodeLogEvent,
): void {
  appendRunLog(procforgeDir, runId, {
    level: "info",
    nodeId: event.nodeId,
    message: NODE_EVENT_PREFIX + JSON.stringify(event),
  });
}

export function parseNodeEvent(entry: {
  nodeId?: string;
  message: string;
}): NodeLogEvent | null {
  if (!entry.message.startsWith(NODE_EVENT_PREFIX)) return null;
  try {
    const parsed = JSON.parse(entry.message.slice(NODE_EVENT_PREFIX.length)) as NodeLogEvent;
    if (
      parsed &&
      (parsed.kind === "node_start" ||
        parsed.kind === "node_end" ||
        parsed.kind === "node_wait") &&
      typeof parsed.nodeId === "string"
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export function readNodeEvents(
  procforgeDir: string,
  runId: string,
): Array<{ entry: RunLogEntry; event: NodeLogEvent }> {
  const out: Array<{ entry: RunLogEntry; event: NodeLogEvent }> = [];
  for (const entry of readRunLog(procforgeDir, runId)) {
    const event = parseNodeEvent(entry);
    if (event) out.push({ entry, event });
  }
  return out;
}
