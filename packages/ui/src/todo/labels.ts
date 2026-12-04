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

export function assigneeLabel(kind: string, name?: string): string {
  const base =
    kind === "tool" ? "도구" : kind === "agent" ? "에이전트" : kind === "human" ? "사람" : UNKNOWN_LABEL;
  return name && base !== UNKNOWN_LABEL ? `${base}: ${name}` : base;
}
