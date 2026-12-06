import { describe, it, expect } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app/bootstrap.js";
import { makeTmp } from "@proof/shared/tmp.js";
import { useTmpCleanup } from "./tmp-hooks.js";

useTmpCleanup();

describe("M16-U 예제 작업", () => {
  it("① 빈 폴더면 sample-tool·sample-human 생성", async () => {
    const root = makeTmp("pf-samples-");
    writeFileSync(join(root, "opencode.json"), "{}", "utf8");
    const { app } = createApp({ procforgeDir: join(root, ".procforge"), projectRoot: root });
    const made = await app.createSamples();
    expect(made.created).toEqual(["sample-tool", "sample-human"]);
    const names = (await app.listProcedures()).procedures.map((p) => p.name);
    expect(names).toContain("sample-tool");
    expect(names).toContain("sample-human");
    expect(await app.getProcedureAssignees({ procedure: "sample-human" })).toEqual({
      "1.2": { kind: "human" },
    });
  }, 30000);

  it("② 비어 있지 않으면 conflict", async () => {
    const root = makeTmp("pf-samples-nonempty-");
    writeFileSync(join(root, "opencode.json"), "{}", "utf8");
    mkdirSync(join(root, ".procforge", "procedures", "already"), { recursive: true });
    writeFileSync(
      join(root, ".procforge", "procedures", "already", "procedure.json"),
      JSON.stringify({
        format: "procforge-procedure",
        version: 1,
        name: "already",
        sourceSession: "s",
        createdAt: new Date(0).toISOString(),
        params: {},
        toolCatalog: [],
        tree: { rootId: "1", nodes: [] },
        nodes: [{
          id: "1", parentId: null, goal: "g", depth: 0, children: [],
          dependsOn: [], sideEffect: "none", constraints: [],
        }],
      }),
      "utf8",
    );
    const { app } = createApp({ procforgeDir: join(root, ".procforge"), projectRoot: root });
    await expect(app.createSamples()).rejects.toMatchObject({ code: "conflict" });
  }, 30000);
});
