import { z } from "zod";
import {
  NodeSchema,
  type Constraint,
  type Node,
  type Session,
} from "@proof/shared/schema.js";

// 응답 크기 축소용 요약 뷰 (M2.5-5). full 노드는 pf_get_node에서만.

export function constraintSummary(c: Constraint): string {
  const s = c.spec as Record<string, unknown>;
  switch (c.kind) {
    case "file_exists":
      return `path=${s["path"]}`;
    case "json_path_exists":
      return `path=${s["jsonPointer"] ?? s["jsonPath"] ?? s["path"]}`;
    case "equals":
      return `path=${s["path"] ?? "(value)"}`;
    case "regex":
      return `pattern=${s["pattern"]}`;
    case "count":
      return s["exact"] !== undefined
        ? `exact=${s["exact"]}`
        : `min=${s["min"] ?? "-"} max=${s["max"] ?? "-"}`;
    case "numeric_match":
      return s["expected"] !== undefined
        ? `expected=${s["expected"]}`
        : `min=${s["min"] ?? "-"} max=${s["max"] ?? "-"}`;
    case "pptx_table_sum":
      return `path=${s["path"]} expected=${s["expected"]}`;
    case "csv_rows":
      return `path=${s["path"]} ${s["op"]} ${s["value"] ?? s["expected"] ?? s["expectedRef"] ?? "-"}`;
    case "schema":
      return "json-schema";
    case "llm_rubric":
      return `rubric=${String(s["rubric"]).slice(0, 40)}`;
  }
}

export const ConstraintSummarySchema = z.object({
  id: z.string(),
  kind: z.string(),
  summary: z.string(),
});
export const AttemptSummarySchema = z.object({
  id: z.string(),
  at: z.string(),
  tool: z.object({ server: z.string(), name: z.string() }),
  verdict: z.enum(["pass", "fail"]).optional(),
  failedConstraints: z.array(z.string()),
});
export const NodeSummarySchema = z.object({
  id: z.string(),
  goal: z.string(),
  /** M10-why-1: 분해 사유 1줄 (선택, M8-1-close2 a 교훈: 요약 누락 금지). */
  why: z.string().optional(),
  status: z.string(),
  depth: z.number(),
  dependsOn: z.array(z.string()),
  constraints: z.array(ConstraintSummarySchema),
  // M8-1-close2 a: 공유 NodeSchema 와 한 벌로 쓴다 (M8-ui-1이 id·revision을
  // 넣었는데 요약 스키마만 옛날({at,text})이라 MCP -32602가 났다).
  advice: NodeSchema.shape.advice,
  lastAttempt: AttemptSummarySchema.nullable(),
  retriesLeft: z.number(),
});
export type NodeSummary = z.infer<typeof NodeSummarySchema>;

/** 총 시도 횟수 = maxRetries + 1 기준 잔여 횟수 */
export function retriesLeft(node: Node, limits: Session["limits"]): number {
  return Math.max(0, limits.maxRetries + 1 - node.attempts.length);
}

export function nodeSummary(
  node: Node,
  limits: Session["limits"],
): NodeSummary {
  const last = node.attempts[node.attempts.length - 1];
  return {
    id: node.id,
    goal: node.goal,
    ...(node.why !== undefined ? { why: node.why } : {}),
    status: node.status,
    depth: node.depth,
    dependsOn: node.dependsOn,
    constraints: node.constraints.map((c) => ({
      id: c.id,
      kind: c.kind,
      summary: constraintSummary(c),
    })),
    advice: node.advice,
    lastAttempt: last
      ? {
          id: last.id,
          at: last.at,
          tool: last.tool,
          verdict: last.verdict,
          failedConstraints: last.failedConstraints,
        }
      : null,
    retriesLeft: retriesLeft(node, limits),
  };
}

// ---- 도구별 outputSchema (계약 테스트와 공유) ----

export const ErrorEnvelopeShape = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    hint: z.string().optional(),
  }),
});

export const PfStartOutputSchema = z.object({
  sessionId: z.string(),
  node: NodeSummarySchema,
  instruction: z.string(),
  warnings: z.array(z.string()),
  sessionExpiresInDays: z.number(),
  opencodeVersion: z.string().optional(),
  /** 실제 저장소 경로 (M7-1-6, TUI/webui 갈라짐 방지 확인용) */
  storeDir: z.string(),
});
export const PfNextOutputSchema = z.object({
  done: z.boolean(),
  node: NodeSummarySchema.optional(),
  blocked: z
    .array(
      z.object({
        nodeId: z.string(),
        waitingOn: z.array(z.string()),
        reason: z.string(),
      }),
    )
    .optional(),
  instruction: z.string().optional(),
  enteredProbing: z.boolean().optional(),
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
  /** ref 해석 인자 (M5.8.2-2: probing에 그대로 쓸 값) */
  resolvedInputs: z.record(z.unknown()).optional(),
});
export const PfReportOutputSchema = z.object({
  verdict: z.enum(["pass", "fail", "unverifiable"]),
  failedConstraints: z.array(z.string()),
  unverified: z.array(z.string()).optional(),
  instruction: z.string(),
  warnings: z.array(z.string()).optional(),
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const PfSplitOutputSchema = z.object({
  node: NodeSummarySchema,
  created: z.array(NodeSummarySchema),
  instruction: z.string(),
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const PfConfirmLeafOutputSchema = z.object({
  node: NodeSummarySchema,
  instruction: z.string(),
  warnings: z.array(z.string()),
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const PfRetryOutputSchema = z.object({
  node: NodeSummarySchema,
  instruction: z.string(),
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
});
export const PfAskHumanOutputSchema = z.object({
  node: NodeSummarySchema,
  instruction: z.string(),
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const PfAdviseOutputSchema = z.object({
  constraints: z.array(ConstraintSummarySchema),
  rejected: z.array(z.object({ proposal: z.unknown(), reason: z.string() })),
  note: z.string().optional(),
  node: NodeSummarySchema,
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const TreeEntrySchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  goal: z.string(),
  status: z.string(),
  node: NodeSchema.optional(),
});
export const PfTreeOutputSchema = z.object({
  entries: z.array(TreeEntrySchema),
  counts: z.record(z.number()),
  hasMore: z.boolean(),
  nextCursor: z.number().nullable(),
});
export const PfGetNodeOutputSchema = z.object({ node: NodeSchema });
export const FindResultSchema = z.object({
  name: z.string(),
  goal: z.string(),
  steps: z.number(),
  params: z.array(z.object({ name: z.string(), required: z.boolean() })),
  lastRun: z
    .object({ status: z.string(), at: z.string() })
    .nullable(),
  score: z.number(),
});
export const PfFindOutputSchema = z.object({
  results: z.array(FindResultSchema),
  total: z.number(),
});
export const PfLockOutputSchema = z.object({
  node: NodeSummarySchema,
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const PfReopenOutputSchema = z.object({
  node: NodeSummarySchema,
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const PfEditArgsOutputSchema = z.object({
  node: NodeSummarySchema,
  instruction: z.string(),
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const PfEditNodeOutputSchema = z.object({
  node: NodeSummarySchema,
  instruction: z.string(),
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const PfApproveOutputSchema = z.object({
  node: NodeSummarySchema,
  revision: z.number().optional(),
  changedNodeIds: z.array(z.string()).optional(),
});
export const CatalogEntrySummarySchema = z.object({
  server: z.string(),
  name: z.string(),
  schemaHash: z.string(),
});
export const PfRefreshCatalogOutputSchema = z.object({
  entries: z.array(CatalogEntrySummarySchema),
  warnings: z.array(z.string()),
  cached: z.boolean(),
});
export const PfTestOutputSchema = z.object({
  runId: z.string(),
  mode: z.string(),
  passed: z.number(),
  failed: z.number(),
  unverified: z.number(),
  skipped: z.number(),
  blocked: z.number(),
  /** M8-1-0: 재검증 대기 노드 수 (실행 안 함) */
  needsReverify: z.number(),
  reportPath: z.string(),
  junitPath: z.string(),
  sessionId: z.string().optional(),
});
export const PfFinalizeOutputSchema = z.object({
  name: z.string(),
  dir: z.string(),
  warnings: z.array(z.string()),
  files: z.array(z.string()),
  commandFile: z.string().optional(),
});
export const PfRunStartOutputSchema = z.object({
  runId: z.string(),
  sessionId: z.string(),
  procedure: z.string(),
  params: z.record(z.string()),
});
export const PfRunNextOutputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("need_generated"),
    runId: z.string(),
    sessionId: z.string(),
    nodeId: z.string(),
    instruction: z.string(),
    inputs: z.record(z.unknown()),
  }),
  z.object({
    kind: z.literal("need_approval"),
    runId: z.string(),
    sessionId: z.string(),
    nodeId: z.string(),
    instruction: z.string(),
    approvalHint: z.string(),
  }),
  z.object({
    kind: z.literal("need_human"),
    runId: z.string(),
    sessionId: z.string(),
    nodeId: z.string(),
    instruction: z.string(),
  }),
  z.object({
    kind: z.literal("need_agent"),
    runId: z.string(),
    sessionId: z.string(),
    nodeId: z.string(),
    instruction: z.string(),
    briefPath: z.string(),
    reportPath: z.string(),
    role: z.string(),
    tier: z.string(),
  }),
  z.object({
    kind: z.literal("done"),
    runId: z.string(),
    sessionId: z.string(),
    pass: z.number(),
    fail: z.number(),
    unverified: z.number(),
    skipped: z.number(),
    blocked: z.number(),
    suspended: z.number(),
  }),
  z.object({
    kind: z.literal("failed"),
    runId: z.string(),
    sessionId: z.string(),
    nodeId: z.string(),
    detail: z.string(),
    hint: z.string(),
  }),
]);
export const PfRunSupplyOutputSchema = PfRunNextOutputSchema;
/** MCP 등록용 loose 형태 (SDK는 union outputSchema 미지원 — 목록 노출·호출 검증용) */
export const PfRunNextMcpOutputSchema = z.object({
  kind: z.enum(["need_generated", "need_approval", "need_human", "done", "failed"]),
  runId: z.string(),
  sessionId: z.string(),
  nodeId: z.string().optional(),
  instruction: z.string().optional(),
  inputs: z.record(z.unknown()).optional(),
  approvalHint: z.string().optional(),
  pass: z.number().optional(),
  fail: z.number().optional(),
  unverified: z.number().optional(),
  skipped: z.number().optional(),
  blocked: z.number().optional(),
  suspended: z.number().optional(),
  detail: z.string().optional(),
  hint: z.string().optional(),
});
export const PfRunSupplyMcpOutputSchema = PfRunNextMcpOutputSchema;

export const OUTPUT_SCHEMAS: Record<string, z.ZodTypeAny> = {
  pf_start: PfStartOutputSchema,
  pf_next: PfNextOutputSchema,
  pf_report: PfReportOutputSchema,
  pf_split: PfSplitOutputSchema,
  pf_confirm_leaf: PfConfirmLeafOutputSchema,
  pf_retry: PfRetryOutputSchema,
  pf_ask_human: PfAskHumanOutputSchema,
  pf_advise: PfAdviseOutputSchema,
  pf_tree: PfTreeOutputSchema,
  pf_get_node: PfGetNodeOutputSchema,
  pf_find: PfFindOutputSchema,
  pf_lock: PfLockOutputSchema,
  pf_reopen: PfReopenOutputSchema,
  pf_edit_args: PfEditArgsOutputSchema,
  pf_edit_node: PfEditNodeOutputSchema,
  pf_approve: PfApproveOutputSchema,
  pf_refresh_catalog: PfRefreshCatalogOutputSchema,
  pf_test: PfTestOutputSchema,
  pf_finalize: PfFinalizeOutputSchema,
  pf_run_start: PfRunStartOutputSchema,
  pf_run_next: PfRunNextOutputSchema,
  pf_run_supply: PfRunSupplyOutputSchema,
};
