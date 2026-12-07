/** M16 상태 → 화면 라벨. 영문 원래 상태 문자열은 절대 노출하지 않는다. */

export const STATUS_LABELS: Record<string, string> = {
  ready: "대기",
  running: "실행 중",
  pass: "통과",
  fail: "실패",
  cancelled: "취소",
  stalled: "멈춤 의심",
  skipped: "건너뜀",
};

const REASON_LABELS: Record<string, string> = {
  need_human: "사람 대기",
  need_approval: "승인 대기",
  need_generated: "생성값 대기",
};

export const UNKNOWN_LABEL = "알 수 없음";
export const STALL_WARN_LABEL = "멈춤 의심(경고)";

export function labelFor(node: { status: string; reason?: string }): string {
  if (node.status === "waiting") {
    const reason = node.reason;
    return reason && REASON_LABELS[reason] ? REASON_LABELS[reason] : UNKNOWN_LABEL;
  }
  return STATUS_LABELS[node.status] ?? UNKNOWN_LABEL;
}

/** M16-U-fix: 묶음 노드는 자식 상태를 요약해 보여 준다(API status는 그대로). */
export function bundleStatusLabel(node: {
  isLeaf: boolean;
  status: string;
  reason?: string;
  iterations?: { status: string }[];
}): string {
  if (node.isLeaf) return labelFor(node);
  const kids = node.iterations ?? [];
  if (kids.some((k) => k.status === "running")) return "실행 중";
  if (kids.length > 0 && kids.every((k) => k.status === "pass")) return "통과";
  if (kids.some((k) => k.status === "fail")) return "실패";
  if (kids.some((k) => k.status === "waiting")) return "사람 대기";
  return labelFor(node);
}

export function assigneeLabel(kind: string, name?: string): string {
  const base =
    kind === "tool" ? "도구" : kind === "agent" ? "에이전트" : kind === "human" ? "사람" : UNKNOWN_LABEL;
  return name && base !== UNKNOWN_LABEL ? `${base}: ${name}` : base;
}
