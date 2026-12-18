import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pfError } from "@proof/shared/errors.js";
import { writeAtomicFile } from "../fsutil.js";

export const LLM_PROVIDERS = ["opencode", "openai-compatible"] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

export type LlmSettings = {
  provider: LlmProvider;
  baseUrl: string;
  apiKey?: string;
  model?: string;
};

export const DEFAULT_LLM: LlmSettings = {
  provider: "opencode",
  baseUrl: "http://127.0.0.1:5552",
};

export function settingsPath(procforgeDir: string): string {
  return join(procforgeDir, "settings.json");
}

function readRaw(procforgeDir: string): Record<string, unknown> {
  const p = settingsPath(procforgeDir);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function validateLlm(v: unknown): LlmSettings {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw pfError("bad_request", "llm 설정 형식이 잘못되었습니다");
  }
  const o = v as Record<string, unknown>;
  const provider = o.provider;
  if (provider !== "opencode" && provider !== "openai-compatible") {
    throw pfError("bad_request", 'provider는 "opencode" 또는 "openai-compatible"여야 합니다');
  }
  const baseUrl = o.baseUrl;
  if (typeof baseUrl !== "string" || baseUrl.trim().length === 0) {
    throw pfError("bad_request", "baseUrl이 필요합니다");
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw pfError("bad_request", "baseUrl 형식이 잘못되었습니다");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw pfError("bad_request", "baseUrl 형식이 잘못되었습니다");
  }
  const out: LlmSettings = { provider, baseUrl: baseUrl.replace(/\/+$/, "") };
  if (o.apiKey !== undefined) {
    if (typeof o.apiKey !== "string") throw pfError("bad_request", "apiKey 형식이 잘못되었습니다");
    if (o.apiKey.length > 0) out.apiKey = o.apiKey;
  }
  if (o.model !== undefined) {
    if (typeof o.model !== "string") throw pfError("bad_request", "model 형식이 잘못되었습니다");
    if (o.model.length > 0) out.model = o.model;
  }
  return out;
}

export function loadLlmSettings(procforgeDir: string): LlmSettings {
  const raw = readRaw(procforgeDir);
  const llm = raw.llm as Record<string, unknown> | undefined;
  if (!llm || typeof llm !== "object") return { ...DEFAULT_LLM };
  try {
    return validateLlm({
      provider: llm.provider ?? DEFAULT_LLM.provider,
      baseUrl: llm.baseUrl ?? DEFAULT_LLM.baseUrl,
      ...(typeof llm.apiKey === "string" && llm.apiKey.length > 0 ? { apiKey: llm.apiKey } : {}),
      ...(typeof llm.model === "string" && llm.model.length > 0 ? { model: llm.model } : {}),
    });
  } catch {
    return { ...DEFAULT_LLM };
  }
}

/** M19-fix F1: settings.json 에 llm.baseUrl 이 실제로 적혀 있는지 (기본값 5552 로 떨어지는 것과 구분). */
export function isLlmBaseUrlConfigured(procforgeDir: string): boolean {
  const raw = readRaw(procforgeDir);
  const llm = raw.llm as Record<string, unknown> | undefined;
  return !!llm && typeof llm === "object" && typeof llm.baseUrl === "string" && llm.baseUrl.trim().length > 0;
}

export function saveLlmSettings(procforgeDir: string, llm: LlmSettings): LlmSettings {
  const validated = validateLlm(llm);
  const raw = readRaw(procforgeDir);
  writeAtomicFile(settingsPath(procforgeDir), JSON.stringify({ ...raw, llm: validated }, null, 2));
  return validated;
}

export function maskApiKey(key?: string): string | undefined {
  if (!key) return undefined;
  return `${key.slice(0, 4)}***`;
}

export function publicLlm(llm: LlmSettings): LlmSettings & { apiKeyMasked?: string } {
  const { apiKey, ...rest } = llm;
  return { ...rest, apiKeyMasked: maskApiKey(apiKey) };
}

/** settings.model("provider/model")을 메시지용 쌍으로 나눈다. */
export function parseModel(model: string | undefined, provider: LlmProvider): { providerID: string; modelID: string } | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash > 0) {
    return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
  }
  return { providerID: provider, modelID: model };
}

export async function listLlmModels(
  llm: LlmSettings,
  fetchImpl: typeof fetch = fetch,
): Promise<{ provider: string; models: string[] }[]> {
  const base = llm.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (llm.apiKey) headers.authorization = `Bearer ${llm.apiKey}`;
  if (llm.provider === "opencode") {
    const res = await fetchImpl(`${base}/config/providers`, { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw pfError("bad_request", `모델 목록 조회 실패 (${res.status})`);
    const body = (await res.json()) as { providers?: { id?: unknown; models?: unknown }[] };
    const out: { provider: string; models: string[] }[] = [];
    for (const p of body.providers ?? []) {
      const id = (p as { id?: unknown }).id;
      if (typeof id !== "string") continue;
      const models = (p as { models?: unknown }).models;
      const names = models && typeof models === "object" && !Array.isArray(models)
        ? Object.keys(models as Record<string, unknown>)
        : Array.isArray(models)
          ? (models as { id?: unknown }[]).map((m) => String((m as { id?: unknown }).id ?? "")).filter(Boolean)
          : [];
      out.push({ provider: id, models: names });
    }
    return out;
  }
  const res = await fetchImpl(`${base}/models`, { headers, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw pfError("bad_request", `모델 목록 조회 실패 (${res.status})`);
  const body = (await res.json()) as { data?: { id?: unknown }[] };
  const models = (body.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean);
  return [{ provider: llm.provider, models }];
}

export async function testLlmConnection(
  llm: LlmSettings,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; ms: number }> {
  const start = Date.now();
  try {
    await listLlmModels(llm, fetchImpl);
  } catch (e) {
    throw pfError("bad_request", `연결 테스트 실패: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { ok: true, ms: Date.now() - start };
}
