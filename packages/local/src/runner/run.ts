import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { compareNodeIds } from "@proof/shared/ids.js";
import {
  effectiveDeps,
  expandDepLeafs,
  rawDepSources,
} from "@proof/shared/deps.js";
import type { Node } from "@proof/shared/schema.js";
import { FileStore } from "../filestore.js";
import { appendEvent } from "../services/events-log.js";
import { evaluateAll } from "../checker.js";
import { logger } from "../logger.js";
import { writeAtomicFile } from "../fsutil.js";
import {
  normalizeArgSpecs,
  fixtureFileExists,
  isEscapeRel,
  readManifest,
} from "../artifacts.js";
import { ConnectionPool } from "./connections.js";
import { RUNNER_BUILTINS } from "./connections.js";
import {
  findRecording,
  loadCassette,
  recordKey,
  saveRecording,
  toToolResponse,
  compareToolResponses,
} from "./recordings.js";
import {
  getByDot,
  resolveArgs,
  resolveVar,
  substituteItemSpecs,
  substituteParams,
} from "./resolve.js";
import {
  loadProcedureState,
  procedureStatePath,
  saveProcedureState,
} from "../services/procedure-state.js";
import {
  approvalPins,
  checkApproval,
  gateArgsFor,
  loadApprovals,
  toHashableMap,
} from "../services/approvals.js";
import {
  loadAccumulateFromProcedure,
  markAccumulateApplied,
  normalizeAccumulate,
  resolveStateDir,
  seedAccumulate,
  validateAccumulate,
  writeBackAccumulate,
  type AccumulateState,
} from "../services/accumulate.js";
import type { AccumulateSpec } from "@proof/shared/procedure.js";
import {
  procRunLockPath,
  acquireProcRunLock,
} from "../services/run-lock.js";
import { runScript, describeRunError } from "./script-run.js";
import type { CancelForceReason } from "./script-run.js";
import { appendRunLog } from "../services/run-log.js";
import { AgentFailure, AGENT_TIMEOUT_MS, runAgent } from "../services/agent-client.js";
import {
  findAgent,
  loadAgents,
  permissionRules,
  resolveAgentModel,
} from "../services/agents-json.js";
import {
  checkReport,
  readAgentReport,
  reportPath,
  writeAgentReport,
  writeBrief,
} from "../services/brief.js";
import { parallelGroups } from "../services/parallel-groups.js";
import { isLlmBaseUrlConfigured } from "../services/llm-settings.js";
import { appendNodeLog, readNodeEvents, type NodeIteration } from "../services/node-log.js";
import {
  inferPathRole,
  rewritePaths,
  type InferredRole,
  type PathRole,
} from "./paths.js";
import { setupRunFs } from "./workdir.js";
import { writeRunState } from "../services/run-state.js";
import { writeRunMetrics } from "../services/metrics.js";
import { writeProcedureLatest } from "../services/procedure-latest.js";
import type {
  NodeResult,
  RunMode,
  RunOptions,
  RunReport,
  ToolResponse,
} from "./types.js";
import { isCancelReject } from "./types.js";

type NodeAssignee = { kind: string; name?: string };
type HumanFeedback = { verdict: string; text: string };

function readAssigneeMap(file: string): Record<string, NodeAssignee> {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const out: Record<string, NodeAssignee> = {};
    for (const [id, v] of Object.entries(parsed)) {
      const kind = (v as { kind?: unknown } | null)?.kind;
      if (typeof kind !== "string") continue;
      const name = (v as { name?: unknown } | null)?.name;
      out[id] = { kind, ...(typeof name === "string" ? { name } : {}) };
    }
    return out;
  } catch {
    return {};
  }
}

/** M16-3: 실행 중에는 시작 시 스냅샷(run 파일)만 읽는다 (없으면 tool). */
function resolveAssignee(
  procforgeDir: string,
  runId: string,
  _procedure: string | undefined,
  nodeId: string,
): NodeAssignee {
  return readAssigneeMap(join(procforgeDir, "runs", runId, "assignees.json"))[nodeId] ?? { kind: "tool" };
}

function readHumanFeedback(
  procforgeDir: string,
  runId: string,
  nodeId: string,
): HumanFeedback | undefined {
  try {
    const parsed = JSON.parse(
      readFileSync(join(procforgeDir, "runs", runId, "feedback", `${nodeId}.json`), "utf8"),
    ) as { verdict?: unknown; text?: unknown };
    if (parsed.verdict !== "pass" && parsed.verdict !== "reject") return undefined;
    return {
      verdict: parsed.verdict,
      text: typeof parsed.text === "string" ? parsed.text : "",
    };
  } catch {
    return undefined;
  }
}

/** M16-3: node_end duration은 첫 node_start부터 계산한다 (재개 포함). */
function nodeEndDurationMs(
  procforgeDir: string,
  runId: string,
  nodeId: string,
  at: string,
  fallbackStartMs: number,
): number {
  const first = readNodeEvents(procforgeDir, runId).find(
    (x) => x.event.kind === "node_start" && x.event.nodeId === nodeId,
  );
  const from = first ? Date.parse(first.event.at) : fallbackStartMs;
  const ms = Date.parse(at) - from;
  return Number.isFinite(ms) && ms >= 0 ? ms : 0;
}

function orderNodes(nodes: Node[]): Node[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const inScope = new Set(nodes.map((n) => n.id));
  // 의존 간선 = 실효 의존 (M3.4.4-1). split id는 자손 leaf로 펼침.
  const edges = (n: Node): string[] =>
    effectiveDeps(n, byId).filter((d) => inScope.has(d));
  const done = new Set<string>();
  const out: Node[] = [];
  const pending = [...nodes].sort((a, b) => compareNodeIds(a.id, b.id));
  let guard = pending.length * pending.length + 1;
  while (pending.length > 0 && guard-- > 0) {
    const i = pending.findIndex((n) => edges(n).every((d) => done.has(d)));
    if (i === -1)
      throw new Error(
        `의존 해소 불가(순환?): ${pending.map((n) => n.id).join(",")}`,
      );
    const [n] = pending.splice(i, 1);
    done.add(n.id);
    out.push(n);
  }
  if (pending.length > 0) throw new Error("의존 정렬 실패");
  return out;
}

function subtree(nodes: Node[], rootId: string): Node[] {
  const keep = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of nodes) {
      if (n.parentId && keep.has(n.parentId) && !keep.has(n.id)) {
        keep.add(n.id);
        grew = true;
      }
    }
  }
  return nodes.filter((n) => keep.has(n.id));
}

function latestReportPath(procforgeDir: string, sessionId: string): string {
  return join(procforgeDir, "runs", "by-session", sessionId, "latest.json");
}

function readLastPass(
  procforgeDir: string,
  sessionId: string,
): { exists: boolean; hashes: Record<string, string> } {
  const p = latestReportPath(procforgeDir, sessionId);
  if (!existsSync(p)) return { exists: false, hashes: {} };
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as {
      lastPassHash?: Record<string, string>;
    };
    return { exists: true, hashes: parsed.lastPassHash ?? {} };
  } catch {
    return { exists: true, hashes: {} };
  }
}

export function toJUnit(report: RunReport): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const cases = report.results
    .map((r) => {
      if (r.status === "fail") {
        return `    <testcase classname="procforge" name="${esc(r.nodeId)}" time="${(r.durationMs / 1000).toFixed(3)}"><failure message="${esc(r.detail ?? "failed")}">${esc(r.failedConstraints.join(","))}</failure></testcase>`;
      }
      if (
        r.status === "unverified" ||
        r.status === "skipped" ||
        r.status === "blocked" ||
        r.status === "suspended" ||
        // M13-1: 취소는 실패가 아니라 중단 — skipped로 매핑한다.
        r.status === "cancelled" ||
        // M8-1-0 보정: 재검증 대기는 실행하지 않았으므로 skipped로 표기한다.
        r.status === "needs_reverify"
      ) {
        return `    <testcase classname="procforge" name="${esc(r.nodeId)}" time="${(r.durationMs / 1000).toFixed(3)}"><skipped message="${esc(r.detail ?? r.status)}"/></testcase>`;
      }
      return `    <testcase classname="procforge" name="${esc(r.nodeId)}" time="${(r.durationMs / 1000).toFixed(3)}"/>`;
    })
    .join("\n");
  const failures = report.results.filter((r) => r.status === "fail").length;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="procforge" tests="${report.results.length}" failures="${failures}">\n${cases}\n</testsuite>\n`;
}

// M5.5-4.1-4: 무인 실행 전 generated 미공급 노드 수집 (leaf·map/until 템플릿).
// supplied로 덮인 키는 제외. 반환: ["노드:키,..."].
export function missingGeneratedArgNodes(
  nodes: Node[],
  supplied?: Record<string, Record<string, unknown>>,
): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    const kind = (n as { kind?: string }).kind;
    let specs: Record<string, { kind?: string }>;
    if (kind === "map") {
      specs = ((
        n as {
          map?: { template?: { args?: Record<string, { kind?: string }> } };
        }
      ).map?.template?.args ?? {}) as Record<string, { kind?: string }>;
    } else if (kind === "until") {
      specs = ((
        n as {
          until?: { template?: { args?: Record<string, { kind?: string }> } };
        }
      ).until?.template?.args ?? {}) as Record<string, { kind?: string }>;
    } else if (n.tool) {
      specs = (n.args ?? {}) as Record<string, { kind?: string }>;
    } else {
      continue;
    }
    const sup = supplied?.[n.id] ?? {};
    const missing = Object.entries(specs)
      .filter(
        ([k, s]) =>
          s?.kind === "generated" &&
          !Object.prototype.hasOwnProperty.call(sup, k),
      )
      .map(([k]) => k);
    if (missing.length > 0) out.push(`${n.id}:${missing.join(",")}`);
  }
  return out;
}

// M5.5-4.2-5: run 보유 잠금 하트비트 (세션 + 절차서). 20s 주기, best-effort.
export function startRunHeartbeat(
  store: FileStore,
  sessionId: string,
  procLockPath?: string,
): () => void {
  const beat = setInterval(() => {
    try {
      store.refreshLock(sessionId);
      if (procLockPath) store.refreshFileLock(procLockPath);
    } catch {
      // 무시
    }
  }, 20000);
  return () => clearInterval(beat);
}

// M9-3-fix: run 종료 상태 판정 단일화 (run_end 사실 기록 + latest 인덱스 공용).
// latest는 suspended를 끝으로 보지 않아 건너뛴다 (호출자가 "suspended"를
// undefined로 바꿔 스킵 — 동작 변경 없음).
export function finalRunStatus(
  runDir: string,
  summary: { fail: number; suspended: number },
): "done" | "failed" | "cancelled" | "suspended" {
  if (existsSync(join(runDir, "cancel.json"))) return "cancelled";
  if (summary.fail > 0) return "failed";
  if (summary.suspended > 0) return "suspended";
  return "done";
}

export async function runSession(opts: RunOptions): Promise<RunReport> {
  const mode: RunMode = opts.mode ?? "replay";
  if (mode === "replay" && opts.updateGolden) {
    throw Object.assign(
      new Error(
        "--update-golden은 record/passthrough에서만 허용 (replay 불가)",
      ),
      { code: "bad_request" },
    );
  }
    const store = new FileStore(opts.procforgeDir);
    // M19-fix F1: opencode 주소가 설정에 없으면 기본 5552 를 쓴다는 사실을 남긴다
    // (운영 인스턴스로 AI 호출이 새는 것을 사람이 바로 보게).
    // M19-fix F1: opencode 주소가 설정에 없으면 기본 5552 를 쓴다는 사실을 남긴다
    // (운영 인스턴스로 AI 호출이 새는 것을 사람이 바로 보게).
    if (!isLlmBaseUrlConfigured(opts.procforgeDir)) {
      appendRunLog(opts.procforgeDir, opts.runId ?? "", {
        level: "info",
        message: "opencode 주소 미설정 — 기본 5552 사용",
      });
    }
    // M6-5: 원격 core면 세션·노드를 가져와 로컬에 하이드레이트 후 기존 경로
  // 그대로 실행 (run fs·산출물은 로컬).
  // M6.1-2: record도 허용. golden은 pfWriteGolden으로 core에 반영.
  if (opts.core) {
    const rs = await opts.core.getSession(opts.sessionId);
    store.saveSession(rs);
    const tree = await opts.core.pfTree(opts.sessionId);
    for (const n of tree.nodes) store.saveNode(opts.sessionId, n);
  }
  const session = store.getSession(opts.sessionId);
  if (!session)
    throw Object.assign(new Error(`세션 없음: ${opts.sessionId}`), {
      code: "session_not_found",
    });
  // M5.5-4.1-4: 무인 실행은 generated 값을 공급받을 수 없으므로 실행 전 거부.
  if (opts.unattended) {
    const lacking = missingGeneratedArgNodes(
      [...store.getNodes(opts.sessionId).values()],
      opts.supplied,
    );
    if (lacking.length > 0) {
      throw Object.assign(
        new Error(
          `무인 실행 불가: generated 인자 미공급 (${lacking.join("; ")}). generated 없는 절차서로 설계하라.`,
        ),
        { code: "bad_request" },
      );
    }
  }
  // M5.5-3: 실행 간 상태 로드 (절차서 run + state 사용 시만).
  // state 미사용 절차서는 기존 동작 그대로 (로드 없음).
  const procedureDir =
    opts.procedureDir ??
    (opts.procedure
      ? join(opts.procforgeDir, "procedures", opts.procedure)
      : undefined);
  let accumulate: AccumulateSpec[] | undefined;
  if (procedureDir) {
    const preNodes = [...store.getNodes(opts.sessionId).values()];
    // M7-close-i: 누적은 live 실행에서만 활성. test/replay는 fixture 고정.
    if (mode === "live") {
      accumulate = normalizeAccumulate(
        opts.accumulate ?? loadAccumulateFromProcedure(procedureDir),
      );
      if (accumulate) {
        validateAccumulate(
          accumulate,
          new Set(preNodes.map((n) => n.id)),
        );
        opts.accumulate = accumulate;
      }
    }
    const needsState = preNodes.some((x) => {
      const sw = (x as { stateWrites?: unknown }).stateWrites;
      if (Array.isArray(sw) && sw.length > 0) return true;
      return JSON.stringify({ a: x.args, c: x.constraints }).includes(
        "${state.",
      );
    });
    if (needsState) {
      opts.state = loadProcedureState(
        procedureStatePath(procedureDir),
        session.params as Record<string, string>,
      );
    }
    // M5.5-4: 무인 실행 사전 승인 로드 (없으면 빈 목록 = external 전부 거부).
    if (opts.unattended && opts.approvals === undefined) {
      opts.approvals = loadApprovals(procedureDir);
    }
  }
  const runId = opts.runId ?? randomUUID();
  const { runDir, fsDir } = setupRunFs(
    opts.procforgeDir,
    opts.sessionId,
    runId,
    {
      projectRoot: opts.projectRoot,
      params: session.params as Record<string, string>,
      ...(accumulate
        ? { preservePaths: accumulate.map((s) => s.path) }
        : {}),
    },
  );
  const release = store.acquireLock(opts.sessionId, 60000);
  // M5.5-4.1-5: 절차서 단위 run 잠금 (겹친 스케줄 실행 방지). 세션 락과 함께 보유.
  // M5.5-4.2-5: 절차서 잠금 실패 시 세션 잠금도 해제 (누수 금지).
  // M10-lock: 위치는 procedures/.locks/<name>.run.lock (폴더 안이면 swap 때 함께 옮겨감).
  const procName = procedureDir ? basename(procedureDir as string) : undefined;
  const procLockPath =
    procName !== undefined
      ? procRunLockPath(opts.procforgeDir, procName)
      : undefined;
  let releaseProcLock: (() => void) | undefined;
  try {
    releaseProcLock =
      procName !== undefined
        ? acquireProcRunLock(
            store,
            opts.procforgeDir,
            procName,
            `procedure run locked: ${procName}`,
            60000,
          )
        : undefined;
  } catch (e) {
    release();
    throw e;
  }
  // M5.1-A1: 장기 보유 중 하트비트 (20s 주기, startRunHeartbeat).
  const stopBeat = startRunHeartbeat(store, opts.sessionId, procLockPath);
  const pool = new ConnectionPool(
    opts.projectRoot,
    fsDir,
    opts.allowBash ?? false,
  );
  const t0 = Date.now();
  let accState: AccumulateState | undefined;
  let accStateDir: string | undefined;
  try {
    // M7-close-i: procedure 잠금을 잡은 뒤 상태 overlay (동시 run 직렬화).
    if (accumulate && procedureDir) {
      accStateDir = resolveStateDir(
        opts.procforgeDir,
        opts.procedure || basename(procedureDir),
        opts.stateRoot,
      );
      accState = seedAccumulate({
        procforgeDir: opts.procforgeDir,
        runId,
        stateDir: accStateDir,
        fsDir,
        specs: accumulate,
      });
    }
    let all = [...store.getNodes(opts.sessionId).values()];
    if (opts.nodeId) {
      if (!all.some((n) => n.id === opts.nodeId))
        throw Object.assign(new Error(`노드 없음: ${opts.nodeId}`), {
          code: "not_found",
        });
      all = subtree(all, opts.nodeId);
    }
    // --changed: lastPassHash 불일치 또는 없음 + 하류만 (M3.3-5, M3.4.4-1 실효 하류)
    let targets = new Set(all.map((n) => n.id));
    if (opts.changed) {
      const prev = readLastPass(opts.procforgeDir, opts.sessionId);
      if (prev.exists) {
        const allById = new Map(all.map((x) => [x.id, x]));
        const changedIds = new Set(
          all
            .filter(
              (n) =>
                prev.hashes[n.id] === undefined || prev.hashes[n.id] !== n.hash,
            )
            .map((n) => n.id),
        );
        const queue = [...changedIds];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          for (const n of all) {
            if (
              !changedIds.has(n.id) &&
              effectiveDeps(n, allById).includes(cur)
            ) {
              changedIds.add(n.id);
              queue.push(n.id);
            }
          }
        }
        targets = changedIds;
      }
    }
    const ordered = orderNodes(all);
    const byIdAll = new Map(all.map((x) => [x.id, x]));
    // M5: 이미 완료분은 재실행 제외 (golden 출력으로 의존 공급)
    const doneSet = new Set(opts.skipNodeIds ?? []);
    for (const id of doneSet) targets.delete(id);
    const outputs = new Map<string, unknown>();
    // 범위 밖 의존 출력만 golden에서 공급 (M3.1-4: 범위 내 선주입 금지)
    for (const n of all) {
      if (!targets.has(n.id) && n.golden && !outputs.has(n.id)) {
        try {
          outputs.set(n.id, JSON.parse(n.golden.output));
        } catch {
          outputs.set(n.id, n.golden.output);
        }
      }
    }

    const results: NodeResult[] = [];
    const resultOf = new Map<string, NodeResult>();
    // M19 결정 7: 병렬은 독립 단계만(같은 파일을 쓰지 않음), 동시 상한 3.
    // 이 실행기는 노드를 순차 실행하므로, 병렬 가능 그룹이 있으면 순차 실행임을 기록한다.
    {
      const stepList = ordered
        .filter((n) => targets.has(n.id) && !doneSet.has(n.id))
        .map((n) => ({ id: n.id, dependsOn: effectiveDeps(n, byIdAll) }));
      const groups = parallelGroups(stepList);
      const multi = groups.filter((g) => g.length > 1);
      if (multi.length > 0) {
        appendRunLog(opts.procforgeDir, runId, {
          level: "info",
          message: `병렬 가능 그룹: ${multi.map((g) => `[${g.join(", ")}]`).join(" ")} (동시 상한 3) - 실행기는 순차 실행`,
        });
      }
    }
    for (const n of ordered) {
      const start = Date.now();
      if (doneSet.has(n.id)) {
        const r: NodeResult = {
          nodeId: n.id,
          status: "skipped",
          failedConstraints: [],
          detail: "already done (run state)",
          durationMs: 0,
        };
        results.push(r);
        resultOf.set(n.id, r);
        continue;
      }
      if (!targets.has(n.id)) {
        const r: NodeResult = {
          nodeId: n.id,
          status: "skipped",
          failedConstraints: [],
          detail: "scope/changes 제외",
          durationMs: 0,
        };
        results.push(r);
        resultOf.set(n.id, r);
        continue;
      }
      // M8-1-0 보정: 재검증 대기(needs_reverify) 노드는 **실행하지 않는다**.
      // 옛 인자로 돌려 pass로 세면 "재확정 전" 결과가 확정처럼 보인다 —
      // 새 attempt로 재확정하기 전까지 별도 상태로 보고한다(pass 미포함).
      if (n.status === "needs_reverify") {
        const r: NodeResult = {
          nodeId: n.id,
          status: "needs_reverify",
          failedConstraints: [],
          detail: `재검증 대기 — 실행하지 않음 (새 attempt로 재확정 필요)`,
          durationMs: 0,
        };
        results.push(r);
        resultOf.set(n.id, r);
        continue;
      }
      if (n.status !== "leaf" || !n.tool) {
        const r: NodeResult = {
          nodeId: n.id,
          status: "skipped",
          failedConstraints: [],
          detail: `leaf 아님(${n.status})`,
          durationMs: 0,
        };
        results.push(r);
        resultOf.set(n.id, r);
        continue;
      }
      // 실패 전파 (M3.1-4/M3.3-6/M3.4.1-5/M3.4.4-1): 원시 의존별 펼침 검사.
      // 펼침 빈손(자손 leaf 0개·자식 id 부재) → blocked. 범위 내 leaf가
      // fail/blocked이거나 출력이 없으면 blocked
      let blockedBy: string | undefined;
      for (const dep of rawDepSources(n, byIdAll)) {
        const leaves = expandDepLeafs(dep, byIdAll);
        if (leaves.length === 0) {
          blockedBy = dep;
          break;
        }
        const bad = leaves.find((d) => {
          if (!targets.has(d)) return false; // 범위 밖은 golden 선주입됨
          const dr = resultOf.get(d);
          if (!dr) return true;
          return (
            dr.status === "fail" || dr.status === "blocked" || !outputs.has(d)
          );
        });
        if (bad) {
          blockedBy = bad;
          break;
        }
      }
      if (blockedBy) {
        const r: NodeResult = {
          nodeId: n.id,
          status: "blocked",
          failedConstraints: [],
          detail: `blocked by ${blockedBy}`,
          durationMs: Date.now() - start,
        };
        results.push(r);
        resultOf.set(n.id, r);
        continue;
      }
      try {
        const r = await execNode(
          opts,
          session.params,
          outputs,
          pool,
          fsDir,
          n,
          mode,
          new Map(all.map((x) => [x.id, x])),
          runId,
        );
        results.push(r);
        resultOf.set(n.id, r);
        if (r.status === "suspended") {
          // M5: 첫 suspend에서 중단. 나머지는 대기 표시.
          const seen = new Set(results.map((x) => x.nodeId));
          for (const m of ordered) {
            if (seen.has(m.id)) continue;
            const s: NodeResult = doneSet.has(m.id)
              ? {
                  nodeId: m.id,
                  status: "skipped",
                  failedConstraints: [],
                  detail: "already done (run state)",
                  durationMs: 0,
                }
              : {
                  nodeId: m.id,
                  status: "skipped",
                  failedConstraints: [],
                  detail: `suspended: ${r.detail ?? ""}`,
                  durationMs: 0,
                };
            results.push(s);
            resultOf.set(m.id, s);
          }
          break;
        }
      } catch (e) {
        // M13-1: 취소 reject는 실패가 아니라 중단으로 기록한다.
        const cancelled = isCancelReject(e);
        const r: NodeResult = {
          nodeId: n.id,
          status: cancelled ? "cancelled" : "fail",
          failedConstraints: [],
          detail: e instanceof Error ? e.message : String(e),
          durationMs: Date.now() - start,
        };
        results.push(r);
        resultOf.set(n.id, r);
      }
    }

    // M16-1: execNode를 타지 않은 결과(skipped·blocked·needs_reverify·suspended 후속)도 start/end 짝을 남긴다.
    {
      const seen = new Set(readNodeEvents(opts.procforgeDir, runId).map((x) => x.event.nodeId));
      for (const r of results) {
        if (seen.has(r.nodeId)) continue;
        const at = new Date().toISOString();
        appendNodeLog(opts.procforgeDir, runId, { kind: "node_start", nodeId: r.nodeId, at });
        appendNodeLog(opts.procforgeDir, runId, {
          kind: "node_end",
          nodeId: r.nodeId,
          status: r.status,
          at,
          durationMs: r.durationMs ?? 0,
        });
      }
    }

    // M7-close-i: 전체 절차 노드가 pass일 때만 누적 상태를 확정한다.
    // 부분 실행(--node/--changed)·fail·suspended·unverified는 상태를 건드리지 않는다.
    const passedIds = new Set([
      ...doneSet,
      ...results.filter((r) => r.status === "pass").map((r) => r.nodeId),
    ]);
    // split 노드는 실행 결과가 skipped라 "pass"가 아니다. 실행 가능한 leaf(tool 보유)만
    // 전체 pass 판정 대상으로 삼는다.
    const allProcedureIds = [...store.getNodes(opts.sessionId).values()]
      .filter((n) => n.tool)
      .map((n) => n.id);
    const allPassed =
      !opts.nodeId &&
      !opts.changed &&
      allProcedureIds.length > 0 &&
      allProcedureIds.every((id) => passedIds.has(id));
    if (
      accState &&
      accStateDir &&
      accumulate &&
      !accState.applied &&
      allPassed
    ) {
      try {
        writeBackAccumulate({
          state: accState,
          stateDir: accStateDir,
          fsDir,
        });
        markAccumulateApplied(opts.procforgeDir, runId, accState);
        logger.info("accumulate write-back", {
          runId,
          files: accumulate.map((s) => s.path),
        });
      } catch (e) {
        const err = e as {
          code?: string;
          path?: string;
          node?: string;
          message?: string;
        };
        const nodeId = err.node ?? accumulate[0].node;
        const detail = `accumulate ${err.code ?? "error"}: ${err.path ?? ""} ${err.message ?? String(e)}`.trim();
        const idx = results.findIndex((r) => r.nodeId === nodeId);
        if (idx >= 0) {
          results[idx] = {
            ...results[idx],
            status: "fail",
            failedConstraints: [
              ...new Set([...results[idx].failedConstraints, "accumulate"]),
            ],
            detail,
          };
        } else {
          results.push({
            nodeId,
            status: "fail",
            failedConstraints: ["accumulate"],
            detail,
            durationMs: 0,
          });
        }
        logger.warn("accumulate write-back failed", {
          runId,
          nodeId,
          path: err.path,
          code: err.code,
          err: err.message ?? String(e),
        });
      }
    }

    const summary = {
      pass: results.filter((r) => r.status === "pass").length,
      fail: results.filter((r) => r.status === "fail").length,
      unverified: results.filter((r) => r.status === "unverified").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      blocked: results.filter((r) => r.status === "blocked").length,
      suspended: results.filter((r) => r.status === "suspended").length,
      needsReverify: results.filter((r) => r.status === "needs_reverify").length,
    };
    const report: RunReport = {
      runId,
      sessionId: opts.sessionId,
      mode,
      at: new Date().toISOString(),
      results,
      summary,
      nodeHashes: Object.fromEntries(
        [...store.getNodes(opts.sessionId).values()].map((n) => [n.id, n.hash]),
      ),
    };
    mkdirSync(runDir, { recursive: true });
    writeAtomicFile(
      join(runDir, "report.json"),
      JSON.stringify(report, null, 2),
    );
    // M9-3-1: 사실 기록 run 종료 1줄 (best-effort — 실패해도 실행 결과 불변).
    // replay도 이 지점을 지나므로 mode를 함께 적고 집계는 live만 대상으로 한다.
    if (opts.procedure) {
      appendEvent(opts.procforgeDir, opts.procedure, {
        kind: "run_end",
        runId,
        status: finalRunStatus(runDir, summary),
        mode,
        nodes: results.map((r) => ({ nodeId: r.nodeId, status: r.status, durationMs: r.durationMs })),
      });
    }
    // M9-2-2: 노드 산출 CSV 행 수 기록 (실패해도 run에 영향 없음).
    const metricsNodes = [...store.getNodes(opts.sessionId).values()].map((n) => ({
      id: n.id,
      constraints: n.constraints as unknown[] | undefined,
    }));
    writeRunMetrics({
      procforgeDir: opts.procforgeDir,
      runId,
      procedure: opts.procedure ?? "",
      fsDir,
      params: session.params as Record<string, string>,
      nodes: metricsNodes,
      ...(accumulate ? { accumulate } : {}),
    });
    // M5: suspend 시 run state 저장 (재개용)
    const suspended = results.find((r) => r.status === "suspended");
    if (suspended) {
      const doneIds = [
        ...doneSet,
        ...results.filter((r) => r.status === "pass").map((r) => r.nodeId),
      ];
      const pending = ordered
        .map((n) => n.id)
        .filter((id) => !doneIds.includes(id));
      const m = /^need_generated:(.*)$/.exec(suspended.detail ?? "");
      writeRunState(opts.procforgeDir, {
        version: 1,
        runId,
        sessionId: opts.sessionId,
        procedure: opts.procedure ?? "",
        ...(opts.stateRoot ? { stateRoot: opts.stateRoot } : {}),
        params: session.params,
        pending,
        done: doneIds,
        supplied: opts.supplied ?? {},
        approved: opts.approvedNodeIds ?? [],
        suspended: {
          nodeId: suspended.nodeId,
          kind: m ? "need_generated" : "need_approval",
          ...(m
            ? { missing: m[1].split(",").filter((s) => s.length > 0) }
            : {}),
        },
        status: "suspended",
        updatedAt: new Date().toISOString(),
      });
    }
    // lastPassHash 병합 저장 (M3.3-5): pass만 갱신, 미실행 유지, fail/blocked 삭제
    const prevPass = readLastPass(opts.procforgeDir, opts.sessionId).hashes;
    const merged: Record<string, string> = { ...prevPass };
    const hashOf = new Map(
      [...store.getNodes(opts.sessionId).values()].map((n) => [n.id, n.hash]),
    );
    for (const r of results) {
      if (r.status === "pass") merged[r.nodeId] = hashOf.get(r.nodeId) ?? "";
      else if (
        r.status === "fail" ||
        r.status === "blocked" ||
        // M13-1: 취소는 유효한 pass가 아니다 — 다음 --changed 실행에서
        // 다시 대상이 되도록 마지막 pass hash를 지운다.
        r.status === "cancelled" ||
        // M8-1-0 보정: 재검증 대기는 유효한 pass가 아니다 — 다음 --changed 실행에서
        // 다시 대상이 되도록 마지막 pass hash를 지운다.
        r.status === "needs_reverify"
      )
        delete merged[r.nodeId];
    }
    const latestPath = latestReportPath(opts.procforgeDir, opts.sessionId);
    writeAtomicFile(
      latestPath,
      JSON.stringify({
        runId,
        at: report.at,
        nodeHashes: report.nodeHashes,
        lastPassHash: merged,
      }),
    );
    // M9-2-3: 절차서별 latest 인덱스. 종료 상태일 때만 갱신.
    // 취소는 cancel.json 존재로 판정 (runState cancelled은 App층이 굳힌다).
    // suspended/needs_reverify만으로는 끝이 아니라서 건너뛴다.
    const latestStatus = finalRunStatus(runDir, summary);
    const endStatus = latestStatus === "suspended" ? undefined : latestStatus;
    if (endStatus && opts.procedure) {
      writeProcedureLatest({
        procforgeDir: opts.procforgeDir,
        procedure: opts.procedure,
        runId,
        status: endStatus,
      });
    }
    // M5.5-3: 성공 종료 시에만 state 저장 (원자). 실패·중단은 불변.
    // M5.7-2: 무인 실행 기본 on — unverified>0이면 저장 안 함 (M5.7.1: --allow-unverified로 해제).
    const fou = opts.unattended === true && opts.allowUnverified !== true;
    if (
      procedureDir &&
      summary.fail === 0 &&
      summary.suspended === 0 &&
      // M8-1-0 보정: 재검증 대기 노드가 있으면 확정 전이므로 state를 저장하지 않는다.
      summary.needsReverify === 0 &&
      (summary.unverified === 0 || !fou)
    ) {
      const writers = [...store.getNodes(opts.sessionId).values()].filter(
        (x) =>
          Array.isArray((x as { stateWrites?: unknown }).stateWrites) &&
          ((x as { stateWrites?: unknown[] }).stateWrites as unknown[]).length >
            0,
      );
      if (writers.length > 0) {
        const outMap: Record<string, unknown> = {};
        for (const [k, v] of outputs) outMap[k] = v;
        const nextState: Record<string, unknown> = { ...(opts.state ?? {}) };
        for (const w of writers) {
          for (const e of (
            w as unknown as { stateWrites: { key: string; from: string }[] }
          ).stateWrites) {
            try {
              nextState[e.key] = resolveVar(
                e.from,
                session.params as Record<string, string>,
                outputs,
              );
            } catch (err) {
              logger.warn("stateWrite skip", {
                nodeId: w.id,
                key: e.key,
                reason: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        saveProcedureState(procedureStatePath(procedureDir), nextState);
      }
    }
    logger.info("run complete", {
      runId,
      ...summary,
      durationMs: Date.now() - t0,
    });
    return report;
  } finally {
    stopBeat();
    release();
    if (releaseProcLock) releaseProcLock();
    await pool.close();
  }
}

// M5.6-f: 일시 네트워크 오류 판별 (재시도 대상. 검증·입력 오류는 제외).
// M5.6.1-2: 숫자·코드는 \b 경계 (15020 오탐 방지). 10013은 기본 제외 (설정으로만).
const TRANSIENT_RES = [
  /timed? ?out/i,
  /\bECONNRESET\b|\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEPIPE\b|\bEHOSTUNREACH\b|\bENETUNREACH\b/i,
  /fetch failed/i,
  /connection (closed|reset|refused|aborted)/i,
  /\b429\b|\b502\b|\b503\b|\b504\b/,
  /\b10054\b|\b10060\b/,
  /temporar/i,
];

export function isTransientToolError(
  e: unknown,
  extraRes: RegExp[] = [],
): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  if (/bad_request|bad_args|not_found|validation|invalid arg/i.test(msg))
    return false;
  return (
    TRANSIENT_RES.some((re) => re.test(msg)) ||
    extraRes.some((re) => re.test(msg))
  );
}

// M5.7-3: 스크립트 타임아웃 판별 (runScript code "timeout").
export function isScriptTimeout(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === "timeout";
}

// M5.6.1-2: Retry-After(초) 파싱. 없으면 undefined.
export function parseRetryAfterMs(msg: string): number | undefined {
  const m = /retry-after:\s*(\d+)/i.exec(msg);
  if (!m) return undefined;
  return Number(m[1]) * 1000;
}

// M5.6.1-2: 대기 계산 (순수). 지수 백오프 + baseMs 비례 jitter, 1회 30s 상한.
// Retry-After가 있으면 그만큼은 보장 (상한 내).
export function retryDelayMs(
  baseMs: number,
  attempt: number,
  retryAfterMs?: number,
): number {
  const grown = baseMs * 2 ** attempt;
  const jitter = Math.floor(Math.random() * Math.max(0, baseMs));
  const want = Math.max(grown, retryAfterMs ?? 0) + jitter;
  return Math.min(30000, Math.max(0, want));
}

export type ToolCaller = {
  call(
    server: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<ToolResponse>;
};

// M5.6.1-1: ok:false 일시 상태 응답 (fetch형 {ok, status}). throw 경로와 동일 취급.
export function isTransientResult(resp: ToolResponse): boolean {
  const j = resp.resultJson;
  if (typeof j !== "object" || j === null || Array.isArray(j)) return false;
  const o = j as Record<string, unknown>;
  if (o.ok !== false) return false;
  const st = o.status;
  return (
    typeof st === "number" &&
    (st === 429 || st === 502 || st === 503 || st === 504)
  );
}

/**
 * M5.6-f: 도구 호출 (readOnly + sideEffect none만 재시도, 지수 백오프).
 * external·쓰기 노드는 재시도 금지 (중복 부작용 방지). 호출자가 retry 여부 결정.
 */
export async function callWithRetry(
  pool: ToolCaller,
  server: string,
  tool: string,
  args: Record<string, unknown>,
  opts: {
    retry: boolean;
    attempts?: number;
    baseMs?: number;
    extraTransient?: string[];
  },
): Promise<{ resp: ToolResponse; attempts: number }> {
  // M5.6.1-2: attempts 상한 10. extraTransient는 추가 정규식 (예: ["\\b10013\\b"]).
  const attempts = Math.min(10, Math.max(1, Math.floor(opts.attempts ?? 3)));
  const baseMs = Math.max(0, opts.baseMs ?? 500);
  const extraRes = (opts.extraTransient ?? []).map((s) => new RegExp(s, "i"));
  const transient = (e: unknown): boolean => isTransientToolError(e, extraRes);
  const sleepFor = (msg: string, i: number): Promise<void> =>
    new Promise((r) =>
      setTimeout(r, retryDelayMs(baseMs, i, parseRetryAfterMs(msg))),
    );
  let pendingError: unknown;
  let pendingResp: ToolResponse | undefined;
  for (let i = 0; i < attempts; i++) {
    let resp: ToolResponse;
    try {
      resp = await pool.call(server, tool, args);
    } catch (e) {
      if (!opts.retry || i + 1 >= attempts || !transient(e)) throw e;
      pendingError = e;
      await sleepFor(e instanceof Error ? e.message : String(e), i);
      continue;
    }
    // M5.6.1-1: ok:false 일시 상태 응답도 재시도 (isError 텍스트와 동일 판별).
    if (opts.retry && isTransientResult(resp)) {
      pendingResp = resp;
      if (i + 1 >= attempts) break;
      await sleepFor(resp.resultText, i);
      continue;
    }
    return { resp, attempts: i + 1 };
  }
  if (pendingError !== undefined) throw pendingError;
  throw new Error(
    `일시 오류 응답 지속(${attempts}회): ${(pendingResp?.resultText ?? "").slice(0, 200)}`,
  );
}

/**
 * M5.8.2-3: 무인 live 승인 게이트 (external + script 공용).
 * approvals.json 일치 시 null (진행), 불일치 시 fail ["approval"] 결과.
 * script 포함 결정: 스크립트는 임의 코드 실행이라 기본 요구, opt-out 없음.
 */
function requireUnattendedApproval(
  opts: RunOptions,
  byId: Map<string, Node>,
  n: Node,
  server: string,
  tool: string,
  args: Record<string, unknown>,
  start: number,
  kind: "external" | "script" | "agent",
): NodeResult | null {
  // M5: live에서도 사람 승인 없이는 실행 금지. M5.5-4: 무인 실행은
  // approvals.json 일치 시 실행, 불일치 시 중단 대신 fail ["approval"].
  // M5.5-4.1-3: node pin(id+hash) 판정. 해시 불일치(stale)는 갱신 안내.
  const parent = n.parentId ? byId.get(n.parentId) : undefined;
  const readScript = (rel: string): string | undefined => {
    try {
      return readFileSync(
        join(opts.procforgeDir, "sessions", opts.sessionId, rel),
        "utf8",
      );
    } catch {
      return undefined;
    }
  };
  const verdict = checkApproval(
    opts.approvals ?? [],
    approvalPins(
      n,
      parent
        ? {
            id: parent.id,
            hash: parent.hash,
            kind: (parent as { kind?: string }).kind,
          }
        : undefined,
      toHashableMap(byId),
      readScript,
      opts.accumulate,
    ),
    server,
    tool,
    args,
  );
  if (verdict === "stale") {
    return {
      nodeId: n.id,
      status: "fail",
      failedConstraints: ["approval"],
      detail: `approval: 승인 갱신 필요 (노드 ${n.id} 해시 변경). procforge approve <procedure> --node ${n.id}로 갱신`,
      durationMs: Date.now() - start,
    };
  }
  if (verdict !== "ok") {
    return {
      nodeId: n.id,
      status: "fail",
      failedConstraints: ["approval"],
      detail: `approval: 무인 실행 미승인 ${kind} (${server}/${tool}). procedures/<name>/approvals.json에 tool·인자 등록 필요`,
      durationMs: Date.now() - start,
    };
  }
  return null;
}

/**
 * M14-3-fix: 강제 종료 판별 기록 + 자식 등록 해제.
 * 테스트에서 직접 호출할 수 있도록 분리했다 (run.ts의 onCancelForced 본체).
 * 강제 경로에서는 close가 오지 않아 unregister가 안 되므로 여기서 푼다.
 */
export function recordCancelForced(
  procforgeDir: string,
  runId: string,
  nodeId: string | undefined,
  childPid: number | undefined,
  onChildEnd: ((pid: number) => void) | undefined,
  reason: CancelForceReason,
): void {
  try {
    appendRunLog(procforgeDir, runId, {
      level: "info",
      ...(nodeId !== undefined ? { nodeId } : {}),
      message: `취소 강제 종료: ${reason} (phase:cancelled)`,
    });
  } catch {
    // 기록 실패 무시 (stderr 줄은 이미 남음)
  }
  if (childPid !== undefined) onChildEnd?.(childPid);
}

/** M16-1: 노드 시작·종료·대기를 log.ndjson에 남긴다. map/until 반복도 이 래퍼를 타므로 반복 id 단위로 기록된다. */
async function execNode(
  opts: RunOptions,
  params: Record<string, string>,
  outputs: Map<string, unknown>,
  pool: ConnectionPool,
  fsDir: string,
  n: Node,
  mode: RunMode,
  byId: Map<string, Node>,
  runId: string,
  selfCarry?: { present: boolean; value: unknown },
  iteration?: NodeIteration,
): Promise<NodeResult> {
  const started = Date.now();
  const at = new Date().toISOString();
  appendNodeLog(opts.procforgeDir, runId, {
    kind: "node_start",
    nodeId: n.id,
    at,
    ...(iteration !== undefined ? { iteration } : {}),
  });
  let r: NodeResult;
  try {
    r = await execNodeInner(opts, params, outputs, pool, fsDir, n, mode, byId, runId, selfCarry);
  } catch (e) {
    // 취소·타임아웃·grace 강제 종료 등 예외 종료도 짝을 닫는다.
    appendNodeLog(opts.procforgeDir, runId, {
      kind: "node_end",
      nodeId: n.id,
      status: isCancelReject(e) ? "cancelled" : "fail",
      at: new Date().toISOString(),
      durationMs: Date.now() - started,
      ...(iteration !== undefined ? { iteration } : {}),
    });
    throw e;
  }
  if (r.status === "suspended") {
    appendNodeLog(opts.procforgeDir, runId, {
      kind: "node_wait",
      nodeId: n.id,
      reason:
        r.detail === "need_human"
          ? "need_human"
          : (r.detail ?? "").startsWith("need_generated:")
            ? "need_generated"
            : "need_approval",
      at: new Date().toISOString(),
      ...(iteration !== undefined ? { iteration } : {}),
    });
  } else {
    const at = new Date().toISOString();
    appendNodeLog(opts.procforgeDir, runId, {
      kind: "node_end",
      nodeId: n.id,
      status: r.status,
      at,
      durationMs: nodeEndDurationMs(opts.procforgeDir, runId, n.id, at, started),
      ...(iteration !== undefined ? { iteration } : {}),
    });
  }
  return r;
}

async function execNodeInner(
  opts: RunOptions,
  params: Record<string, string>,
  outputs: Map<string, unknown>,
  pool: ConnectionPool,
  fsDir: string,
  n: Node,
  mode: RunMode,
  byId: Map<string, Node>,
  runId: string,
  /** M5.5-2 until 전달값 ($self 해결용) */
  selfCarry?: { present: boolean; value: unknown },
): Promise<NodeResult> {
  const start = Date.now();
  // M16-2: human 담당은 도구를 호출하지 않는다 (승인 게이트보다 앞).
  if (resolveAssignee(opts.procforgeDir, runId, opts.procedure, n.id).kind === "human") {
    const feedback = readHumanFeedback(opts.procforgeDir, runId, n.id);
    if (!feedback) {
      return {
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: "need_human",
        durationMs: 0,
      };
    }
    if (feedback.verdict === "reject") {
      return {
        nodeId: n.id,
        status: "fail",
        failedConstraints: [],
        detail: `사람 반려: ${feedback.text}`,
        durationMs: 0,
      };
    }
    outputs.set(n.id, { verdict: "pass", text: feedback.text });
    return {
      nodeId: n.id,
      status: "pass",
      failedConstraints: [],
      durationMs: Date.now() - start,
    };
  }
  const assignee = resolveAssignee(opts.procforgeDir, runId, opts.procedure, n.id);
  if (assignee.kind === "agent") {
    const name = assignee.name ?? "";
    // 승인: human과 달리 agent는 실제 작업을 하므로 approvalHash 게이트를 그대로 적용한다.
    if (mode === "live" && opts.unattended) {
      const gate = requireUnattendedApproval(
        opts,
        byId,
        n,
        "opencode",
        name,
        { prompt: n.goal },
        start,
        "agent",
      );
      if (gate) return gate;
    }
    if (mode === "live" && !opts.unattended && !(opts.approvedNodeIds ?? []).includes(n.id)) {
      return {
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: "need_approval",
        durationMs: Date.now() - start,
      };
    }
    const parents: string[] = [];
    let parent = n.parentId ? byId.get(n.parentId) : undefined;
    while (parent) {
      parents.unshift(`${parent.id}: ${parent.goal}`);
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    // M19-agents: 프로필 연결(assignee name → agents.json) + tier→모델 결정 + brief/report.
    const agentsCfg = loadAgents(opts.procforgeDir);
    const profile = findAgent(agentsCfg, name);
    const resolved = resolveAgentModel(agentsCfg, profile, opts.agentModel);
    const modelLabel = resolved.model
      ? `${resolved.model.providerID}/${resolved.model.modelID}`
      : "inherit";
    const runDirAbs = join(opts.procforgeDir, "runs", runId);
    const existing = readAgentReport(runDirAbs, n.id);
    if (existing) {
      // host 가 이미 report 를 썼다: 재실행 없이 그 결과를 쓴다 (source=reported).
      outputs.set(n.id, { verdict: "pass", text: existing.body });
      appendRunLog(opts.procforgeDir, runId, {
        level: "info",
        nodeId: n.id,
        message: `agent report 사용: executor=${existing.meta.executor ?? "?"} model=${existing.meta.model ?? "?"} source=reported`,
      });
      return {
        nodeId: n.id,
        status: "pass",
        failedConstraints: [],
        output: { text: existing.body, sessionId: existing.meta.session ?? "", source: "reported" },
        durationMs: Date.now() - start,
      };
    }
    const upstream: Record<string, unknown> = {};
    for (const dep of n.dependsOn ?? []) if (outputs.has(dep)) upstream[dep] = outputs.get(dep);
    const bp = writeBrief(runDirAbs, {
      procedure: opts.procedure ?? "(미지정)",
      runId,
      nodeId: n.id,
      goal: n.goal,
      role: profile?.role ?? "",
      systemPrompt: profile?.systemPrompt ?? "",
      tier: profile?.tier ?? "standard",
      ...(resolved.model ? { model: modelLabel } : {}),
      params,
      inputs: upstream,
      completion: ["결과 요약 1줄", "근거 또는 산출물 경로"],
      reportPath: reportPath(runDirAbs, n.id),
    });
    appendRunLog(opts.procforgeDir, runId, {
      level: "info",
      nodeId: n.id,
      message: `agent brief: ${bp}`,
    });
    const executor = opts.agentExecutor ?? "opencode-http";
    if (executor === "host") {
      // 호스트가 실행하고 report 를 쓴다. pf_run_supply 가 report 를 검사한다.
      return {
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: "need_agent",
        durationMs: Date.now() - start,
      };
    }
    if (executor === "none") {
      // AI 단계를 실행하지 않는다 (스크립트·사람 단계만).
      return {
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: "need_human",
        durationMs: Date.now() - start,
      };
    }
    const prompt = [
      `절차서: ${opts.procedure ?? "(미지정)"}`,
      `상위 목표: ${parents.length > 0 ? parents.join(" → ") : "(없음)"}`,
      `노드 ${n.id}: ${n.goal}`,
      ...(Object.keys(params).length > 0 ? [`입력: ${JSON.stringify(params)}`] : []),
      `지시서(brief)를 따른다: ${bp}`,
      "질문하지 말고 주어진 정보로 작업을 끝까지 수행하고, 결과를 마지막에 요약하라.",
    ].join("\n");
    try {
      const r = await runAgent({
        name: profile?.opencodeAgent ?? name,
        prompt,
        ...(resolved.model ? { model: resolved.model } : {}),
        ...(profile && profile.systemPrompt.length > 0 ? { system: profile.systemPrompt } : {}),
        ...(profile ? { permission: permissionRules(profile.permission) } : {}),
        ...(opts.agentBaseUrl ? { baseUrl: opts.agentBaseUrl } : {}),
        ...(opts.agentFetch ? { fetchImpl: opts.agentFetch } : {}),
        ...(opts.agentPollMs !== undefined ? { pollMs: opts.agentPollMs } : {}),
        timeoutMs:
          (n as { timeoutMs?: number }).timeoutMs ?? opts.agentTimeoutMs ?? AGENT_TIMEOUT_MS,
        isCancelled: opts.isRunCancelled,
        onSession: (sid) =>
          appendRunLog(opts.procforgeDir, runId, {
            level: "info",
            nodeId: n.id,
            message: `agent 세션: ${sid}`,
          }),
        onAbortFailure: (reason) =>
          appendRunLog(opts.procforgeDir, runId, {
            level: "error",
            nodeId: n.id,
            message: `agent abort 실패: ${reason}`,
          }),
      });
      writeAgentReport(runDirAbs, n.id, {
        executor: "opencode-http",
        model: modelLabel,
        source: "direct",
        text: r.text,
        sessionId: r.sessionId,
      });
      appendRunLog(opts.procforgeDir, runId, {
        level: "info",
        nodeId: n.id,
        message: `agent 실행: executor=opencode-http model=${modelLabel} source=direct`,
      });
      outputs.set(n.id, { verdict: "pass", text: r.text, sessionId: r.sessionId });
      return {
        nodeId: n.id,
        status: "pass",
        failedConstraints: [],
        output: { text: r.text, sessionId: r.sessionId, source: "direct" },
        durationMs: Date.now() - start,
      };
    } catch (e) {
      if (e instanceof AgentFailure && e.kind === "cancelled") throw e;
      const detail =
        e instanceof AgentFailure && e.kind === "timeout"
          ? "agent 타임아웃"
          : `agent 실패: ${e instanceof Error ? e.message.replace(/^agent 실패: /, "") : String(e)}`;
      return {
        nodeId: n.id,
        status: "fail",
        failedConstraints: [],
        detail,
        durationMs: Date.now() - start,
      };
    }
  }
  // M5.5-1: map 노드는 항목별 실행으로 분기
  if ((n as { kind?: string }).kind === "map") {
    return execMap(
      opts,
      params,
      outputs,
      pool,
      fsDir,
      n,
      mode,
      byId,
      runId,
      start,
    );
  }
  // M5.5-2: until 노드는 본문 반복으로 분기
  if ((n as { kind?: string }).kind === "until") {
    return execUntil(
      opts,
      params,
      outputs,
      pool,
      fsDir,
      n,
      mode,
      byId,
      runId,
      start,
    );
  }
  // M5.8.1-2: 도구 자체 실행 불가 vs 녹화본 없음 구분. 실제 호출이 일어나는
  // record/passthrough/live에서만 판정 (replay는 녹화 사용, 실행 없음).
  // fixture 게이트(rewritePaths)보다 먼저여서 "재녹화" 힌트에 가려지지 않는다.
  if (mode === "record" || mode === "passthrough" || mode === "live") {
    const srv = n.tool?.server;
    const nm = n.tool?.name;
    if (
      srv === "opencode" &&
      nm !== undefined &&
      !(RUNNER_BUILTINS as readonly string[]).includes(nm)
    ) {
      throw Object.assign(
        new Error(`runner 미지원 내장 도구: opencode/${nm}`),
        { code: "bad_request" },
      );
    }
    // M19-fix F2: 스크립트 인자가 있으면 도구 대신 스크립트가 실행된다 (아래 scriptEntry 경로).
    // 그때는 bash 가 실제로 호출되지 않으므로 allowBash 가드도 적용하지 않는다
    // (확정 시 allowBash 로 통과한 절차서가 실행에서 거부되던 불일치).
    const hasScriptArg = Object.values(n.args ?? {}).some(
      (s) => s !== null && typeof s === "object" && (s as { kind?: unknown }).kind === "script",
    );
    if (srv === "opencode" && nm === "bash" && opts.allowBash !== true && !hasScriptArg) {
      throw Object.assign(
        new Error(`runner에서 bash 실행 불가 (allowBash 필요)`),
        { code: "bad_request" },
      );
    }
  }
  // 구 세션 마이그레이션: 절대경로 fixed → 상대경로 (M3.2-2)
  const normSpecs = normalizeArgSpecs(n.args ?? {}, {
    sandboxDir: join(opts.procforgeDir, "sandbox", opts.sessionId),
    projectRoot: opts.projectRoot,
  });
  if (normSpecs.warnings.length > 0)
    logger.warn("absolute path kept", {
      nodeId: n.id,
      warnings: normSpecs.warnings,
    });
  const specs = normSpecs.specs;
  // M5: live에서 generated 미공급이면 suspended (runner가 만들지 않음)
  if (mode === "live") {
    const supplied = opts.supplied?.[n.id] ?? {};
    const missing = Object.entries(specs)
      .filter(
        ([k, s]) =>
          (s as { kind?: string }).kind === "generated" &&
          !Object.prototype.hasOwnProperty.call(supplied, k),
      )
      .map(([k]) => k);
    if (missing.length > 0) {
      return {
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: `need_generated:${missing.join(",")}`,
        durationMs: Date.now() - start,
      };
    }
  }
  const inputSchema = catalogInputSchema(opts, n);
  const readOnly = catalogReadOnly(opts, n);
  // M5.2-2: script-kind 항목은 도구 인자 파이프라인(resolve·rewrite·recordKey)에서
  // 제외. 파일 위치는 원본 spec에서 직접 읽는다.
  const scriptEntry = Object.entries(specs).find(
    ([, s]) => (s as { kind?: string }).kind === "script",
  );
  const toolSpecs: typeof specs = scriptEntry
    ? Object.fromEntries(
        Object.entries(specs).filter(([k]) => k !== scriptEntry[0]),
      )
    : specs;
  const roles: Record<string, PathRole | InferredRole | undefined> = {};
  for (const [k, spec] of Object.entries(toolSpecs)) {
    const explicit = (spec as { path?: PathRole }).path;
    if (explicit) {
      roles[k] = explicit;
      continue;
    }
    // 내장 고정 매핑 (M3.2-3): write.path=out, edit.path=inout
    if (
      n.tool?.server === "opencode" &&
      n.tool?.name === "write" &&
      k === "path"
    ) {
      roles[k] = "out";
      continue;
    }
    if (
      n.tool?.server === "opencode" &&
      n.tool?.name === "edit" &&
      k === "path"
    ) {
      roles[k] = "inout";
      continue;
    }
    // M3.4-1: readOnly는 확정 아님. infer 결과 그대로 (weakIn 포함).
    roles[k] = inferPathRole(k, inputSchema);
  }
  // M5.5-4.2-1: 승인 매칭은 논리 경로 기준 (rewritePaths 전).
  const logicalArgs = resolveArgs({
    specs: toolSpecs,
    params,
    outputs,
    attempts: n.attempts,
    goldenAttemptId: n.golden?.attemptId,
    live: mode === "live",
    supplied: opts.supplied?.[n.id],
    selfCarry,
    state: opts.state,
    topo: {
      isSplit: (id) => byId.get(id)?.status === "split",
      childrenOf: (id) => byId.get(id)?.children ?? [],
    },
  });
  const args = rewritePaths(logicalArgs, roles, {
    fsDir,
    projectRoot: opts.projectRoot,
    allowProjectRead: opts.allowProjectRead ?? false,
    toolReadOnly: readOnly,
    recordHint: mode !== "record" && mode !== "live",
  });
  const server = n.tool!.server;
  const tool = n.tool!.name;
  const key = recordKey(fsDir, opts.projectRoot, server, tool, args);
  let resp: ToolResponse;
  let mocked = false;

  // M5.2-2: 스크립트 leaf는 MCP 대신 호스트 스크립트 실행 (전 모드).
  if (scriptEntry) {
    const spec = scriptEntry[1] as unknown as {
      file: string;
      runtime?: string;
      timeoutMs?: number;
    };
    const rel = String(spec.file ?? "")
      .split("\\")
      .join("/");
    if (!rel.startsWith("scripts/") || rel.includes("..")) {
      throw Object.assign(
        new Error(
          `스크립트 경로 볼 수 없음: ${n.id}.${scriptEntry[0]}=${spec.file}`,
        ),
        {
          code: "bad_request",
        },
      );
    }
    // M5.8.2-3: 무인 live에서 script 노드도 승인 필요 (기본 요구).
    // M10-gate-unify: 비교 인자는 gateArgsFor 하나로 (가이드 게이트와 동일).
    if (mode === "live" && opts.unattended) {
      const gate = requireUnattendedApproval(
        opts,
        byId,
        n,
        server,
        tool,
        gateArgsFor(n, logicalArgs) as Record<string, unknown>,
        start,
        "script",
      );
      if (gate) return gate;
    }
    const scriptAbs = join(opts.procforgeDir, "runs", runId, rel);
    // M5.7-3: script 재시도는 노드 retry:{attempts} 명시(멱등 opt-in)시에만.
    // 기본 미재시도. M5.6-f 판별·상한 재사용 (fs 밖 변경 등 확정 실패는 제외).
    const scriptAttempts = (() => {
      const a = (n as { retry?: { attempts?: unknown } }).retry?.attempts;
      if (!Number.isInteger(a)) return 1;
      return Math.min(10, Math.max(1, a as number));
    })();
    let scriptTries = 0;
    // M14-3-fix: 강제 종료 시 unregister할 pid (close 미도래면 children.json에 남는다).
    let childPid: number | undefined;
    for (;;) {
      scriptTries += 1;
      try {
        const o = await runScript({
          runtime: spec.runtime ?? "python",
          scriptAbs,
          args,
            cwd: fsDir,
            timeoutMs: spec.timeoutMs,
            projectRoot: opts.projectRoot,
            // M19: 저장소 폴더(proof 등)는 스냅샷 비교에서 제외한다 - runner 자신의 쓰기를
            // "바깥 변경"으로 오탐하지 않게 (.procforge 하드코딩 대체).
            ignoreDirs: [opts.procforgeDir],
          // M7-5-a: 실행 중 자식 pid 를 run 기록에 남긴다. 취소는 이 목록의
          // 트리를 죽인다 (없으면 취소해도 프로세스가 산다).
          ...(opts.onScriptChild
            ? {
                onChild: (pid: number, proc: { on: (e: string, f: () => void) => void }) => {
                  childPid = pid;
                  opts.onScriptChild?.(pid);
                  proc.on("close", () => opts.onScriptChildEnd?.(pid));
                },
              }
            : {}),
          ...(opts.isRunCancelled ? { isCancelled: opts.isRunCancelled } : {}),
          // M14-3-fix: 강제 종료 판별을 run 로그에 남긴다 (stderr 1줄은 유지).
          onCancelForced: (reason: CancelForceReason) =>
            recordCancelForced(opts.procforgeDir, runId, n.id, childPid, opts.onScriptChildEnd, reason),
        });
        resp = { resultText: o.summary, resultJson: o.json };
        break;
      } catch (e) {
        const transient = isTransientToolError(e) || isScriptTimeout(e);
        if (scriptTries >= scriptAttempts || !transient) {
          // M5-5-a: 바깥 변경 사실이 있으면 **원래 오류와 같이** 보고한다
          throw Object.assign(e as Error, {
            message: describeRunError(e),
          });
        }
        await new Promise((r) =>
          setTimeout(r, retryDelayMs(500, scriptTries - 1)),
        );
      }
    }
  } else if (n.sideEffect === "external" && mode !== "live") {
    // record/replay/passthrough에서 실제 호출 금지 (M3)
    const rec = findRecording(
      loadCassette(opts.procforgeDir, opts.sessionId, n.id),
      key,
    );
    if (rec) {
      resp = toToolResponse(rec, fsDir);
    } else {
      mocked = true;
      resp = { resultText: "[mock external]", resultJson: { mock: true } };
    }
  } else if (
    mode === "live" &&
    n.sideEffect === "external" &&
    !(opts.approvedNodeIds ?? []).includes(n.id)
  ) {
    // M5: live에서도 사람 승인 없이는 실행 금지. M5.5-4: 무인 실행은
    // approvals.json 일치 시 실행, 불일치 시 중단 대신 fail ["approval"].
    if (opts.unattended) {
      const gate = requireUnattendedApproval(
        opts,
        byId,
        n,
        server,
        tool,
        logicalArgs as Record<string, unknown>,
        start,
        "external",
      );
      if (gate) return gate;
      // 승인 일치 → 아래 실제 호출로 진행하지 않고 여기서 직접 호출 (live는 녹화 없음).
      resp = await pool.call(server, tool, args);
    } else {
      return {
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: "need_approval",
        durationMs: Date.now() - start,
      };
    }
  } else if (mode === "replay") {
    // M3.1-1: replay는 녹화 적중 + constraints만. golden 비교 없음.
    const rec = findRecording(
      loadCassette(opts.procforgeDir, opts.sessionId, n.id),
      key,
    );
    if (!rec)
      throw new Error(
        `녹화 없음: ${server}/${tool} (키 ${key}). record 모드로 먼저 녹화하라.`,
      );
    resp = toToolResponse(rec, fsDir);
  } else {
    // record / passthrough: 실제 호출.
    // M5.6-f: readOnly + sideEffect none만 재시도 (external·쓰기는 중복 부작용 방지).
    const retried = await callWithRetry(pool, server, tool, args, {
      retry: readOnly && n.sideEffect === "none",
      attempts: opts.toolRetry?.attempts,
      baseMs: opts.toolRetry?.baseMs,
    });
    resp = retried.resp;
    if (retried.attempts > 1) {
      logger.info("tool retry success", {
        nodeId: n.id,
        server,
        tool,
        attempts: retried.attempts,
      });
    }
    if (mode === "record") {
      saveRecording(
        opts.procforgeDir,
        opts.sessionId,
        n.id,
        {
          key,
          server,
          tool,
          args,
          response: { summary: resp.resultText, json: resp.resultJson },
          at: new Date().toISOString(),
          params,
        },
        fsDir,
        runId,
      );
    }
  }

  outputs.set(n.id, resp.resultJson ?? resp.resultText);

  // drift 검출 (M3.5.1-2): passthrough에서 녹화 응답과 정규화 비교.
  // 호스트 resultSummary(golden)는 비교하지 않는다. 녹화 없으면 기준 없음 → 통과.
  if (mode === "passthrough") {
    const rec = findRecording(
      loadCassette(opts.procforgeDir, opts.sessionId, n.id),
      key,
    );
    if (rec) {
      const base = toToolResponse(rec, fsDir);
      const d = compareToolResponses(
        { summary: base.resultText, json: base.resultJson },
        { summary: resp.resultText, json: resp.resultJson },
        {
          ignore: n.golden?.ignore ?? [],
          fsDir,
          params,
          expectedParams: rec.params,
        },
      );
      if (!d.equal) {
        if (opts.updateGolden) {
          await updateNodeGolden(opts, n, resp);
          saveRecording(
            opts.procforgeDir,
            opts.sessionId,
            n.id,
            {
              key,
              server,
              tool,
              args,
              response: { summary: resp.resultText, json: resp.resultJson },
              at: new Date().toISOString(),
              params,
            },
            fsDir,
            opts.runId,
          );
        } else {
          return {
            nodeId: n.id,
            status: "fail",
            failedConstraints: [],
            detail: `response drift @${d.path}. expected=${d.expectedExcerpt} actual=${d.actualExcerpt}`,
            durationMs: Date.now() - start,
          };
        }
      }
    }
  }
  if (opts.updateGolden && mode === "record") {
    await updateNodeGolden(opts, n, resp);
  }

  // 판정 (checker 재사용, llm_rubric·deferred는 별도 집계)
  // M3.6-3: fixture 존재 검사는 바이너리 존재+크기>0 (sha256 비교 금지)
  // M3.5.1-1: 논리 경로(source rel)는 manifest 역조회로 판정 (구 fixture 키도 허용)
  // M5.3.1-1: 논리 경로는 run fs를 먼저 본다 (실행 입력·산출 검사)
  const fileExists = makeFileExists(
    opts.procforgeDir,
    opts.sessionId,
    fsDir,
    params,
  );
  const nodeOutputs: Record<string, unknown> = {};
  for (const [k, v] of outputs) nodeOutputs[k] = v;
  const r = evaluateAll(n.constraints, {
    resultSummary: resp.resultText,
    resultJson: resp.resultJson,
    artifacts: {},
    fileExists,
    nodeOutputs,
    params,
    fsDir,
  });
  const durationMs = Date.now() - start;
  if (r.failedConstraints.length > 0) {
    return {
      nodeId: n.id,
      status: "fail",
      failedConstraints: r.failedConstraints,
      unverified: r.unverified,
      durationMs,
    };
  }
  if (mocked || r.unverified.length > 0) {
    return {
      nodeId: n.id,
      status: "unverified",
      failedConstraints: [],
      unverified: r.unverified,
      detail: mocked ? "mock external" : undefined,
      durationMs,
    };
  }
  return { nodeId: n.id, status: "pass", failedConstraints: [], durationMs };
}

function catalogInputSchema(
  _opts: RunOptions,
  _n: Node,
): Record<string, unknown> | undefined {
  return catalogEntry(_opts, _n)?.inputSchema as
    Record<string, unknown> | undefined;
}

function catalogReadOnly(_opts: RunOptions, _n: Node): boolean {
  return catalogEntry(_opts, _n)?.annotations?.readOnlyHint === true;
}

function catalogEntry(_opts: RunOptions, _n: Node) {
  // 세션 카탈로그에서 해당 tool 항목 조회 (추론 보조)
  try {
    const store = new FileStore(_opts.procforgeDir);
    const s = store.getSession(_opts.sessionId);
    return s?.toolCatalog.find(
      (t) => t.server === _n.tool?.server && t.name === _n.tool?.name,
    );
  } catch {
    return undefined;
  }
}

/**
 * file_exists 판정 함수 (M5.3.1-1 + M5.5-1 execNode/execMap 공용).
 * 논리 경로는 run fs를 먼저 보고, 세션 저장소로 폴백한다.
 */
export function makeFileExists(
  procforgeDir: string,
  sessionId: string,
  fsDir: string,
  params: Record<string, string>,
): (p: string) => boolean {
  const manifest = readManifest(procforgeDir, sessionId);
  const sessDir = join(procforgeDir, "sessions", sessionId);
  return (p: string) => {
    const rel = substituteParams(p, params).split("\\").join("/");
    if (
      !isEscapeRel(rel, "/") &&
      !rel.startsWith("/") &&
      !/^[a-zA-Z]:/.test(rel)
    ) {
      try {
        if (existsSync(join(fsDir, rel))) return true;
      } catch {
        // 무시하고 세션 저장소로 폴백
      }
    }
    if (fixtureFileExists(join(sessDir, p))) return true;
    for (const [fx, src] of Object.entries(manifest)) {
      if (src === p && fixtureFileExists(join(sessDir, fx))) return true;
    }
    return false;
  };
}

/**
 * M5.5-1: map 노드 실행. over를 항목 배열로 해석해 템플릿 자식(children[0])을
 * 항목별로 실행한다. 각 인스턴스는 ephemeral 노드(`${mapId}.${i+1}`)로 기존
 * execNode를 재사용하므로 record/replay/script/external 처리가 그대로 적용된다.
 * 인스턴스 출력은 실행 후 outputs에서 회수하고, map 출력 배열만 남긴다.
 * 정책: all(기본, 전체 통과) | any(1개 이상) | threshold(통과율 ≥ ratio).
 * 항목 0개면 빈 배열로 pass (비어 있음 검사는 count 제약이 담당).
 */
async function execMap(
  opts: RunOptions,
  params: Record<string, string>,
  outputs: Map<string, unknown>,
  pool: ConnectionPool,
  fsDir: string,
  n: Node,
  mode: RunMode,
  byId: Map<string, Node>,
  runId: string,
  start: number,
): Promise<NodeResult> {
  const done = (r: Omit<NodeResult, "durationMs">): NodeResult => ({
    ...r,
    durationMs: Date.now() - start,
  });
  const spec = (
    n as unknown as {
      map?: {
        over?: unknown;
        as?: unknown;
        maxItems?: unknown;
        policy?: unknown;
      };
    }
  ).map;
  if (!spec || typeof spec.over !== "string" || spec.over.length === 0) {
    throw Object.assign(new Error(`map spec 없음: ${n.id}`), {
      code: "bad_request",
    });
  }
  const as =
    typeof spec.as === "string" && spec.as.length > 0 ? spec.as : "item";
  const topo = {
    isSplit: (id: string) => byId.get(id)?.status === "split",
    childrenOf: (id: string) => byId.get(id)?.children ?? [],
  };
  let rawItems: unknown;
  try {
    rawItems = resolveVar(spec.over, params, outputs, topo);
  } catch (e) {
    throw Object.assign(
      new Error(
        `map over 해석 실패: ${n.id} (${e instanceof Error ? e.message : String(e)})`,
      ),
      {
        code: "bad_request",
      },
    );
  }
  if (!Array.isArray(rawItems)) {
    throw Object.assign(new Error(`map over가 배열 아님: ${n.id}`), {
      code: "bad_request",
    });
  }
  const maxItems =
    typeof spec.maxItems === "number" && spec.maxItems > 0
      ? Math.floor(spec.maxItems)
      : 100;
  const items = (rawItems as unknown[]).slice(0, maxItems);
  const template = (
    spec as {
      template?: {
        tool?: { server?: unknown; name?: unknown };
        args?: unknown;
        constraints?: unknown;
      };
    }
  ).template;
  if (
    !template ||
    typeof template.tool?.server !== "string" ||
    typeof template.tool?.name !== "string"
  ) {
    throw Object.assign(new Error(`map 템플릿 도구 없음: ${n.id}`), {
      code: "bad_request",
    });
  }
  const templateArgs = (template.args ?? {}) as Record<
    string,
    import("@proof/shared/schema.js").ArgSpec
  >;
  const templateConstraints = (
    Array.isArray(template.constraints) ? template.constraints : []
  ) as import("@proof/shared/schema.js").Constraint[];
  // live generated 게이트: 템플릿 generated는 map 단위 supplied로 해결 (항목별 공급 미지원)
  if (mode === "live") {
    const supplied = opts.supplied?.[n.id] ?? {};
    const missing = Object.entries(templateArgs)
      .filter(
        ([k, s]) =>
          (s as { kind?: string }).kind === "generated" &&
          !Object.prototype.hasOwnProperty.call(supplied, k),
      )
      .map(([k]) => k);
    if (missing.length > 0) {
      return done({
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: `need_generated:${missing.join(",")}`,
      });
    }
  }
  const itemOutputs: unknown[] = [];
  const failedItems: number[] = [];
  const failedDetails: string[] = [];
  // M5.5-4: 무인 실행 승인 거부 항목 추적 (map 실패 시 ["approval"] 전파·exit 3).
  let approvalDenied = false;
  // live external 게이트: map 단위 중단 (인스턴스는 map sideEffect 상속).
  // M5.5-4: 무인 실행은 중단하지 않고 항목별로 execNode 승인 검사에 맡긴다.
  if (
    mode === "live" &&
    n.sideEffect === "external" &&
    !(opts.approvedNodeIds ?? []).includes(n.id) &&
    !opts.unattended
  ) {
    return done({
      nodeId: n.id,
      status: "suspended",
      failedConstraints: [],
      detail: "need_approval",
    });
  }
  const supplied: Record<string, unknown> = (opts.supplied?.[n.id] ??
    {}) as Record<string, unknown>;
  for (let i = 0; i < items.length; i++) {
    const instanceId = `${n.id}.${i + 1}`;
    let inst: Node;
    try {
      const normed = normalizeArgSpecs(templateArgs, {
        sandboxDir: join(opts.procforgeDir, "sandbox", opts.sessionId),
        projectRoot: opts.projectRoot,
      }).specs;
      // generated는 map 단위 supplied로 고정 (항목별 공급 미지원)
      const fixedGen: Record<
        string,
        import("@proof/shared/schema.js").ArgSpec
      > = {};
      for (const [k, s] of Object.entries(normed)) {
        if ((s as { kind?: string }).kind === "generated") {
          if (!Object.prototype.hasOwnProperty.call(supplied, k)) {
            throw new Error(
              `generated 인자 미공급: ${k} (map ${n.id}에 supply)`,
            );
          }
          fixedGen[k] = { kind: "fixed", value: supplied[k] } as never;
        }
      }
      const base = { ...normed, ...fixedGen };
      const specs = substituteItemSpecs(base, as, items[i]);
      inst = {
        id: instanceId,
        parentId: n.id,
        goal: `${n.goal} [${i}]`,
        status: "leaf",
        depth: n.depth + 1,
        dependsOn: [],
        children: [],
        tool: {
          server: template.tool.server,
          name: template.tool.name,
          schemaHash: n.tool?.schemaHash ?? "map",
        },
        args: specs,
        sideEffect: n.sideEffect,
        constraints: templateConstraints,
        advice: [],
        attempts: [],
        retries: 0,
        hash: `${n.hash}#${i}`,
        locked: false,
      } as Node;
    } catch (e) {
      failedItems.push(i);
      failedDetails.push(`${i}:${e instanceof Error ? e.message : String(e)}`);
      itemOutputs.push({ error: e instanceof Error ? e.message : String(e) });
      continue;
    }
    let r: NodeResult;
    try {
      r = await execNode(
        opts,
        params,
        outputs,
        pool,
        fsDir,
        inst,
        mode,
        byId,
        runId,
        undefined,
        { parent: n.id, index: i + 1, total: items.length },
      );
    } catch (e) {
      // M13-1: 취소 reject는 실패가 아니라 중단으로 기록한다.
      r = {
        nodeId: instanceId,
        status: isCancelReject(e) ? "cancelled" : "fail",
        failedConstraints: [],
        detail: e instanceof Error ? e.message : String(e),
        durationMs: 0,
      };
    }
    // M13-1: 항목 취소는 map 전체를 중단으로 기록한다 (failedItems에 넣지 않는다).
    // suspended와 같이 항목 출력을 정리한다 — 취소된 항목 출력은 남기지 않는다.
    if (r.status === "cancelled") {
      for (let j = 0; j < items.length; j++) outputs.delete(`${n.id}.${j + 1}`);
      return done({
        nodeId: n.id,
        status: "cancelled",
        failedConstraints: [],
        detail: r.detail,
      });
    }
    if (r.status === "suspended") {
      for (let j = 0; j < items.length; j++) outputs.delete(`${n.id}.${j + 1}`);
      return done({
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: r.detail,
      });
    }
    if (r.status === "pass") {
      const v = outputs.get(instanceId);
      outputs.delete(instanceId);
      itemOutputs.push(v ?? null);
    } else {
      outputs.delete(instanceId);
      if (r.failedConstraints.includes("approval")) approvalDenied = true;
      failedItems.push(i);
      failedDetails.push(`${i}:${r.detail ?? r.failedConstraints.join(",")}`);
      itemOutputs.push({ error: r.detail ?? r.failedConstraints.join(",") });
    }
  }
  outputs.set(n.id, itemOutputs);
  const total = items.length;
  const passed = total - failedItems.length;
  const policy = (spec.policy ?? {}) as { kind?: string; ratio?: number };
  const kind = policy.kind ?? "all";
  let ok: boolean;
  if (total === 0) {
    ok = true;
  } else if (kind === "all") {
    ok = failedItems.length === 0;
  } else if (kind === "any") {
    ok = passed >= 1;
  } else {
    const ratio = typeof policy.ratio === "number" ? policy.ratio : 1;
    ok = passed / total >= ratio;
  }
  // map 자체 제약 (count 등 집계 검사)은 출력 배열에 대해 판정
  const summary = `map ${passed}/${total} (${kind})`;
  const cr = evaluateAll(n.constraints, {
    resultSummary: summary,
    resultJson: itemOutputs,
    artifacts: {},
    fileExists: makeFileExists(
      opts.procforgeDir,
      opts.sessionId,
      fsDir,
      params,
    ),
    nodeOutputs: Object.fromEntries(outputs),
    params,
    fsDir,
  });
  if (!ok) {
    return done({
      nodeId: n.id,
      status: "fail",
      failedConstraints: [
        ...(approvalDenied ? ["approval"] : []),
        "policy",
        ...cr.failedConstraints,
      ],
      failedItems,
      detail: `map policy ${kind} 실패: ${failedDetails.slice(0, 5).join("; ")}`,
    });
  }
  if (cr.failedConstraints.length > 0) {
    return done({
      nodeId: n.id,
      status: "fail",
      failedConstraints: cr.failedConstraints,
      failedItems,
      detail: `map 집계 제약 실패: ${cr.failedConstraints.join(",")}`,
    });
  }
  if (cr.unverified.length > 0) {
    return done({
      nodeId: n.id,
      status: "unverified",
      failedConstraints: [],
      failedItems,
      detail: summary,
    });
  }
  return done({
    nodeId: n.id,
    status: "pass",
    failedConstraints: [],
    failedItems,
    detail: summary,
  });
}

/**
 * M5.5-2: until 노드 실행. 본문 자식(1개)을 반복 실행한다.
 * - $self: 이전 반복의 본문 출력에서 carry 경로 값을 전달 (없으면 undefined=첫 페이지).
 * - until 제약이 결과에 맞으면 중단·성공, 아니면 carry 후 다음 반복.
 * - maxIterations 도달해도 끝나지 않으면 fail (조용한 절단 금지).
 * - 반복 출력은 배열로 모아 until 노드 출력으로 둔다. 본문 자식 출력(마지막)은 유지.
 */
async function execUntil(
  opts: RunOptions,
  params: Record<string, string>,
  outputs: Map<string, unknown>,
  pool: ConnectionPool,
  fsDir: string,
  n: Node,
  mode: RunMode,
  byId: Map<string, Node>,
  runId: string,
  start: number,
): Promise<NodeResult> {
  const done = (r: Omit<NodeResult, "durationMs">): NodeResult => ({
    ...r,
    durationMs: Date.now() - start,
  });
  const spec = (
    n as unknown as {
      until?: { until?: unknown; maxIterations?: unknown; carry?: unknown };
    }
  ).until;
  if (
    !spec ||
    typeof spec.maxIterations !== "number" ||
    spec.maxIterations <= 0
  ) {
    throw Object.assign(new Error(`until spec 없음: ${n.id}`), {
      code: "bad_request",
    });
  }
  const maxIterations = Math.floor(spec.maxIterations);
  const template = (
    spec as {
      template?: {
        tool?: { server?: unknown; name?: unknown };
        args?: unknown;
        constraints?: unknown;
      };
    }
  ).template;
  if (
    !template ||
    typeof template.tool?.server !== "string" ||
    typeof template.tool?.name !== "string"
  ) {
    throw Object.assign(new Error(`until 템플릿 도구 없음: ${n.id}`), {
      code: "bad_request",
    });
  }
  const templateArgs = (template.args ?? {}) as Record<
    string,
    import("@proof/shared/schema.js").ArgSpec
  >;
  const templateConstraints = (
    Array.isArray(template.constraints) ? template.constraints : []
  ) as import("@proof/shared/schema.js").Constraint[];
  const carryPath =
    typeof spec.carry === "string" && spec.carry.startsWith("$self.")
      ? spec.carry.slice("$self.".length)
      : null;
  const untilConstraint = spec.until as
    import("@proof/shared/schema.js").Constraint | undefined;
  const supplied: Record<string, unknown> = (opts.supplied?.[n.id] ??
    {}) as Record<string, unknown>;
  // live generated 게이트: 템플릿 generated는 until 단위 supplied로 해결
  if (mode === "live") {
    const missing = Object.entries(templateArgs)
      .filter(
        ([k, s]) =>
          (s as { kind?: string }).kind === "generated" &&
          !Object.prototype.hasOwnProperty.call(supplied, k),
      )
      .map(([k]) => k);
    if (missing.length > 0) {
      return done({
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: `need_generated:${missing.join(",")}`,
      });
    }
  }
  // live external 게이트: until 단위 중단 (인스턴스는 until sideEffect 상속).
  // M5.5-4: 무인 실행은 중단하지 않고 반복별로 execNode 승인 검사에 맡긴다
  // (거부는 execNode fail ["approval"] → 아래 r.failedConstraints 그대로 전파).
  if (
    mode === "live" &&
    n.sideEffect === "external" &&
    !(opts.approvedNodeIds ?? []).includes(n.id) &&
    !opts.unattended
  ) {
    return done({
      nodeId: n.id,
      status: "suspended",
      failedConstraints: [],
      detail: "need_approval",
    });
  }
  const pages: unknown[] = [];
  let carry: { present: boolean; value: unknown } | undefined;
  for (let i = 0; i < maxIterations; i++) {
    const instanceId = `${n.id}.${i + 1}`;
    let inst: Node;
    try {
      const normed = normalizeArgSpecs(templateArgs, {
        sandboxDir: join(opts.procforgeDir, "sandbox", opts.sessionId),
        projectRoot: opts.projectRoot,
      }).specs;
      const fixedGen: Record<
        string,
        import("@proof/shared/schema.js").ArgSpec
      > = {};
      for (const [k, s] of Object.entries(normed)) {
        if ((s as { kind?: string }).kind === "generated") {
          if (!Object.prototype.hasOwnProperty.call(supplied, k)) {
            throw new Error(
              `generated 인자 미공급: ${k} (until ${n.id}에 supply)`,
            );
          }
          fixedGen[k] = { kind: "fixed", value: supplied[k] } as never;
        }
      }
      inst = {
        id: instanceId,
        parentId: n.id,
        goal: `${n.goal} [${i}]`,
        status: "leaf",
        depth: n.depth + 1,
        dependsOn: [],
        children: [],
        tool: {
          server: template.tool.server,
          name: template.tool.name,
          schemaHash: n.tool?.schemaHash ?? "until",
        },
        args: { ...normed, ...fixedGen },
        sideEffect: n.sideEffect,
        constraints: templateConstraints,
        advice: [],
        attempts: [],
        retries: 0,
        hash: `${n.hash}#${i}`,
        locked: false,
      } as Node;
    } catch (e) {
      return done({
        nodeId: n.id,
        status: "fail",
        failedConstraints: [],
        failedItems: [i],
        detail: `until 반복 ${i} 준비 실패: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
    let r: NodeResult;
    try {
      r = await execNode(
        opts,
        params,
        outputs,
        pool,
        fsDir,
        inst,
        mode,
        byId,
        runId,
        carry,
        { parent: n.id, index: i + 1 },
      );
    } catch (e) {
      // M13-1: 취소 reject는 실패가 아니라 중단으로 기록한다.
      // map과 같이 failedItems에 넣지 않고 detail도 있는 그대로 둔다.
      if (isCancelReject(e)) {
        return done({
          nodeId: n.id,
          status: "cancelled",
          failedConstraints: [],
          detail: e instanceof Error ? e.message : String(e),
        });
      }
      return done({
        nodeId: n.id,
        status: "fail",
        failedConstraints: [],
        failedItems: [i],
        detail: `until 반복 ${i} 실패: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
    if (r.status === "suspended") {
      for (let j = 0; j <= i; j++) outputs.delete(`${n.id}.${j + 1}`);
      return done({
        nodeId: n.id,
        status: "suspended",
        failedConstraints: [],
        detail: r.detail,
      });
    }
    const out = outputs.get(instanceId);
    outputs.delete(instanceId);
    // M13-1: 하위 취소는 until 전체를 중단으로 기록한다 (실패가 아니다).
    // map과 같이 failedItems에 넣지 않는다.
    if (r.status === "cancelled") {
      return done({
        nodeId: n.id,
        status: "cancelled",
        failedConstraints: [],
        detail: r.detail,
      });
    }
    if (r.status !== "pass") {
      return done({
        nodeId: n.id,
        status: "fail",
        failedConstraints: r.failedConstraints,
        failedItems: [i],
        detail: `until 반복 ${i} 실패: ${r.detail ?? r.failedConstraints.join(",")}`,
      });
    }
    pages.push(out ?? null);
    // 종료 조건 판정 (제약 충족 = 중단·성공)
    if (untilConstraint) {
      const cr = evaluateAll([untilConstraint], {
        resultSummary: `until 반복 ${i}`,
        resultJson: out,
        artifacts: {},
        fileExists: makeFileExists(
          opts.procforgeDir,
          opts.sessionId,
          fsDir,
          params,
        ),
        nodeOutputs: Object.fromEntries(outputs),
        params,
        fsDir,
      });
      const failed = cr.failedConstraints.length > 0;
      const undecided = cr.unverified.length > 0;
      if (!failed && !undecided) break;
      if (undecided) {
        return done({
          nodeId: n.id,
          status: "fail",
          failedConstraints: [],
          failedItems: [i],
          detail: `until 판정 불가: ${cr.unverified.join(",")}`,
        });
      }
    }
    if (i + 1 >= maxIterations) {
      return done({
        nodeId: n.id,
        status: "fail",
        failedConstraints: ["maxIterations"],
        failedItems: [],
        detail: `until 미수렴: ${maxIterations}회 반복에도 종료 조건 불충족`,
      });
    }
    if (carryPath !== null) {
      try {
        const v = getByDot(out, carryPath);
        carry = { present: true, value: v };
      } catch {
        return done({
          nodeId: n.id,
          status: "fail",
          failedConstraints: [],
          failedItems: [i],
          detail: `until carry 없음: ${spec.carry}`,
        });
      }
    }
  }
  outputs.set(n.id, pages);
  const summary = `until ${pages.length}회`;
  const cr = evaluateAll(n.constraints, {
    resultSummary: summary,
    resultJson: pages,
    artifacts: {},
    fileExists: makeFileExists(
      opts.procforgeDir,
      opts.sessionId,
      fsDir,
      params,
    ),
    nodeOutputs: Object.fromEntries(outputs),
    params,
    fsDir,
  });
  if (cr.failedConstraints.length > 0) {
    return done({
      nodeId: n.id,
      status: "fail",
      failedConstraints: cr.failedConstraints,
      failedItems: [],
      detail: `until 집계 제약 실패: ${cr.failedConstraints.join(",")}`,
    });
  }
  if (cr.unverified.length > 0) {
    return done({
      nodeId: n.id,
      status: "unverified",
      failedConstraints: [],
      failedItems: [],
      detail: summary,
    });
  }
  return done({
    nodeId: n.id,
    status: "pass",
    failedConstraints: [],
    failedItems: [],
    detail: summary,
  });
}

async function updateNodeGolden(
  opts: RunOptions,
  n: Node,
  resp: ToolResponse,
): Promise<void> {
  const store = new FileStore(opts.procforgeDir);
  const cur = store.getNode(opts.sessionId, n.id);
  if (!cur) return;
  // updateGolden은 golden.output만 갱신 (fixtures는 pf_report 소유). (DECISIONS M3)
  // M5.3.1-4: 갱신 시에도 녹화 원문 그대로 (템플릿 치환 금지, replay 전용)
  const golden = {
    fixtures: [...(cur.golden?.fixtures ?? [])],
    output: resp.resultText,
    attemptId: cur.golden?.attemptId,
    ignore: cur.golden?.ignore ?? [],
  };
  const next: Node = { ...cur, golden };
  store.saveNode(opts.sessionId, next);
  // M6.1-2: 원격 core면 golden도 반영.
  if (opts.core) {
    await opts.core.pfWriteGolden({
      sessionId: opts.sessionId,
      nodeId: n.id,
      golden,
    });
  }
}
