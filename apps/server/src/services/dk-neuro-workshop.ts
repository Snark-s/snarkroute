import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const home = "Y:/Приложения/DK-Neuro";
const image = "snarkroute-dk-neuro:1.0.0";
const container = "snarkroute-dk-neuro";
const url = "http://127.0.0.1:5187/";
const commit = "a6bbc0c1bb083f17982f34f6776b91dc3ef687de";
function docker(args: string[], timeout = 8000): Promise<string> {
  return new Promise((resolve, reject) => execFile("docker.exe", args, { timeout, windowsHide: true, encoding: "utf8", maxBuffer: 65536 }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
}
async function health() {
  try {
    const response = await fetch(url + "health", { signal: AbortSignal.timeout(1500), redirect: "error" });
    const result = await response.json();
    return response.ok && result.app === "dk-neuro" && result.upstream === commit && result.backend === false;
  } catch { return false; }
}
export async function dkNeuroStatus() {
  const installed = existsSync(join(home, "Dockerfile")) && existsSync(join(home, "frontend", "package-lock.json"));
  const running = await health();
  const imageReady = installed && await docker(["image", "inspect", "--format", "{{.Id}}", image]).then(Boolean, () => false);
  return { installed, imageReady, running, url, commit, mode: "browser-demo", backend: false, note: "Локальная визуализация: demo/simulation; собственный GGUF только в браузере. Native Bridge не подключён." };
}
let starting: Promise<unknown> | undefined;
export async function startDkNeuro() {
  if (starting) return starting;
  const run = async () => {
    if (await health()) return { ok: true, url, alreadyRunning: true };
    await docker(["image", "inspect", "--format", "{{.Id}}", image]);
    // Never remove or stop an existing container or process occupying the port.
    await docker(["run", "-d", "--name", container, "--rm", "--pull=never", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--read-only", "--memory=256m", "--cpus=1", "--pids-limit=64", "-p", "127.0.0.1:5187:8080", image], 20000);
    for (let n = 0; n < 10; n++) {
      if (await health()) return { ok: true, url };
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error("Контейнер запущен, но проверка готовности DK NEURO не прошла.");
  };
  starting = run();
  try { return await starting; } finally { starting = undefined; }
}
