import { readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, resolve } from "node:path";

// Node needs the JavaScript entry point, not pnpm's .bin/pi shell wrapper.
export function resolvePiCli(): string {
  const path = findPackageJSON(
    "@earendil-works/pi-coding-agent",
    import.meta.url,
  );
  if (!path) throw new Error("Pi SDK package.json not found");
  const manifest: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!manifest || typeof manifest !== "object" || !("bin" in manifest)) {
    throw new Error("Pi SDK does not declare a CLI");
  }
  const { bin } = manifest;
  if (
    !bin ||
    typeof bin !== "object" ||
    !("pi" in bin) ||
    typeof bin.pi !== "string"
  ) {
    throw new Error("Pi SDK does not declare bin.pi");
  }
  return realpathSync(resolve(dirname(path), bin.pi));
}
