import { describe, expect, it } from "vitest";
import { componentLine, orderComponents, type ComponentVersion } from "./WorkshopComponents";
const item = (value: Partial<ComponentVersion>): ComponentVersion => ({ id: "a", label: "A", installed: true, process: "not_found", restart: "no", ...value });

describe("application versions", () => {
  it("shows only what is known and never calls an unrecognised process stopped", () => {
    expect(componentLine(item({ version: "1.2", revision: "0123456789ab", localChanges: 2 }))).toBe("версия 1.2 · Git 01234567 · незакоммиченных файлов: 2 · процесс не найден");
    expect(componentLine(item({ process: "unknown" }))).toBe("процесс не проверен");
    expect(componentLine(item({ installed: false }))).toBe("папка не найдена");
  });
  it("puts applications that need a restart first, then running ones", () => {
    expect(orderComponents([item({ id: "idle" }), item({ id: "run", process: "running" }), item({ id: "old", process: "running", restart: "needed" })]).map(x => x.id)).toEqual(["old", "run", "idle"]);
  });
});
