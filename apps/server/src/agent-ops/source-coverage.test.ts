import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../server-paths";
import { localSources } from "./local-sources";
import { factorySource, personaSource, toveSource } from "./registry";
import { SOURCE_COVERAGE, coverageList } from "./source-coverage";

describe("where the work of each application lives", () => {
  it("describes every installed application, and nothing that is not installed", async () => {
    const manifest = JSON.parse(await readFile(join(repoRoot, "deploy/snarkdeploy/manifest.json"), "utf8")) as { components: Array<{ id: string }> };
    expect(Object.keys(SOURCE_COVERAGE).sort()).toEqual(manifest.components.map(item => item.id).sort());
  });
  it("names the store wherever work is kept outside the task list, and matches the connected projections", () => {
    for (const item of coverageList()) if (["partial", "separate"].includes(item.coverage)) expect(item.store, item.id).toBeTruthy();
    const component: Record<string, string> = { tove: "tove", factory: "factory", persona: "personacore", "factory-jobs": "factory", publisher: "project-publisher", dance2music: "dance2music", yue2: "yue2-studio", mixar: "mixar-local-backend", "white-rabbit": "white-rabbit", editorial: "editorial", texts: "text-publishing", snarkbridge: "snarkbridge" };
    const connected = [toveSource(), factorySource(), personaSource(), ...localSources("http://127.0.0.1:1")];
    for (const source of connected) if (component[source.system]) expect(SOURCE_COVERAGE[component[source.system]!]!.coverage, source.system).toBe("partial");
    // The Tech Radar is a part of SnarkRoute, sessions belong to no installed program: everything else must be on the map.
    expect(connected.map(source => source.system).filter(system => !component[system])).toEqual(["tech-radar", "sessions"]);
    // No program keeps a queue nobody shows.
    expect(coverageList().filter(item => item.coverage === "separate")).toEqual([]);
  });
});
