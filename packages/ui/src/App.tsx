import { useEffect, useState } from "react";
import {
  api,
  subscribeEvents,
  ApiError,
  type SessionRow,
  type StoreInfo,
  type NodeRow,
} from "./api.js";
import { TodoBoard } from "./todo/TodoBoard.js";
import { TreeView } from "./TreeView.js";
import { RoundView } from "./RoundView.js";
import { GuideView } from "./GuideView.js";
import { RunPanel } from "./RunPanel.js";

// M7-1: 세션 목록 화면 (저장소 경로·중복 경고·연결 배지·짝 이력).
// React 기본 이스케이프만 사용 (dangerouslySetInnerHTML 금지).

function asDate(value: string | number | null): Date | null {
  if (value === null) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatTime(value: string | number | null): string {
  const d = asDate(value);
  if (!d) return "-";
  return d.toLocaleString("ko-KR", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function isoTime(value: string | number | null): string | undefined {
  return asDate(value)?.toISOString();
}

export function App() {
  useEffect(() => {
    if (location.hash.includes("#t=")) {
      history.replaceState(null, "", location.pathname + location.search);
    }
  }, []);
  const [store, setStore] = useState<StoreInfo | null>(null);
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [tab, setTab] = useState<"sessions" | "run" | "todo">("todo");
  // M8-ui3: 세션 안에서 "분해 라운드" 3단 화면과 "트리"를 고른다.
  const [view, setView] = useState<"rounds" | "tree" | "guide">("rounds");
  // M7-5-4: 실행 화면 "이 노드 열기" → 세션 탭의 상세로 이동 (n 은 재진입 강제용)
  const [focus, setFocus] = useState<{
    sessionId: string;
    nodeId: string;
    n: number;
  } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [llmProvider, setLlmProvider] = useState("opencode");
  const [llmBaseUrl, setLlmBaseUrl] = useState("http://127.0.0.1:5552");
  const [llmModel, setLlmModel] = useState("");
  const [llmModels, setLlmModels] = useState<string[]>([]);
  const [llmTestResult, setLlmTestResult] = useState<string | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);

  useEffect(() => {
    if (!showSettings) return;
    void (async () => {
      try {
        const s = await api.llmSettings();
        setLlmProvider(s.provider);
        setLlmBaseUrl(s.baseUrl);
        setLlmModel(s.model ?? "");
        const m = await api.llmModels();
        setLlmModels(m.models.flatMap((p) => p.models.map((id) => `${p.provider}/${id}`)));
      } catch {
        // 설정 불러오기 실패는 패널 안에서 다시 시도할 수 있다.
      }
    })();
  }, [showSettings]);

  const openNode = (sessionId: string, nodeId: string) => {
    setTab("sessions");
    setPicked(sessionId);
    setFocus({ sessionId, nodeId, n: Date.now() });
  };

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const s = await api.store();
        const list = await api.sessions();
        if (!alive) return;
        setStore(s);
        setSessions(list.sessions);
        setError(null);
      } catch (e) {
        if (!alive) return;
        if (e instanceof ApiError) setError(e);
        else setError(new ApiError("?", 0));
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const reload = () => location.reload();

  if (error) {
    return (
      <main className="app-shell auth-shell">
        <h1>Proof</h1>
        <p role="alert">오류: {error.message}</p>
      </main>
    );
  }
  if (!store || !sessions) {
    return (
      <main className="app-shell auth-shell">
        <p className="muted">불러오는 중…</p>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">PF</span>
          <div>
            <h1>Proof</h1>
            <p className="brand-sub">절차 실행·검토 콘솔</p>
          </div>
        </div>
        <div className="header-actions">
          <div className="store-chip" title={store.storeDir}>
            <span className="store-label">저장소</span>
            <code>{store.storeDir}</code>
          </div>
          <button className="btn btn-ghost" type="button" onClick={() => setShowSettings((v) => !v)}>
            설정
          </button>
          <button className="btn btn-ghost" type="button" onClick={reload}>
            다시 불러오기
          </button>
        </div>
      </header>
      {showSettings && (
        <section className="panel" data-testid="pf-settings" aria-label="LLM 설정">
          <label>
            제공자{" "}
            <select
              data-testid="pf-llm-provider"
              value={llmProvider}
              onChange={(e) => setLlmProvider(e.target.value)}
            >
              <option value="opencode">OpenCode</option>
              <option value="openai-compatible">OpenAI 호환</option>
            </select>
          </label>{" "}
          <label>
            주소{" "}
            <input
              data-testid="pf-llm-baseurl"
              value={llmBaseUrl}
              onChange={(e) => setLlmBaseUrl(e.target.value)}
            />
          </label>{" "}
          <label>
            모델{" "}
            <select data-testid="pf-llm-model" value={llmModel} onChange={(e) => setLlmModel(e.target.value)}>
              <option value="" />
              {llmModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>{" "}
          <button
            type="button"
            data-testid="pf-llm-test"
            disabled={settingsBusy}
            onClick={() =>
              void (async () => {
                setSettingsBusy(true);
                setLlmTestResult(null);
                try {
                  const r = await api.testLlmSettings();
                  setLlmTestResult(`연결됨 (${r.ms}ms)`);
                } catch (e) {
                  setLlmTestResult(e instanceof Error ? e.message : String(e));
                } finally {
                  setSettingsBusy(false);
                }
              })()
            }
          >
            연결 테스트
          </button>{" "}
          <button
            type="button"
            data-testid="pf-llm-save"
            disabled={settingsBusy}
            onClick={() =>
              void (async () => {
                setSettingsBusy(true);
                try {
                  await api.saveLlmSettings({ provider: llmProvider, baseUrl: llmBaseUrl, model: llmModel || undefined });
                  setLlmTestResult("저장됨");
                } catch (e) {
                  setLlmTestResult(e instanceof Error ? e.message : String(e));
                } finally {
                  setSettingsBusy(false);
                }
              })()
            }
          >
            저장
          </button>
          <p className="muted">키는 로컬 파일에 평문으로 저장됩니다.</p>
          {llmTestResult && <p role="status">{llmTestResult}</p>}
        </section>
      )}
      {store.duplicateWarning && (
        <div className="alert alert-warn" role="alert">경고: {store.duplicateWarning}</div>
      )}
      <nav className="tabs" aria-label="주요 화면">
        <button
          type="button"
          aria-pressed={tab === "sessions"}
          onClick={() => setTab("sessions")}
        >
          세션
        </button>
        <button
          type="button"
          aria-pressed={tab === "run"}
          onClick={() => setTab("run")}
        >
          실행
        </button>
        <button
          type="button"
          aria-pressed={tab === "todo"}
          onClick={() => setTab("todo")}
        >
          할 일
        </button>
      </nav>
      {tab === "run" && <RunPanel onOpenNode={openNode} />}
      {tab === "todo" && (
        <TodoBoard
          apiBase={new URLSearchParams(window.location.search).get("apiBase") ?? "/api"}
        />
      )}
      {tab === "sessions" && picked && (
        <section className="panel session-detail">
          <div className="section-bar">
            <button className="btn btn-ghost" type="button" onClick={() => setPicked(null)}>
              ← 세션 목록
            </button>
            <div className="tabs tabs-inline" role="tablist" aria-label="세션 보기">
              <button
                type="button"
                role="tab"
                aria-selected={view === "rounds"}
                aria-pressed={view === "rounds"}
                onClick={() => setView("rounds")}
              >
                분해 라운드
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "tree"}
                aria-pressed={view === "tree"}
                onClick={() => setView("tree")}
              >
                트리
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "guide"}
                aria-pressed={view === "guide"}
                onClick={() => setView("guide")}
              >
                M10 확인
              </button>
            </div>
          </div>
          {view === "rounds" ? (
            <RoundView
              key={`${picked}:${focus?.sessionId === picked ? focus.n : 0}`}
              sessionId={picked}
            />
          ) : view === "tree" ? (
            <TreeView
              key={`${picked}:${focus?.sessionId === picked ? focus.n : 0}`}
              sessionId={picked}
              focusNodeId={focus?.sessionId === picked ? focus.nodeId : null}
            />
          ) : (
            <GuideView
              key={`${picked}:${focus?.sessionId === picked ? focus.n : 0}`}
              sessionId={picked}
            />
          )}
        </section>
      )}
      {tab === "sessions" && !picked && (
        <>
          <div className="section-head">
            <div>
              <h2>세션</h2>
              <p className="section-sub">최근 작업과 연결 상태를 한눈에 확인합니다.</p>
            </div>
            <span className="count-badge">{sessions.length}</span>
          </div>
          {sessions.length === 0 ? (
            <div className="empty-state">
              <strong>아직 세션이 없습니다.</strong>
              <span>MCP에서 pf_start로 첫 세션을 만들면 여기에 표시됩니다.</span>
            </div>
          ) : (
            <div className="table-card">
              <table className="data-table sessions-table">
                <thead>
                  <tr>
                    <th>id</th>
                    <th>요청</th>
                    <th className="col-time">생성</th>
                    <th className="col-time">마지막 변경</th>
                    <th className="col-num">rev</th>
                    <th className="col-num">노드</th>
                    <th>root</th>
                    <th className="col-num">연결</th>
                    <th>짝</th>
                  </tr>
                </thead>
                <tbody>
                  {sessions.map((x) => (
                    <tr key={x.sessionId}>
                      <td>
                        <button
                          className="btn-id"
                          type="button"
                          title={x.sessionId}
                          onClick={() => setPicked(x.sessionId)}
                        >
                          {x.sessionId.slice(0, 8)}
                        </button>
                      </td>
                      <td className="cell-request" title={x.request}>
                        {x.request}
                      </td>
                      <td className="cell-time">
                        <time dateTime={isoTime(x.createdAt)}>{formatTime(x.createdAt)}</time>
                      </td>
                      <td className="cell-time">
                        <time dateTime={isoTime(x.lastUsedAt)}>{formatTime(x.lastUsedAt)}</time>
                      </td>
                      <td className="col-num">{x.revision}</td>
                      <td className="col-num">{x.nodeCount}</td>
                      <td>
                        <span className={`status status-${x.rootStatus}`}>{x.rootStatus}</span>
                      </td>
                      <td className="col-num">
                        {x.connectionIds.length > 1 ? (
                          <strong className="text-warn">{x.connectionIds.length}개</strong>
                        ) : (
                          x.connectionIds.length
                        )}
                      </td>
                      <td>
                        {x.pairings.length === 0 ? (
                          <span className="muted">-</span>
                        ) : (
                          x.pairings.map((p) => (
                            <code key={p.openCodeSessionId} title={p.openCodeSessionId}>
                              {p.openCodeSessionId.slice(0, 8)}
                            </code>
                          ))
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </main>
  );
}

export type { NodeRow };
