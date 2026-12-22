import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { localServiceHome } from "./local-service-endpoints";

/**
 * B3: the owner manages SnarkBridge policy from the Workshop instead of a local CLI.
 * Only two things are editable: a client's access level (D-02, 0..3) and whether level 3 also
 * applies through the OpenAI tunnel. Approvals are one-use, bound to the exact request digest the
 * bridge recorded, and expire; the bridge picks policy changes up without a restart.
 */
export type BridgeClientView = { id: string; accessLevel: number; level3ViaTunnel: boolean; scopes: number; roots: number };
export type BridgePending = { digest: string; client: string; operation: string; summary: string; reason: string; channel?: string; at: string };

const DIGEST = /^[0-9a-f]{64}$/;
const APPROVAL_TTL_S = 600;

export function bridgeConfigPath(home = localServiceHome("snarkbridge")): string {
  if (!home) throw new Error("SnarkBridge не зарегистрирован в реестре служб.");
  return join(home, "bridge-config.json");
}

function readConfig(path: string): any {
  const config = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
  if (config.schema_version !== 1 || typeof config.clients !== "object" || typeof config.state_dir !== "string") throw new Error("Политика SnarkBridge повреждена.");
  return config;
}

export type BrowserPermission = "read" | "fill" | "submit" | "upload";
/** public_only (D-29): with origins ["*"] the rule covers any public site, but never a call that uses a saved login
 *  session — an account still needs its own record with the exact origin. The SSRF guard keeps private addresses out. */
type BrowserRule = { clients?: string[]; origins?: string[]; actions?: string[]; path_prefixes?: string[]; public_only?: boolean };
export type BrowserCallContext = { session: boolean };

export function readBrowserPolicy(path = bridgeConfigPath()) {
  const config = readConfig(path);
  const browser = config.browser;
  if (!browser?.work_policies || Array.isArray(browser.work_policies) || typeof browser.work_policies !== "object") throw new Error("Таблица полномочий браузера недоступна.");
  const categories = JSON.parse(readFileSync(join(dirname(path), "protected-categories.json"), "utf8")) as Record<string, unknown>;
  if (categories.version !== 1 || typeof categories.protected !== "string" || !categories.protected || typeof categories.privateField !== "string" || !categories.privateField) {
    throw new Error("Общие защищённые категории браузера недоступны.");
  }
  const rules = Object.values(browser.work_policies) as BrowserRule[];
  const includes = (values: unknown, value: string) => Array.isArray(values) && values.includes(value);
  // A wildcard counts only when the caller states there is no session; unknown context never widens.
  const originMatches = (rule: BrowserRule, origin: string, context?: BrowserCallContext) => includes(rule.origins, origin)
    || rule.public_only === true && includes(rule.origins, "*") && context?.session === false;
  function allowed(client: string, url: URL, action: BrowserPermission, context?: BrowserCallContext) {
    if (!client || /^task:|^mcp:(?:unknown-client|initializing)$/.test(client) || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return false;
    const bridge = /^(?:mcp:)?snarkbridge-([a-zA-Z0-9_.-]+)$/.exec(client);
    if (bridge) {
      const scopes = config.clients[bridge[1]]?.scopes;
      if (!includes(scopes, action === "read" ? "browser:read" : "browser:act") && !includes(scopes, "*")) return false;
    }
    const identities = bridge ? [client, "snarkbridge-" + bridge[1], bridge[1]] : [client];
    // An encoded path delimiter can have different meanings in Chromium and at the destination.
    if (/%(?:2f|5c|00|25)/i.test(url.pathname)) return false;
    const pathname = decodeURIComponent(url.pathname);
    return rules.some(rule => rule && identities.some(id => includes(rule.clients, id)) && originMatches(rule, url.origin, context)
      && includes(rule.actions, action) && Array.isArray(rule.path_prefixes)
      && rule.path_prefixes.some(prefix => typeof prefix === "string" && prefix.startsWith("/") &&
        (pathname === prefix.replace(/\/$/, "") || pathname.startsWith(prefix.replace(/\/$/, "") + "/"))));
  }
  return { allowed, protectedPattern: new RegExp(categories.protected, "i"), privateFieldPattern: new RegExp(categories.privateField, "i"),
    permissions(host: string) {
      return rules.flatMap(rule => rule?.origins?.flatMap(origin => {
        try {
          const url = new URL(origin);
          if (url.hostname !== host || url.origin !== origin || !Array.isArray(rule.path_prefixes)) return [];
          return rule.path_prefixes.flatMap(path => typeof path !== "string" || !path.startsWith("/") ? [] :
            (rule.clients ?? []).map(client => ({
              client, path, actions: (["read", "fill", "submit", "upload"] as const).filter(action =>
                allowed(client.includes(":") || client.startsWith("snarkbridge-") ? client : "snarkbridge-" + client, new URL(path, url), action)),
            })).filter(rule => rule.actions.length > 0));
        } catch { return []; }
      }) ?? []);
    }
  };
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, path);
}

export function readBridgePolicy(path = bridgeConfigPath()) {
  const config = readConfig(path);
  const clients: BridgeClientView[] = Object.entries(config.clients as Record<string, any>).map(([id, client]) => ({
    id, accessLevel: Number(client.access_level ?? 1), level3ViaTunnel: client.level3_via_tunnel === true,
    scopes: Array.isArray(client.scopes) ? client.scopes.length : 0, roots: Array.isArray(client.roots) ? client.roots.length : 0
  }));
  return { clients, localListenerPort: config.local_listener?.port ?? null };
}

export function setBridgeClientLevel(id: string, change: { accessLevel?: number; level3ViaTunnel?: boolean }, path = bridgeConfigPath()) {
  const config = readConfig(path);
  const client = config.clients?.[id];
  if (!client) throw new Error(`Нет клиента моста ${id}.`);
  if (change.accessLevel !== undefined) {
    if (!Number.isInteger(change.accessLevel) || change.accessLevel < 0 || change.accessLevel > 3) throw new Error("Уровень клиента моста — целое число от 0 до 3 (4 — только владелец).");
    client.access_level = change.accessLevel;
  }
  if (change.level3ViaTunnel !== undefined) {
    if (typeof change.level3ViaTunnel !== "boolean") throw new Error("level3ViaTunnel — да или нет.");
    client.level3_via_tunnel = change.level3ViaTunnel;
  }
  writeAtomic(path, `${JSON.stringify(config, null, 2)}`);
  return readBridgePolicy(path).clients.find(item => item.id === id)!;
}

function stateDir(path: string): string { return readConfig(path).state_dir; }
export const bridgeStateDir = (path = bridgeConfigPath()): string => stateDir(path);

const resourceProfiles = ["light", "standard", "ai", "unlimited", "custom"] as const;
type ResourceProfile = { profile: typeof resourceProfiles[number]; limit_mib?: number };
type ApplicationProfile = Partial<ResourceProfile> & { allowed_env?: string[] };
type ResourcePolicy = {
  default?: ResourceProfile;
  applications?: Record<string, ApplicationProfile>;
  workflows?: Record<string, ResourceProfile>;
};
const blockedLaunchEnvironment = /^(?:PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|NODE_OPTIONS|NODE_PATH|ENV|BASH_ENV|PSMODULEPATH|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|CLASSPATH|GIT_CONFIG|GIT_SSH|GIT_SSH_COMMAND)$|^(?:LD_|DYLD_|SNARKBRIDGE_|GIT_CONFIG_)|(?:^|_)(?:PASSWORD|PASSWD|SECRET|TOKEN|CREDENTIALS?|AUTH|AUTHORIZATION|COOKIE|API_KEY|PRIVATE_KEY|ACCESS_KEY)(?:_|$)/i;

function resourceObject(value: unknown, keys?: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Ожидался объект настроек профиля.");
  const fields = Object.keys(value);
  if (keys && fields.some(key => !keys.includes(key))) throw new Error("Неизвестное поле в настройках профиля.");
  return value as Record<string, unknown>;
}

function resourceProfile(value: Record<string, unknown>): ResourceProfile {
  const profile = resourceProfiles.find(name => name === value.profile);
  if (!profile) throw new Error("Выбери профиль памяти.");
  if (profile === "custom") {
    const limit = value.limit_mib;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit >= 2 ** 43) {
      throw new Error("Лимит commit должен быть целым положительным числом МиБ.");
    }
    return { profile, limit_mib: limit };
  }
  if (value.limit_mib !== undefined) throw new Error("Числовой лимит доступен для пользовательского профиля.");
  return { profile };
}

function validateResourcePolicy(body: unknown, workflows: object): ResourcePolicy {
  const input = resourceObject(body, ["default", "applications", "workflows"]);
  const applications: NonNullable<ResourcePolicy["applications"]> = {};
  const workflowProfiles: NonNullable<ResourcePolicy["workflows"]> = Object.create(null);
  const policy: ResourcePolicy = { applications, workflows: workflowProfiles };
  if (input.default !== undefined) policy.default = resourceProfile(resourceObject(input.default, ["profile", "limit_mib"]));
  const apps = Object.entries(resourceObject(input.applications ?? {}));
  const flows = Object.entries(resourceObject(input.workflows ?? {}));
  if (apps.length > 128 || flows.length > 128) throw new Error("Слишком много индивидуальных профилей.");
  const paths = new Set<string>();
  for (const [path, value] of apps) {
    if (!/^[A-Za-z]:[\\/][^\x00-\x1f]*\.(?:exe|com)$/i.test(path) || path.length > 2048) throw new Error("Укажи полный путь к EXE или COM.");
    const resolved = realpathSync.native(win32.normalize(path));
    if (!statSync(resolved).isFile() || !/\.(?:exe|com)$/i.test(resolved)) throw new Error("Исполняемый файл не найден.");
    const normalized = resolved.toLowerCase();
    if (paths.has(normalized)) throw new Error("Для приложения уже задан профиль.");
    paths.add(normalized);
    const rule = resourceObject(value, ["profile", "limit_mib", "allowed_env"]);
    const names = rule.allowed_env ?? [];
    if (!Array.isArray(names) || names.length > 32 || names.some(name => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))) {
      throw new Error("Укажи до 32 имён переменных окружения без значений.");
    }
    if (names.some(name => blockedLaunchEnvironment.test(name))) throw new Error("Переменная окружения защищена политикой SnarkBridge.");
    if (rule.profile === undefined && (rule.limit_mib !== undefined || !names.length)) throw new Error("Выбери профиль или добавь разрешённые переменные.");
    applications[resolved] = { ...(rule.profile === undefined ? {} : resourceProfile(rule)), allowed_env: [...new Set<string>(names.map(name => name.toUpperCase()))] };
  }
  for (const [name, value] of flows) {
    if (!Object.hasOwn(workflows, name)) throw new Error(`Нет штатного рабочего процесса «${name}».`);
    workflowProfiles[name] = resourceProfile(resourceObject(value, ["profile", "limit_mib"]));
  }
  return policy;
}

function resourcePolicyRevision(policy: ResourcePolicy) {
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex");
}

export function readBridgeResourceProfiles(path = bridgeConfigPath()) {
  const config = readConfig(path);
  const policy: ResourcePolicy = config.runtime?.resource_profiles ?? {};
  const directory = join(config.state_dir, "runtime", "live-memory");
  const processes: unknown[] = [];
  if (existsSync(directory)) {
    for (const file of readdirSync(directory)) {
      if (!/^[0-9a-f]{32}\.json$/.test(file)) continue;
      try {
        const sample = JSON.parse(readFileSync(join(directory, file), "utf8"));
        const age = Date.now() - Date.parse(sample.memory?.sampled_at);
        if (sample.id !== file.slice(0, -5) || typeof sample.resolved_executable !== "string" || !(age >= 0 && age < 12_000)) continue;
        processes.push({ id: sample.id, pid: sample.pid, executable: sample.resolved_executable, workflow: sample.workflow,
          profile: sample.resource_profile?.profile, source: sample.resource_profile?.source,
          job: sample.memory?.job, process: sample.memory?.process, parent: sample.memory?.parent_job,
          inheritedJob: sample.memory?.child_inherited_job });
      } catch { /* The corresponding Windows process may have just exited. */ }
    }
  }
  const applications = Object.entries(config.executables ?? {}).flatMap(([alias, value]) => {
    const spec = value as { path?: string; max_memory_bytes?: number };
    return typeof spec.path === "string" ? [{ alias, path: spec.path, legacyLimit: spec.max_memory_bytes }] : [];
  });
  return { policy, revision: resourcePolicyRevision(policy), processes, applications, workflows: Object.keys(config.trusted_workflows ?? {}) };
}

export function saveBridgeResourceProfiles(body: unknown, path = bridgeConfigPath()) {
  const update = resourceObject(body, ["revision", "policy"]);
  const config = readConfig(path);
  const previous = config.runtime?.resource_profiles ?? {};
  if (update.revision !== resourcePolicyRevision(previous)) throw new Error("Настройки уже изменились. Обнови список профилей перед сохранением.");
  const policy = validateResourcePolicy(update.policy, config.trusted_workflows ?? {});
  config.runtime = { ...config.runtime, resource_profiles: policy };
  writeAtomic(path, `${JSON.stringify(config, null, 2)}\n`);
  return readBridgeResourceProfiles(path);
}

export function listBridgePending(path = bridgeConfigPath()): BridgePending[] {
  const folder = join(stateDir(path), "pending");
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).flatMap(name => {
    try {
      const item = JSON.parse(readFileSync(join(folder, name), "utf8"));
      return [{ digest: item.digest, client: item.client, operation: item.operation, summary: String(item.summary ?? "").slice(0, 2000), reason: item.reason, channel: item.channel, at: item.at }];
    } catch { return []; }
  }).sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

export function decideBridgePending(digest: string, decision: "approve" | "reject", path = bridgeConfigPath(), nowS = Date.now() / 1000) {
  if (!DIGEST.test(digest)) throw new Error("Неверный идентификатор запроса.");
  const pendingPath = join(stateDir(path), "pending", `${digest}.json`);
  if (!existsSync(pendingPath)) throw new Error("Такого ожидающего запроса нет (уже решён или не поступал).");
  const item = JSON.parse(readFileSync(pendingPath, "utf8"));
  if (item.digest !== digest) throw new Error("Запись ожидающего запроса повреждена.");
  if (decision === "reject") { unlinkSync(pendingPath); return { decision, digest }; }
  const approvalId = randomBytes(16).toString("hex");
  writeAtomic(join(stateDir(path), "approvals", `${approvalId}.json`), JSON.stringify({ client: item.client, operation: item.operation, digest, expires: nowS + APPROVAL_TTL_S }));
  return { decision, digest, approvalId, expiresInSeconds: APPROVAL_TTL_S, next: "Агент повторяет тот же запрос — он пройдёт один раз." };
}
