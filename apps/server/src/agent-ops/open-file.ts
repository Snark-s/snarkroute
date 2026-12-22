import { spawn } from "node:child_process";

/** Quoted by hand: Explorer splits an unquoted path at a comma. A Windows name cannot hold a quote. */
export function showInExplorer(path: string): void {
  spawn("explorer.exe", [`"${path}"`], { detached: true, stdio: "ignore", windowsVerbatimArguments: true }).unref();
}
