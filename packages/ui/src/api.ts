
// UI API 타입 (JSON 계약. shared DTO 모양을 미러링 — ui는 local import 금지).
export type SessionRow = {
  sessionId: string;
  request: string;
  revision: number;
  createdAt: string;
  lastUsedAt: number | null;
  nodeCount: number;
  rootStatus: string;
  connectionIds: string[];
  pairings: { openCodeSessionId: string; at: string }[];
};

export type StoreInfo = {
  storeDir: string;
  projectRoot: string;
  duplicateWarning: string | null;
};

export type Pairings = {
  pairs: Record<
    string,
    { openCodeSessionId: string; pfSessionId: string; at: string }
  >;
  history: { openCodeSessionId: string; pfSessionId: string; at: string }[];
};

export type NodeRow = {
  id: string;
  goal: string;
  status: string;
  depth: number;
  dependsOn: string[];
  attempts: number;
  retriesLeft: number;
  locked: boolean;
  sideEffect: string;
  staleSince?: { revision: number; causeNodeId: string };
  /** M10-3-ui: 분해 사유 1줄 (없으면 null) */
  why: string | null;
};

export type NodeDetail = {
  sessionId: string;
  nodeId: string;
  revision: number;
  goal: string;
  status: string;
  locked: boolean;
  sideEffect: string;
  staleSince: { revision: number; causeNodeId: string } | null;
  /** M10-3-ui: 분해 사유 1줄 (없으면 null) */
  why: string | null;
  /** M8-1-0: 자기 재검증 대기 사유 */
  reverifySince: {
    revision: number;
    causeNodeId: string;
    cause: "advise" | "edit_args" | "edit_node";
  } | null;
  hash: string;
  tool: { server: string; name: string } | null;
  args: Record<string, unknown>;
  dependsOn: string[];
  constraints: { id: string; source: string; kind: string }[];
  advice: { at: string; text: string }[];
  golden: { fixtures: string[]; output: string; ignore: string[] } | null;
  retriesLeft: number;
  attempts: {
    id: string;
    at: string;
    tool: { server: string; name: string };
    verdict: string | null;
    failedConstraints: string[];
    rubricReasons: Record<string, string>;
    resultSummary: string;
    artifactPreviews: {
      /** core가 정한 상대 경로 (표시 전용. 내려받기는 attemptId+idx) */
      rel: string;
      sha256: string;
      size: number;
      mime: string;
      text: string | null;
      truncated: boolean;
    }[];
  }[];
  lastVerdict: string | null;
  lastFailedConstraints: string[];
};

export type NodeEvent = {
  revision: number;
  at: string;
  actor: string;
  method: string;
  nodeIds: string[];
  summary: string;
};

/** M8-1-0: 라운드 아래 노드 이벤트 (의견 → 재검증 → 재확정) */
export type DecompositionEvent = {
  revision: number;
  at: string;
  actor: string;
  method: string;
  summary: string;
  kind: "advise" | "reverify" | "report" | "confirm" | "edit" | "other";
  nodeIds: string[];
};

/** M8-ui2: 분해 라운드 1건 — core가 정한 값만 그대로 (판단 없음) */
export type DecompositionRound = {
  revision: number;
  at: string;
  actor: string;
  depth: number;
  depthSource: "snapshot" | "id";
  parentId: string;
  childIds: string[];
  reason: string | null;
  alternatives: string[];
  causeAdviseIds: string[];
  events?: DecompositionEvent[];
  /** M8-1: 라운드의 부모 노드에 달린 이벤트(분해의 계기) */
  parentEvents?: DecompositionEvent[];
};

/** M8-ui2: 특정 revision 시점 트리 노드 (status null = 그 시점 상태 미상) */
export type HistoryNode = {
  id: string;
  parentId: string | null;
  goal: string | null;
  status: string | null;
  depth: number;
  children: string[];
  dependsOn: string[];
  locked: boolean;
  sideEffect: string | null;
  staleSince?: { revision: number; causeNodeId: string };
  /** M8-1-0: 자기 재검증 대기 사유 */
  reverifySince?: {
    revision: number;
    causeNodeId: string;
    cause: "advise" | "edit_args" | "edit_node";
  };
  hash: string | null;
};

/** M8-ui2: 시점 트리 응답 (structureOnly = 상태 미상 구간이 있음) */
export type TreeAtResponse = {
  nodes: HistoryNode[];
  structureOnly: boolean;
};

export type NodeDetailResponse = {
  detail: NodeDetail;
  events: NodeEvent[];
};

export type TreeResponse = {
  nodes: { nodes: NodeRow[]; revision: number };
  blocked: {
    blocked: { nodeId: string; waitingOn: string[]; reason: string }[];
    needsHuman: string[];
    revision: number;
  };
};

/** M7-5-4: 실행 화면 — 절차서와 param 스키마(required/default). */
export type ProcedureParam = {
  name: string;
  type: string;
  required: boolean;
  default?: string;
  description: string;
};
export type ProcedureRow = { name: string; params: ProcedureParam[] };
export type ProcedureProgress = { name: string; leaves: number; done: number; remaining: string[]; needsReapproval: string[]; progress: number | null; runId: string | null };

/** M11-2-ui: 실행 중 run 1건 (이 프로세스만). waiting이 true면 "승인 대기"로 표시한다. */
export type ActiveRun = { procedure: string; runId: string; status: string; waiting: boolean };

/** 노드별 결과 — status 는 runner 가 준 문자열 그대로 (UI 해석 금지) */
export type RunNodeResult = { nodeId: string; status: string };

export type RunInfo = {
  runId: string;
  status: string;
  procedure: string;
  sessionId: string;
  params: Record<string, string>;
  results: RunNodeResult[];
  summary?: {
    pass: number;
    fail: number;
    unverified: number;
    skipped: number;
    blocked: number;
    suspended: number;
    /** M8-1 c: 재검증 대기 노드 수 (실행 안 함 — 확정 전) */
    needsReverify?: number;
  };
  failedNodeId?: string;
  failedDetail?: string;
  waiting: { nodeId: string; kind: string; at: string } | null;
  suspended: { nodeId: string; kind: string; missing?: string[] } | null;
};

export type RunLogEntry = {
  seq: number;
  at: string;
  level: string;
  nodeId?: string;
  message: string;
};

/** M10-3-ui: 불러온 메모리 1행 (similarProcedures 그대로) */
export type SimilarProcedure = {
  name: string;
  goals: string[];
  latest: { runId: string; status: string; at: string } | null;
  metrics: { files: number; rows: number } | null;
  /** M9-3-4: 수기 교훈 (최대 5개) */
  lessons: { text: string; truncated: boolean }[];
  /** M9-3-4: 집계 요약 (실행 수 + 실패 수 상위 노드) */
  stats: { runs: number; topFails: { nodeId: string; fails: number }[] };
};

/** M10-3-ui: 재분석 초안 (draft.json 그대로) */
export type DraftOp = {
  op: string;
  nodeId: string;
  goal?: string;
  reason?: string;
  [k: string]: unknown;
};
/** M10-4: 가이드 상태 (guides/<id>.json 그대로). */
export type GuideStepState = {
  status: "pending" | "running" | "waiting" | "done" | "failed" | "cancelled";
  runId?: string;
  /** 실행 세션 (단계 레인 조회용) */
  sessionId?: string;
  updatedAt: string;
};
export type GuideDetail = {
  version: 1;
  guideId: string;
  steps: { procedure: string; params: Record<string, string> }[];
  state: GuideStepState[];
  createdAt: string;
  updatedAt: string;
};
export type DraftDetail = {
  draftId: string;
  procedure: string;
  request: string;
  sourceHash: string;
  status: string;
  ops: DraftOp[];
  diff: unknown[];
  reason: string;
  model?: { providerID: string; modelID: string; source: "env" | "default" };
};

export type ApprovalInfo = {
  sessionId: string;
  nodeId: string;
  approvalHash: string;
  script: { rel: string; sha256: string; content: string } | null;
  diff: string | null;
  approved: boolean;
  needsReapproval: boolean;
  /** var/generated 인자 — 명시 선택해야 승인된다 (CLI --allow-wildcard 와 동일) */
  wildcardKeys: string[];
};

async function fail(path: string, r: Response): Promise<ApiError> {
  let message = `${path} ${r.status}`;
  let code: string | undefined;
  try {
    const body = (await r.json()) as { error?: { code?: unknown; message?: unknown } };
    if (typeof body?.error?.message === "string" && body.error.message !== "") {
      message = body.error.message;
    }
    if (typeof body?.error?.code === "string") code = body.error.code;
  } catch {
    // 본문이 없거나 JSON 이 아니면 상태 코드만 남긴다
  }
  return new ApiError(path, r.status, message, code);
}

/** 쓰기: POST + JSON만 (M7-ui4) */
async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await fail(path, r);
  return (await r.json()) as T;
}

/** 쓰기: PUT + JSON (M17-1 settings) */
async function put<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await fail(path, r);
  return (await r.json()) as T;
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw await fail(path, r);
  return (await r.json()) as T;
}

export class ApiError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    message?: string,
    readonly code?: string,
  ) {
    super(message ?? `${path} ${status}`);
  }
}

export const api = {
  post,
  sessions: () => get<{ sessions: SessionRow[] }>("/api/sessions"),
  store: () => get<StoreInfo>("/api/store"),
  llmSettings: () =>
    get<{ provider: string; baseUrl: string; model?: string; apiKeyMasked?: string }>("/api/settings/llm"),
  llmModels: () => get<{ models: { provider: string; models: string[] }[] }>("/api/settings/llm/models"),
  saveLlmSettings: (llm: { provider: string; baseUrl: string; apiKey?: string; model?: string }) =>
    put<{ provider: string; baseUrl: string; model?: string; apiKeyMasked?: string }>("/api/settings/llm", { llm }),
  testLlmSettings: () => post<{ ok: true; ms: number }>("/api/settings/llm/test", {}),
  pairings: () => get<Pairings>("/api/pairings"),
  tree: (sid: string) => get<TreeResponse>(`/api/sessions/${encodeURIComponent(sid)}/tree`),
  // M8-ui2: 분해 라운드 이력 (읽기 전용)
  decompositionHistory: (sid: string) =>
    get<DecompositionRound[]>(
      `/api/sessions/${encodeURIComponent(sid)}/decomposition-history`,
    ),
  // M8-ui2: 특정 revision 시점 트리 (읽기 전용)
  treeAt: (sid: string, revision: number) =>
    get<TreeAtResponse>(
      `/api/sessions/${encodeURIComponent(sid)}/tree-at?revision=${revision}`,
    ),
  nodeDetail: (sid: string, nid: string) =>
    get<NodeDetailResponse>(
      `/api/sessions/${encodeURIComponent(sid)}/nodes/${encodeURIComponent(nid)}`,
    ),
  artifactUrl: (
    sid: string,
    nid: string,
    attemptId: string,
    index: number,
  ) =>
    `/api/sessions/${encodeURIComponent(sid)}/nodes/${encodeURIComponent(nid)}/artifacts/${encodeURIComponent(attemptId)}/${index}`,
  // M7-5-4: 실행 화면
  procedures: () => get<{ procedures: ProcedureRow[] }>("/api/procedures"),
  procedureProgress: () => get<ProcedureProgress[]>("/api/procedures/progress"),
  // M11-2-ui: 실행 중 run 목록 (이 프로세스만, 절차서 이름순).
  activeRuns: () => get<ActiveRun[]>("/api/runs/active"),
  runStart: (procedure: string, params: Record<string, string>) =>
    post<{ runId: string; sessionId: string; procedure: string; params: Record<string, string> }>(
      "/api/runs",
      { procedure, params },
    ),
  runInfo: (runId: string) => get<RunInfo>(`/api/runs/${encodeURIComponent(runId)}`),
  latestRun: (procedure: string) =>
    get<{ runId: string | null }>(`/api/latest-run?procedure=${encodeURIComponent(procedure)}`),
  runCancel: (runId: string) =>
    post<{ runId: string; cancelled: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}/cancel`,
      {},
    ),
  // M7-close-a: 실행 external 승인 (CLI runApprove 와 같은 경로)
  runApprove: (
    runId: string,
    body: {
      nodeId: string;
      approvalHash: string;
      approved: boolean;
      expectedRevision: number;
      note?: string;
      allowWildcard?: string[];
    },
  ) =>
    post<{ runId: string; nodeId: string; approved: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}/approve`,
      body,
    ),
  approvalInfo: (sid: string, nid: string) =>
    get<ApprovalInfo>(
      `/api/sessions/${encodeURIComponent(sid)}/nodes/${encodeURIComponent(nid)}/approval`,
    ),
  approve: (
    sid: string,
    nid: string,
    body: {
      approvalHash: string;
      approved: boolean;
      expectedRevision: number;
      note?: string;
      allowWildcard?: string[];
    },
  ) =>
    post<{ nodeId: string; approvalHash: string; approved: boolean }>(
      `/api/sessions/${encodeURIComponent(sid)}/nodes/${encodeURIComponent(nid)}/approve`,
      body,
    ),
  // M10-3-ui: 왜 수정 (App.editWhy 직접, MCP 없음)
  postWhy: (
    sid: string,
    nid: string,
    body: { why: string; expectedRevision?: number },
  ) =>
    post<{ node: unknown; revision: number; changedNodeIds: string[] }>(
      `/api/sessions/${encodeURIComponent(sid)}/nodes/${encodeURIComponent(nid)}/why`,
      body,
    ),
  // M10-3-ui: 세션 이벤트 이력 JSON (레인 초기 상태 등 과거 이벤트용)
  eventLog: (sid: string, opts?: { afterRevision?: number; limit?: number; tail?: boolean }) => {
    const q = new URLSearchParams();
    if (opts?.afterRevision !== undefined) q.set("afterRevision", String(opts.afterRevision));
    if (opts?.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts?.tail) q.set("tail", "1");
    const s = q.toString();
    return get<{ events: NodeEvent[]; lastRevision: number }>(
      `/api/sessions/${encodeURIComponent(sid)}/event-log${s ? `?${s}` : ""}`,
    );
  },
  // M10-3-ui: 불러온 메모리 — 유사 분석 조회 (읽기 전용)
  similar: (query?: string, limit?: number, sessionId?: string) => {
    const q = new URLSearchParams();
    if (query !== undefined && query !== "") q.set("query", query);
    if (limit !== undefined) q.set("limit", String(limit));
    if (sessionId !== undefined) q.set("sessionId", sessionId);
    const s = q.toString();
    return get<{ procedures: SimilarProcedure[] }>(
      `/api/procedures/similar${s ? `?${s}` : ""}`,
    );
  },
  // M10-3-ui: 재분석 diff 조회·적용 (읽기 전용 조회 + 인덱스 배열 적용)
  getDraft: (draftId: string) =>
    get<DraftDetail>(`/api/drafts/${encodeURIComponent(draftId)}`),
  applyDraft: (draftId: string, opIds: number[]) =>
    post<{
      draftId: string;
      procedure: string;
      applied: { nodeId: string; kind: string }[];
      changedNodes: string[];
      approvalReset: string[];
    }>(
      `/api/drafts/${encodeURIComponent(draftId)}/apply`,
      { opIds },
    ),
  // M10-entry: 재분석 초안 요청 (202 즉시 반환, 백그라운드 완성).
  requestRedraft: (procedure: string, request: string, sessionId?: string) =>
    post<{ draftId: string; status: string }>("/api/drafts", {
      procedure,
      request,
      ...(sessionId !== undefined ? { sessionId } : {}),
    }),
  // M9-3-3: 교훈 자동 구획 갱신 (UI 버튼 전용).
  refreshLessons: (procedure: string) =>
    post<{ procedure: string; lines: number }>(
      `/api/procedures/${encodeURIComponent(procedure)}/lessons/refresh`,
      {},
    ),
  // M10-4: 순차 자동 실행 가이드 (사람 확인 → 단계 실행).
  startGuide: (steps: { procedure: string; params?: Record<string, string> }[], guideId?: string) =>
    post<GuideDetail>("/api/guides", {
      ...(guideId !== undefined ? { guideId } : {}),
      steps,
    }),
  guideStatus: (guideId: string) =>
    get<GuideDetail>(`/api/guides/${encodeURIComponent(guideId)}`),
  advanceGuide: (guideId: string, body?: { stepIndex?: number; timeoutMs?: number }) =>
    post<{ guideId: string; stepIndex: number; status: GuideStepState["status"]; runId: string }>(
      `/api/guides/${encodeURIComponent(guideId)}/advance`,
      body ?? {},
    ),
  cancelGuideStep: (guideId: string, body?: { stepIndex?: number }) =>
    post<{ guideId: string; stepIndex: number; status: "cancelled"; runId: string }>(
      `/api/guides/${encodeURIComponent(guideId)}/cancel`,
      body ?? {},
    ),
};

/** SSE 공통 파서 (EventSource 금지 — 토큰 헤더를 못 붙인다). */
function subscribeSse(
  path: string,
  handlers: {
    onData: (data: string) => void;
    onEvent?: (event: string, data: string) => void;
    onStatus?: (s: "open" | "closed" | "error") => void;
  },
  lastEventId?: { v: number },
): () => void {
  const ctrl = new AbortController();
  void (async () => {
    try {
      const r = await fetch(path, {
        headers: {
          accept: "text/event-stream",
          ...(lastEventId && lastEventId.v > 0
            ? { "last-event-id": String(lastEventId.v) }
            : {}),
        },
        signal: ctrl.signal,
      });
      if (!r.ok || !r.body) {
        handlers.onStatus?.("error");
        return;
      }
      handlers.onStatus?.("open");
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const blocks = buf.split("\n\n");
        buf = blocks.pop() ?? "";
        for (const b of blocks) {
          if (b.startsWith(":")) continue; // heartbeat
          const idm = /^id: (\d+)$/m.exec(b);
          if (idm) {
            if (lastEventId) lastEventId.v = Number(idm[1]);
          }
          const evm = /^event: (.+)$/m.exec(b);
          const dm = /^data: (.*)$/m.exec(b);
          if (evm && handlers.onEvent) {
            handlers.onEvent(evm[1], dm ? dm[1] : "");
            continue;
          }
          if (!dm) continue;
          handlers.onData(dm[1]);
        }
      }
      handlers.onStatus?.("closed");
    } catch {
      if (!ctrl.signal.aborted) handlers.onStatus?.("error");
    }
  })();
  return () => ctrl.abort();
}

/**
 * M7-ui2: 세션 이벤트 SSE 구독.
 */
export function subscribeEvents(
  sid: string,
  onChange: (e: {
    revision: number;
    nodeIds: string[];
    method: string;
    actor: string;
    /** M10-3-events: 레인 식별용 1줄 요약 (200자 상한) */
    summary: string;
  }) => void,
  onStatus?: (s: "open" | "closed" | "error") => void,
): () => void {
  return subscribeSse(
    `/api/sessions/${encodeURIComponent(sid)}/events`,
    {
      onData: (d) => onChange(JSON.parse(d)),
      ...(onStatus ? { onStatus } : {}),
    },
    { v: 0 },
  );
}

/** M7-5-4: 실행 로그 SSE. `end` 이벤트로 종료를 알린다. */
export function subscribeRunLog(
  runId: string,
  onEntry: (e: RunLogEntry) => void,
  onEnd?: (status: string) => void,
  onStatus?: (s: "open" | "closed" | "error") => void,
): () => void {
  return subscribeSse(
    `/api/runs/${encodeURIComponent(runId)}/stream`,
    {
      onData: (d) => onEntry(JSON.parse(d) as RunLogEntry),
      onEvent: (ev, d) => {
        if (ev === "end") {
          const parsed = d ? (JSON.parse(d) as { status?: string }) : {};
          onEnd?.(parsed.status ?? "");
        }
      },
      ...(onStatus ? { onStatus } : {}),
    },
    { v: 0 },
  );
}
