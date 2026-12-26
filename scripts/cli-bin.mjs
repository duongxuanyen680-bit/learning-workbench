import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const wranglerScript = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");

export function runWrangler(args, options = {}) {
  return execFileSync(process.execPath, [wranglerScript, ...args], options);
}

export function runNpm(args, options = {}) {
  if (process.platform === "win32") {
    return execFileSync("npm.cmd", args, { shell: true, ...options });
  }
  return execFileSync("npm", args, options);
}
