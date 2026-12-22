import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
export function findExistingDirectory(...parts: string[]): string {
  let directory = process.cwd();
  while (true) {
    const candidate = join(directory, ...parts);
    if (existsSync(candidate)) return candidate;
    const parent = resolve(directory, "..");
    if (parent === directory) return join(process.cwd(), ...parts);
    directory = parent;
  }
}

export function findExistingFile(...parts: string[]): string {
  let directory = process.cwd();
  while (true) {
    const candidate = join(directory, ...parts);
    if (existsSync(candidate)) return candidate;
    const parent = resolve(directory, "..");
    if (parent === directory) return join(process.cwd(), ...parts);
    directory = parent;
  }
}
/** The server's own changing data. Tests and stands point SNARKROUTE_SERVER_DATA_DIR at a temporary folder. */
export const serverDataPath = (...parts: string[]) => join(process.env.SNARKROUTE_SERVER_DATA_DIR?.trim() || join(process.cwd(), "data"), ...parts);
export const repoRoot = resolve(findExistingDirectory("apps"), "..");
export const envPath = join(repoRoot, ".env");
/** Shared cache of the repository. */
export const repoCachePath = (...parts: string[]) => join(process.env.SNARKROUTE_REPO_CACHE_DIR?.trim() || join(repoRoot, "data", "cache"), ...parts);
export const assetsDirectory = serverDataPath("assets");
export const modelGatewayJobsDirectory = serverDataPath("model-gateway-jobs");
export const h3StudioDirectory = serverDataPath("h3-studio");
export const modelIconsDirectory = findExistingDirectory("data", "model_icons");
export const librariesDirectory = serverDataPath("libraries");
export const providerLinksPath = findExistingFile("data", "provider-links.json");
export const openRouterMappingsPath = findExistingFile("data", "model-registry", "openrouter-mappings.json");
export const openRouterCatalogCachePath = serverDataPath("cache", "openrouter-models.json");
export const openRouterPricingCachePath = serverDataPath("cache", "model-pricing", "openrouter.json");
export const polzaPricingCachePath = serverDataPath("cache", "model-pricing", "polza.json");
export const geminiPricingCachePath = serverDataPath("cache", "model-pricing", "gemini.json");
export const rubPerUsdCachePath = serverDataPath("cache", "fx", "rub-usd.json");
export const startupRoutePath = findExistingFile("apps", "studio", "src", "default-route.orp.json");
export const examplesDirectory = findExistingDirectory("examples", "routes");
export const getLedgerPath = () => process.env.SNARKROUTE_LEDGER_PATH ?? serverDataPath("ledger", "runs.jsonl");
