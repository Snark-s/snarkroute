import { humanError } from "./workshopResource";
import { useEffect, useState } from "react";
import { workshopRequest } from "./ownerSession";
import { usePanelPolling } from "./workshopActivity";

// A control request suspends its own polling. Resume with a fresh read before enabling another command.
export function useDeckReading<T>(apiBase: string, path: string, changing: boolean, active?: (value: T) => boolean) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(true);
  useEffect(() => { if (changing) setPending(true); }, [changing]);
  usePanelPolling(async signal => {
    try {
      const next = await workshopRequest<T>(apiBase, path, { signal }, false, 12_000);
      if (!signal.aborted) { setValue(next); setError(""); setPending(false); }
    } catch (reason) {
      if (!signal.aborted) { setError(humanError(reason)); setPending(false); }
      throw reason;
    }
  }, value !== undefined && active?.(value) ? 3000 : 60_000, !changing, "snarkroute:apps-changed");
  return { value, error, ready: !changing && !pending && !error && value !== undefined };
}
