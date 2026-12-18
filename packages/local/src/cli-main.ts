import { parseCliArgs, readLocalVersion, resolveDirs, normalizeCliPath } from "./app/cli-args.js";
import { ensureProofDir } from "./app/store-dir.js";
import type { CliValues } from "./app/cli-args.js";
import { createApp } from "./app/bootstrap.js";
import { createUiServer, isPortInUse, openUrl } from "./app/ui-server.js";
import { readEnvPair } from "@proof/shared/env-compat.js";
import { cliErrorExit, parseRetryOptions, resolveAllowUnverified, runErrorExit, runExitCode } from "./app/run-exit.js";

// CLI 어댑터 (M4.2-4-1). 파일·저장소 작업은 App 메서드로만 수행한다
// (check-deps: app/ 외 local 내부·node:fs import 금지).

// M9-1-2: 모르는 옵션은 스택 없이 한 줄 오류로 받는다 (main에서 stderr + exit 2).
// M9-gates: 인수 파싱은 main(argv) 안에서 한다. 모듈 import는 부수효과가 없고,
// main()은 같은 프로세스에서 다시 부를 수 있다 (호출마다 다시 파싱한다).
let values: CliValues;
let positionals: string[];
let parseError: string | undefined;

function parse(argv: string[]): void {
  try {
    ({ values, positionals } = parseCliArgs(argv));
    parseError = undefined;
  } catch (e) {
    parseError = e instanceof Error ? e.message : String(e);
    values = {} as CliValues;
    positionals = [];
  }
}

// M9-1-2: --help/--version. 화면 문구 변경은 M9-1-3에서 다룬다.
const HELP_TEXT = `usage: proof <test|trace|export|repair|run|approve|ui> [--help] [--version]
  test <procedure|session> [--mode record|replay|passthrough|live] [--param k=v ...]
  trace <sessionId>
  export <sessionId> [--out <file>] [--redact]
  repair <sessionId> --discard <rev>
  run <procedure> [--param k=v ...] [--out <dir>] [--unattended]
  approve <runId> <nodeId> | approve <procedure> --node <id>
  ui [--port <n>] [--dir <path>] [--open]`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function cmdTest(): Promise<number> {
  if (values.procedure && !values.session && !positionals[1]) {
    console.error("procedure 실행: proof test procedures/<name> [--param k=v]");
    return 2;
  }
  // positional이 UUID면 세션 id로 해석 (M3.5 지시 호환)
  const positional = positionals[1];
  if (!values.session && positional && UUID_RE.test(positional)) {
    values.session = positional;
  }
  const procRef = (!values.session ? positional : undefined) ?? values.procedure;
  const params: Record<string, string> = {};
  for (const p of values.param ?? []) {
    const i = p.indexOf("=");
    if (i === -1) {
      console.error(`bad --param (k=v 필요): ${p}`);
      return 2;
    }
    params[p.slice(0, i)] = p.slice(i + 1);
  }
  const mode = values.mode as string;
  if (!["record", "replay", "passthrough", "live"].includes(mode)) {
    console.error(`bad --mode: ${mode}`);
    return 2;
  }
  if (mode === "replay" && values["update-golden"]) {
    console.error("--update-golden은 record/passthrough에서만 허용 (replay 불가)");
    return 2;
  }
  const { projectRoot, procforgeDir } = resolveDirs(values, process.env);
  try {
    const { app } = createApp({ procforgeDir, projectRoot });
    if (procRef && !values.session) {
      // 절차서 실행 (M4)
      const out = await app.test({
        procedure: procRef,
        params,
        mode: mode as "record" | "replay" | "passthrough" | "live",
        updateGolden: values["update-golden"] ?? false,
        allowProjectRead: values["allow-project-read"] ?? false,
        junitPath: values.junit,
      });
      console.log(`procedure run ${out.runId} (session ${out.sessionId}): pass=${out.passed} fail=${out.failed} unverified=${out.unverified} skipped=${out.skipped} blocked=${out.blocked}`);
      return out.failed > 0 ? 1 : 0;
    }
    if (!values.session) {
      console.error("missing --session");
      return 2;
    }
    const out = await app.test({
      sessionId: values.session,
      nodeId: values.node,
      mode: mode as "record" | "replay" | "passthrough" | "live",
      updateGolden: values["update-golden"] ?? false,
      allowProjectRead: values["allow-project-read"] ?? false,
      changed: values.changed ?? false,
      junitPath: values.junit,
    });
    console.log(`run ${out.runId}: pass=${out.passed} fail=${out.failed} unverified=${out.unverified} skipped=${out.skipped} blocked=${out.blocked}`);
    console.log(`report: ${out.reportPath}`);
    return out.failed > 0 ? 1 : 0;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function cmdTrace(): Promise<number> {
  const [sid] = positionals.slice(1);
  if (!sid) {
    console.error("usage: proof trace <sessionId>");
    return 2;
  }
  const { projectRoot, procforgeDir } = resolveDirs(values, process.env);
  try {
    const { app } = createApp({ procforgeDir, projectRoot });
    console.log((await app.traceMarkdown({ sessionId: sid })).markdown);
    return 0;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function cmdExport(): Promise<number> {
  const [sid] = positionals.slice(1);
  if (!sid) {
    console.error("usage: proof export <sessionId> [--redact] [--include-originals] [--out path]");
    return 2;
  }
  const { projectRoot, procforgeDir } = resolveDirs(values, process.env);
  try {
    const { app } = createApp({ procforgeDir, projectRoot });
    const r = await app.exportSession({
      sessionId: sid,
      outPath: values.out,
      redact: values.redact ?? false,
      includeOriginals: values["include-originals"] ?? false,
    });
    console.log(`exported: ${r.outPath} (${r.files} files, redacted=${r.redacted})`);
    return 0;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

async function cmdRun(): Promise<number> {
  const positional = positionals[1];
  const procRef = (!values.session ? positional : undefined) ?? values.procedure;
  if (!procRef) {
    console.error("procedure 실행: proof run procedures/<name> [--param k=v] [--out dir] [--state dir] [--force] [--unattended] [--allow-unverified] [--retry-attempts n] [--retry-base-ms ms]");
    return 2;
  }
  const params: Record<string, string> = {};
  for (const p of values.param ?? []) {
    const i = p.indexOf("=");
    if (i === -1) {
      console.error(`bad --param (k=v 필요): ${p}`);
      return 2;
    }
    params[p.slice(0, i)] = p.slice(i + 1);
  }
  const { projectRoot, procforgeDir } = resolveDirs(values, process.env);
  try {
    const { app } = createApp({ procforgeDir, projectRoot });
    // M5.6-f: 재시도 설정. M5.6.1-2: parseRetryOptions로 검증 (숫자 아니면 입력 오류).
    let toolRetry: { attempts?: number; baseMs?: number } | undefined;
    if (values["retry-attempts"] !== undefined || values["retry-base-ms"] !== undefined) {
      try {
        toolRetry = parseRetryOptions(values["retry-attempts"], values["retry-base-ms"]);
      } catch (e) {
        console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
        return cliErrorExit(e);
      }
    }
    // M5.7-2: 무인 기본 on (DECISIONS). M5.7.1: --allow-unverified 단일화,
    // --fail-on-unverified는 경고 후 무시 (제거 예정).
    const { allowUnverified, deprecatedWarned } = resolveAllowUnverified(values);
    if (deprecatedWarned) {
      console.error("warning: --fail-on-unverified는 제거 예정이며 무시된다. --allow-unverified를 사용하라.");
    }
    const fou = (values.unattended ?? false) && !allowUnverified;
    const out = await app.runProcedure({
      procedure: procRef,
      params,
      out: values.out,
      state: values.state,
      force: values.force ?? false,
      allowBash: values["allow-bash"] ?? false,
      allowProjectRead: values["allow-project-read"] ?? false,
      unattended: values.unattended ?? false,
      ...(toolRetry ? { toolRetry } : {}),
      allowUnverified,
    });
    console.log(`run ${out.runId} (session ${out.sessionId}): pass=${out.passed} fail=${out.failed} unverified=${out.unverified} skipped=${out.skipped} blocked=${out.blocked} suspended=${out.suspended}${out.needsReverify > 0 ? ` needs_reverify=${out.needsReverify}` : ""}`);
    console.log(`report: ${out.reportPath}`);
    if (out.outDir) console.log(`out: ${out.outDir}`);
    // M5.5-4: 종료 코드 0 성공 / 1 실패·중단 / 2 입력 오류 / 3 승인 필요.
    // M5.5-4.1-5: 겹친 실행(conflict)은 4.
    // M5.7-2: 무인 기본 on — unverified>0도 1.
    if (out.approvalBlocked) {
      console.error("approval 필요: 무인 실행 미승인 external. approvals.json에 tool·인자 등록 후 재실행");
      return 3;
    }
    if (out.suspended > 0) {
      console.error("suspended: pf_run_next로 재개 (MCP) — 생성값·승인 필요");
      return 1;
    }
    const code = runExitCode({
      failed: out.failed, suspended: out.suspended, approvalBlocked: out.approvalBlocked,
      unverified: out.unverified, allowUnverified: !fou,
      needsReverify: out.needsReverify,
    });
    if (out.needsReverify > 0) {
      console.error(
        `needs_reverify: 재검증 대기 노드가 있어 실행하지 않았습니다 — 새 attempt로 재확정 후 다시 실행하세요.`,
      );
    }
    if (code === 1 && out.failed === 0 && out.suspended === 0 && out.needsReverify === 0) {
      console.error("unverified: 사람 검토 필요 (llm_rubric 등). --allow-unverified로 우회");
    }
    return code;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return runErrorExit(e);
  }
}

async function cmdApprove(): Promise<number> {
  // M5.5-4.2-4: 판별 전 정규화 (win32 "procedures\m55-unatt" 허용).
  // M5.6-a: UUID면 run 승인, 아니면 절차서 승인 (bare name·procedures/·.json·디렉터리).
  const target = normalizeCliPath(positionals[1]);
  const nodeId = positionals[2];
  if (!target) {
    console.error("usage: proof approve <runId> <nodeId> | proof approve <procedure> --node <id> [--allow-wildcard <key> ...]");
    return 2;
  }
  const { projectRoot, procforgeDir } = resolveDirs(values, process.env);
  try {
    const { app } = createApp({ procforgeDir, projectRoot });
    // M5.6-a: UUID면 run 승인, 아니면 절차서 승인 (bare name·procedures/·.json·디렉터리).
    // resolveProcedureRef가 3형식을 같은 dir로 푼다.
    const targetIsProc = !UUID_RE.test(target);
    if (targetIsProc) {
      const r = await app.approveProcedureNode({
        procedure: target, nodeId: values.node ?? nodeId, allowWildcard: values["allow-wildcard"] ?? [],
      });
      console.log(`approved: ${r.nodeId} (hash ${r.hash.slice(0, 12)}…) → ${r.path}${r.replaced ? " (갱신)" : ""}`);
      // M5.6-b: 생성 패턴 표시 ($prefix/$any 확인용).
      console.log(`pattern: ${JSON.stringify(r.args)}`);
      // M5.6.1-4: 범위 경고 표시.
      for (const w of r.warnings) console.error(`warning: ${w}`);
      return 0;
    }
    if (!target || !nodeId) {
      console.error("usage: proof approve <runId> <nodeId> | proof approve procedures/<name> --node <id>");
      return 2;
    }
    const r = await app.runApprove({ runId: target, nodeId });
    console.log(`approved: run ${r.runId} node ${r.nodeId}`);
    return 0;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return cliErrorExit(e);
  }
}

async function cmdRepair(): Promise<number> {  const [sid] = positionals.slice(1);  const discard = values.discard;
  if (!sid || discard === undefined) {
    console.error("usage: proof repair <sessionId> --discard <rev>");
    return 2;
  }
  if (!/^\d+$/.test(discard)) {
    console.error(`bad --discard (revision 숫자 필요): ${discard}`);
    return 2;
  }
  const { projectRoot, procforgeDir } = resolveDirs(values, process.env);
  try {
    const { app } = createApp({ procforgeDir, projectRoot });
    const r = await app.repair({ sessionId: sid, discardRev: Number(discard) });
    console.log(`repaired: discarded ${r.removed.length} files (${r.removed.join(", ")})`);
    return 0;
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

export type StartUiOptions = {
  port: number;
  projectRoot: string;
  procforgeDir: string;
  readOnly: boolean;
  open?: boolean;
  openImpl?: (url: string) => void;
};

/** M16-U: UI 서버를 띄우고 주소·작업 폴더를 돌려준다(테스트에서 주입 가능). */
export async function startUi(options: StartUiOptions): Promise<{
  url: string;
  projectRoot: string;
  close: () => Promise<void>;
}> {
  if (options.port > 0 && (await isPortInUse(options.port))) {
    throw new Error(`포트 ${options.port} 사용 중`);
  }
  const { app } = createApp({
    procforgeDir: options.procforgeDir,
    projectRoot: options.projectRoot,
    ...(options.readOnly ? { readOnly: true as const } : {}),
  });
  const srv = await createUiServer({
    app,
    port: options.port,
    ...(options.readOnly ? { readOnly: true as const } : {}),
  });
  app.setSignalNotifier((sid, payload) => srv.pushSignal(sid, payload));
  console.log(`ui: ${srv.url}/`);
  console.log(`작업 폴더: ${options.projectRoot}`);
  if (options.open) (options.openImpl ?? openUrl)(srv.url);
  return { url: `${srv.url}/`, projectRoot: options.projectRoot, close: srv.close };
}

/** M16-U-fix: 포트 오류는 정확한 메시지로만 판정한다. */
export function isPortError(e: unknown, port: number): boolean {
  return e instanceof Error && e.message === `포트 ${port} 사용 중`;
}

async function cmdUi(): Promise<number> {
  const { projectRoot, procforgeDir } = resolveDirs(values, process.env);
  // M19: 폴더 생성 + 레포 안이면 .git/info/exclude 1줄 보장 (.gitignore 불변).
  ensureProofDir(procforgeDir);
  const portRaw = values.port;
  const port = portRaw === undefined ? 0 : Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`bad --port (0~65535 정수): ${portRaw}`);
    return 2;
  }
  try {
    const readOnly =
      readEnvPair(process.env as Record<string, string | undefined>, "PROOF_READ_ONLY", "PROCFORGE_READ_ONLY") === "1";
    await startUi({ port, projectRoot, procforgeDir, readOnly, open: values.open });
    await new Promise(() => {});
    return 0;
  } catch (e) {
    if (isPortError(e, port)) {
      console.error(`포트 ${port} 사용 중`);
      return 1;
    }
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return cliErrorExit(e);
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  // M9-1-2: 모르는 옵션은 스택 없이 한 줄 오류 + exit 2.
  parse(argv);
  if (parseError !== undefined) {
    console.error(`error: ${parseError}`);
    return 2;
  }
  if (values.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  if (values.version) {
    console.log(readLocalVersion());
    return 0;
  }
  const [cmd] = positionals;
  if (cmd === "test") return cmdTest();
  if (cmd === "trace") return cmdTrace();
  if (cmd === "export") return cmdExport();
  if (cmd === "repair") return cmdRepair();
  if (cmd === "run") return cmdRun();
  if (cmd === "approve") return cmdApprove();
  if (cmd === "ui") return cmdUi();
  console.error("usage: proof <test|trace|export|repair|run|approve|ui> ...");
  console.error("  approve <runId> <nodeId> | approve <procedure> --node <id> [--allow-wildcard <key> ...]");
  console.error("  <procedure>: 이름 | procedures/<name> | <dir> | <procedure.json>");
  console.error("  ui [--port 0] [--open]");
  return 2;
}

// M9-1-exit: process.exit() 대신 exitCode + 자연 종료.
// Windows Node 24에서 fetch 후 process.exit() 호출 시 libuv 종료 assertion
// (src/win/async.c)으로 3221226505 크래시가 난다. 직접 연 연결은 이미 닫힘
// (카탈로그 MCP client.close, runner pool.close, heartbeat stop, 파일락 release).
// remote 클라이언트는 전역 fetch만 쓰므로 닫을 커스텀 dispatcher가 없다.
// M9-1-2-fix: 이 파일은 main()만 export하고 실행 시 부수효과가 없다.
// 실행은 dist/cli.js(proof) 또는 dist/cli-legacy.js(procforge 별칭)가 담당한다.
