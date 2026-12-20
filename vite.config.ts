import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

const e2e = process.env.VITE_E2E === "1";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 5177,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  resolve: e2e
    ? {
        alias: {
          "@tauri-apps/api/core": path.resolve(__dirname, "src/test-shims/tauri-core-shim.ts"),
          "@tauri-apps/api/event": path.resolve(__dirname, "src/test-shims/tauri-event-shim.ts"),
          "@tauri-apps/api/window": path.resolve(__dirname, "src/test-shims/tauri-window-shim.ts"),
          "@tauri-apps/plugin-dialog": path.resolve(__dirname, "src/test-shims/tauri-dialog-shim.ts"),
          "@tauri-apps/plugin-opener": path.resolve(__dirname, "src/test-shims/tauri-opener-shim.ts"),
          "@tauri-apps/plugin-clipboard-manager": path.resolve(__dirname, "src/test-shims/tauri-clipboard-shim.ts"),
        },
      }
    : undefined,
  define: e2e ? { "import.meta.env.VITE_E2E": JSON.stringify("1") } : undefined,
  optimizeDeps: {
    // Pre-bundled UMD dependencies (Excalidraw's es6-promise-pool, which loads its fonts) must
    // export as CommonJS: Monaco's AMD loader puts a global `define.amd` in the dev page, and a
    // UMD wrapper seeing it registers there instead (font loading and exports then throw). The
    // production build already drops those checks (ADR 062).
    esbuildOptions: { define: { define: "undefined" } },
  },
});
