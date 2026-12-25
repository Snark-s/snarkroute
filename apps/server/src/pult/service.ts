import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentOpsDataDirectory } from "../agent-ops/ledger-instance";
import { localServicePort } from "../services/local-service-endpoints";
import { newPultKey, pultKeys, sha256 } from "./crypto";

/** D-37: the owner's switch of the remote panel, its key and its companion process. */
export const PULT_URL = process.env.PULT_URL?.trim() || "https://kozintcev.ru/pult/";
const SSH_HOST = process.env.PULT_SSH_HOST?.trim() || "beget-wp";
const STORE = "$HOME/public_html/pult/box";
/** Same line as in deploy/pult/api.php: a direct request to a mailbox file ends here. */
const GUARD = "<?php exit; ?>";

export type PultDeps = { directory: string; remote: (script: string, input: string) => Promise<void>; launch: (directory: string, instance: string) => void };

function ssh(script: string, input: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", SSH_HOST, script], { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    let error = "";
    const timer = setTimeout(() => child.kill(), 45_000);
    child.stderr.on("data", chunk => { error += chunk; });
    child.once("error", reason => { clearTimeout(timer); reject(reason); });
    child.once("close", code => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(`Бегет не принял настройку пульта: ${error.trim().split("\n").at(-1)?.slice(0, 200) || `код ${code}`}`)); });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

function launchCompanion(directory: string, instance: string): void {
  const log = openSync(join(directory, "agent.log"), "w");
  try {
    // Detached: the companion must outlive the server it may have to restart. It starts no console programs itself.
    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL("./agent.ts", import.meta.url))], { detached: true, windowsHide: true, stdio: ["ignore", log, log],
      env: { ...process.env, PULT_SETUP: JSON.stringify({ directory, instance, url: PULT_URL, ports: { server: localServicePort("snarkroute"), launcher: localServicePort("launcher_control"), bridge: localServicePort("snarkbridge_mcp") } }) } });
    child.on("error", error => console.error("[pult]", error.message));
    child.unref();
  } finally { closeSync(log); }
}

export class PultService {
  private busy: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: PultDeps) {}
  private get keyFile() { return join(this.deps.directory, "pult.key"); }
  private get folder() { return join(this.deps.directory, "pult"); }
  private key() { return readFile(this.keyFile, "utf8").then(text => text.trim() || undefined, () => undefined); }
  private serial<T>(run: () => Promise<T>): Promise<T> { const next = this.busy.then(run, run); this.busy = next.catch(() => undefined); return next; }

  async status() { return { enabled: Boolean(await this.key()), url: PULT_URL }; }
  /** The link is the key itself: only an owner's explicit press returns it. */
  async link() { const key = await this.key(); if (!key) throw new Error("Пульт выключен."); return `${PULT_URL}#k=${key}`; }

  /** A new key makes every older link useless at once, on the hosting and here. */
  enable() {
    return this.serial(async () => {
      const key = newPultKey(), keys = await pultKeys(key);
      await this.deps.remote(`test -f "${STORE}/.htaccess" && cat > "${STORE}/auth.new.php" && mv -f "${STORE}/auth.new.php" "${STORE}/auth.php" && rm -f "${STORE}/mail.php"`,
        `${GUARD}${JSON.stringify({ client: sha256(keys.client), agent: sha256(keys.agent) })}`);
      await mkdir(this.folder, { recursive: true });
      await writeFile(this.keyFile, key, { mode: 0o600 });
      await this.restartCompanion();
      return this.link();
    });
  }

  disable() {
    return this.serial(async () => {
      // Home first: even if the hosting is unreachable, nobody here listens any more.
      await rm(this.keyFile, { force: true });
      await mkdir(this.folder, { recursive: true });
      await writeFile(join(this.folder, "instance"), "off");
      await this.deps.remote(`rm -f "${STORE}/auth.php" "${STORE}/mail.php"`, "");
    });
  }

  /** After every server start: the newest code with the current launcher token replaces the previous companion. */
  start() { return this.serial(async () => { if (await this.key()) await this.restartCompanion(); }); }

  private async restartCompanion() {
    if (!process.env.SNARKROUTE_LAUNCHER_TOKEN) throw new Error("Пульт работает, когда SnarkRoute запущен из Мастерской.");
    mkdirSync(this.folder, { recursive: true });
    const instance = randomUUID();
    await writeFile(join(this.folder, "instance"), instance);
    this.deps.launch(this.folder, instance);
  }
}

let shared: PultService | undefined;
export function pultService(): PultService { return shared ??= new PultService({ directory: agentOpsDataDirectory(), remote: ssh, launch: launchCompanion }); }
