import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pfError } from "@proof/shared/errors.js";
import { writeAtomicFile } from "../fsutil.js";
import { PROMPT_TEXT } from "../app/app.js";
import { loadLlmSettings, parseModel, type LlmSettings } from "./llm-settings.js";

export type PlanTree = {
  goal: string;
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
  tree?: PlanTree;
  error?: string;
  lastText?: string;
  createdAt: string;
  updatedAt: string;
};

export const PLAN_TIMEOUT_MS = 120000;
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

export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1]! : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("JSON을 찾지 못했습니다");
  return JSON.parse(body.slice(start, end + 1)) as unknown;
}

function buildPrompt(request: string, retry: boolean): string {
  return [
    PROMPT_TEXT,
    "",
    "JSON 트리로만 답하라. 설명 문장은 넣지 마라.",
    '형식: {"goal":"전체 목표","children":[{"goal":"단계1"},{"goal":"단계2"}]}',
    "각 단계는 goal만 쓰고, 필요하면 assignee {kind:\"tool\"|\"human\"|\"agent\", name?}를 붙여라.",
    retry ? "이전 응답이 JSON이 아니었습니다. JSON만 다시 출력하라." : "",
    `요청: ${request}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function callOpencodeText(
  llm: LlmSettings,
  prompt: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  onSession: (sessionId: string) => void,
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
  const model = parseModel(llm.model, llm.provider);
  const sent = await fetchImpl(`${base}/session/${encodeURIComponent(sessionId)}/message`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      parts: [{ type: "text", text: prompt }],
      ...(model ? { model } : {}),
    }),
    signal,
  });
  if (sent.status === 401) throw pfError("bad_request", "agent 실패: 인증 필요(401)");
  if (!sent.ok) throw new Error(`요청에 실패했습니다 (${sent.status})`);
  for (;;) {
    if (signal.aborted) throw new Error("취소됨");
    const st = await fetchImpl(`${base}/session/status`, { signal });
    if (st.status === 401) throw pfError("bad_request", "agent 실패: 인증 필요(401)");
    if (!st.ok) throw new Error(`상태 확인에 실패했습니다 (${st.status})`);
    const map = (await st.json()) as Record<string, { type?: unknown } | undefined>;
    if (map[sessionId]?.type !== "busy") break;
    await new Promise<void>((r) => setTimeout(r, PLAN_POLL_MS));
  }
  const result = await fetchImpl(`${base}/session/${encodeURIComponent(sessionId)}/message`, { signal });
  if (result.status === 401) throw pfError("bad_request", "agent 실패: 인증 필요(401)");
  if (!result.ok) throw new Error(`결과 조회에 실패했습니다 (${result.status})`);
  const rows = (await result.json()) as { info?: { role?: unknown }; parts?: { type?: unknown; text?: unknown }[] }[];
  const assistants = Array.isArray(rows) ? rows.filter((r) => r.info?.role === "assistant") : [];
  const last = assistants.at(-1);
  const texts = (last?.parts ?? [])
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text as string);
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
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const llm = loadLlmSettings(procforgeDir);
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
  try {
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const prompt = buildPrompt(rec.request, attempt > 0);
      let text = "";
      if (llm.provider === "opencode") {
        const r = await callOpencodeText(llm, prompt, fetchImpl, signal, (sid) => {
          rec.sessionId = sid;
          touch({ sessionId: sid, lastText: "" });
        });
        text = r.text;
        touch({ lastText: text.slice(0, 500) });
      } else {
        const r = await callOpenAiText(llm, prompt, fetchImpl, signal);
        text = r.text;
        touch({ lastText: text.slice(0, 500) });
      }
      try {
        const tree = validateTree(extractJson(text));
        touch({ status: "ready", tree, error: undefined });
        return;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        touch({ lastText: text.slice(0, 500), error: `JSON 형식 오류: ${lastError}` });
      }
    }
    touch({ status: "failed", error: `계획 생성 실패: JSON 형식 오류 (${lastError})` });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (signal.aborted || msg === "취소됨") {
      touch({ status: "cancelled", error: "취소됨" });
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
