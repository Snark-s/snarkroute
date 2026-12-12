import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react(), {
    name: "workshop-version",
    generateBundle() {
      this.emitFile({
        type: "asset", fileName: "workshop-version.json",
        source: JSON.stringify({ build: process.env.VITE_WORKSHOP_FRONTEND_BUILD ?? "manual" }),
      });
    },
  }],
  publicDir: "../snarkroute/public",
  server: { host: "127.0.0.1", port: Number(process.env.LAUNCHER_PORT ?? 5172), strictPort: true }
});
