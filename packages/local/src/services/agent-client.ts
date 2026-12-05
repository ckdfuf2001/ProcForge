/** M16-6: opencode-webui 실측 기본값. 신규 env 없이 상수로 둔다. */
export const AGENT_BASE_URL = "http://127.0.0.1:5552";
export const AGENT_TIMEOUT_MS = 600000;
export const AGENT_POLL_MS = 1000;

export type AgentRunInput = {
  name: string;
  prompt: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  pollMs?: number;
  timeoutMs?: number;
  isCancelled?: () => boolean;
  onSession?: (sessionId: string) => void;
};

export type AgentFailureKind = "failed" | "timeout" | "cancelled";

export class AgentFailure extends Error {
  readonly kind: AgentFailureKind;
  constructor(message: string, kind: AgentFailureKind = "failed") {
    super(message);
    this.name = "AgentFailure";
    this.kind = kind;
    if (kind === "cancelled") Object.assign(this, { code: "cancelled" });
  }
}

/** M16-6: GET /agent 실패 시 빈 배열과 reason. */
export async function listAgents(input: {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ agents: { name: string }[]; reason?: string }> {
  const f = input.fetchImpl ?? fetch;
  const base = (input.baseUrl ?? AGENT_BASE_URL).replace(/\/+$/, "");
  try {
    const res = await f(`${base}/agent`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`GET /agent ${res.status}`);
    const body = (await res.json()) as unknown;
    const rows = Array.isArray(body) ? body : [];
    const agents = rows
      .map((v) => {
        const name = (v as { name?: unknown } | null)?.name;
        return typeof name === "string" && name.length > 0 ? { name } : null;
      })
      .filter((v): v is { name: string } => v !== null);
    return { agents };
  } catch (e) {
    return { agents: [], reason: `agent 목록 실패: ${e instanceof Error ? e.message : String(e)}` };
  }
}

function extractText(body: unknown): string {
  const rows = Array.isArray(body) ? body : [];
  const assistant = rows.filter(
    (row) => (row as { info?: { role?: unknown } })?.info?.role === "assistant",
  );
  const last = assistant.at(-1);
  const parts = (last as { parts?: unknown } | undefined)?.parts;
  if (!Array.isArray(parts)) return "";
  const texts: string[] = [];
  for (const p of parts) {
    const part = p as { type?: unknown; text?: unknown };
    if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
  }
  return texts.join("\n");
}

function ensure(res: Response, label: string): void {
  if (res.ok) return;
  if (res.status === 401) throw new AgentFailure("agent 실패: 인증 필요(401)");
  throw new Error(`${label} ${res.status}`);
}

/**
 * M16-6: 세션 생성 → 메시지 전송 → /session/status 완료 대기 → 결과 텍스트.
 * 취소·타임아웃이면 abort를 한 번 호출하고 reject 한다.
 */
export async function runAgent(input: AgentRunInput): Promise<{ text: string; sessionId: string }> {
  const f = input.fetchImpl ?? fetch;
  const base = (input.baseUrl ?? AGENT_BASE_URL).replace(/\/+$/, "");
  const pollMs = input.pollMs ?? AGENT_POLL_MS;
  const timeoutMs = input.timeoutMs ?? AGENT_TIMEOUT_MS;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  let sessionId = "";

  const abort = async (): Promise<void> => {
    if (!sessionId) return;
    try {
      await f(`${base}/session/${encodeURIComponent(sessionId)}/abort`, {
        method: "POST",
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // abort는 최선을 다한다.
    }
  };

  try {
    const created = await f(`${base}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: `procforge:${input.name}` }),
      signal: ctrl.signal,
    });
    ensure(created, "POST /session");
    const createdBody = (await created.json()) as { id?: unknown };
    if (typeof createdBody.id !== "string" || createdBody.id.length === 0) {
      throw new Error("POST /session 응답에 id 없음");
    }
    sessionId = createdBody.id;
    input.onSession?.(sessionId);

    const sent = await f(`${base}/session/${encodeURIComponent(sessionId)}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        parts: [{ type: "text", text: input.prompt }],
        agent: input.name,
      }),
      signal: ctrl.signal,
    });
    ensure(sent, `POST /session/${sessionId}/message`);

    for (;;) {
      if (timedOut) {
        await abort();
        throw new AgentFailure("agent 타임아웃", "timeout");
      }
      if (input.isCancelled?.()) {
        await abort();
        throw new AgentFailure("취소됨", "cancelled");
      }
      const status = await f(`${base}/session/status`, { signal: ctrl.signal });
      ensure(status, "GET /session/status");
      const map = (await status.json()) as Record<string, { type?: unknown } | undefined>;
      if (map[sessionId]?.type !== "busy") break;
      await new Promise<void>((r) => setTimeout(r, pollMs));
    }

    const result = await f(`${base}/session/${encodeURIComponent(sessionId)}/message`, {
      signal: ctrl.signal,
    });
    ensure(result, `GET /session/${sessionId}/message`);
    return { text: extractText(await result.json()), sessionId };
  } catch (e) {
    if (e instanceof AgentFailure) throw e;
    if (timedOut) {
      await abort();
      throw new AgentFailure("agent 타임아웃", "timeout");
    }
    throw new AgentFailure(`agent 실패: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
  }
}
