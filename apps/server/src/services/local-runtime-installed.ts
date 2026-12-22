import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { autonomousApps, isAutonomousAppId } from "./autonomous-apps";
import { bonsaiRuntimeConfig } from "./bonsai-local";
import { flux3WorkerConfig } from "./flux3-native-local";
import { localUpscaleRuntimeConfig } from "./local-upscale-local";
import { qwen4Installed } from "./qwen4-local";
import { qwenEditInstalled } from "./qwen-edit-local";
import { snarkBridgeConfig } from "./snarkbridge-local";
import { stableDiffusionConfig } from "./stable-diffusion-local";
import { unlimitedSVGStatus } from "./unlimited-svg-workshop";

const onPath = (name: string) => (process.env.PATH ?? "").split(delimiter).some(folder => folder && existsSync(join(folder, name)));
const CHECKS: Record<string, () => boolean> = {
  bonsai: () => existsSync(bonsaiRuntimeConfig().demoPath),
  ollama: () => onPath("ollama.exe") || existsSync(join(process.env.LOCALAPPDATA ?? "", "Programs", "Ollama", "ollama.exe")),
  upscale: () => existsSync(localUpscaleRuntimeConfig().workerRoot),
  flux3: () => existsSync(flux3WorkerConfig().workerRoot),
  qwen_edit: () => qwenEditInstalled(),
  qwen4: () => qwen4Installed(),
  stable_diffusion: () => { const config = stableDiffusionConfig(); return existsSync(config.python) && existsSync(config.launch); },
  snarkbridge: () => existsSync(snarkBridgeConfig().home),
  unlimited_svg: () => unlimitedSVGStatus().installed,
};

/**
 * Is the program on this computer, whether or not it runs now? By its files only: nothing is started for the answer.
 * null: it cannot be told without starting something (H3 and YuE2 live inside WSL, a foreign endpoint has no files here).
 */
export function localRuntimeInstalled(id: string, online: boolean): boolean | null {
  if (online) return true;
  try {
    if (isAutonomousAppId(id)) return existsSync(autonomousApps[id].dir);
    return CHECKS[id]?.() ?? null;
  } catch { return null; }
}
