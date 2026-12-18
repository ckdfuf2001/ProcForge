export type RunMode = "record" | "replay" | "passthrough" | "live";

export type RunOptions = {
  procforgeDir: string;
  projectRoot: string;
  sessionId: string;
  /** 서브트리 루트 (미지정 시 전체) */
  nodeId?: string;
  mode?: RunMode;
  /** golden/cassette 갱신 허용 */
  updateGolden?: boolean;
  /** bash 내장 실행 허용 (기본 false) */
  allowBash?: boolean;
  /** projectRoot 읽기 폴백 허용 (기본 false, M3.2-4) */
  allowProjectRead?: boolean;
  /** hash 변경 노드+하류만 실행 */
  changed?: boolean;
  runId?: string;
  /** 재실행 제외 (M5 run 스텝, golden 출력으로 의존 공급) */
  skipNodeIds?: string[];
  /** generated 인자 공급값 (M5, nodeId → 키→값) */
  supplied?: Record<string, Record<string, unknown>>;
  /** 승인된 external 노드 (M5) */
  approvedNodeIds?: string[];
  /** 무인 실행 (M5.5-4. external은 approvals 일치 시에만 실행, 불일치 시 fail ["approval"]) */
  unattended?: boolean;
  /** M7-5-a: 실행 중 스크립트 자식 pid 등록/해제 (취소가 트리를 죽이도록) */
  onScriptChild?: (pid: number) => void;
  onScriptChildEnd?: (pid: number) => void;
  /** M7-5-a: 취소 여부 (참이면 스크립트 트리를 죽이고 cancelled) */
  isRunCancelled?: () => boolean;
  /** 도구 호출 재시도 (M5.6-f. readOnly + sideEffect none만, 지수 백오프). */
  toolRetry?: { attempts?: number; baseMs?: number; extraTransient?: string[] };
  /** unverified>0 통과 허용 (M5.7.1. 기본 false = 무인 실행 fail-on). */
  allowUnverified?: boolean;
  /** 사전 승인 목록 (M5.5-4. runSession이 procedures/<name>/approvals.json에서 로드) */
  approvals?: import("../services/approvals.js").ApprovalEntry[];
  /** 절차서 이름 (M5 run state 기록용) */
  procedure?: string;
  /** 절차서 디렉터리 (M5.5-3 state.json 위치. 미지정 시 procedures/<name>) */
  procedureDir?: string;
  /** M7-close-i: 누적 상태 루트 (--state). 기본 .procforge/state */
  stateRoot?: string;
  /** M7-close-i: 누적 선언 (runSession이 procedure.json에서 로드) */
  accumulate?: import("@proof/shared/procedure.js").AccumulateSpec[];
  /** 실행 간 상태 (M5.5-3. runSession이 로드, resolveArgs에 전달) */
  state?: Record<string, unknown>;
  /** 원격 core (M6-5. 지정 시 세션·노드를 가져와 로컬에 하이드레이트 후 실행) */
  core?: import("@proof/shared/core-client.js").CoreClient;
  /** M16-6: agent 담당 호출 주입 (기본 상수 http://127.0.0.1:5552) */
  agentBaseUrl?: string;
  agentFetch?: typeof fetch;
  agentPollMs?: number;
  /** M16-6: 타임아웃 테스트용 기본값 재정의(노드 timeoutMs가 우선) */
  agentTimeoutMs?: number;
  /** M17-1: settings 모델 (provider/model) */
  agentModel?: { providerID: string; modelID: string };
  /** M19-agents: AI 단계 실행기 (settings.json executor, 기본 opencode-http) */
  agentExecutor?: "opencode-http" | "host" | "none";
};

export type NodeResultStatus =
  | "pass"
  | "fail"
  | "unverified"
  | "skipped"
  | "blocked"
  | "suspended"
  /** M8-1-0 보정: 재검증 대기 — 실행하지 않고 별도 보고(pass 미포함) */
  | "needs_reverify"
  /** M13-1: 사용자 취소로 중단 — 실패가 아니다 */
  | "cancelled";

export type NodeResult = {
  nodeId: string;
  status: NodeResultStatus;
  failedConstraints: string[];
  unverified?: string[];
  detail?: string;
  /** map 항목 실패 인덱스 (M5.5-1) */
  failedItems?: number[];
  /** M16-6: agent 성공 출력 */
  output?: { text: string; sessionId: string; source?: "direct" | "reported" };
  durationMs: number;
};

/**
 * M13-1-fix: 취소 reject 판정 (3개 catch 공용).
 * `throw null` 같은 비객체 throw에도 안전하다 (catch 안에서 다시 던지지 않는다).
 */
export function isCancelReject(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: unknown }).code === "cancelled"
  );
}

export type RunReport = {
  runId: string;
  sessionId: string;
  mode: RunMode;
  at: string;
  results: NodeResult[];
  summary: {
    pass: number;
    fail: number;
    unverified: number;
    skipped: number;
    blocked: number;
    suspended: number;
    /** M8-1-0 보정: 재검증 대기 노드 수 (실행 안 함) */
    needsReverify: number;
  };
  nodeHashes: Record<string, string>;
};

export type ToolResponse = {
  resultText: string;
  resultJson?: unknown;
};

/** M9-2-2: 실행 종료 시 노드 산출 CSV 행 수 (runs/<runId>/metrics.json) */
export type RunMetrics = {
  runId: string;
  procedure: string;
  at: string;
  nodes: {
    nodeId: string;
    files: { path: string; rows?: number; reason?: string }[];
  }[];
};

/** M9-2-3: 절차서별 latest 인덱스 (runs/by-procedure/<name>/latest.json) */
export type ProcedureLatest = {
  runId: string;
  status: "done" | "failed" | "cancelled";
  at: string;
};
