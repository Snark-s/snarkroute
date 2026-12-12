import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const home = process.env.FREEHAND_WORKSHOP_HOME || "Y:/Приложения/Freehand";
const image = "snarkroute-freehand:0.1.4";
const scripts = { build: "Build.cmd", login: "Login.cmd", open: "Freehand.cmd" } as const;
export type FreehandAction = keyof typeof scripts;

function dockerProbe(args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    execFile("docker.exe", args, { timeout: 5000, windowsHide: true }, error => resolve(!error));
  });
}
export async function freehandStatus() {
  const installed = Object.values(scripts).every(file => existsSync(join(home, file))) && existsSync(join(home, "Dockerfile"));
  if (!installed) return { installed, dockerReady: false, imageReady: false };
  const dockerReady = await dockerProbe(["version", "--format", "{{.Server.Version}}"]);
  const imageReady = dockerReady && await dockerProbe(["image", "inspect", image]);
  return { installed, dockerReady, imageReady };
}
export async function openFreehand(action: FreehandAction) {
  if (!Object.prototype.hasOwnProperty.call(scripts, action)) throw new Error("Unknown Freehand action");
  const status = await freehandStatus();
  if (!status.installed) throw new Error("Freehand launch files not installed");
  if (action !== "build" && !status.imageReady) throw new Error("Prepare the Docker image first");
  const script = join(home, scripts[action]);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("cmd.exe", ["/d", "/c", "start", "", script], { cwd: home, detached: true, stdio: "ignore", windowsHide: false });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
