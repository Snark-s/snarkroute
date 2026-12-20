// Read the running Workshop; never start inference or alter quota.
const response = await fetch("http://127.0.0.1:4317/api/agent-ops/usage-status", { signal: AbortSignal.timeout(10000) });
if (!response.ok) throw new Error("usage_status: HTTP " + response.status);
const result = await response.json();
if (!result.ok || !result.policy?.subscriptions) throw new Error("usage_status: invalid response");
console.log(JSON.stringify(result, null, 2));
