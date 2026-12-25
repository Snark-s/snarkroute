import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execute, snapshot, type Deps, type Local, type Outcome } from "./commands";
import { open, pultKeys, seal, type PultKeys } from "./crypto";

/**
 * D-37: the small companion process of the remote panel. It only makes outgoing HTTPS requests to the mailbox on the
 * hosting, so no port of the home computer is opened. It lives apart from SnarkRoute on purpose: a hung or dead server
 * can then still be restarted from the phone. Every server start replaces it, so it always runs merged code.
 */
export type Mailbox = (body: unknown) => Promise<{ ok: boolean; now: number; viewerAt: number; commands: Array<{ id: string; blob: string; at: number }> }>;
type Record_ = { state: "started" | "done"; pid: number; at: number; outcome?: Outcome };
export type AgentOptions = { keys: PultKeys; mailbox: Mailbox; deps: Deps; journal: string; superseded: () => Promise<boolean>; log?: (line: string) => void; pid?: number; alive?: (pid: number) => boolean };

const ID = /^[a-f0-9]{32}$/;
const UNKNOWN_AFTER_MS = 15 * 60_000;
const processAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export class PultAgent {
  private done: Array<{ id: string; blob: string }> = [];
  private snapshotAt = 0;
  private viewerAt = 0;
  private hostNow = 0;
  constructor(private readonly options: AgentOptions) {}

  private file(id: string) { return join(this.options.journal, `${id}.json`); }

  /** Claimed by creating the file, so a command runs at most once whatever restarts in between. */
  private async claim(id: string): Promise<Outcome | "mine" | "wait"> {
    const { deps, pid = process.pid, alive = processAlive } = this.options;
    try { await writeFile(this.file(id), JSON.stringify({ state: "started", pid, at: deps.now() } satisfies Record_), { flag: "wx" }); return "mine"; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const saved = await readFile(this.file(id), "utf8").then(text => JSON.parse(text) as Record_).catch(() => undefined);
    if (saved?.state === "done" && saved.outcome) return saved.outcome;
    if (saved && saved.pid !== pid && alive(saved.pid) && deps.now() - saved.at < UNKNOWN_AFTER_MS) return "wait";
    return { ok: false, text: "Команда прервалась, исход неизвестен. Сама она не повторится: проверь состояние." };
  }

  async handle(command: { id: string; blob: string }): Promise<Outcome | undefined> {
    const { keys, deps, pid = process.pid } = this.options;
    if (!ID.test(command.id)) return undefined;
    let input: { id?: unknown; cmd?: unknown; args?: unknown; exp?: unknown };
    try { input = await open(keys, command.blob, `cmd:${command.id}`) as typeof input; }
    catch { return { ok: false, text: "Команда не расшифровалась и отброшена." }; }
    if (input.id !== command.id || typeof input.cmd !== "string") return { ok: false, text: "Команда повреждена и отброшена." };
    const claim = await this.claim(command.id);
    if (claim === "wait") return undefined;
    if (claim !== "mine") return claim;
    // Phone and home clocks both follow the hosting's clock.
    const now = this.hostNow || deps.now() / 1000;
    const outcome = typeof input.exp !== "number" || input.exp < now || input.exp > now + 25 * 3600
      ? { ok: false, text: "Команда устарела, пока дома не было связи. Отправь ещё раз." }
      : await execute(input.cmd, input.args, command.id, deps);
    await writeFile(this.file(command.id), JSON.stringify({ state: "done", pid, at: deps.now(), outcome } satisfies Record_));
    this.options.log?.(`${input.cmd}: ${outcome.ok ? "выполнено" : "отказ"}`);
    return outcome;
  }

  /** One exchange with the mailbox. Returns the pause before the next one. */
  async step(): Promise<number> {
    const { deps, keys, mailbox } = this.options, watched = () => this.hostNow - this.viewerAt < 90;
    const due = deps.now() - this.snapshotAt >= (watched() ? 10_000 : 5 * 60_000);
    const picture = due ? await seal(keys, await snapshot(deps), "snap") : undefined;
    const sent = this.done.slice(0, 50);
    const reply = await mailbox({ action: "poll", done: sent, ...(picture ? { snapshot: picture } : {}) });
    if (picture) this.snapshotAt = deps.now();
    this.done = this.done.filter(item => !sent.includes(item));
    this.hostNow = reply.now; this.viewerAt = reply.viewerAt;
    for (const command of reply.commands) {
      if (this.done.some(item => item.id === command.id) || sent.some(item => item.id === command.id)) continue;
      const outcome = await this.handle(command);
      if (outcome) { this.done.push({ id: command.id, blob: await seal(keys, outcome, `res:${command.id}`) }); this.snapshotAt = 0; }
    }
    return this.done.length ? 0 : watched() ? 3000 : 20_000;
  }

  async run(): Promise<void> {
    let failures = 0;
    await mkdir(this.options.journal, { recursive: true });
    await prune(this.options.journal, this.options.deps.now()).catch(() => undefined);
    while (true) {
      // Asked before the mailbox too: a switched-off panel takes no more commands even if the hosting still has them.
      if (!this.done.length && await this.options.superseded()) return;
      let pause: number;
      try { pause = await this.step(); failures = 0; }
      catch (error) {
        failures += 1; pause = Math.min(300_000, 5000 * 2 ** Math.min(failures, 6));
        if (failures === 1 || failures % 20 === 0) this.options.log?.(`нет связи с почтовым ящиком: ${error instanceof Error ? error.message : String(error)}`);
      }
      // A replaced companion first hands over the result of the restart that replaced it.
      if (failures > 3 && await this.options.superseded()) return;
      if (pause) await this.options.deps.sleep(pause);
    }
  }
}

async function prune(directory: string, now: number) {
  for (const name of await readdir(directory)) { const path = join(directory, name); if (now - (await stat(path)).mtimeMs > 7 * 24 * 3600_000) await unlink(path); }
}

export function localClient(ports: { server: number; launcher: number; bridge: number }, token: string): Local {
  return async (target, method, path, body, timeoutMs = 20_000) => {
    const response = await fetch(`http://127.0.0.1:${ports[target]}${path}`, { method, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { ...(target === "bridge" ? {} : { Authorization: `Bearer ${token}` }), ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => ({})) };
  };
}

export function httpMailbox(url: string, pass: string): Mailbox {
  return async body => {
    const response = await fetch(new URL("api.php", url), { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "Content-Type": "application/json", "X-Pult-Token": pass }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json() as Awaited<ReturnType<Mailbox>>;
  };
}

async function main() {
  const setup = JSON.parse(process.env.PULT_SETUP ?? "{}") as { directory: string; instance: string; url: string; ports: { server: number; launcher: number; bridge: number } };
  const token = process.env.SNARKROUTE_LAUNCHER_TOKEN;
  if (!token || !setup.directory) throw new Error("Пульт запускает только сервер Мастерской.");
  const keys = await pultKeys((await readFile(join(setup.directory, "..", "pult.key"), "utf8")).trim());
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
  log(`пульт на связи, pid ${process.pid}`);
  await new PultAgent({ keys, log, journal: join(setup.directory, "journal"), mailbox: httpMailbox(setup.url, keys.agent),
    deps: { local: localClient(setup.ports, token), now: Date.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) },
    superseded: async () => (await readFile(join(setup.directory, "instance"), "utf8").catch(() => "")).trim() !== setup.instance }).run();
  log("пульт сменила новая копия");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
