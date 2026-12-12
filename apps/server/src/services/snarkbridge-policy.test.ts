import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decideBridgePending, listBridgePending, readBridgePolicy, readBridgeResourceProfiles, readBrowserPolicy, saveBridgeResourceProfiles, setBridgeClientLevel } from "./snarkbridge-policy";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "bridge-policy-")); dirs.push(dir);
  const state = join(dir, "state"), path = join(dir, "bridge-config.json");
  writeFileSync(path, JSON.stringify({ schema_version: 1, state_dir: state, roots: {}, local_listener: { port: 8769 },
    clients: { chatgpt: { access_level: 2, scopes: ["a"], roots: ["r"], token_sha256: "secret-hash" }, tool: { scopes: [], roots: [] } } }));
  const digest = "b".repeat(64);
  mkdirSync(join(state, "pending"), { recursive: true });
  writeFileSync(join(state, "pending", `${digest}.json`), JSON.stringify({ digest, client: "chatgpt", operation: "process_start", payload: { args: ["x"] }, summary: "{\"args\":[\"x\"]}", reason: "P-11 risk filter (persistence)", at: "2026-11-04T05:00:00Z" }));
  return { path, state, digest };
}

describe("B3: политика SnarkBridge из Мастерской", () => {
  it("показывает уровни клиентов, но не их токены", () => {
    const f = fixture(); const policy = readBridgePolicy(f.path);
    expect(policy.clients).toEqual([{ id: "chatgpt", accessLevel: 2, level3ViaTunnel: false, scopes: 1, roots: 1 }, { id: "tool", accessLevel: 1, level3ViaTunnel: false, scopes: 0, roots: 0 }]);
    expect(JSON.stringify(policy)).not.toContain("secret-hash");
  });
  it("меняет только уровень и флаг туннеля, в пределах 0–3", () => {
    const f = fixture();
    expect(setBridgeClientLevel("chatgpt", { accessLevel: 3, level3ViaTunnel: true }, f.path)).toMatchObject({ accessLevel: 3, level3ViaTunnel: true });
    const saved = JSON.parse(readFileSync(f.path, "utf8"));
    expect(saved.clients.chatgpt).toMatchObject({ access_level: 3, level3_via_tunnel: true, token_sha256: "secret-hash", scopes: ["a"] });
    expect(() => setBridgeClientLevel("chatgpt", { accessLevel: 4 }, f.path)).toThrow(/0 до 3/);
    expect(() => setBridgeClientLevel("nobody", { accessLevel: 1 }, f.path)).toThrow(/Нет клиента/);
  });
  it("одобрение пишет одноразовое разрешение ровно на этот запрос; отказ убирает его из очереди", () => {
    const f = fixture();
    expect(listBridgePending(f.path)).toEqual([expect.objectContaining({ digest: f.digest, operation: "process_start", reason: expect.stringContaining("P-11") })]);
    expect(JSON.stringify(listBridgePending(f.path))).not.toContain("payload");
    const result = decideBridgePending(f.digest, "approve", f.path, 1000);
    const approval = JSON.parse(readFileSync(join(f.state, "approvals", `${result.approvalId}.json`), "utf8"));
    expect(approval).toEqual({ client: "chatgpt", operation: "process_start", digest: f.digest, expires: 1600 });
    expect(result.approvalId).toMatch(/^[0-9a-f]{32}$/);
    decideBridgePending(f.digest, "reject", f.path);
    expect(existsSync(join(f.state, "pending", `${f.digest}.json`))).toBe(false);
    expect(() => decideBridgePending("../../x", "approve", f.path)).toThrow(/идентификатор/);
    expect(readdirSync(join(f.state, "approvals"))).toHaveLength(1);
  });
});

describe("D-29: правило «любой публичный сайт» для ChatGPT", () => {
  function browserFixture(scopes: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "bridge-browser-")); dirs.push(dir);
    const path = join(dir, "bridge-config.json");
    writeFileSync(join(dir, "protected-categories.json"), JSON.stringify({ version: 1, protected: "password", privateField: "pass" }));
    writeFileSync(path, JSON.stringify({ schema_version: 1, state_dir: join(dir, "state"), roots: {}, clients: { chatgpt: { scopes }, other: { scopes: ["browser:read", "browser:act"] } },
      browser: { work_policies: {
        "chatgpt-public-sites": { clients: ["chatgpt"], origins: ["*"], public_only: true, actions: ["read", "fill", "submit"], path_prefixes: ["/"] },
        "no-public-flag": { clients: ["other"], origins: ["*"], actions: ["read", "fill", "submit"], path_prefixes: ["/"] },
        "chatgpt-account": { clients: ["chatgpt"], origins: ["https://forms.example.org"], actions: ["read", "fill"], path_prefixes: ["/my/"] }
      } } }));
    return path;
  }
  const site = new URL("https://forms.yandex.ru/u/abc/");

  it("покрывает любой публичный сайт только в вызове без сеанса входа", () => {
    const policy = readBrowserPolicy(browserFixture(["browser:read", "browser:act"]));
    expect(policy.allowed("mcp:snarkbridge-chatgpt", site, "submit", { session: false })).toBe(true);
    expect(policy.allowed("mcp:snarkbridge-chatgpt", site, "submit", { session: true })).toBe(false);
    expect(policy.allowed("mcp:snarkbridge-chatgpt", site, "submit")).toBe(false); // неизвестный контекст не расширяет
    expect(policy.allowed("mcp:snarkbridge-chatgpt", site, "upload", { session: false })).toBe(false);
    expect(policy.allowed("mcp:snarkbridge-chatgpt", new URL("ftp://forms.yandex.ru/x"), "read", { session: false })).toBe(false);
  });
  it("«*» без public_only и чужой клиент ничего не открывают; вход в аккаунт — только точной записью", () => {
    const policy = readBrowserPolicy(browserFixture(["browser:read", "browser:act"]));
    expect(policy.allowed("mcp:snarkbridge-other", site, "read", { session: false })).toBe(false);
    expect(policy.allowed("mcp:snarkbridge-nobody", site, "read", { session: false })).toBe(false);
    expect(policy.allowed("mcp:snarkbridge-chatgpt", new URL("https://forms.example.org/my/form"), "fill", { session: true })).toBe(true);
    expect(policy.allowed("mcp:snarkbridge-chatgpt", new URL("https://forms.example.org/other"), "fill", { session: true })).toBe(false);
    expect(policy.permissions("forms.yandex.ru")).toEqual([]); // плитка Мастерской показывает только точные записи
  });
  it("без права browser:act у клиента моста действия не разрешаются", () => {
    const policy = readBrowserPolicy(browserFixture(["browser:read"]));
    expect(policy.allowed("mcp:snarkbridge-chatgpt", site, "read", { session: false })).toBe(true);
    expect(policy.allowed("mcp:snarkbridge-chatgpt", site, "fill", { session: false })).toBe(false);
  });
});

describe("профили commit SnarkBridge", () => {
  it("stores the policy without rewriting access permissions, prevents stale writes and supports virtual-memory-sized limits", () => {
    const f = fixture();
    const before = readBridgeResourceProfiles(f.path);
    expect(before.policy).toEqual({});
    const policy = { default: { profile: "custom", limit_mib: 96 * 1024 } };
    const saved = saveBridgeResourceProfiles({ revision: before.revision, policy }, f.path);
    expect(readBridgeResourceProfiles(f.path).policy.default).toEqual(policy.default);
    expect(readBridgePolicy(f.path).clients[0]).toMatchObject({ id: "chatgpt", accessLevel: 2 });
    expect(() => saveBridgeResourceProfiles({ revision: before.revision, policy }, f.path)).toThrow(/изменились/);
    expect(() => saveBridgeResourceProfiles({ revision: saved.revision, policy: { default: { profile: "unlimited", limit_mib: 5 } } }, f.path)).toThrow(/Числовой лимит/);
    expect(() => saveBridgeResourceProfiles({ revision: saved.revision, policy: { workflows: { arbitrary: { profile: "ai" } } } }, f.path)).toThrow(/Нет штатного/);
  });

  it.skipIf(process.platform !== "win32")("matches an existing application by canonical path and rejects dangerous environment names", () => {
    const f = fixture();
    const { revision } = readBridgeResourceProfiles(f.path);
    const executable = process.execPath;
    const rule = { profile: "ai", allowed_env: ["TELA_MODELS", "comfyui_models"] };
    expect(() => saveBridgeResourceProfiles({ revision, policy: { applications: { [executable]: { ...rule, allowed_env: ["PATH"] } } } }, f.path)).toThrow(/защищена/);
    const saved = saveBridgeResourceProfiles({ revision, policy: { applications: { [executable]: rule } } }, f.path);
    expect(Object.values(saved.policy.applications ?? {})).toEqual([{ profile: "ai", allowed_env: ["TELA_MODELS", "COMFYUI_MODELS"] }]);
  });
});
