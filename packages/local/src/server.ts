import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  NodeIdSchema,
  SessionIdSchema,
  ConstraintSchema,
} from "@proof/shared/schema.js";
import {
  AdviseInputSchema,
  ApproveInputSchema,
  AskHumanInputSchema,
  ConfirmLeafInputSchema,
  EditArgsInputSchema,
  EditNodeInputSchema,
  FinalizeInputSchema,
  FindInputSchema,
  GetNodeInputSchema,
  LockInputSchema,
  NextInputSchema,
  RefreshCatalogInputSchema,
  ReopenInputSchema,
  ReportInputSchema,
  RetryInputSchema,
  RunNextInputSchema,
  RunStartInputSchema,
  RunSupplyInputSchema,
  SplitInputSchema,
  StartInputSchema,
  TestInputSchema,
  TreeInputSchema,
} from "@proof/shared/dto.js";
import { errorCodeOf } from "@proof/shared/errors.js";
import { logger } from "./logger.js";
import { detectDuplicateStores, newConnectionId } from "./app/store-dir.js";
import { OUTPUT_SCHEMAS } from "./app/surface.js";
import { logEvent } from "./app/surface.js";
import {
  PfRunNextMcpOutputSchema,
  PfRunSupplyMcpOutputSchema,
} from "./app/surface.js";
import { APP_METHODS } from "./app/tools.js";
import type { ProcForgeApp } from "./app/app.js";
import { PROMPT_TEXT, DEFAULT_SESSION_TTL_MS } from "./app/app.js";

export { PROMPT_TEXT, DEFAULT_SESSION_TTL_MS };

export type ServerDeps = {
  app: ProcForgeApp;
  procforgeDir: string;
  readOnly?: boolean;
  /** 중복 저장소 감지용 (M7-1-6, 생략 시 cwd) */
  projectRoot?: string;
  /** MCP 연결 id (M7-1-7. 생략 시 연결마다 randomUUID) */
  connectionId?: string;
};

/** 도구 등록 순서 (결정적, 스냅샷 테스트 대상) */
export const TOOL_NAMES = [
  "pf_start",
  "pf_next",
  "pf_report",
  "pf_split",
  "pf_confirm_leaf",
  "pf_retry",
  "pf_ask_human",
  "pf_approve",
  "pf_advise",
  "pf_tree",
  "pf_get_node",
  "pf_find",
  "pf_lock",
  "pf_reopen",
  "pf_edit_args",
  "pf_edit_node",
  "pf_refresh_catalog",
  "pf_test",
  "pf_finalize",
  "pf_run_start",
  "pf_run_next",
  "pf_run_supply",
] as const;

export const READ_ONLY_TOOLS = ["pf_tree", "pf_get_node", "pf_find"] as const;

/** M19-fix F3: 에이전트가 따를 핵심 규칙 1줄 (도구 설명·webui 첫 메시지 규칙 공용). */
export const PROOF_RULE =
  "1) pf_find로 먼저 찾는다 2) 찾았으면 이름·값을 보여주고 사용자 확인을 받은 뒤 pf_run_start 3) 실행이 실패하면 직접 대신하지 말고 실패 내용을 보고하고 지시를 기다린다 4) 없으면 pf_start로 분해";

export const HINTS: Record<string, string> = {
  bad_request: "입력을 고쳐 재호출하라.",
  bad_args:
    "등록된 인자만 사용하라. 오타·유사 키를 확인하고 pf_confirm_leaf 재호출.",
  conflict: "pf_tree로 현재 상태를 확인하고 상태에 맞는 도구를 호출하라.",
  not_found: "pf_tree로 id를 확인하라.",
  session_not_found: "pf_start로 새 세션을 시작하라.",
  unimplemented: "해당 마일스톤 구현 후 사용하라.",
  internal: "다시 시도하라. 계속되면 pf_tree로 상태를 확인하라.",
  io_error: "입력 수정으로 해결 안 됨, 재시도 또는 디스크/권한 확인.",
  bad_ref_field: "ref 필드가 상류 출력에 없음. 바인딩 수정 후 재확정하라.",
  unauthorized: "API 키 확인 (Authorization: Bearer).",
};

function errResult(e: unknown) {
  const code = errorCodeOf(e);
  const hint =
    (e as { hint?: string } | null)?.hint ?? HINTS[code] ?? HINTS["internal"];
  const message =
    code === "internal"
      ? "내부 오류가 발생했다."
      : e instanceof Error
        ? e.message
        : String(e);
  if (code === "internal")
    logger.error(
      "internal",
      e instanceof Error ? (e.stack ?? e.message) : String(e),
    );
  // 에러에는 structuredContent를 붙이지 않는다. SDK 출력 검증이 object 스키마만
  // 지원하고, 엄격한 클라이언트는 에러 봉투를 성공 스키마로 검증해 실제 에러를
  // -32602로 가린다. 형식 고정 (M5.3-0-3): 첫 줄 "<code>: <message>",
  // 선택 둘째 줄 "hint: <hint>".
  const hintText = `${hint}`.trim();
  // M5.3-6: message 내 줄바꿈은 "; "로 치환 (1줄 계약).
  const oneLine = `${message}`.replace(/\r?\n/g, "; ");
  const text =
    hintText.length > 0
      ? `${code}: ${oneLine}\nhint: ${hintText}`
      : `${code}: ${oneLine}`;
  return {
    isError: true as const,
    content: [{ type: "text" as const, text }],
  };
}

function ok(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

const READ_ONLY_ANN = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
};
const WRITE_ANN = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

export function buildServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: "procforge-local", version: "0.2.0" });
  const { app } = deps;
  // M7-1-7: 연결마다 id 부여 (호출 귀속). 생략 시 서버당 1개 발급.
  const connectionId = deps.connectionId ?? newConnectionId();
  const enabled = (name: string) =>
    !deps.readOnly || (READ_ONLY_TOOLS as readonly string[]).includes(name);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const R = (name: string, config: any, cb: any) => {
    if (enabled(name))
      server.registerTool(name, config, logged(name, cb) as never);
  };
  // M4.2-4-3: APP_METHODS 디스패치 (1:1 매핑 단일 원천).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const H = (name: keyof typeof APP_METHODS) => async (a: any) => {
    try {
      const method = APP_METHODS[name] as keyof ProcForgeApp;
      return ok(
        (await (app[method] as (arg: any) => Promise<Record<string, unknown>>)(
          a,
        )) as Record<string, unknown>,
      );
    } catch (e) {
      return errResult(e);
    }
  };
  // pf_* 호출 기록 (trace용, M3.5)
  // M5.8.1-6: actor + MCP initialize clientInfo 기록. clientInfo는
  // underlying Server.getClientVersion()에서 읽는다 (판단 없음, 전달만).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const clientFields = ():
    { clientName: string; clientVersion: string } | Record<string, never> => {
    try {
      const cv = (
        server as unknown as {
          server?: {
            getClientVersion?: () =>
              { name: string; version: string } | undefined;
          };
        }
      ).server?.getClientVersion?.();
      if (cv && typeof cv.name === "string" && typeof cv.version === "string") {
        return { clientName: cv.name, clientVersion: cv.version };
      }
    } catch {
      // 무시 (연결 전 등)
    }
    return {};
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const logged = (name: string, cb: any) => async (a: any, extra: any) => {
    const r = (await cb(a, extra)) as {
      isError?: boolean;
      structuredContent?: { sessionId?: string };
    };
    try {
      const sid =
        (a.sessionId as string | undefined) ??
        r.structuredContent?.sessionId ??
        "";
      if (sid) {
        logEvent(deps.procforgeDir, {
          at: new Date().toISOString(),
          tool: name,
          sessionId: sid,
          nodeId: a.nodeId as string | undefined,
          ok: !r.isError,
          actor:
            typeof (a as { actor?: unknown }).actor === "string"
              ? (a as { actor: string }).actor
              : "host",
          ...clientFields(),
          connectionId,
        });
      }
    } catch {
      // 추적 실패 무시
    }
    return r;
  };

  R(
    "pf_start",
    {
      title: "세션 시작",
      description: [
        "새 분해 세션을 시작한다.",
        "선수 호출: 없음. 요청 1건당 세션 1개.",
        'request(필수, 예: "9월 월간보고서"), params(선택, 예: {"month":"2026-09"}),',
        "toolCatalog(선택, 생략 시 자동 수집), seedFiles(선택, sandbox에 복사할 참조 파일),",
        'limits(선택, 예: {"maxDepth":5,"maxRetries":2,"maxNodes":50}).',
        "세션·루트 노드·수행 지침 반환. 세션은 30일 미사용 시 만료. 다음: pf_next.",
      ].join("\n"),
      inputSchema: StartInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_start"] as never,
      annotations: WRITE_ANN,
    },
    // M5.8.1-6: 세션 메타·버전 판별용 clientInfo를 App 입력에 전달 (서버가 기입, 판단 없음).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (async (a: any) =>
      H("pf_start")({
        ...(a as Record<string, unknown>),
        ...clientFields(),
      })) as never,
  );

  R(
    "pf_next",
    {
      title: "다음 노드 조회",
      description: [
        "처리할 노드 1개를 의존성 순서로 받는다.",
        "선수: pf_start. 매 단계마다 호출.",
        "인자: sessionId.",
        "노드 요약과 지침 반환. done=true면 종료. 다음: 실행 후 pf_report, 크면 pf_split.",
      ].join("\n"),
      inputSchema: NextInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_next"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_next"),
  );

  R(
    "pf_report",
    {
      title: "실행 결과 보고",
      description: [
        "leaf 후보 실행 결과를 보고한다.",
        "선수: pf_next. 실행은 호스트가 자기 도구로 수행.",
        "tool/args/resultSummary/selfVerdict(판정)/selfReason(사유, 필수),",
        "artifacts(sandbox 상대경로, 선택, 5MB 상한), rubricReasons(사람 판단 항목 사유, 선택).",
        "통과해도 자동 확정 없음. 다음: pf_confirm_leaf 또는 pf_split.",
      ].join("\n"),
      inputSchema: ReportInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_report"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_report"),
  );

  R(
    "pf_split",
    {
      title: "노드 분해",
      description: [
        "노드를 하위 작업으로 나눈다.",
        "선수: pf_next. 도구 1회로 안 될 때.",
        'children(필수, 최소 1개, 예: [{"goal":"슬라이드 목록 읽기"}]).',
        '외부 부작용 자식은 sideEffect 지정 (예: {"goal":"발송", "sideEffect":"external"}).',
        "reason(필수, 10~1000자): 왜 이렇게 나눴는지 쓴다. 사람이 이 사유와 대안을 읽고 의견을 준다. 왜 이렇게 나눴는지, 버린 방법은 무엇인지 쓴다.",
        "alternatives(선택, 최대 3개·각 300자): 버린 대안.",
        "부모와 생성된 자식 반환. 다음: pf_next로 자식 처리.",
      ].join("\n"),
      inputSchema: SplitInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_split"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_split"),
  );

  R(
    "pf_confirm_leaf",
    {
      title: "leaf 확정",
      description: [
        "통과한 시도를 leaf로 확정한다.",
        "선수: pf_report(verdict=pass).",
        "tool(마지막 실행과 동일), argSpecs(필수, 실행 인자 키 전체를 fixed/var/generated/script로 분류,",
        '예: {"month":{"kind":"var","ref":"${params.month}"}}), ignore(선택, 비교 제외 JSON 경로).',
        "var/generated ref는 실제 params 키·노드 출력이어야 하며, 무관한 ref는 재바인딩을 깨뜨린다.",
        "sideEffect(선택): external 노드는 pf_confirm_leaf에 sideEffect 전달.",
        "external은 직접 실행·보고 금지 — dry-run 계획을 pf_ask_human으로 보고하고",
        "pf_approve 승인 후 확정한다 (미승인 확정 거부).",
        'bash로 실행한 것은 script leaf로 확정하라 (kind:"script", scripts/<노드>.py|mjs).',
        "runner 실행 불가 도구(opencode/bash 등)는 확정 거부된다 (allowBash opt-in 제외).",
        "leaf 확정과 golden 기록 반환. 다음: pf_next.",
      ].join("\n"),
      inputSchema: ConfirmLeafInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_confirm_leaf"],
      annotations: WRITE_ANN,
    },
    H("pf_confirm_leaf"),
  );

  R(
    "pf_retry",
    {
      title: "재시도",
      description: [
        "실패한 노드를 다시 시도한다.",
        "선수: pf_report(verdict=fail) 또는 needs_human.",
        "reason(필수, 재시도 사유, 기록용).",
        "probing 복귀 또는 한도 초과 시 needs_human. 다음: 실행 후 pf_report.",
      ].join("\n"),
      inputSchema: RetryInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_retry"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_retry"),
  );

  R(
    "pf_ask_human",
    {
      title: "사람에게 질문",
      description: [
        "사람 판단이 필요해 질문을 남긴다.",
        "선수: pf_next(외부 영향 노드) 또는 막힌 노드.",
        "question(필수, 사람에게 물을 내용), plan(선택, {tool,args} dry-run 계획, 승인 대상).",
        "needs_human 전환. 계획이 있으면 pf_approve 대기, 없으면 pf_advise 대기.",
      ].join("\n"),
      inputSchema: AskHumanInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_ask_human"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_ask_human"),
  );

  R(
    "pf_approve",
    {
      title: "계획 승인",
      description: [
        "dry-run 계획을 승인하거나 거부한다.",
        "선수: pf_ask_human(계획 포함) 이후 needs_human.",
        "approved(필수), note(선택, 거부 사유·승인 메모).",
        "승인 시 확정 가능 상태(probing)로, 거부 시 open으로. 다음: 승인 후 pf_confirm_leaf.",
      ].join("\n"),
      inputSchema: ApproveInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_approve"] as never,
      annotations: WRITE_ANN,
    },
    // M19 결정 6: 외부 영향(sideEffect external) 단계 승인은 사람 채널(UI·CLI)에서만.
    async (a: unknown) => {
      const args = a as { sessionId?: unknown; nodeId?: unknown };
      if (typeof args.sessionId === "string" && typeof args.nodeId === "string") {
        try {
          const { node } = await app.getNode({
            sessionId: args.sessionId,
            nodeId: args.nodeId,
          });
          if ((node as { sideEffect?: string }).sideEffect === "external") {
            return errResult(
              Object.assign(
                new Error("외부 영향 단계는 사람 화면에서 승인해야 합니다"),
                { code: "conflict" },
              ),
            );
          }
        } catch {
          // 노드 조회 실패는 아래 원래 approve 오류로 이어진다.
        }
      }
      return H("pf_approve")(a);
    },
  );

  R(
    "pf_advise",
    {
      title: "조언 등록",
      description: [
        "사람 조언을 조건으로 등록한다.",
        "선수: needs_human 노드.",
        'text(필수, 예: "매출은 세전 기준"), proposedConstraints(선택, 호스트 제안 조건 배열).',
        "제안은 최신 fixture로 평가해 채택/거부. needs_human이면 open 복귀. 다음: pf_next.",
        '금액 비교 제안 시 expected에 참조 허용 ("$노드.필드" 약식, "${params.x}").',
      ].join("\n"),
      inputSchema: AdviseInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_advise"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_advise"),
  );

  R(
    "pf_tree",
    {
      title: "트리 조회",
      description: [
        "트리 요약을 조회한다.",
        "선수: pf_start 이후 언제든.",
        "detail(summary|full, 기본 summary), nodeId(서브트리, 선택), limit(기본 50), cursor(기본 0).",
        "목록·상태별 개수·hasMore 반환. 상세가 필요하면 pf_get_node.",
      ].join("\n"),
      inputSchema: TreeInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_tree"] as never,
      annotations: READ_ONLY_ANN,
    },
    H("pf_tree"),
  );

  R(
    "pf_get_node",
    {
      title: "노드 상세 조회",
      description: [
        "단일 노드 전체를 조회한다.",
        "선수: pf_tree로 id 확인 후.",
        "nodeId 지정. 전체 attempts·조건 포함. 다음: 상태에 맞는 도구 호출.",
      ].join("\n"),
      inputSchema: GetNodeInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_get_node"] as never,
      annotations: READ_ONLY_ANN,
    },
    H("pf_get_node"),
  );

  R(
    "pf_find",
    {
      title: "절차서 찾기",
      description: [
        "기존 절차서를 이름·목표·단계 목표로 찾는다 (읽기 전용, LLM 없음).",
        `규칙: ${PROOF_RULE}`,
        "인자: query(필수, 자연어 또는 이름 일부), limit(선택, 기본 3·최대 5).",
        "각 결과: name, goal, steps, params, lastRun, score. 다음: 결과 확인 후 pf_run_start.",
      ].join("\n"),
      inputSchema: FindInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_find"] as never,
      annotations: READ_ONLY_ANN,
    },
    H("pf_find"),
  );

  R(
    "pf_lock",
    {
      title: "노드 잠금",
      description: [
        "노드를 승인 잠금한다.",
        "선수: leaf 확정 후.",
        "잠긴 노드와 그 조상은 재분해 금지. 다음: pf_next 계속 또는 pf_reopen.",
      ].join("\n"),
      inputSchema: LockInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_lock"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_lock"),
  );

  R(
    "pf_reopen",
    {
      title: "노드 재오픈",
      description: [
        "잠금을 풀고 노드를 다시 연다.",
        "선수: pf_lock 이후, 사람 판단으로만.",
        "reason(필수). 다음: pf_next.",
      ].join("\n"),
      inputSchema: ReopenInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_reopen"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_reopen"),
  );

  R(
    "pf_edit_args",
    {
      title: "확정 인자 수정",
      description: [
        "확정 인자를 수정한다.",
        "선수: pf_confirm_leaf 이후.",
        "patch(set: 바꿀 인자 분류, remove: 지울 키). fixed 값 수정·fixed↔var 전환.",
        "leaf는 open으로, 수정분은 suggestedArgs에 저장. 다음: pf_next.",
      ].join("\n"),
      inputSchema: EditArgsInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_edit_args"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_edit_args"),
  );

  R(
    "pf_edit_node",
    {
      title: "목표·조건 직접 수정",
      description: [
        "목표·검사 조건을 직접 수정한다.",
        "선수: 노드 존재.",
        "goal(선택), addConstraints(선택), removeConstraintIds(선택, 하나 이상 필요).",
        "map/until/stateWrites/retry/dependsOn(선택, 해당 선언 설정).",
        "dependsOn은 기존 노드만 지정, 자기 참조·순환이면 거부. 변경 시 하류 stale 전파.",
        'retry는 script 노드 전용 멱등 선언 (예: {"attempts": 3}).',
        "목표 변경 시 leaf는 open으로. 다음: pf_next.",
      ].join("\n"),
      inputSchema: EditNodeInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_edit_node"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_edit_node"),
  );

  R(
    "pf_refresh_catalog",
    {
      title: "카탈로그 갱신",
      description: [
        "도구 목록을 다시 수집한다.",
        "선수: mcp 서버 추가/변경 후.",
        "인자 없음. 캐시 무시하고 수집.",
        "서버·이름·해시 목록과 warnings 반환.",
      ].join("\n"),
      inputSchema: RefreshCatalogInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_refresh_catalog"] as never,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    H("pf_refresh_catalog"),
  );

  R(
    "pf_test",
    {
      title: "절차서 테스트",
      description: [
        "확정 트리를 LLM 없이 재실행한다.",
        "선수: 전 노드 leaf 확정 후 (세션) 또는 finalize 산출물 (절차서).",
        "sessionId 또는 procedure(둘 중 하나, 예: 'monthly-2026-09'), nodeId(서브트리, 선택),",
        "mode(record|replay|passthrough|live, 기본 replay), params(절차서 재바인딩),",
        "updateGolden(선택), allowProjectRead(선택), junitPath(선택, 프로젝트 안만, 생략 시 runs/<runId>/junit.xml).",
        "요약과 report 경로 반환. 다음: 실패 노드는 pf_tree로 확인.",
      ].join("\n"),
      inputSchema: TestInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_test"] as never,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    H("pf_test"),
  );

  R(
    "pf_finalize",
    {
      title: "절차서 확정",
      description: [
        "확정 트리를 절차서로 export한다.",
        "선수: 전 노드 resolved(leaf 또는 완성 split) 후.",
        "sessionId(필수), name(필수, 소문자·숫자·하이픈 1~64자).",
        "force(선택, 기존 명령 파일 덮어쓰기), strict(선택, 고정값 감사 실패 시 거부).",
        "procedure.json·PROCEDURE.md·SKILL.md·tests·command 반환. 다음: pf_test로 검증.",
      ].join("\n"),
      inputSchema: FinalizeInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_finalize"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_finalize"),
  );

  R(
    "pf_run_start",
    {
      title: "live 실행 시작",
      description: [
        "확정 절차서를 새 데이터로 live 실행한다.",
        `규칙: ${PROOF_RULE}`,
        "procedure(필수, 절차서 이름), params(선택, 재바인딩 값), hostSessionId(선택, 이 실행을 요청한 채팅 세션 id).",
        "runId·세션 반환. 다음: pf_run_next(runId)로 단계 진행.",
      ].join("\n"),
      inputSchema: RunStartInputSchema,
      outputSchema: OUTPUT_SCHEMAS["pf_run_start"] as never,
      annotations: WRITE_ANN,
    },
    H("pf_run_start"),
  );

  R(
    "pf_run_next",
    {
      title: "live 실행 다음 단계",
      description: [
        "run을 다음 결정 지점까지 진행한다.",
        "runId(필수). 생성값 필요 시 need_generated, 승인 필요 시 need_approval,",
        "완료 시 done, 실패 시 failed + 수정 힌트 반환.",
      ].join("\n"),
      inputSchema: RunNextInputSchema,
      outputSchema: PfRunNextMcpOutputSchema as never,
      annotations: WRITE_ANN,
    },
    H("pf_run_next"),
  );

  R(
    "pf_run_supply",
    {
      title: "live 생성값 공급",
      description: [
        "대기 중인 노드에 생성값을 공급하고 자동 진행한다.",
        "runId(필수), nodeId(필수), value(생성값, 여러 키면 객체).",
        "승인 대기는 value=true로 승인.",
      ].join("\n"),
      inputSchema: RunSupplyInputSchema,
      outputSchema: PfRunSupplyMcpOutputSchema as never,
      annotations: WRITE_ANN,
    },
    H("pf_run_supply"),
  );

  server.registerPrompt(
    "procforge_decompose",
    {
      title: "분해 루프 안내",
      description: "ProcForge 분해 루프 안내를 받는다. 세션 시작 전 1회.",
      argsSchema: {
        request: z.string().optional(),
        params: z.string().optional(),
      },
    },
    async (args) => {
      const r = (args as { request?: string; params?: string } | undefined)
        ?.request;
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: r ? `${PROMPT_TEXT}\n\n요청: ${r}` : PROMPT_TEXT,
            },
          },
        ],
      };
    },
  );

  return server;
}

export async function runStdio(deps: ServerDeps): Promise<void> {
  const server = buildServer(deps);
  await server.connect(new StdioServerTransport());
  // M7-1-6: 실제 저장소 경로를 시작 로그에. 2곳이면 경고.
  logger.info("procforge-local started", {
    readOnly: deps.readOnly ?? false,
    storeDir: deps.procforgeDir,
  });
  const dup = detectDuplicateStores(
    deps.projectRoot ?? process.cwd(),
    deps.procforgeDir,
  );
  if (dup) logger.warn("duplicate store", { warning: dup });
}
