import { useEffect, useMemo, useRef, useState } from "react";
import {
  createTodoApi,
  type ProcedureRow,
  type RunRow,
  type TodoAssignee,
  type TodoNode,
  type TodoView,
} from "./api.js";
import { assigneeLabel, bundleStatusLabel, STALL_WARN_LABEL } from "./labels.js";
import "./todo.css";

type Active = { procedure: string; runId: string; status: string; waiting: boolean };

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
  agentReason,
  onToggle,
  onFeedback,
}: {
  node: TodoNode;
  depth: number;
  disabled: boolean;
  override: TodoAssignee | undefined;
  agentName?: string;
  agentReason?: string;
  onToggle: (id: string) => void;
  onFeedback: (id: string, verdict: "pass" | "reject", text: string) => void;
}) {
  const [text, setText] = useState("");
  const [outputOpen, setOutputOpen] = useState(false);
  const waitingHuman = node.status === "waiting" && node.reason === "need_human";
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
        <button
          type="button"
          className="pf-todo-badge"
          data-testid="pf-todo-assignee"
          disabled={disabled || !node.isLeaf || Boolean(node.startedAt) || (shown.kind === "agent" && !agentName)}
          title={!agentName ? agentReason : `에이전트 ${agentName}`}
          onClick={() => onToggle(node.nodeId)}
        >
          {assigneeLabel(shown.kind, shown.name)}
        </button>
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
          agentReason={agentReason}
          onToggle={onToggle}
          onFeedback={onFeedback}
        />
      ))}
    </div>
  );
}

/** apiBase prop만 받는다. 절대 URL은 createTodoApi가 거부한다. */
export function TodoBoard({ apiBase = "/api" }: { apiBase?: string }) {
  const api = useMemo(() => createTodoApi(apiBase), [apiBase]);
  const [procedures, setProcedures] = useState<ProcedureRow[]>([]);
  const [selected, setSelected] = useState("");
  const [tab, setTab] = useState<"work" | "history">("work");
  const [overrides, setOverrides] = useState<Record<string, TodoAssignee>>({});
  const [active, setActive] = useState<Active[]>([]);
  const [runId, setRunIdState] = useState<string | null>(null);
  const runIdRef = useRef<string | null>(null);
  const [view, setView] = useState<TodoView | null>(null);
  const [history, setHistory] = useState<RunRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [agentNames, setAgentNames] = useState<string[]>([]);
  const [agentSelected, setAgentSelected] = useState("");
  const [agentReason, setAgentReason] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [samplesBusy, setSamplesBusy] = useState(false);

  const setRunId = (id: string | null) => {
    runIdRef.current = id;
    setRunIdState(id);
  };

  useEffect(() => {
    void api.procedures().then((r) => {
      setProcedures(r.procedures);
      setSelected((p) => p || r.procedures[0]?.name || "");
    }).catch((e: unknown) => setError(String(e)));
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
      if (runIdRef.current === id) setError(String(e));
    }
  };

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
        setError(String(e));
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
      setError(String(e));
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
      setError(String(e));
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
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleAssignee = (nodeId: string) => {
    setOverrides((cur) => {
      const now = cur[nodeId]?.kind ?? "tool";
      if (now === "tool") return { ...cur, [nodeId]: { kind: "human" } };
      if (now === "human" && agentSelected) {
        return { ...cur, [nodeId]: { kind: "agent", name: agentSelected } };
      }
      return { ...cur, [nodeId]: { kind: "tool" } };
    });
  };

  const submitFeedback = async (nodeId: string, verdict: "pass" | "reject", text: string) => {
    const id = runIdRef.current;
    if (!id) return;
    setError(null);
    try {
      await api.feedback(id, nodeId, verdict, text);
      await refreshNodes(id);
    } catch (e) {
      setError(String(e));
    }
  };

  const openRun = async (id: string) => {
    setRunId(id);
    setView(null);
    setError(null);
    await refreshNodes(id);
  };

  const summary = view?.summary ?? { leaves: 0, done: 0, percent: null };
  const running = Boolean(runId && active.some((r) => r.runId === runId));

  return (
    <section className="pf-todo-board" data-testid="pf-todo-board">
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
                  {p.name} · leaf {p.leaves} · 사람 {p.assignees.human} · 에이전트 {p.assignees.agent}
                  {p.needsReapproval > 0 ? " · 재승인 필요" : ""}
                </li>
              ))}
            </ul>
          )}
          {tab === "history" && (
            <ul data-testid="pf-todo-history-list">
              {history.map((r) => (
                <li key={r.runId}>
                  <button type="button" data-testid="pf-todo-history-run" onClick={() => void openRun(r.runId)}>
                    {r.runId.slice(0, 8)} · {r.status}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="pf-todo-tree" data-testid="pf-todo-tree">
          {view?.nodes.map((n) => (
            <NodeRow
              key={n.nodeId}
              node={n}
              depth={0}
              disabled={Boolean(runId)}
              override={overrides[n.nodeId]}
          agentName={agentSelected}
          agentReason={agentReason}
              onToggle={toggleAssignee}
              onFeedback={(id, verdict, text) => void submitFeedback(id, verdict, text)}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
