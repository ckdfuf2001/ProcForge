import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pfError } from "@proof/shared/errors.js";
import { writeAtomicFile } from "../fsutil.js";
import { PROMPT_TEXT } from "../app/app.js";
import { loadLlmSettings, parseModel, type LlmSettings } from "./llm-settings.js";

export type PlanTree = {
  goal: string;
  assumptions?: string[];
  tool?: { server: string; name: string };
  assignee?: { kind: string; name?: string };
  children?: PlanTree[];
};

export type PlanStatus = "running" | "ready" | "failed" | "cancelled";

export type PlanRecord = {
  planId: string;
  status: PlanStatus;
  request: string;
  sessionId?: string;
  procforgeSessionId?: string;
  /** 사용자 취소 표시(타임아웃과 구분). */
  cancelRequested?: boolean;
  tree?: PlanTree;
  error?: string;
  lastText?: string;
  lastPartTypes?: string[];
  sessionStatus?: string;
  permissionRejects?: number;
  questionAnswers?: number;
  createdAt: string;
  updatedAt: string;
};

export const PLAN_TIMEOUT_MS = 180000;
export const PLAN_POLL_MS = 1000;

export function plansDir(procforgeDir: string): string {
  return join(procforgeDir, "plans");
}

export function planPath(procforgeDir: string, planId: string): string {
  return join(plansDir(procforgeDir), `${planId}.json`);
}

export function readPlan(procforgeDir: string, planId: string): PlanRecord | null {
  const p = planPath(procforgeDir, planId);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as PlanRecord;
  } catch {
    return null;
  }
}

export function writePlan(procforgeDir: string, rec: PlanRecord): void {
  mkdirSync(plansDir(procforgeDir), { recursive: true });
  writeAtomicFile(planPath(procforgeDir, rec.planId), JSON.stringify(rec, null, 2));
}

export function hasRunningPlan(procforgeDir: string): boolean {
  const dir = plansDir(procforgeDir);
  if (!existsSync(dir)) return false;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const rec = readPlan(procforgeDir, name.slice(0, -5));
      if (rec?.status === "running") return true;
    }
  } catch {
    // 목록을 못 읽으면 없음으로 본다.
  }
  return false;
}

export function validateTree(v: unknown, depth = 0): PlanTree {
  if (depth > 10) throw new Error("트리가 너무 깊습니다");
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("트리 형식이 잘못되었습니다");
  const o = v as Record<string, unknown>;
  if (typeof o.goal !== "string" || o.goal.trim().length === 0) throw new Error("goal이 필요합니다");
  const node: PlanTree = { goal: o.goal };
  if (o.assignee && typeof o.assignee === "object") {
    const a = o.assignee as Record<string, unknown>;
    if (typeof a.kind === "string") {
      node.assignee = typeof a.name === "string" && a.name.length > 0 ? { kind: a.kind, name: a.name } : { kind: a.kind };
    }
  }
  if (o.children !== undefined) {
    if (!Array.isArray(o.children)) throw new Error("children 형식이 잘못되었습니다");
    if (o.children.length > 20) throw new Error("children이 너무 많습니다");
    node.children = o.children.map((c) => validateTree(c, depth + 1));
  }
  return node;
}

/** ```json 펜스를 벗기고 첫 `{`부터 짝이 맞는 `}`까지 잘라낸다. */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1]! : text;
  const start = body.indexOf("{");
  if (start === -1) throw new Error("JSON을 찾지 못했습니다");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(body.slice(start, i + 1)) as unknown;
    }
  }
  throw new Error("JSON 괄호가 닫히지 않았습니다");
}

export const PLAN_EXAMPLE = {
  goal: "전체 목표",
  assumptions: ["입력 파일이 이미 있다고 가정"],
  children: [
    { goal: "첫 단계", assignee: { kind: "tool" } },
    { goal: "사람 확인", assignee: { kind: "human" } },
  ],
};

function buildPrompt(request: string, retry: number, lastError = ""): string {
  return [
    PROMPT_TEXT,
    "",
    "질문하지 말고, 주어진 정보로 계획을 끝까지 만든다. 불확실하면 assumptions에 1줄씩 적는다.",
    "JSON 트리로만 답한다. 설명 문장은 넣지 않는다.",
    `예시 JSON: ${JSON.stringify(PLAN_EXAMPLE)}`,
    '형식: {"goal":"전체 목표","assumptions":["..."],"children":[{"goal":"단계1","assignee":{"kind":"tool"|"human"|"agent","name":"..."}}]}',
    retry > 0 ? `이전 응답이 JSON으로 파싱되지 않았다(오류: ${lastError}). JSON만 다시 출력하라.` : "",
    `요청: ${request}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const PLAN_JSON_SCHEMA = {
  type: "object",
  properties: {
    goal: { type: "string" },
    assumptions: { type: "array", items: { type: "string" } },
    children: {
      type: "array",
      items: {
        type: "object",
        properties: {
          goal: { type: "string" },
          assignee: {
            type: "object",
            properties: { kind: { type: "string" }, name: { type: "string" } },
                        required: ["kind"],
          },
          children: {
            type: "array",
            items: {
              type: "object",
              properties: { goal: { type: "string" } },
              required: ["goal"],
            },
          },
        },
        required: ["goal"],
      },
    },
  },
  required: ["goal"],
} as const;

async function callOpencodeText(
  llm: LlmSettings,
  prompt: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  onSession: (sessionId: string) => void,
  useFormat: boolean,
  diag: { partTypes: string[]; permissionRejects: number; questionAnswers: number },
  modelOverride?: { providerID: string; modelID: string },
): Promise<{ text: string; sessionId: string }> {
  const base = llm.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = { "content-type": "application/json" };
  const created = await fetchImpl(`${base}/session`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "procforge plan" }),
    signal,
  });
  if (created.status === 401) throw pfError("bad_request", "agent 실패: 인증 필요(401)");
  if (!created.ok) throw new Error(`연결에 실패했습니다 (${created.status})`);
  const createdBody = (await created.json()) as { id?: unknown };
  if (typeof createdBody.id !== "string" || createdBody.id.length === 0) throw new Error("세션 생성에 실패했습니다");
  const sessionId = createdBody.id;
  onSession(sessionId);
  const model = modelOverride;
  const sent = await fetchImpl(`${base}/session/${encodeURIComponent(sessionId)}/message`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      parts: [{ type: "text", text: prompt }],
      ...(model ? { model } : {}),
      agent: "plan",
      system: "너는 계획만 만드는 도우미다. 도구를 쓰지 않고 JSON만 출력한다.",
      ...(useFormat ? { format: { type: "json_schema", schema: PLAN_JSON_SCHEMA, retryCount: 1 } } : {}),
    }),
    signal,
  });
  if (sent.status === 401) throw pfError("bad_request", "agent 실패: 인증 필요(401)");
  if (!sent.ok) throw new Error(`요청에 실패했습니다 (${sent.status})`);
  const handlePending = async (): Promise<void> => {
    // Proof 분해 세션은 webui 자동 승인에 의존하지 않는다: 권한은 거절.
    try {
      const pr = await fetchImpl(`${base}/permission`, { signal: AbortSignal.timeout(3000) });
      if (pr.ok) {
        const list = (await pr.json()) as { id?: unknown; sessionID?: unknown }[];
        for (const item of Array.isArray(list) ? list : []) {
          if (item.sessionID !== sessionId || typeof item.id !== "string") continue;
          diag.permissionRejects += 1;
          try {
            await fetchImpl(`${base}/permission/${encodeURIComponent(item.id)}/reply`, {
              method: "POST",
              headers,
              body: JSON.stringify({ reply: "reject" }),
              signal: AbortSignal.timeout(3000),
            });
          } catch {
            // 응답 실패는 다음 폴링에서 재시도한다.
          }
        }
      }
    } catch {
      // 권한 목록 조회 실패는 무시한다.
    }
    // 질문은 "가정해서 진행"으로 답한다.
    try {
      const qr = await fetchImpl(`${base}/question`, { signal: AbortSignal.timeout(3000) });
      if (qr.ok) {
        const list = (await qr.json()) as {
          id?: unknown;
          sessionID?: unknown;
          questions?: { options?: { label?: unknown }[] }[];
        }[];
        for (const item of Array.isArray(list) ? list : []) {
          if (item.sessionID !== sessionId || typeof item.id !== "string") continue;
          diag.questionAnswers += 1;
          const answers = (item.questions ?? []).map((q) => {
            const first = q.options?.[0]?.label;
            return [typeof first === "string" ? first : "가정해서 진행"];
          });
          try {
            await fetchImpl(`${base}/question/${encodeURIComponent(item.id)}/reply`, {
              method: "POST",
              headers,
              body: JSON.stringify({ answers }),
              signal: AbortSignal.timeout(3000),
            });
          } catch {
            // 응답 실패는 다음 폴링에서 재시도한다.
          }
        }
      }
    } catch {
      // 질문 목록 조회 실패는 무시한다.
    }
  };

  for (;;) {
    if (signal.aborted) throw new Error("취소됨");
    const st = await fetchImpl(`${base}/session/status`, { signal });
    if (st.status === 401) throw pfError("bad_request", "agent 실패: 인증 필요(401)");
    if (!st.ok) throw new Error(`상태 확인에 실패했습니다 (${st.status})`);
    const map = (await st.json()) as Record<string, { type?: unknown } | undefined>;
    const row = map[sessionId] as
      | { type?: unknown; message?: unknown; action?: { reason?: unknown } }
      | undefined;
    if (row?.type === "retry") {
      const reason = String(row.action?.reason ?? "");
      const message = String(row.message ?? "");
      if (reason === "free_tier_limit" || /usage exceeded/i.test(message)) {
        throw new Error("FREE_LIMIT");
      }
    }
    await handlePending();
    const type = row?.type;
    // busy·retry(무료 한도 대기 등)는 계속 실행 중으로 본다.
    if (type === undefined || type === "idle") break;
    await new Promise<void>((r) => setTimeout(r, PLAN_POLL_MS));
  }
  // 구 경로(/session/:id/message)는 세션에 따라 400을 주므로 API 경로를 쓴다.
  let result = await fetchImpl(`${base}/api/session/${encodeURIComponent(sessionId)}/message`, { signal });
  for (let i = 0; i < 60 && !result.ok && result.status >= 400 && result.status < 500 && result.status !== 401; i++) {
    await new Promise<void>((r) => setTimeout(r, PLAN_POLL_MS));
    if (signal.aborted) throw new Error("취소됨");
    result = await fetchImpl(`${base}/api/session/${encodeURIComponent(sessionId)}/message`, { signal });
  }
  if (result.status === 401) throw pfError("bad_request", "agent 실패: 인증 필요(401)");
  if (!result.ok) throw new Error(`결과 조회에 실패했습니다 (${result.status})`);
  const rawRows = (await result.json()) as
    | { info?: { role?: unknown }; parts?: { type?: unknown; text?: unknown; tool?: unknown; state?: unknown }[] }[]
    | { data?: { info?: { role?: unknown }; parts?: { type?: unknown; text?: unknown; tool?: unknown; state?: unknown }[] }[] };
  const rows = Array.isArray(rawRows) ? rawRows : (rawRows.data ?? []);
  const assistants = Array.isArray(rows) ? rows.filter((r) => r.info?.role === "assistant") : [];
  const last = assistants.at(-1);
  const texts: string[] = [];
  for (const p of last?.parts ?? []) {
    if (typeof p.type === "string") diag.partTypes.push(p.type);
    if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
    if (p.type === "tool" && p.tool === "StructuredOutput") {
      const state = p.state as { input?: unknown; output?: unknown } | undefined;
      const v = state?.output ?? state?.input;
      if (v !== undefined) texts.push(typeof v === "string" ? v : JSON.stringify(v));
    }
  }
  return { text: texts.join("\n"), sessionId };
}

async function callOpenAiText(
  llm: LlmSettings,
  prompt: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ text: string }> {
  const base = llm.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (llm.apiKey) headers.authorization = `Bearer ${llm.apiKey}`;
  const res = await fetchImpl(`${base}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: llm.model ?? "",
      messages: [{ role: "user", content: prompt }],
    }),
    signal,
  });
  if (res.status === 401) throw pfError("bad_request", "agent 실패: 인증 필요(401)");
  if (!res.ok) throw new Error(`요청에 실패했습니다 (${res.status})`);
  const body = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
  const content = body.choices?.[0]?.message?.content;
  return { text: typeof content === "string" ? content : "" };
}

export async function generatePlanTree(
  procforgeDir: string,
  rec: PlanRecord,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal; model?: string } = {},
): Promise<void> {
  const llm = loadLlmSettings(procforgeDir);
  const model = opts.model ? parseModel(opts.model, llm.provider) : parseModel(llm.model, llm.provider);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? PLAN_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else opts.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
  }
  const signal = ctrl.signal;
  const touch = (patch: Partial<PlanRecord>) => {
    const next = { ...rec, ...patch, updatedAt: new Date().toISOString() };
    writePlan(procforgeDir, next);
    Object.assign(rec, next);
  };
  const diag = { partTypes: [] as string[], permissionRejects: 0, questionAnswers: 0 };
  try {
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const prompt = buildPrompt(rec.request, attempt, lastError);
      let text = "";
      if (llm.provider === "opencode") {
        const r = await callOpencodeText(
          llm,
          prompt,
          fetchImpl,
          signal,
          (sid) => {
            rec.sessionId = sid;
            touch({ sessionId: sid, lastText: "" });
          },
          attempt === 0,
          diag,
          model,
        );
        text = r.text;
        touch({ lastText: text.slice(0, 500), lastPartTypes: diag.partTypes });
      } else {
        const r = await callOpenAiText(llm, prompt, fetchImpl, signal);
        text = r.text;
        touch({ lastText: text.slice(0, 500) });
      }
      try {
        const tree = validateTree(extractJson(text));
        touch({
          status: "ready",
          tree,
          error: undefined,
          permissionRejects: diag.permissionRejects,
          questionAnswers: diag.questionAnswers,
        });
        return;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        touch({ lastText: text.slice(0, 500), error: `JSON 형식 오류: ${lastError}` });
      }
    }
    touch({ status: "failed", error: `계획 생성 실패: JSON 형식 오류 (${lastError})` });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (rec.cancelRequested) {
      touch({ status: "cancelled", error: "취소됨" });
      return;
    }
    if (msg === "FREE_LIMIT") {
      touch({
        status: "failed",
        error: "무료 사용 한도 초과 — 다른 모델을 고르거나 나중에 다시 시도",
        lastPartTypes: diag.partTypes,
        permissionRejects: diag.permissionRejects,
        questionAnswers: diag.questionAnswers,
      });
      return;
    }
    if (signal.aborted || msg === "취소됨") {
      let sessionStatus = "";
      try {
        const st = await fetchImpl(`${llm.baseUrl.replace(/\/+$/, "")}/session/status`, {
          signal: AbortSignal.timeout(3000),
        });
        sessionStatus = st.ok ? JSON.stringify(await st.json()) : `HTTP ${st.status}`;
      } catch (se) {
        sessionStatus = `조회 실패: ${se instanceof Error ? se.message : String(se)}`;
      }
      touch({
        status: "failed",
        error: `응답 시간 초과(${Math.round(timeoutMs / 1000)}초)`,
        lastPartTypes: diag.partTypes,
        sessionStatus,
        permissionRejects: diag.permissionRejects,
        questionAnswers: diag.questionAnswers,
      });
      return;
    }
    if (msg.includes("401") || msg.includes("인증 필요")) {
      touch({ status: "failed", error: "agent 실패: 인증 필요(401)" });
      return;
    }
    touch({ status: "failed", error: `계획 생성 실패: ${msg}` });
  } finally {
    clearTimeout(timer);
  }
}

export async function abortPlan(
  procforgeDir: string,
  rec: PlanRecord,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const llm = loadLlmSettings(procforgeDir);
  if (llm.provider === "opencode" && rec.sessionId) {
    try {
      await fetchImpl(
        `${llm.baseUrl.replace(/\/+$/, "")}/session/${encodeURIComponent(rec.sessionId)}/abort`,
        { method: "POST", signal: AbortSignal.timeout(5000) },
      );
    } catch {
      // abort 실패는 결과 상태를 바꾸지 않는다.
    }
  }
}
