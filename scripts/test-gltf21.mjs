// Bundles tests/gltf21/run.ts with esbuild (a vite dependency) and runs it under node.
// Usage: node scripts/test-gltf21.mjs [--verbose]
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(ROOT, ".test-build");
mkdirSync(outDir, { recursive: true });
const outfile = join(outDir, "gltf21-tests.mjs");
await build({
  entryPoints: [join(ROOT, "tests/gltf21/run.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  logLevel: "warning"
});
process.env.GLTF21_ROOT = ROOT;
await import(pathToFileURL(outfile).href);
