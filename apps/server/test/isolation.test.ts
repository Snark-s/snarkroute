import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ownerProgram, registeredPorts } from "./isolation";

/** If this file fails, no other result of the run can be trusted: the tests may be touching the owner's Workshop. */
describe("tests are cut off from the owner's Workshop", () => {
  const registry = readFileSync(resolve("../../service-endpoints.json"), "utf8");
  it("knows the ports of the running services", () => {
    const ports = registeredPorts(registry);
    expect(ports.has(4317)).toBe(true); expect(ports.size).toBeGreaterThan(10);
  });
  it("refuses running services and the internet, but serves the test's own server", async () => {
    await expect(fetch("http://127.0.0.1:4317/api/health")).rejects.toMatchObject({ cause: { message: expect.stringContaining("Изоляция тестов") } });
    await expect(fetch("https://example.com/")).rejects.toMatchObject({ cause: { message: expect.stringContaining("Изоляция тестов") } });
    const server = createServer((_, reply) => reply.end("свой"));
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try { expect(await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)).text()).toBe("свой"); }
    finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  });
  it("does not start the owner's programs or open windows", async () => {
    expect(ownerProgram("Y:\\Приложения\\Tove\\run.cmd")).toBe(true); expect(ownerProgram("C:\\Windows\\explorer.exe")).toBe(true); expect(ownerProgram("node")).toBe(false);
    expect(() => spawn("explorer.exe", ["C:\\"])).toThrow("Изоляция тестов");
    expect(() => spawn(process.execPath, ["-v"], { cwd: "Y:\\Приложения\\Tove" })).toThrow("Изоляция тестов");
    await expect((async () => promisify(execFile)("Y:\\Приложения\\AnyMove\\python.exe", ["-V"]))()).rejects.toThrow("Изоляция тестов");
    expect((await promisify(execFile)(process.execPath, ["-p", "1+1"])).stdout.trim()).toBe("2");
  });
  it("writes only to the temporary folder", async () => {
    const inside = await mkdtemp(join(tmpdir(), "guard-")), outside = resolve("data/isolation-probe.txt");
    await writeFile(join(inside, "a.txt"), "1"); await rename(join(inside, "a.txt"), join(inside, "b.txt")); expect(await readFile(join(inside, "b.txt"), "utf8")).toBe("1");
    await expect(writeFile(outside, "x")).rejects.toThrow("Изоляция тестов"); expect(() => writeFileSync(outside, "x")).toThrow("Изоляция тестов");
    await expect(open(outside, "a")).rejects.toThrow("Изоляция тестов"); await expect(rename(join(inside, "b.txt"), outside)).rejects.toThrow("Изоляция тестов");
    await expect(rm(resolve("package.json"))).rejects.toThrow("Изоляция тестов");
    expect(existsSync(outside)).toBe(false); expect(existsSync(resolve("package.json"))).toBe(true);
    await rm(inside, { recursive: true });
  });
  it("sees neither the owner's keys nor his home folder", () => {
    expect(Object.keys(process.env).filter(name => /API_?KEY$|_TOKEN$|_SECRET$/i.test(name))).toEqual([]);
    expect(homedir().toLowerCase()).toContain(tmpdir().toLowerCase());
  });
});
