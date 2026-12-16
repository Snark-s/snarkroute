import { frontendSources, serverLaunchSource } from "../../../../scripts/workshop-source.mjs";

export function launchSource() {
  try {
    const source = JSON.parse(process.env.SNARKROUTE_LAUNCH_SOURCE ?? "");
    if (typeof source.revision === "string" && /^[a-f0-9]{40}$/.test(source.revision) &&
        typeof source.sourceHash === "string" && /^[a-f0-9]{64}$/.test(source.sourceHash) && typeof source.dirty === "boolean") {
      return { revision: source.revision, dirty: source.dirty, sourceHash: source.sourceHash };
    }
  } catch { /* process was launched without a source stamp */ }
  return undefined;
}

export function compareSources(started?: string, current?: string) {
  const valid = (value?: string) => !!value && /^[a-f0-9]{64}$/.test(value);
  if (!valid(started) || !valid(current)) return "unknown" as const;
  return started === current ? "ok" as const : "warning" as const;
}

export async function versionDiagnostics(root: string) {
  const [source, ui] = await Promise.all([
    serverLaunchSource(root),
    frontendSources(root, process.env.API_PORT, process.env.SNARKROUTE_LAUNCHER_CONTROL_PORT),
  ]);
  return {
    server: { state: compareSources(launchSource()?.sourceHash, source?.sourceHash), dirty: source?.dirty,
      revision: source?.revision.slice(0, 12) },
    frontend: { state: compareSources(ui.published, ui.current) },
  };
}
