import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { pfError } from "@proof/shared/errors.js";

// M19-agents: <Proof 폴더>/agents.json - 에이전트 프로필과 tier별 모델.
// 계약: docs/state-format.md. 계획 AI는 역할·프롬프트·tier만 제안하고,
// 정확한 모델은 사람이 profile.model 로 지정할 때만 쓴다.

export const AGENT_TIERS = ["cheap", "standard", "best"] as const;
export type AgentTier = (typeof AGENT_TIERS)[number];

export const AGENT_PERMISSIONS = ["read", "write", "ask"] as const;
export type AgentPermission = (typeof AGENT_PERMISSIONS)[number];

export const AgentProfileSchema = z.object({
  name: z.string().min(1).max(100),
  role: z.string().max(500).default(""),
  systemPrompt: z.string().max(20000).default(""),
  tier: z.enum(AGENT_TIERS).default("standard"),
  /** 사람이 지정한 정확한 모델 "provider/model". 있으면 tier 보다 우선. */
  model: z.string().min(1).optional(),
  /** opencode 에이전트 이름 (실행 시 agent 인자). */
  opencodeAgent: z.string().min(1).optional(),
  permission: z.enum(AGENT_PERMISSIONS).default("ask"),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export type AgentsConfig = {
  agents: AgentProfile[];
  tierModels: Record<AgentTier, string>;
};

const EMPTY: AgentsConfig = {
  agents: [],
  tierModels: { cheap: "inherit", standard: "inherit", best: "inherit" },
};

export function agentsPath(procforgeDir: string): string {
  return join(procforgeDir, "agents.json");
}

function parseTierModels(v: unknown): Record<AgentTier, string> {
  const out: Record<AgentTier, string> = { ...EMPTY.tierModels };
  if (v === undefined) return out;
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw pfError("bad_request", "agents.json tierModels 형식이 잘못되었습니다");
  }
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!(AGENT_TIERS as readonly string[]).includes(k)) continue; // 모르는 tier 는 무시
    if (typeof val !== "string" || val.trim().length === 0) {
      throw pfError("bad_request", `agents.json tierModels.${k} 는 문자열이어야 합니다`);
    }
    out[k as AgentTier] = val.trim();
  }
  return out;
}

/** 읽기/검증. 파일이 없으면 빈 구성. 형식 오류는 bad_request. */
export function loadAgents(procforgeDir: string): AgentsConfig {
  const p = agentsPath(procforgeDir);
  if (!existsSync(p)) return { ...EMPTY, tierModels: { ...EMPTY.tierModels } };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw pfError("bad_request", `agents.json 파싱 실패: ${e instanceof Error ? e.message : String(e)}`);
  }
  // 객체 {agents, tierModels} 또는 프로필 배열 둘 다 허용.
  const obj = Array.isArray(raw) ? { agents: raw } : raw;
  if (!obj || typeof obj !== "object") {
    throw pfError("bad_request", "agents.json 형식이 잘못되었습니다");
  }
  const parsed = z
    .object({ agents: z.array(AgentProfileSchema).default([]) })
    .parse(obj);
  const seen = new Set<string>();
  for (const a of parsed.agents) {
    if (seen.has(a.name)) throw pfError("bad_request", `agents.json 이름 중복: ${a.name}`);
    seen.add(a.name);
  }
  return {
    agents: parsed.agents,
    tierModels: parseTierModels((obj as { tierModels?: unknown }).tierModels),
  };
}

export function findAgent(cfg: AgentsConfig, name: string): AgentProfile | undefined {
  return cfg.agents.find((a) => a.name === name);
}

export type ResolvedAgentModel = {
  /** 실제로 전달할 모델 (없으면 세션/설정 모델 그대로) */
  model?: { providerID: string; modelID: string };
  /** 어디서 왔는지: profile(사람 지정) | tier | inherit */
  source: "profile" | "tier" | "inherit";
};

function parseModelString(m: string): { providerID: string; modelID: string } | undefined {
  const slash = m.indexOf("/");
  if (slash <= 0 || slash === m.length - 1) return undefined;
  return { providerID: m.slice(0, slash), modelID: m.slice(slash + 1) };
}

/**
 * 모델 결정: 프로필 model(사람 지정) → tierModels[tier] → inherit(세션/설정 모델).
 * inherit 이면 sessionModel 을 그대로 쓴다.
 */
export function resolveAgentModel(
  cfg: AgentsConfig,
  profile: AgentProfile | undefined,
  sessionModel?: { providerID: string; modelID: string },
): ResolvedAgentModel {
  if (profile?.model) {
    const m = parseModelString(profile.model);
    if (m) return { model: m, source: "profile" };
  }
  const tier = profile?.tier ?? "standard";
  const fromTier = cfg.tierModels[tier];
  if (fromTier && fromTier !== "inherit") {
    const m = parseModelString(fromTier);
    if (m) return { model: m, source: "tier" };
  }
  return sessionModel ? { model: sessionModel, source: "inherit" } : { source: "inherit" };
}

/** opencode 세션 permission 규칙: read=읽기만, write=전부, ask=쓰기·외부는 승인. */
export function permissionRules(permission: AgentPermission): { permission: string; pattern: string; action: "allow" | "ask" }[] {
  const readTools = ["read", "grep", "glob", "list"];
  if (permission === "read") {
    return readTools.map((t) => ({ permission: t, pattern: "*", action: "allow" as const }));
  }
  if (permission === "write") {
    return [{ permission: "*", pattern: "*", action: "allow" as const }];
  }
  return [
    ...readTools.map((t) => ({ permission: t, pattern: "*", action: "allow" as const })),
    { permission: "edit", pattern: "*", action: "ask" as const },
    { permission: "bash", pattern: "*", action: "ask" as const },
  ];
}

export const EXECUTORS = ["opencode-http", "host", "none"] as const;
export type Executor = (typeof EXECUTORS)[number];

/** settings.json 의 executor (기본 opencode-http = opencode serve 가 있을 때의 기본). */
export function loadExecutor(procforgeDir: string): Executor {
  const p = join(procforgeDir, "settings.json");
  if (!existsSync(p)) return "opencode-http";
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as { executor?: unknown };
    const v = raw.executor;
    if (typeof v === "string" && (EXECUTORS as readonly string[]).includes(v)) return v as Executor;
  } catch {
    // 설정 파손은 기본값으로 (실행을 막지 않는다)
  }
  return "opencode-http";
}
