import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrowserBoundaryError, siteStorage, type Storage } from "./actions";

export type Session = { id: string; host: string; account: string; loginUrl: string; version: 1; revision: string; status: "active" | "expired"; signedInAt: string; usedAt?: string };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function protectedData(operation: "Protect" | "Unprotect" | "Acl", input: Buffer): Promise<Buffer> {
  if (process.platform !== "win32") throw new BrowserBoundaryError("external_barrier", "Сохранённые входы требуют Windows DPAPI.");
  const script = operation === "Acl" ? `
    $ErrorActionPreference = 'Stop'
    $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    [IO.Directory]::SetAccessControl($p, $acl)
  ` : `
    $ErrorActionPreference = 'Stop'
    $null = [Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $out = [Security.Cryptography.ProtectedData]::${operation}($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($out))
  `;
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const output: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), 15_000);
    child.stdout.on("data", chunk => output.push(chunk));
    child.stdin.on("error", () => child.kill());
    child.on("error", () => { clearTimeout(timer); reject(new Error("Windows DPAPI недоступен.")); });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Операция Windows ${operation} завершилась с кодом ${code}.`));
      else resolve(Buffer.from(Buffer.concat(output).toString("ascii"), "base64"));
    });
    child.stdin.end(input.toString("base64"));
  });
}

async function atomicWrite(file: string, content: string | Buffer) {
  const temp = file + "." + randomUUID() + ".tmp";
  try { await writeFile(temp, content, { flag: "wx", mode: 0o600 }); await rename(temp, file); }
  finally { await rm(temp, { force: true }).catch(() => undefined); }
}

export class SessionStore {
  private tail: Promise<unknown> = Promise.resolve();
  private initialized?: Promise<unknown>;
  readonly directory: string;
  constructor(dataDir: string) { this.directory = join(dataDir, "sessions"); }

  prepare() {
    this.initialized ??= (async () => {
      await mkdir(this.directory, { recursive: true });
      await protectedData("Acl", Buffer.from(this.directory, "utf8"));
    })().catch(error => { this.initialized = undefined; throw error; });
    return this.initialized;
  }

  private file(id: string, extension: "json" | "bin") {
    if (!uuid.test(id)) throw new BrowserBoundaryError("blocked_by_policy", "Неизвестный сеанс.");
    return join(this.directory, id + "." + extension);
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => undefined);
    return next;
  }

  async metadata(id: string): Promise<Session> {
    const file = this.file(id, "json");
    const raw = await readFile(file, "utf8").catch(() => { throw new BrowserBoundaryError("blocked_by_policy", "Сеанс недоступен."); });
    try {
      const meta = JSON.parse(raw) as Session;
      if (meta.version !== 1 || meta.id !== id || !uuid.test(meta.revision) || new URL(meta.loginUrl).hostname !== meta.host) throw new Error();
      const { host, account, loginUrl, version, revision, status, signedInAt, usedAt } = meta;
      return { id, host, account, loginUrl, version, revision, status, signedInAt, usedAt };
    } catch { throw new BrowserBoundaryError("session_corrupt", "Метаданные сеанса повреждены."); }
  }

  async list(): Promise<Session[]> {
    const entries = await readdir(this.directory).catch(error => { if (error.code === "ENOENT") return []; throw error; });
    const result = await Promise.all(entries.filter(file => file.endsWith(".json") && uuid.test(file.slice(0, -5)))
      .map(file => this.metadata(file.slice(0, -5)).catch(() => undefined)));
    return result.filter((entry): entry is Session => Boolean(entry));
  }

  async load(id: string) {
    return this.serialize(async () => {
      await this.prepare();
      const meta = await this.metadata(id);
      if (meta.status === "expired") throw new BrowserBoundaryError("session_expired", "Владелец должен войти повторно.");
      try {
        const clear = await protectedData("Unprotect", await readFile(this.file(id, "bin")));
        try {
          const { state, revision } = JSON.parse(clear.toString("utf8")) as { state: Storage; revision: string };
          if (revision !== meta.revision) throw new Error();
          return { meta, state: siteStorage(state, meta.host) };
        } finally { clear.fill(0); }
      } catch { throw new BrowserBoundaryError("session_corrupt", "Состояние сеанса не удалось расшифровать."); }
    });
  }

  save(meta: Session, state: Storage, priorRevision?: string) {
    return this.serialize(async () => {
      try {
        await this.prepare();
        if (priorRevision && (await this.metadata(meta.id)).revision !== priorRevision) throw new Error();
        const safeState = siteStorage(state, meta.host);
        const clear = Buffer.from(JSON.stringify({ revision: meta.revision, state: safeState }));
        let encrypted;
        try { encrypted = await protectedData("Protect", clear); } finally { clear.fill(0); }
        const target = this.file(meta.id, "bin");
        const backup = await readFile(target).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
        await atomicWrite(target, encrypted);
        try { await atomicWrite(this.file(meta.id, "json"), JSON.stringify(meta)); }
        catch (error) {
          if (backup) await atomicWrite(target, backup);
          else await rm(target, { force: true });
          throw error;
        }
      } catch (cause) {
        const error = new BrowserBoundaryError("session_write_failed", "Не удалось записать защищённый сеанс.");
        throw Object.assign(error, { cause });
      }
    });
  }

  expire(meta: Session) {
    return this.serialize(async () => {
      const current = await this.metadata(meta.id);
      if (current.revision === meta.revision) await atomicWrite(this.file(meta.id, "json"), JSON.stringify({ ...current, status: "expired" }));
    });
  }

  forget(id: string) {
    return this.serialize(async () => {
      await this.metadata(id);
      await rm(this.file(id, "json"));
      await rm(this.file(id, "bin"), { force: true });
    });
  }
}
