import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app/bootstrap.js";
import { ProcForgeApp } from "../src/app/app.js";
import { testStack } from "./client-mode.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

useTmpCleanup();

let root: string;
let pfdir: string;
let server: Server | null = null;
let base = "";
let failModels = false;
let bodies: string[] = [];

beforeEach(async () => {
  root = makeTmp("pf-settings-");
  pfdir = join(root, ".procforge");
  mkdirSync(pfdir, { recursive: true });
  failModels = false;
  bodies = [];
  server = createServer(async (req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    if (text) bodies.push(text);
    if (p === "/config/providers" && failModels) {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "down" }));
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (p === "/config/providers") {
      return res.end(
        JSON.stringify({
          providers: [{ id: "opencode", models: { "build-max": {}, "build-mini": {} } }],
          default: {},
        }),
      );
    }
    if (p === "/session") return res.end(JSON.stringify({ id: "ses-settings-1" }));
    if (p === "/session/ses-settings-1/message" && req.method === "POST") return res.end("{}");
    if (p === "/session/ses-settings-1/message") {
      return res.end(
        JSON.stringify([{ info: { role: "assistant" }, parts: [{ type: "text", text: "settings done" }] }]),
      );
    }
    if (p === "/session/status") return res.end("{}");
    if (p === "/session/ses-settings-1/abort") return res.end("{}");
    if (p === "/agent") return res.end(JSON.stringify([{ name: "build" }]));
    return res.end("{}");
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const addr = server!.address();
  if (!addr || typeof addr === "string") throw new Error("fake listen ?ろ尐");
  base = `http://127.0.0.1:${addr.port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => server!.close(() => r()));
  server = null;
});

function mkApp(llm?: { provider: string; baseUrl: string; model?: string }): ProcForgeApp {
  const { client } = testStack(pfdir);
  return new ProcForgeApp({
    core: client,
    procforgeDir: pfdir,
    projectRoot: root,
    ...(llm ? { signal: { baseUrl: base } } : {}),
  });
}

describe("M17-1 LLM ?れ爼", () => {
  it("?�?ヂ冯?ろ偣路旮半掣臧?, async () => {
    const app = mkApp();
    expect(await app.getLlmSettings()).toEqual({ provider: "opencode", baseUrl: "http://127.0.0.1:5552" });
    await app.saveLlmSettings({
      llm: { provider: "opencode", baseUrl: base, apiKey: "secret-key-1234", model: "opencode/build-max" },
    });
    const got = await app.getLlmSettings();
    expect(got.model).toBe("opencode/build-max");
    expect(got.apiKeyMasked).toBe("secr***");
    expect(existsSync(join(pfdir, "settings.json"))).toBe(true);
  }, 30000);

  it("?曥嫕 ?る??400", async () => {
    const app = mkApp();
    await expect(app.saveLlmSettings({ llm: { provider: "bogus", baseUrl: base } })).rejects.toMatchObject({
      code: "bad_request",
    });
    await expect(app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: "not a url" } })).rejects.toMatchObject({
      code: "bad_request",
    });
  }, 30000);

  it("test ?标车路?ろ尐?� models 氇╇", async () => {
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const ok = await app.testLlmSettings();
    expect(ok.ok).toBe(true);
    expect(typeof ok.ms).toBe("number");
    const models = await app.listLlmModels();
    expect(models).toEqual([{ provider: "opencode", models: ["build-max", "build-mini"] }]);
    failModels = true;
    await expect(app.testLlmSettings()).rejects.toMatchObject({ code: "bad_request" });
  }, 30000);

  it("agent臧� settings??baseUrl路model???毄", async () => {
    const app = mkApp();
    await app.saveLlmSettings({ llm: { provider: "opencode", baseUrl: base, model: "opencode/build-max" } });
    const started = await app.core.pfStart({
      request: "settings",
      toolCatalog: [{ server: "t", name: "echo", inputSchema: {}, schemaHash: "h" }] as never,
      params: {},
    });
    const sid = started.session.id;
    await app.core.pfResolve({
      sessionId: sid,
      nodeId: "1",
      decision: "split",
      children: [{ goal: "a" }, { goal: "b" }],
    });
    const ids = ["1.1", "1.2"];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const script = `step-${i + 1}.py`;
      writeFileSync(join(root, script), `import json\nprint(json.dumps({"ok": True, "step": ${i + 1}}))\n`, "utf8");
      await app.core.pfReport({
        sessionId: sid,
        nodeId: id,
        tool: { server: "t", name: "echo" },
        args: {},
        resultSummary: "ok",
        selfVerdict: "pass",
        selfReason: "ok",
      });
      await app.core.pfResolve({
        sessionId: sid,
        nodeId: id,
        decision: "leaf",
        tool: { server: "t", name: "echo" },
        argSpecs: { script: { kind: "script", file: script, runtime: "python" } } as never,
      });
    }
    await app.finalize({ sessionId: sid, name: "settings-agent" });
    const { createUiServer } = await import("../src/app/ui-server.js");
    const srv = await createUiServer({ app, staticDir: join(root, "empty-ui") });
    try {
      const runRes = (await (
        await fetch(`${srv.url}/api/runs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            procedure: "settings-agent",
            params: {},
            assigneeOverrides: { "1.1": { kind: "agent", name: "build" } },
          }),
        })
      ).json()) as { runId: string };
      const info = (await (await fetch(`${srv.url}/api/runs/${runRes.runId}`)).json()) as { sessionId: string };
      const ap = (await (await fetch(`${srv.url}/api/sessions/${info.sessionId}/nodes/1.1/approval`)).json()) as {
        approvalHash: string;
      };
      await fetch(`${srv.url}/api/runs/${runRes.runId}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nodeId: "1.1", approvalHash: ap.approvalHash, expectedRevision: 0, approved: true }),
      });
      let status = "";
      for (let i = 0; i < 200; i++) {
        const j = (await (await fetch(`${srv.url}/api/runs/${runRes.runId}`)).json()) as { status: string };
        status = j.status;
        if (status === "done" || status === "failed" || status === "cancelled") break;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(status).toBe("done");`n    console.error("DBG bodies=", JSON.stringify(bodies));`n    expect(bodies.some((b) => b.includes('"providerID":"opencode"') && b.includes('"modelID":"build-max"'))).toBe(true);
    } finally {
      await srv.close();
    }
  }, 60000);
});

