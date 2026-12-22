import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../server-paths";
import { factorySource, personaSource, toveSource } from "./registry";
import { SOURCE_COVERAGE, coverageList } from "./source-coverage";

describe("where the work of each application lives", () => {
  it("describes every installed application, and nothing that is not installed", async () => {
    const manifest = JSON.parse(await readFile(join(repoRoot, "deploy/snarkdeploy/manifest.json"), "utf8")) as { components: Array<{ id: string }> };
    expect(Object.keys(SOURCE_COVERAGE).sort()).toEqual(manifest.components.map(item => item.id).sort());
  });
  it("names the store wherever work is kept outside the task list, and matches the connected projections", () => {
    for (const item of coverageList()) if (["partial", "separate"].includes(item.coverage)) expect(item.store, item.id).toBeTruthy();
    const component: Record<string, string> = { tove: "tove", factory: "factory", persona: "personacore" };
    for (const source of [toveSource(), factorySource(), personaSource()]) expect(SOURCE_COVERAGE[component[source.system]!]!.coverage).toBe("partial");
  });
});
