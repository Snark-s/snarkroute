export function serverLaunchSource(root: string): Promise<{
  revision: string; sourceHash: string; dirty: boolean;
} | undefined>;
export function frontendSources(root: string, apiPort?: string, controlPort?: string): Promise<{
  current?: string; published?: string;
}>;
