import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDirectory = dirname(fileURLToPath(import.meta.url));

export const snarkrouteAliases = {
  "@snarkroute/protocol": resolve(rootDirectory, "packages/protocol/src/index.ts"),
  "@snarkroute/core": resolve(rootDirectory, "packages/core/src/index.ts"),
  "@snarkroute/executor": resolve(rootDirectory, "packages/executor/src/index.ts"),
  "@snarkroute/storage": resolve(rootDirectory, "packages/storage/src/index.ts"),
  "@snarkroute/nodes": resolve(rootDirectory, "packages/nodes/src/index.ts"),
  "@snarkroute/model-registry": resolve(rootDirectory, "packages/model-registry/src/index.ts"),
  "@snarkroute/openrouter": resolve(rootDirectory, "packages/adapters/openrouter/src/index.ts"),
  "@snarkroute/replicate": resolve(rootDirectory, "packages/adapters/replicate/src/index.ts"),
  "@snarkroute/gemini": resolve(rootDirectory, "packages/adapters/gemini/src/index.ts"),
  "@snarkroute/polza": resolve(rootDirectory, "packages/adapters/polza/src/index.ts"),
  "@snarkroute/segmind": resolve(rootDirectory, "packages/adapters/segmind/src/index.ts"),
  "@snarkroute/kie": resolve(rootDirectory, "packages/adapters/kie/src/index.ts"),
  "@snarkroute/needle": resolve(rootDirectory, "packages/adapters/needle/src/index.ts"),
  "@snarkroute/rutronix": resolve(rootDirectory, "packages/adapters/rutronix/src/index.ts"),
  "@snarkroute/h3": resolve(rootDirectory, "packages/adapters/h3/src/index.ts"),
  "@snarkroute/jev": resolve(rootDirectory, "packages/adapters/jev/src/index.ts"),
  "@snarkroute/local-upscale": resolve(rootDirectory, "packages/adapters/local-upscale/src/index.ts"),
  "@snarkroute/local-video-upscale": resolve(rootDirectory, "packages/adapters/local-video-upscale/src/index.ts"),
  "@snarkroute/stable-diffusion": resolve(rootDirectory, "packages/adapters/stable-diffusion/src/index.ts"),
  "@snarkroute/tripo": resolve(rootDirectory, "packages/adapters/tripo/src/index.ts")
};
