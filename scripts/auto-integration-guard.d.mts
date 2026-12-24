export type GuardInput = { before: string; startedAt: string; tasks: Array<{ id: string; merged: string }> };
export function guard(root: string, input: GuardInput, deps?: {
  wait?: (ms: number) => Promise<void>; health?: () => Promise<{ startedAt?: string } | undefined>;
  commit?: (root: string, revision: string, message: string) => Promise<string>; build?: (root: string) => Promise<void>; start?: () => Promise<unknown>;
}): Promise<{ outcome: "started" | "not_restarted" | "rolled_back" | "failed"; commit?: string }>;
export function startGuard(root: string, input: GuardInput): number | undefined;
