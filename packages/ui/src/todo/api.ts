export type TodoAssignee = { kind: string; name?: string };
export type PlanTree = { goal: string; assignee?: TodoAssignee; children?: PlanTree[] };
export type TodoNode = {
  nodeId: string;
  status: string;
  assignee: TodoAssignee;
  goal: string;
  parentId?: string | null;
  kind: string;
  isLeaf: boolean;
  orphan: boolean;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  detail?: string;
  output?: { text: string; sessionId: string };
  approvalHash?: string;
  revision?: number;
  stalled: boolean;
  reason?: string;
  stallWarn?: { sinceMs: number };
  iteration?: { parent: string; index: number; total?: number };
  iterations?: TodoNode[];
};
export type TodoSummary = { leaves: number; done: number; percent: number | null };
export type TodoView = { runId: string; nodes: TodoNode[]; summary: TodoSummary };
export type RunRow = {
  runId: string;
  procedure: string;
  status: string;
  startedAt: string;
  endedAt: string;
  summary?: unknown;
};
export type ProcedureRow = {
  name: string;
  params: { name: string; type: string; required: boolean; default?: string; description: string }[];
  leaves: number;
  lastRun: { runId: string; status: string; startedAt: string } | null;
  needsReapproval: number;
  assignees: { human: number; agent: number };
};

export type TodoApiDeps = {
  fetchImpl?: typeof fetch;
};

/** M16 라우트 전체 감싸기. apiBase는 상대 경로만 허용(절대 URL 금지). */
export function createTodoApi(apiBase: string, deps: TodoApiDeps = {}) {
  if (!apiBase.startsWith("/") || apiBase.startsWith("//") || /^https?:\/\//i.test(apiBase)) {
    throw new Error("apiBase는 /로 시작하는 상대 경로여야 한다");
  }
  const fetchImpl = deps.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const path = (p: string) => `${apiBase}${p}`;
  const enc = (s: string) => encodeURIComponent(s);

  async function request<T>(p: string, init: RequestInit = {}): Promise<T> {
    const res = await fetchImpl(path(p), {
      ...init,
      headers: {
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) {
      let message = `${res.status}`;
      try {
        const body = (await res.json()) as { error?: { message?: string } };
        if (body.error?.message) message = body.error.message;
      } catch {
        // 본문이 JSON이 아니면 상태 코드만 쓴다.
      }
      throw new Error(message);
    }
    return (await res.json()) as T;
  }

  return {
    procedures: () => request<{ procedures: ProcedureRow[] }>("/procedures"),
    procedureProgress: () => request<unknown[]>("/procedures/progress"),
    startRun: (
      procedure: string,
      params: Record<string, string> = {},
      assigneeOverrides?: Record<string, TodoAssignee>,
    ) =>
      request<{ runId: string; sessionId: string; procedure: string; params: Record<string, string> }>(
        "/runs",
        {
          method: "POST",
          body: JSON.stringify({
            procedure,
            params,
            ...(assigneeOverrides ? { assigneeOverrides } : {}),
          }),
        },
      ),
    cancelRun: (runId: string) =>
      request<{ runId: string; cancelled: boolean; killed: number[]; failed: number[] }>(
        `/runs/${enc(runId)}/cancel`,
        { method: "POST", body: "{}" },
      ),
    activeRuns: () =>
      request<{ procedure: string; runId: string; status: string; waiting: boolean }[]>(
        "/runs/active",
      ),
    listRuns: (opts: { procedure?: string; limit?: number; before?: string } = {}) => {
      const q = new URLSearchParams();
      if (opts.procedure) q.set("procedure", opts.procedure);
      if (opts.limit !== undefined) q.set("limit", String(opts.limit));
      if (opts.before) q.set("before", opts.before);
      const s = q.toString();
      return request<{ runs: RunRow[] }>(`/runs${s ? `?${s}` : ""}`);
    },
    runInfo: (runId: string) => request<{ runId: string; status: string }>(`/runs/${enc(runId)}`),
    nodes: (runId: string) => request<TodoView>(`/runs/${enc(runId)}/nodes`),
    feedback: (
      runId: string,
      nodeId: string,
      verdict: "pass" | "reject",
      text?: string,
    ) =>
      request<{ ok: true }>(`/runs/${enc(runId)}/nodes/${enc(nodeId)}/feedback`, {
        method: "POST",
        body: JSON.stringify({ verdict, ...(text !== undefined ? { text } : {}) }),
      }),
    agents: () => request<{ agents: { name: string }[]; reason?: string }>("/agents"),
    procedureNodes: (procedure: string) =>
      request<{ nodes: TodoNode[]; summary: TodoSummary }>(`/procedures/${enc(procedure)}/nodes`),
    approveRun: (runId: string, nodeId: string, approvalHash: string, expectedRevision: number) =>
      request<{ runId: string; nodeId: string; approved: boolean }>(`/runs/${enc(runId)}/approve`, {
        method: "POST",
        body: JSON.stringify({ nodeId, approvalHash, expectedRevision, approved: true }),
      }),
    samples: () => request<{ created: string[] }>("/samples", { method: "POST" }),
    createPlan: (req: string, model?: string) =>
      request<{ planId: string; sessionId?: string }>("/plan", {
        method: "POST",
        body: JSON.stringify({ request: req, ...(model ? { model } : {}) }),
      }),
    getPlan: (planId: string) =>
      request<{
        planId: string;
        status: string;
        sessionId?: string;
        procforgeSessionId?: string;
        tree?: PlanTree;
        error?: string;
        lastText?: string;
      }>(`/plan/${enc(planId)}`),
    cancelPlan: (planId: string) =>
      request<{ status: string }>(`/plan/${enc(planId)}/cancel`, { method: "POST", body: "{}" }),
    savePlan: (planId: string, tree: PlanTree, name: string, defaultAgent?: string) =>
      request<{ name: string; sessionId: string }>(`/plan/${enc(planId)}/save`, {
        method: "POST",
        body: JSON.stringify({ tree, name, ...(defaultAgent ? { defaultAgent } : {}) }),
      }),
    getAssignees: (procedure: string) =>
      request<Record<string, TodoAssignee>>(`/procedures/${enc(procedure)}/assignees`),
    putAssignees: (procedure: string, assignees: Record<string, TodoAssignee>) =>
      request<{ saved: true; assignees: Record<string, TodoAssignee> }>(
        `/procedures/${enc(procedure)}/assignees`,
        { method: "PUT", body: JSON.stringify({ assignees }) },
      ),
  };
}
