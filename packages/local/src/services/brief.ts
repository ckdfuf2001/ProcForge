import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicFile } from "../fsutil.js";

// M19-agents: AI 단계 brief/report 파일. 계약은 docs/state-format.md.
// - briefs/<nodeId>.md: 역할 프롬프트, 입력, 완료 조건, report 경로.
// - reports/<nodeId>.md: 실행 결과 (실행기가 직접 쓰거나 host 가 쓴다).

export type BriefInput = {
  procedure: string;
  runId: string;
  nodeId: string;
  goal: string;
  role: string;
  systemPrompt: string;
  tier: string;
  /** 실제 사용할 모델 "provider/model" (inherit 해석 후) */
  model?: string;
  params: Record<string, string>;
  inputs: Record<string, unknown>;
  completion: string[];
  reportPath: string;
};

export function briefsDir(runDir: string): string {
  return join(runDir, "briefs");
}
export function reportsDir(runDir: string): string {
  return join(runDir, "reports");
}
export function briefPath(runDir: string, nodeId: string): string {
  return join(briefsDir(runDir), `${nodeId}.md`);
}
export function reportPath(runDir: string, nodeId: string): string {
  return join(reportsDir(runDir), `${nodeId}.md`);
}

export function renderBrief(b: BriefInput): string {
  const lines: string[] = [];
  lines.push(`# Brief ${b.nodeId} - ${b.procedure}`);
  lines.push("");
  lines.push(`run: ${b.runId}`);
  lines.push(`tier: ${b.tier}`);
  if (b.model) lines.push(`model: ${b.model}`);
  lines.push("");
  lines.push("## 역할");
  lines.push(b.role.length > 0 ? b.role : "(지정 없음)");
  if (b.systemPrompt.length > 0) {
    lines.push("");
    lines.push("## 시스템 프롬프트");
    lines.push(b.systemPrompt);
  }
  lines.push("");
  lines.push("## 목표");
  lines.push(b.goal);
  lines.push("");
  lines.push("## 입력");
  if (Object.keys(b.params).length > 0) lines.push(`- params: ${JSON.stringify(b.params)}`);
  if (Object.keys(b.inputs).length > 0) lines.push(`- values: ${JSON.stringify(b.inputs)}`);
  if (Object.keys(b.params).length === 0 && Object.keys(b.inputs).length === 0) lines.push("(없음)");
  lines.push("");
  lines.push("## 완료 조건");
  for (const c of b.completion) lines.push(`- ${c}`);
  lines.push("");
  lines.push("## Report");
  lines.push(`결과를 다음 파일에 쓴다: ${b.reportPath}`);
  lines.push("형식: 첫 줄에 결과 요약, 이어서 근거·산출물.");
  return `${lines.join("\n")}\n`;
}

export function writeBrief(runDir: string, b: BriefInput): string {
  mkdirSync(briefsDir(runDir), { recursive: true });
  const p = briefPath(runDir, b.nodeId);
  writeAtomicFile(p, renderBrief(b));
  return p;
}

export type AgentReport = {
  executor: string;
  model: string;
  /** direct = 실행기가 직접 기록, reported = host 가 작성 */
  source: "direct" | "reported";
  sessionId?: string;
  text: string;
};

export function renderReport(header: Omit<AgentReport, "text">, text: string): string {
  const meta = [
    `executor: ${header.executor}`,
    `model: ${header.model}`,
    `source: ${header.source}`,
    ...(header.sessionId ? [`session: ${header.sessionId}`] : []),
  ].join(" · ");
  return `<!-- ${meta} -->\n\n${text}\n`;
}

export function writeAgentReport(runDir: string, nodeId: string, r: AgentReport): string {
  mkdirSync(reportsDir(runDir), { recursive: true });
  const p = reportPath(runDir, nodeId);
  writeAtomicFile(p, renderReport({ executor: r.executor, model: r.model, source: r.source, ...(r.sessionId ? { sessionId: r.sessionId } : {}) }, r.text));
  return p;
}

export type ParsedReport = {
  meta: { executor?: string; model?: string; source?: string; session?: string };
  body: string;
};

/** 메타 주석(<!-- ... -->)과 본문 분리. 없으면 본문 전체. */
export function parseReport(raw: string): ParsedReport {
  const meta: ParsedReport["meta"] = {};
  let body = raw;
  const m = /^<!--([\s\S]*?)-->\r?\n/.exec(raw);
  if (m) {
    body = raw.slice(m[0].length).trimStart();
    for (const part of m[1]!.split("·")) {
      const kv = /^\s*([a-z]+):\s*(.*)$/.exec(part);
      if (kv) meta[kv[1] as keyof ParsedReport["meta"]] = kv[2]!.trim();
    }
  }
  return { meta, body };
}

/** report 존재·비어 있지 않음(+ 완료 조건 문자열 포함) 검사. */
export function checkReport(
  runDir: string,
  nodeId: string,
  completion: string[] = [],
): { ok: boolean; missing: string[]; path: string } {
  const p = reportPath(runDir, nodeId);
  if (!existsSync(p)) return { ok: false, missing: ["report 파일 없음"], path: p };
  const body = parseReport(readFileSync(p, "utf8")).body.trim();
  if (body.length === 0) return { ok: false, missing: ["report 본문 비어 있음"], path: p };
  const missing = completion.filter((c) => c.length > 0 && !body.includes(c));
  return { ok: missing.length === 0, missing: missing.map((c) => `완료 조건 누락: ${c}`), path: p };
}

export function readAgentReport(runDir: string, nodeId: string): ParsedReport | undefined {
  const p = reportPath(runDir, nodeId);
  if (!existsSync(p)) return undefined;
  try {
    return parseReport(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}
