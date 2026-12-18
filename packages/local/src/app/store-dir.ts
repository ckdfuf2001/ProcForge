import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { readEnvPair } from "@proof/shared/env-compat.js";

// M7-1-6: 저장소 위치 단일화. MCP 서버가 실행 위치(cwd) 기준으로
// `.procforge/`를 찾아 TUI와 webui가 서로 다른 저장소에 쓰는 사고가 났다.
// PROOF_DIR(대체 PROCFORGE_DIR, opencode.json MCP env)으로 저장소를 한 곳에 고정한다.

/**
 * procforgeDir 결정. 우선순위 (M19 확정):
 * 명시 플래그 > PROOF_DIR(대체 PROCFORGE_DIR) > 기존 <cwd>/.procforge(하위 호환) > <cwd>/proof.
 */
export function resolveStoreDir(opts: {
  flag?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}): string {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  if (opts.flag) return resolve(opts.flag);
  // M9-1-1: PROOF_DIR 우선, PROCFORGE_DIR 대체. 충돌 경고에는 실제 사용 경로를 적는다.
  const raw = readEnvPair(env as Record<string, string | undefined>, "PROOF_DIR", "PROCFORGE_DIR", {
    displayValue: env.PROOF_DIR !== undefined && env.PROCFORGE_DIR !== undefined && env.PROOF_DIR !== env.PROCFORGE_DIR
      ? resolve(env.PROOF_DIR)
      : undefined,
  });
  if (raw) return resolve(raw);
  // M19: 기존 저장소가 있으면 그대로 쓴다 (마이그레이션 없음). 없으면 레포 안 proof/.
  const legacy = resolve(join(cwd, ".procforge"));
  if (existsSync(legacy)) return legacy;
  return resolve(join(cwd, "proof"));
}

/** .git 이 파일(worktree)이면 실제 git 디렉터리를 따라간다. */
function gitDirOf(gitPath: string): string {
  try {
    if (statSync(gitPath).isDirectory()) return gitPath;
    const first = (readFileSync(gitPath, "utf8").split(/\r?\n/)[0] ?? "").trim();
    const m = /^gitdir:\s*(.+)$/.exec(first);
    if (!m) return gitPath;
    const p = m[1]!.trim();
    const abs = isAbsolute(p) ? p : resolve(dirname(gitPath), p);
    // worktree 의 info/exclude 는 공통 디렉터리에 있다.
    const common = join(abs, "commondir");
    if (existsSync(common)) {
      const c = readFileSync(common, "utf8").trim();
      return isAbsolute(c) ? c : resolve(abs, c);
    }
    return abs;
  } catch {
    return gitPath;
  }
}

/**
 * M19: Proof 폴더를 만들고, git 레포 안이면 .git/info/exclude 에 상대경로 1줄을 보장한다.
 * .gitignore 는 건드리지 않는다. 이미 있는 줄은 다시 쓰지 않는다.
 */
export function ensureProofDir(dir: string): void {
  const abs = resolve(dir);
  mkdirSync(abs, { recursive: true });
  let cur = abs;
  let repoRoot: string | undefined;
  let gitDir: string | undefined;
  for (;;) {
    const g = join(cur, ".git");
    if (existsSync(g)) {
      repoRoot = cur;
      gitDir = gitDirOf(g);
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!repoRoot || !gitDir) return;
  const rel = relative(repoRoot, abs).split("\\").join("/");
  if (!rel || rel.startsWith("..")) return;
  const line = `/${rel}/`;
  const excludePath = join(gitDir, "info", "exclude");
  let text = "";
  try {
    text = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
  } catch {
    return;
  }
  const variants = new Set([line, `/${rel}`, `${rel}/`, rel]);
  const present = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .some((l) => variants.has(l));
  if (present) return;
  try {
    mkdirSync(dirname(excludePath), { recursive: true });
    const prefix = text.length > 0 && !text.endsWith("\n") ? "\n" : "";
    appendFileSync(excludePath, `${prefix}${line}\n`, "utf8");
  } catch {
    // exclude 실패는 폴더 사용을 막지 않는다.
  }
}

/** 연결 id 발급 (M7-1-7. 어댑터는 node: 직접 import 금지라 여기서 제공) */
export function newConnectionId(): string {
  return randomUUID();
}

/** 세션 존재 여부 (저장소 판별용) */
function hasSessions(dir: string): boolean {
  try {
    const s = join(dir, "sessions");
    if (!existsSync(s)) return false;
    return readdirSync(s, { withFileTypes: true }).some((e) => e.isDirectory());
  } catch {
    return false;
  }
}

/**
 * 같은 프로젝트에 저장소 2개 감지 시 경고문.
 * resolved가 기본값(<projectRoot>/.procforge)이 아닌데 기본값 쪽에도
 * 세션이 있으면, 예전 실행분이 다른 저장소에 있다는 뜻이다.
 */
export function detectDuplicateStores(
  projectRoot: string,
  resolved: string,
): string | null {
  const def = resolve(join(projectRoot, ".procforge"));
  if (resolve(resolved) === def) return null;
  if (!hasSessions(def)) return null;
  return (
    `저장소가 2곳에 있음: 사용 중=${resolved}, 기존=${def}. ` +
    `PROOF_DIR(또는 PROCFORGE_DIR)로 한 곳으로 고정하라. 기존 세션은 ${def}에 있다.`
  );
}
