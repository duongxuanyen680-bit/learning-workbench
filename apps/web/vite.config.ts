import { cpSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const webRoot = path.dirname(fileURLToPath(import.meta.url));
const compatPath = path.join(webRoot, "src/files/pdf-compat.js");
const workerPath = path.resolve(webRoot, "../../node_modules/pdfjs-dist/build/pdf.worker.min.mjs");

function readPolyfill(): string {
  return `${readFileSync(compatPath, "utf8")}\n`;
}

function pdfWorkerPolyfill(): Plugin {
  return {
    name: "pdf-worker-polyfill",
    generateBundle(_options, bundle) {
      const header = readPolyfill();
      for (const item of Object.values(bundle)) {
        if (item.type !== "asset" || !item.fileName.includes("pdf.worker.min") || !item.fileName.endsWith(".mjs")) {
          continue;
        }
        const body = typeof item.source === "string" ? item.source : Buffer.from(item.source).toString("utf8");
        if (!body.startsWith("function installUpsert")) {
          item.source = header + body;
        }
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split("?")[0] ?? "";
        if (!pathname.endsWith("/pdf.worker.min.mjs")) {
          next();
          return;
        }
        res.setHeader("content-type", "text/javascript; charset=utf-8");
        res.end(readPolyfill() + readFileSync(workerPath, "utf8"));
      });
    },
  };
}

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
  plugins: [react(), pdfWorkerPolyfill(), pdfjsAssets()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
