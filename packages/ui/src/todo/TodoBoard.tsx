import { useEffect, useMemo, useRef, useState } from "react";
import {
  createTodoApi,
  type PlanTree,
  type ProcedureRow,
  type RunRow,
  type TodoAssignee,
  type TodoNode,
  type TodoView,
} from "./api.js";
import { assigneeLabel, bundleStatusLabel, STALL_WARN_LABEL } from "./labels.js";
import "./todo.css";

type Active = { procedure: string; runId: string; status: string; waiting: boolean };

const RUN_STATUS_LABELS: Record<string, string> = {
  done: "완료",
  failed: "실패",
  cancelled: "취소",
  suspended: "대기",
  running: "실행 중",
};

function humanError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("401") || msg.includes("unauthorized")) return "인증이 필요합니다.";
  if (msg.includes("403")) return "허가되지 않은 요청입니다.";
  if (msg.includes("EADDRINUSE") || msg.includes("사용 중")) return "포트가 이미 사용 중입니다.";
  if (msg.includes("failed to fetch") || msg.includes("NetworkError") || msg.includes("ECONNREFUSED")) {
    return "서버에 연결할 수 없습니다.";
  }
  return msg;
}

function elapsed(node: TodoNode): string {
  if (!node.startedAt) return "";
  const end = node.endedAt ?? new Date().toISOString();
  const ms = Date.parse(end) - Date.parse(node.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? `${Math.round(ms / 1000)}s` : "";
}

function NodeRow({
  node,
  depth,
  disabled,
  override,
  agentName,
  onSelect,
  onFeedback,
  onApprove,
}: {
  node: TodoNode;
  depth: number;
  disabled: boolean;
  override: TodoAssignee | undefined;
  agentName?: string;
  onSelect: (id: string, assignee: TodoAssignee) => void;
  onFeedback: (id: string, verdict: "pass" | "reject", text: string) => void;
  onApprove?: (node: TodoNode) => void;
}) {
  const [text, setText] = useState("");
  const [outputOpen, setOutputOpen] = useState(false);
  const waitingHuman = node.status === "waiting" && node.reason === "need_human";
  const waitingApproval = node.status === "waiting" && node.reason === "need_approval";
  const shown = override ?? node.assignee;
  return (
    <div className="pf-todo-node" data-testid="pf-todo-node" data-node-id={node.nodeId}>
      <div className="pf-todo-row" style={{ paddingLeft: depth * 14 }}>
        <span className="pf-todo-id">{node.nodeId}</span>
        <span className="pf-todo-goal">{node.goal}</span>
        <span className="pf-todo-label" data-testid="pf-todo-label">{bundleStatusLabel(node)}</span>
        {node.stallWarn && (
          <span className="pf-todo-stall-warn" data-testid="pf-todo-stall-warn" title={`${node.stallWarn.sinceMs}ms 초과`}>
            {STALL_WARN_LABEL}
          </span>
        )}
        {disabled ? (
          <span className="pf-todo-badge" data-testid="pf-todo-assignee">
            {assigneeLabel(shown.kind, shown.name)}
          </span>
        ) : (
          <select
            className="pf-todo-badge"
            data-testid="pf-todo-assignee-select"
            aria-label="담당"
            value={`${shown.kind}:${shown.name ?? ""}`}
            disabled={!node.isLeaf || Boolean(node.startedAt)}
            title={!agentName && shown.kind !== "agent" ? undefined : `에이전트 ${agentName ?? ""}`}
            onChange={(e) => {
              const [kind, name] = e.target.value.split(":");
              onSelect(node.nodeId, name ? { kind, name } : { kind });
            }}
          >
            <option value="tool:">스크립트</option>
            <option value="human:">나</option>
            {agentName && <option value={`agent:${agentName}`}>{`AI(${agentName})`}</option>}
          </select>
        )}
        <span className="pf-todo-elapsed">{elapsed(node)}</span>
        <span className="pf-todo-line">
          {node.detail ?? (node.stalled ? "기록 끊김" : "")}
        </span>
      </div>
      {node.output?.text && (
        <div className="pf-todo-output" data-testid="pf-todo-output">
          {outputOpen ? node.output.text : `${node.output.text.slice(0, 500)}${node.output.text.length > 500 ? "…" : ""}`}
          {node.output.text.length > 500 && (
            <button type="button" data-testid="pf-todo-output-more" onClick={() => setOutputOpen((v) => !v)}>
              {outputOpen ? "접기" : "더 보기"}
            </button>
          )}
        </div>
      )}
      {waitingApproval && onApprove && (
        <div className="pf-todo-approve">
          <button type="button" data-testid="pf-todo-approve" onClick={() => onApprove(node)}>
            승인하고 계속
          </button>
        </div>
      )}
      {waitingHuman && (
        <div className="pf-todo-feedback" data-testid="pf-todo-feedback">
          <textarea
            data-testid="pf-todo-feedback-text"
            value={text}
            maxLength={4000}
            onChange={(e) => setText(e.target.value)}
            placeholder="피드백을 입력하세요"
          />
          <button type="button" data-testid="pf-todo-pass" onClick={() => onFeedback(node.nodeId, "pass", text)}>
            통과
          </button>
          <button type="button" data-testid="pf-todo-reject" onClick={() => onFeedback(node.nodeId, "reject", text)}>
            반려
          </button>
        </div>
      )}
      {(node.iterations ?? []).map((child) => (
        <NodeRow
          key={child.nodeId}
          node={child}
          depth={depth + 1}
          disabled={disabled}
          override={override}
          agentName={agentName}
          onSelect={onSelect}
          onApprove={onApprove}
          onFeedback={onFeedback}
        />
      ))}
    </div>
  );
}

function nodeAt(root: PlanTree, path: number[]): PlanTree {
  let cur = root;
  for (const i of path) cur = cur.children![i]!;
  return cur;
}

function onGoalInTree(root: PlanTree, path: number[], goal: string): void {
  nodeAt(root, path).goal = goal;
}

function onAssigneeInTree(root: PlanTree, path: number[], assignee: TodoAssignee): void {
  nodeAt(root, path).assignee = assignee;
}

function removeInTree(root: PlanTree, path: number[]): void {
  const parent = nodeAt(root, path.slice(0, -1));
  parent.children?.splice(path[path.length - 1]!, 1);
}

function PlanNodeEditor({
  node,
  path,
  agentName,
  onGoal,
  onAssignee,
  onRemove,
}: {
  node: PlanTree;
  path: number[];
  agentName?: string;
  onGoal: (path: number[], goal: string) => void;
  onAssignee: (path: number[], assignee: TodoAssignee) => void;
  onRemove: (path: number[]) => void;
}) {
  const kind = node.assignee?.kind ?? "tool";
  return (
    <div className="pf-plan-node" data-testid="pf-plan-node">
      <input
        data-testid="pf-plan-goal"
        value={node.goal}
        aria-label="할 일 이름"
        onChange={(e) => onGoal(path, e.target.value)}
      />
      <select
        data-testid="pf-plan-assignee"
        aria-label="담당"
        value={`${kind}:${node.assignee?.name ?? ""}`}
        onChange={(e) => {
          const [k, name] = e.target.value.split(":");
          onAssignee(path, name ? { kind: k, name } : { kind: k });
        }}
      >
        <option value="tool:">스크립트</option>
        <option value="human:">나</option>
        {agentName && <option value={`agent:${agentName}`}>{`AI(${agentName})`}</option>}
      </select>
      {path.length > 0 && (
        <button type="button" data-testid="pf-plan-remove" onClick={() => onRemove(path)}>
          삭제
        </button>
      )}
      {(node.children ?? []).map((child, i) => (
        <PlanNodeEditor
          key={i}
          node={child}
          path={[...path, i]}
          agentName={agentName}
          onGoal={onGoal}
          onAssignee={onAssignee}
          onRemove={onRemove}
        />
      ))}
    </div>
  );
}

/** apiBase prop만 받는다. 절대 URL은 createTodoApi가 거부한다. */
export function TodoBoard({ apiBase = "/api", defaultModel }: { apiBase?: string; defaultModel?: string }) {
  const api = useMemo(() => createTodoApi(apiBase), [apiBase]);
  const [procedures, setProcedures] = useState<ProcedureRow[]>([]);
  const [selected, setSelected] = useState("");
  const [tab, setTab] = useState<"work" | "history">("work");
  const [overrides, setOverrides] = useState<Record<string, TodoAssignee>>({});
  const [active, setActive] = useState<Active[]>([]);
  const [runId, setRunIdState] = useState<string | null>(null);
  const runIdRef = useRef<string | null>(null);
  const [view, setView] = useState<TodoView | null>(null);
  const [preview, setPreview] = useState<{ nodes: TodoNode[] } | null>(null);
  const [history, setHistory] = useState<RunRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [agentNames, setAgentNames] = useState<string[]>([]);
  const [agentSelected, setAgentSelected] = useState("");
  const [agentReason, setAgentReason] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [samplesBusy, setSamplesBusy] = useState(false);
  const [planRequest, setPlanRequest] = useState("");
  const [planId, setPlanId] = useState<string | null>(null);
  const [planStatus, setPlanStatus] = useState<string>("");
  const [planTree, setPlanTree] = useState<PlanTree | null>(null);
  const [planName, setPlanName] = useState("");
  const [planError, setPlanError] = useState<string | null>(null);
  const [planElapsed, setPlanElapsed] = useState(0);

  useEffect(() => {
    if (planStatus !== "running") {
      setPlanElapsed(0);
      return;
    }
    const t = window.setInterval(() => setPlanElapsed((v) => v + 1), 1000);
    return () => window.clearInterval(t);
  }, [planStatus]);

  const planErrorText = planError
    ? planError.includes("응답 시간 초과")
      ? "모델이 응답하지 않음(180초)"
      : planError
    : null;

  const setRunId = (id: string | null) => {
    runIdRef.current = id;
    setRunIdState(id);
  };

  useEffect(() => {
    void api.procedures().then((r) => {
      setProcedures(r.procedures);
      setSelected((p) => p || r.procedures[0]?.name || "");
    }).catch((e: unknown) => setError(humanError(e)));
  }, [api]);

  useEffect(() => {
    void api.agents().then((r) => {
      setAgentNames(r.agents.map((a) => a.name));
      setAgentSelected((cur) => cur || r.agents[0]?.name || "");
      setAgentReason(r.reason);
    }).catch((e: unknown) => setAgentReason(String(e)));
  }, [api]);

  const refreshNodes = async (id: string) => {
    try {
      const next = await api.nodes(id);
      if (runIdRef.current !== id) return;
      setView(next);
    } catch (e) {
      if (runIdRef.current === id) setError(humanError(e));
    }
  };

  useEffect(() => {
    if (runIdRef.current || !selected) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    void api
      .procedureNodes(selected)
      .then((r) => {
        if (!cancelled) setPreview(r);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(humanError(e));
      });
    return () => {
      cancelled = true;
    };
  }, [api, selected]);

  useEffect(() => {
    const tick = async () => {
      try {
        const [a, h] = await Promise.all([
          api.activeRuns(),
          selected ? api.listRuns({ procedure: selected, limit: 50 }) : Promise.resolve({ runs: [] as RunRow[] }),
        ]);
        setActive(a);
        setHistory(h.runs);
      } catch (e) {
        setError(humanError(e));
      }
      const id = runIdRef.current;
      if (id) await refreshNodes(id);
    };
    void tick();
    const t = window.setInterval(() => void tick(), 2000);
    return () => window.clearInterval(t);
  }, [api, selected]);

  const start = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const started = await api.startRun(selected, {}, overrides);
      setRunId(started.runId);
      setView(null);
      setOverrides({});
      await refreshNodes(started.runId);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  const makeSamples = async () => {
    setSamplesBusy(true);
    setError(null);
    try {
      const made = await api.samples();
      const list = await api.procedures();
      setProcedures(list.procedures);
      setSelected((p) => p || made.created[0] || "");
    } catch (e) {
      setError(humanError(e));
    } finally {
      setSamplesBusy(false);
    }
  };

  const cancel = async () => {
    const id = runIdRef.current;
    if (!id) return;
    setBusy(true);
    setError(null);
    try {
      await api.cancelRun(id);
      await refreshNodes(id);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  const selectAssignee = (nodeId: string, assignee: TodoAssignee) => {
    setOverrides((cur) => ({ ...cur, [nodeId]: assignee }));
  };

  const saveAssignees = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await api.getAssignees(selected);
      const merged = { ...saved, ...overrides };
      await api.putAssignees(selected, merged);
      setOverrides({});
      const next = await api.procedureNodes(selected);
      setPreview(next);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  const approveNode = async (node: TodoNode) => {
    const id = runIdRef.current;
    if (!id || !node.approvalHash || node.revision === undefined) return;
    setBusy(true);
    setError(null);
    try {
      await api.approveRun(id, node.nodeId, node.approvalHash, node.revision);
      await refreshNodes(id);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!planId || (planStatus !== "running" && planStatus !== "")) return;
    let alive = true;
    const t = window.setInterval(() => {
      void (async () => {
        try {
          const r = await api.getPlan(planId);
          if (!alive) return;
          setPlanStatus(r.status);
          if (r.tree) setPlanTree(r.tree);
          if (r.error) setPlanError(r.error);
        } catch (e) {
          if (alive) setPlanError(humanError(e));
        }
      })();
    }, 1000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [api, planId, planStatus]);

  const startPlan = async () => {
    if (!planRequest.trim()) return;
    setBusy(true);
    setError(null);
    setPlanError(null);
    setPlanTree(null);
    try {
      const r = await api.createPlan(planRequest.trim(), defaultModel);
      setPlanId(r.planId);
      setPlanStatus("running");
    } catch (e) {
      setPlanError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  const cancelPlanNow = async () => {
    if (!planId) return;
    try {
      await api.cancelPlan(planId);
      setPlanStatus("cancelled");
    } catch (e) {
      setPlanError(humanError(e));
    }
  };

  const mutateTree = (fn: (root: PlanTree) => void) => {
    setPlanTree((cur) => {
      if (!cur) return cur;
      const next = JSON.parse(JSON.stringify(cur)) as PlanTree;
      fn(next);
      return next;
    });
  };

  const savePlanNow = async () => {
    if (!planId || !planTree) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await api.savePlan(planId, planTree, planName.trim() || "새 할 일", agentSelected || undefined);
      const list = await api.procedures();
      setProcedures(list.procedures);
      setSelected(saved.name);
      setPlanTree(null);
      setPlanId(null);
      setPlanStatus("");
      setPlanRequest("");
    } catch (e) {
      setPlanError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  const submitFeedback = async (nodeId: string, verdict: "pass" | "reject", text: string) => {
    const id = runIdRef.current;
    if (!id) return;
    setError(null);
    try {
      await api.feedback(id, nodeId, verdict, text);
      await refreshNodes(id);
    } catch (e) {
      setError(humanError(e));
    }
  };

  const openRun = async (id: string) => {
    setRunId(id);
    setView(null);
    setError(null);
    await refreshNodes(id);
  };

  const summary = view?.summary ?? { leaves: 0, done: 0, percent: null };
  const treeNodes = view?.nodes ?? preview?.nodes ?? [];
  const running = Boolean(runId && active.some((r) => r.runId === runId));

  return (
    <section className="pf-todo-board" data-testid="pf-todo-board">
      <div className="pf-todo-plan" data-testid="pf-plan">
        <input
          data-testid="pf-plan-request"
          value={planRequest}
          placeholder="새 할 일"
          aria-label="새 할 일"
          onChange={(e) => setPlanRequest(e.target.value)}
        />
        <button type="button" data-testid="pf-plan-create" disabled={busy || !planRequest.trim()} onClick={() => void startPlan()}>
          만들기
        </button>
        {planStatus === "running" && (
          <>
            <span data-testid="pf-plan-status">만드는 중… {planElapsed}초</span>
            <button type="button" data-testid="pf-plan-cancel" onClick={() => void cancelPlanNow()}>
              취소
            </button>
          </>
        )}
        {planErrorText && <span data-testid="pf-plan-error" role="alert">{planErrorText}</span>}
        {planTree && (
          <div data-testid="pf-plan-preview">
            <PlanNodeEditor
              node={planTree}
              path={[]}
              agentName={agentSelected || undefined}
              onGoal={(path, goal) => mutateTree((root) => onGoalInTree(root, path, goal))}
              onAssignee={(path, assignee) => mutateTree((root) => onAssigneeInTree(root, path, assignee))}
              onRemove={(path) => mutateTree((root) => removeInTree(root, path))}
            />
            <input
              data-testid="pf-plan-name"
              value={planName}
              aria-label="절차서 이름"
              placeholder="절차서 이름"
              onChange={(e) => setPlanName(e.target.value)}
            />
            <button type="button" data-testid="pf-plan-save" onClick={() => void savePlanNow()}>
              절차서로 저장
            </button>
          </div>
        )}
      </div>
      <div className="pf-todo-top">
        <select
          data-testid="pf-todo-procedure"
          value={selected}
          onChange={(e) => setSelected(e.target.value)}
        >
          {procedures.map((p) => (
            <option key={p.name} value={p.name}>{p.name}</option>
          ))}
        </select>
        <select
          data-testid="pf-todo-agent"
          aria-label="에이전트"
          value={agentSelected}
          disabled={agentNames.length === 0}
          title={agentNames.length === 0 ? agentReason : undefined}
          onChange={(e) => setAgentSelected(e.target.value)}
        >
          {agentNames.map((name) => (
            <option key={name} value={name}>{name}</option>
          ))}
        </select>
        {procedures.length === 0 && (
          <button
            type="button"
            data-testid="pf-todo-samples"
            disabled={samplesBusy || busy}
            onClick={() => void makeSamples()}
          >
            예제 만들기
          </button>
        )}
        <button type="button" data-testid="pf-todo-save-assignees" disabled={busy || !selected || Boolean(runId)} onClick={() => void saveAssignees()}>
          작업에 저장
        </button>
        <button type="button" data-testid="pf-todo-start" disabled={busy || !selected} onClick={() => void start()}>
          실행
        </button>
        <button type="button" data-testid="pf-todo-cancel" disabled={busy || !runId || !running} onClick={() => void cancel()}>
          취소
        </button>
        <div className="pf-todo-progress" data-testid="pf-todo-progress" aria-label="진행률">
          <div className="pf-todo-progress-bar" style={{ width: `${summary.percent ?? 0}%` }} />
          <span>{summary.done}/{summary.leaves} ({summary.percent ?? 0}%)</span>
        </div>
        <div className="pf-todo-runs" data-testid="pf-todo-runs">
          {active.map((r) => (
            <button
              type="button"
              key={r.runId}
              data-testid="pf-todo-run-chip"
              className="pf-todo-chip"
              disabled={r.runId === runId}
              onClick={() => void openRun(r.runId)}
            >
              {r.procedure} · {r.waiting ? "대기" : "실행 중"}
            </button>
          ))}
        </div>
      </div>
      {error && <div className="pf-todo-error" data-testid="pf-todo-error" role="alert">{error}</div>}
      <div className="pf-todo-tabs" role="tablist">
        <button type="button" role="tab" data-testid="pf-todo-tab-work" aria-selected={tab === "work"} onClick={() => setTab("work")}>작업</button>
        <button type="button" role="tab" data-testid="pf-todo-tab-history" aria-selected={tab === "history"} onClick={() => setTab("history")}>이력</button>
      </div>
      <div className="pf-todo-columns">
        <div className="pf-todo-left">
          {tab === "work" && (
            <ul data-testid="pf-todo-work-list">
              {procedures.map((p) => (
                <li key={p.name}>
                  <button type="button" data-testid="pf-todo-work-item" onClick={() => setSelected(p.name)}>
                    {p.name} · 할 일 {p.leaves}개 · 나 {p.assignees.human} · AI {p.assignees.agent}
                    {p.needsReapproval > 0 ? " · 재승인 필요" : ""}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {tab === "history" && (
            <ul data-testid="pf-todo-history-list">
              {history.map((r) => (
                <li key={r.runId}>
                  <button type="button" data-testid="pf-todo-history-run" onClick={() => void openRun(r.runId)}>
                    {r.runId.slice(0, 8)} · {RUN_STATUS_LABELS[r.status] ?? "알 수 없음"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="pf-todo-tree" data-testid="pf-todo-tree">
          {treeNodes.map((n) => (
            <NodeRow
              key={n.nodeId}
              node={n}
              depth={0}
              disabled={Boolean(runId)}
              override={overrides[n.nodeId]}
              agentName={agentSelected}
              onSelect={selectAssignee}
              onFeedback={(id, verdict, text) => void submitFeedback(id, verdict, text)}
              onApprove={(node) => void approveNode(node)}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
