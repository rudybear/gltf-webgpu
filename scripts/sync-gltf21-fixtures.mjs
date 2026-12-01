// Copies the shared, engine-agnostic glTF 2.1 fixtures from the
// gltf-interactivity repo into test-fixtures/gltf-2.1/ and records the source
// commit in test-fixtures/gltf-2.1/SOURCE.json. The copies are generated; do
// not hand-edit them (re-run this script instead).
//
// Usage: node scripts/sync-gltf21-fixtures.mjs [--repo <path>] [--rev <rev>] [--from <dir>]
//   --repo/--rev  read fixtures/gltf-2.1 out of a git revision (default: the
//                 gltf-interactivity checkout next to this repo, origin/main)
//   --from <dir>  copy from a plain directory instead (commit is taken from its git repo if any)

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEST = join(ROOT, "test-fixtures", "gltf-2.1");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};

const git = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

const from = arg("--from");
const repo = resolve(arg("--repo", join(ROOT, "..", "..", "gltf-interactivity")));
const rev = arg("--rev", "origin/main");

rmSync(DEST, { recursive: true, force: true });
mkdirSync(DEST, { recursive: true });

let source;
if (from) {
  cpSync(resolve(from), DEST, { recursive: true });
  let commit = null;
  try {
    commit = git(resolve(from), "rev-parse", "HEAD");
  } catch {
    // not a git checkout
  }
  source = { repo: basename(resolve(from)), path: ".", commit };
} else {
  const commit = git(repo, "rev-parse", rev);
  const tmp = mkdtempSync(join(tmpdir(), "gltf21-fixtures-"));
  const tarFile = join(tmp, "fixtures.tar");
  execFileSync("git", ["-C", repo, "archive", "--format=tar", "-o", tarFile, commit, "fixtures/gltf-2.1"]);
  execFileSync("tar", ["-xf", tarFile, "-C", DEST, "--strip-components=2"]);
  rmSync(tmp, { recursive: true, force: true });
  source = { repo: "rudybear/gltf-interactivity", rev, path: "fixtures/gltf-2.1", commit };
}

writeFileSync(join(DEST, "SOURCE.json"), JSON.stringify({ ...source, syncedBy: "scripts/sync-gltf21-fixtures.mjs" }, null, 2) + "\n");
console.log(`Synced glTF 2.1 fixtures from ${source.repo}@${source.commit ?? "unknown"} into ${DEST}`);
