import { cpSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const webRoot = path.dirname(fileURLToPath(import.meta.url));

function pdfjsAssets(): Plugin {
  return {
    name: "pdfjs-assets",
    apply: "build",
    closeBundle() {
      const pkg = path.resolve(webRoot, "../../node_modules/pdfjs-dist");
      const out = path.join(webRoot, "dist", "pdfjs");
      cpSync(path.join(pkg, "cmaps"), path.join(out, "cmaps"), { recursive: true });
      cpSync(path.join(pkg, "standard_fonts"), path.join(out, "standard_fonts"), { recursive: true });
      cpSync(path.join(pkg, "wasm"), path.join(out, "wasm"), { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
