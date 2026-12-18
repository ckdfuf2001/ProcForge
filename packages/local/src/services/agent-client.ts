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
  model?: { providerID: string; modelID: string };
  /** M19-agents: 에이전트 시스템 프롬프트 (메시지에 system 으로 전달) */
  system?: string;
  /** M19-agents: 세션 permission 규칙 ({permission, pattern, action}) */
  permission?: { permission: string; pattern: string; action: "allow" | "deny" | "ask" }[];
  isCancelled?: () => boolean;
  onSession?: (sessionId: string) => void;
  onAbortFailure?: (reason: string) => void;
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
 * 세션 생성 중 타임아웃·취소는 즉시 확정하고, 응답이 나중에 오면 메시지 없이 abort 한다.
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
  let abortCalled = false;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  const interrupt = (): AgentFailure | null => {
    if (timedOut) return new AgentFailure("agent 타임아웃", "timeout");
    if (input.isCancelled?.()) return new AgentFailure("취소됨", "cancelled");
    return null;
  };

  const abortOnce = async (): Promise<void> => {
    if (!sessionId || abortCalled) return;
    abortCalled = true;
    try {
      const res = await f(`${base}/session/${encodeURIComponent(sessionId)}/abort`, {
        method: "POST",
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) input.onAbortFailure?.(`abort ${res.status}`);
    } catch (e) {
      input.onAbortFailure?.(e instanceof Error ? e.message : String(e));
    }
  };

  try {
    let createResponse: Response | undefined;
    let createError: unknown;
    let createSettled = false;
    const createPromise = f(`${base}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: `procforge:${input.name}`,
        ...(input.permission ? { permission: input.permission } : {}),
      }),
    }).then(
      (r) => {
        createResponse = r;
        createSettled = true;
      },
      (e) => {
        createError = e;
        createSettled = true;
      },
    );

    while (!createSettled) {
      const ie = interrupt();
      if (ie) {
        // 고아 세션 방지: 응답이 도착하면 메시지를 보내지 않고 abort 한다.
        void createPromise.then(async () => {
          if (createError || !createResponse?.ok) return;
          try {
            const body = (await createResponse.json()) as { id?: unknown };
            if (typeof body.id === "string" && body.id.length > 0) {
              sessionId = body.id;
              await abortOnce();
            }
          } catch {
            // 정리 중 오류는 결과에 영향을 주지 않는다.
          }
        });
        throw ie;
      }
      await sleep(Math.min(pollMs, 20));
    }
    if (createError) {
      throw new AgentFailure(`agent 실패: ${createError instanceof Error ? createError.message : String(createError)}`);
    }
    ensure(createResponse!, "POST /session");
    const createdBody = (await createResponse!.json()) as { id?: unknown };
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
        ...(input.model ? { model: input.model } : {}),
        ...(input.system ? { system: input.system } : {}),
      }),
      signal: ctrl.signal,
    });
    ensure(sent, `POST /session/${sessionId}/message`);

    for (;;) {
      const ie = interrupt();
      if (ie) {
        await abortOnce();
        throw ie;
      }
      const status = await f(`${base}/session/status`, { signal: ctrl.signal });
      ensure(status, "GET /session/status");
      const map = (await status.json()) as Record<string, { type?: unknown } | undefined>;
      if (map[sessionId]?.type !== "busy") break;
      await sleep(pollMs);
    }

    // 구 경로(/session/:id/message)는 세션에 따라 400을 주므로 API 경로를 쓴다.
    const result = await f(`${base}/api/session/${encodeURIComponent(sessionId)}/message`, {
      signal: ctrl.signal,
    });
    ensure(result, `GET /api/session/${sessionId}/message`);
    const raw = (await result.json()) as unknown;
    const rows = Array.isArray(raw) ? raw : ((raw as { data?: unknown }).data ?? []);
    return { text: extractText(rows), sessionId };
  } catch (e) {
    if (e instanceof AgentFailure) throw e;
    const ie = interrupt();
    if (ie) {
      await abortOnce();
      throw ie;
    }
    throw new AgentFailure(`agent 실패: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
  }
}
