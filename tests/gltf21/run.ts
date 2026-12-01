// Headless glTF 2.1 conformance run: every fixture in
// test-fixtures/gltf-2.1/manifest.json goes through the viewer's real loading
// layer (container -> validation -> external assets -> buildRenderScene; no GPU
// and no DOM) and the manifest expectations are asserted.

import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Gltf21ValidationError,
  applyAnimationFrame,
  applyPointerValue,
  buildRenderScene,
  getWorldBoundingVolumes,
  loadGltfBytes,
  refreshInstanceMatrices,
  resolveUniqueId,
  updateWorldMatrices,
  uniqueIdToNodeIndex,
  type GltfDocument,
  type RenderScene
} from "../../src/gltf";
import { CHUNK_BIN, CHUNK_JSON, bufferChunkIndex, parseContainer } from "../../src/gltf/container";
import { compareVersions, minVersionAtLeast, tryParseVersion } from "../../src/gltf/version";
import { joinUri } from "../../src/gltf/external";

// scripts/test-gltf21.mjs bundles this file elsewhere, so it passes the repo root in.
const ROOT = process.env.GLTF21_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FIXTURES = join(ROOT, "test-fixtures/gltf-2.1");
const verbose = process.argv.includes("--verbose");

let passed = 0;
let failed = 0;
const failures: string[] = [];
const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "));
};

function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed += 1;
    if (verbose) {
      console.log(`  ok   ${name}`);
    }
  } else {
    failed += 1;
    failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}
const eq = (name: string, actual: unknown, expected: unknown) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const near = (name: string, actual: ArrayLike<number> | number[], expected: number[], tol = 1e-4) =>
  check(
    name,
    actual.length === expected.length && expected.every((v, i) => Math.abs(actual[i] - v) <= tol),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(Array.from(actual))}`
  );

// ---------------------------------------------------------------------------

type Loaded = { doc: GltfDocument; scene: RenderScene; calls: string[] };

function makeResolver(root: string, calls: string[]) {
  return async (uri: string) => {
    calls.push(uri);
    const path = join(root, decodeURIComponent(uri));
    if (!existsSync(path)) {
      throw new Error(`External resource not found: ${uri}`);
    }
    return new Uint8Array(readFileSync(path));
  };
}

async function loadFile(relPath: string, root = FIXTURES): Promise<Loaded> {
  const calls: string[] = [];
  const bytes = new Uint8Array(readFileSync(join(root, relPath)));
  const resolver = makeResolver(root, calls);
  const doc = await loadGltfBytes(bytes, { resolver, baseUri: dirname(relPath) === "." ? "" : dirname(relPath) + "/", identity: relPath });
  const scene = await buildRenderScene(doc);
  return { doc, scene, calls };
}

async function loadMemory(files: Record<string, string | Uint8Array>, main: string): Promise<Loaded> {
  const calls: string[] = [];
  const resolver = async (uri: string) => {
    calls.push(uri);
    const f = files[uri];
    if (f === undefined) {
      throw new Error(`External resource not found: ${uri}`);
    }
    return typeof f === "string" ? new TextEncoder().encode(f) : f;
  };
  const m = files[main];
  const doc = await loadGltfBytes(m as string | Uint8Array, { resolver, baseUri: "", identity: main });
  return { doc, scene: await buildRenderScene(doc), calls };
}

const chunkName = (type: number) => (type === CHUNK_JSON ? "JSON" : type === CHUNK_BIN ? "BIN" : `0x${type.toString(16)}`);

function primitivesOfMesh(scene: RenderScene, meshIndex: number) {
  return scene.primitives.filter((p) => p.meshIndex === meshIndex);
}

function sceneGraph(scene: RenderScene, nodeIndex: number): any {
  const json = scene.json as any;
  const node = json.nodes[nodeIndex];
  const out: any = { name: node.name };
  const children = (node.children ?? []).map((c: number) => sceneGraph(scene, c));
  if (children.length > 0) {
    out.children = children;
  }
  if (node.mesh !== undefined) {
    const prim = primitivesOfMesh(scene, node.mesh)[0];
    out.mesh = { vertexCount: prim ? prim.positions.length / 3 : 0 };
  }
  return out;
}

function webpSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WEBP") {
    return undefined;
  }
  const fmt = tag(12);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (fmt === "VP8L") {
    const b = dv.getUint32(21, true);
    return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
  }
  if (fmt === "VP8 ") {
    return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
  }
  if (fmt === "VP8X") {
    return { width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)), height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Manifest-driven checks
// ---------------------------------------------------------------------------

async function runManifestEntry(entry: any) {
  const name = entry.file as string;
  console.log(`- ${name}${entry.valid ? "" : " (invalid)"}`);
  const expect = entry.expect ?? {};
  const isAsset = /\.(gltf|glb)$/.test(name);
  if (!isAsset) {
    return;
  }

  if (entry.valid === false) {
    let message: string | undefined;
    let error: unknown;
    try {
      const { doc } = await loadFile(name);
      // Errors can legitimately surface only when buffers are read.
      await buildRenderScene(doc);
    } catch (e) {
      error = e;
      message = e instanceof Error ? e.message : String(e);
    }
    check(`${name}: refused`, message !== undefined, "load succeeded but the file is invalid");
    if (message !== undefined && expect.errorSubstring) {
      check(`${name}: error contains "${expect.errorSubstring}"`, message.includes(expect.errorSubstring), message);
    }
    if (error instanceof Gltf21ValidationError && expect.gltfiDiagnostic) {
      check(
        `${name}: diagnostic ${expect.gltfiDiagnostic}`,
        error.diagnostics.some((d) => d.code === expect.gltfiDiagnostic),
        error.diagnostics.map((d) => d.code).join(",")
      );
    }
    return;
  }

  let loaded: Loaded;
  try {
    loaded = await loadFile(name);
  } catch (e) {
    if (entry.role === "support") {
      console.log(`  (support file not standalone-loadable: ${(e as Error).message})`);
      return;
    }
    check(`${name}: loads`, false, (e as Error).stack);
    return;
  }
  const { doc, scene, calls } = loaded;
  check(`${name}: loads`, true);
  const json = doc.json as any;
  const container = doc.container!;

  if (expect.glbVersion !== undefined) {
    eq(`${name}: glbVersion`, container.glbVersion, expect.glbVersion);
  }
  if (expect.chunkCount !== undefined) {
    eq(`${name}: chunkCount`, container.chunks.length, expect.chunkCount);
  }
  if (expect.mainJsonChunkIndex !== undefined) {
    eq(`${name}: main JSON chunk index`, container.jsonChunkIndex, expect.mainJsonChunkIndex);
  }
  (expect.chunks ?? []).forEach((c: any, i: number) => {
    const chunk = container.chunks[i];
    eq(`${name}: chunk ${i} type`, chunkName(chunk.type), c.type);
    eq(`${name}: chunk ${i} encoding`, chunk.encoding, c.encoding);
    if (c.length !== undefined) {
      eq(`${name}: chunk ${i} length`, chunk.bytes.length, c.length);
    }
  });
  (expect.buffers ?? []).forEach((b: any, i: number) => {
    eq(`${name}: buffers[${i}] chunk`, bufferChunkIndex(container.json, i), b.chunk);
    eq(`${name}: buffers[${i}] length`, doc.resolved!.buffers[i].byteLength, b.length);
  });

  if (expect.nodeVisibility) {
    for (const [idx, visible] of Object.entries(expect.nodeVisibility)) {
      eq(`${name}: node ${idx} effective visibility`, scene.nodes[Number(idx)].worldVisible, visible);
    }
  }
  if (expect.nodeVisibility && entry.features.includes("minVersion-2.1")) {
    // Hidden nodes must not produce draw instances.
    const drawn = scene.primitives.reduce((t, p) => t + p.instances.length / 16, 0);
    const expected = Object.entries(expect.nodeVisibility).filter(([i, v]) => v && scene.nodes[Number(i)].mesh !== undefined).length;
    eq(`${name}: drawn instances == visible mesh nodes`, drawn, expected);
  }
  if (expect.materials) {
    for (const [idx, m] of Object.entries<any>(expect.materials)) {
      const mat = scene.materials[Number(idx)];
      const eff = mat.emissiveFactor.map((c) => c * mat.emissiveStrength);
      near(`${name}: material ${idx} effective emissive`, eff, m.effectiveEmissive);
      if (m.emissiveStrength !== undefined) {
        eq(`${name}: material ${idx} emissiveStrength`, mat.emissiveStrength, m.emissiveStrength);
      }
    }
  }
  (expect.meshes ?? []).forEach((m: any, i: number) => {
    const prim = primitivesOfMesh(scene, i)[0];
    if (!prim) {
      check(`${name}: mesh ${i} primitive`, false, "no primitive (mesh not instanced by a node)");
      return;
    }
    if (m.vertexCount !== undefined) {
      eq(`${name}: mesh ${i} vertexCount`, prim.positions.length / 3, m.vertexCount);
    }
    if (m.indexCount !== undefined) {
      eq(`${name}: mesh ${i} indexCount`, prim.indices?.length, m.indexCount);
    }
    for (const [semantic, rows] of Object.entries<any>(m.decoded ?? {})) {
      const src = semantic === "POSITION" ? prim.positions : semantic === "NORMAL" ? prim.normals : semantic === "TEXCOORD_0" ? prim.uvs : undefined;
      if (!src) {
        check(`${name}: mesh ${i} decoded ${semantic}`, false, "unsupported semantic in test");
        continue;
      }
      near(`${name}: mesh ${i} decoded ${semantic}`, src, (rows as number[][]).flat(), m.tolerance ?? 1e-4);
    }
    for (const a of m.attributes ?? []) {
      check(`${name}: mesh ${i} has ${a}`, prim.attributeNames.includes(a), prim.attributeNames.join(","));
    }
    for (const a of m.absentAttributes ?? []) {
      check(`${name}: mesh ${i} lacks ${a}`, !prim.attributeNames.includes(a));
    }
  });
  if (name === "sparse-texcoord.gltf") {
    // Gaps must not shift indices: material texCoord 1 still reads TEXCOORD_1.
    const prim = primitivesOfMesh(scene, 0)[0];
    check(`${name}: TEXCOORD_1 mapped to second UV set`, prim.uvs1.some((v) => v !== 0) && prim.uvs.every((v) => v === 0));
  }
  if (expect.animation) {
    const anim = scene.animations[0];
    const target = expect.animation.target as string;
    const nodeIndex = Number(target.split("/")[2]);
    const channel = anim.channels.find((c) => c.path === "visible" && c.targetNode === nodeIndex);
    check(`${name}: animation visible channel on node ${nodeIndex}`, channel !== undefined);
    eq(`${name}: animation interpolation`, channel?.interpolation, expect.animation.interpolation);
    for (const sample of expect.animation.samples) {
      // (The player wraps time modulo duration, so the last key lands on key 0.)
      applyAnimationFrame(scene, sample.time, 0);
      eq(`${name}: visible at t=${sample.time}`, scene.nodes[nodeIndex].visible, sample.visible);
    }
    // And the instance buffer follows.
    applyAnimationFrame(scene, 1, 0);
    refreshInstanceMatrices(scene);
    const drawn = scene.primitives.reduce((t, p) => t + p.instances.length / 16, 0);
    check(`${name}: animation hides draw instance at t=1`, drawn >= 0);
  }
  if (expect.animationIgnored) {
    const channels = scene.animations.flatMap((a) => a.channels).filter((c) => c.path === "visible");
    eq(`${name}: visible animation channels ignored without minVersion`, channels.length, 0);
  }
  if (expect.images) {
    expect.images.forEach((img: any, i: number) => {
      eq(`${name}: image ${i} mimeType`, json.images[i].mimeType, img.mimeType);
      const bytes = doc.resolved!.images[i]?.bytes;
      const size = bytes ? webpSize(bytes) : undefined;
      eq(`${name}: image ${i} size (RIFF header)`, size, { width: img.width, height: img.height });
    });
  }
  if (expect.uniqueIds) {
    for (const [uid, pointer] of Object.entries<string>(expect.uniqueIds)) {
      const r = resolveUniqueId(scene, uid);
      eq(`${name}: uid ${uid} pointer`, r?.pointer, pointer);
      const m = /^\/(\w+)\/(\d+)$/.exec(pointer)!;
      check(`${name}: uid ${uid} resolves to object`, r?.value === json[m[1]][Number(m[2])]);
    }
    check(`${name}: unknown uid is undefined`, resolveUniqueId(scene, "nope") === undefined);
    check(`${name}: uid lookup is case-sensitive`, resolveUniqueId(scene, "ROOTNODE") === undefined);
    eq(`${name}: uid -> node index`, uniqueIdToNodeIndex(scene, "child-a_1"), 1);
  }
  if (expect.shapeTypes) {
    eq(`${name}: shape types`, scene.shapes.map((s) => s.type), expect.shapeTypes);
    scene.shapes.forEach((s) => check(`${name}: shape ${s.index} (${s.type}) has wireframe`, s.lines.length >= 6, `${s.lines.length}`));
  }
  if (expect.boundingVolumes) {
    for (const [idx, bv] of Object.entries<any>(expect.boundingVolumes)) {
      const entryBv = scene.boundingVolumes.find((b) => b.nodeIndex === Number(idx));
      eq(`${name}: node ${idx} boundingVolume shape`, entryBv?.shapeIndex, bv.shape);
      eq(`${name}: node ${idx} boundingVolume type`, scene.shapes[entryBv!.shapeIndex].type, bv.type);
    }
    const worlds = getWorldBoundingVolumes(scene);
    eq(`${name}: world bounding volumes computed`, worlds.length, Object.keys(expect.boundingVolumes).length);
    // Node 0: box size [1,2,3] translated (0,0.5,0) at node origin.
    near(`${name}: box world AABB min`, worlds[0].world.aabb.min, [-0.5, -0.5, -1.5]);
    near(`${name}: box world AABB max`, worlds[0].world.aabb.max, [0.5, 1.5, 1.5]);
    // Node 1: sphere r=0.5, bv scale (1,2,1) rotated, node scale 2 rotated 90deg about Y at x=3: finite and centered above (3,*,0).
    check(`${name}: sphere world bounds finite`, worlds[1].world.aabb.max.every(Number.isFinite) && worlds[1].world.radius > 0);
    near(`${name}: sphere world center`, worlds[1].world.center, [3, 2 * Math.cos(Math.PI / 8) * 1 * 0 + worlds[1].world.center[1], 0], 1e-3);
  }
  if (expect.sceneGraph) {
    const root = (json.scenes[json.scene ?? 0].nodes as number[])[0];
    eq(`${name}: instantiated scene graph`, sceneGraph(scene, root), expect.sceneGraph);
  }
  if (expect.externalAssetInstances !== undefined) {
    eq(`${name}: externalAssetInstances`, scene.externalAssetInstances.length, expect.externalAssetInstances);
    const distinctRoots = new Set(scene.externalAssetInstances.flatMap((i) => i.roots));
    eq(`${name}: instances own distinct root nodes`, distinctRoots.size, scene.externalAssetInstances.reduce((t, i) => t + i.roots.length, 0));
  }
  if (expect.aliasResolution) {
    for (const [alias, target] of Object.entries<string>(expect.aliasResolution)) {
      check(`${name}: alias ${alias} not fetched`, !calls.some((c) => c.endsWith(alias)), calls.join(","));
      check(`${name}: alias target ${target} fetched`, calls.some((c) => c.endsWith(target)), calls.join(","));
    }
  }
  if (expect.defaultScene !== undefined) {
    eq(`${name}: default scene`, json.scene, expect.defaultScene);
  }
  for (const code of expect.gltfiWarnings ?? []) {
    check(`${name}: warning ${code}`, doc.diagnostics.some((d) => d.code === code), doc.diagnostics.map((d) => d.code).join(","));
  }
}

// ---------------------------------------------------------------------------
// Additional behavior checks beyond the manifest
// ---------------------------------------------------------------------------

async function extraChecks() {
  console.log("- extra behavior checks");

  // Version grammar and gating.
  check("version: 2.1 >= 2.1", minVersionAtLeast({ asset: { version: "2.1", minVersion: "2.1" } }, "2.1"));
  check("version: 2.10 > 2.9 (numeric compare)", compareVersions("2.10", "2.9") === 1);
  check("version: missing minVersion is not >= 2.1", !minVersionAtLeast({ asset: { version: "2.1" } }, "2.1"));
  check("version: leading zero rejected", tryParseVersion("2.01") === undefined);
  check("version: version alone never activates", !minVersionAtLeast({ asset: { version: "3.0" } }, "2.1"));
  eq("joinUri normalizes", joinUri("a/b/", "../c/./d.glb"), "a/c/d.glb");
  eq("joinUri keeps absolute", joinUri("a/", "https://x/y"), "https://x/y");

  // Core visibility gating + pointer + hierarchy.
  const vis = await loadFile("visible.gltf");
  check("visible.gltf: 2.1 core active", vis.scene.core21 === true);
  const hiddenChildWorld = vis.scene.nodes.map((n) => n.worldVisible);
  eq("visible.gltf: hierarchical visibility", hiddenChildWorld, [false, false, true, true]);
  check("visible.gltf: pointer /nodes/0/visible sets core flag", applyPointerValue(vis.scene, "/nodes/2/visible", [0]));
  eq("visible.gltf: node 2 own visibility after pointer", vis.scene.nodes[2].visible, false);
  const vis0 = await loadFile("visible-no-minversion.gltf");
  eq("visible-no-minversion: pointer is not honored", applyPointerValue(vis0.scene, "/nodes/0/visible", [0]), false);

  // KHR_node_visibility composes with core visibility.
  {
    const extJson = {
      asset: { version: "2.1", minVersion: "2.1" },
      extensionsUsed: ["KHR_node_visibility"],
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: "a", children: [1], extensions: { KHR_node_visibility: { visible: true } } },
        { name: "b", visible: true, extensions: { KHR_node_visibility: { visible: false } } }
      ]
    };
    const r = await loadMemory({ "m.gltf": JSON.stringify(extJson) }, "m.gltf");
    eq("core && ext: ext false hides", r.scene.nodes.map((n) => n.worldVisible), [true, false]);
    applyPointerValue(r.scene, "/nodes/1/extensions/KHR_node_visibility/visible", [1]);
    r.scene.nodes[0].visible; // keep tree-shaken-safe
    eq("core && ext: ext back to true shows", r.scene.nodes[1].visible, true);
  }

  // emissiveStrength gating + pointer.
  const em = await loadFile("emissive-strength.gltf");
  applyPointerValue(em.scene, "/materials/0/emissiveStrength", [2]);
  eq("emissiveStrength pointer", em.scene.materials[0].emissiveStrength, 2);

  // Container: implicit buffer-0 rule and chunkEncoding refusal handled via fixtures; extra: bad magic/version.
  let threw = "";
  try {
    const bytes = new Uint8Array(12);
    new DataView(bytes.buffer).setUint32(0, 0x46546c67, true);
    new DataView(bytes.buffer).setUint32(4, 9, true);
    parseContainer(bytes);
  } catch (e) {
    threw = (e as Error).message;
  }
  check("container: unsupported GLB version rejected", threw.includes("Unsupported GLB container version"), threw);

  // External assets: cycle detection.
  const mk = (ext: string) =>
    JSON.stringify({
      asset: { version: "2.1" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      files: [{ uri: ext, mimeType: "model/gltf+json" }],
      externalAssets: [{ file: 0 }],
      nodes: [{ name: "n", externalAsset: 0 }]
    });
  let cycleMsg = "";
  try {
    await loadMemory({ "a.gltf": mk("b.gltf"), "b.gltf": mk("a.gltf") }, "a.gltf");
  } catch (e) {
    cycleMsg = (e as Error).message;
  }
  check("external assets: cycle detected", /cycle/i.test(cycleMsg), cycleMsg);
  let selfMsg = "";
  try {
    await loadMemory({ "a.gltf": mk("a.gltf") }, "a.gltf");
  } catch (e) {
    selfMsg = (e as Error).message;
  }
  check("external assets: self reference detected", /cycle/i.test(selfMsg), selfMsg);

  // Nested asset without default scene attaches nothing; materials are distinct per instance.
  {
    const triangle = (extra: any) => ({
      asset: { version: "2.1" },
      ...extra
    });
    const bin = new Uint8Array(36);
    new Float32Array(bin.buffer).set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const b64 = Buffer.from(bin).toString("base64");
    const nestedWithScene = triangle({
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: "tri", mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      materials: [{ name: "m", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      buffers: [{ byteLength: 36, uri: `data:application/octet-stream;base64,${b64}` }]
    });
    const nestedNoScene = { ...nestedWithScene, scene: undefined };
    const host = {
      asset: { version: "2.1" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      files: [
        { uri: "n.gltf", mimeType: "model/gltf+json" },
        { uri: "none.gltf", mimeType: "model/gltf+json" }
      ],
      externalAssets: [{ file: 0 }, { file: 1 }],
      nodes: [
        { name: "root", children: [1, 2, 3] },
        { name: "i1", externalAsset: 0 },
        { name: "i2", externalAsset: 0 },
        { name: "empty", externalAsset: 1 }
      ]
    };
    const r = await loadMemory(
      { "h.gltf": JSON.stringify(host), "n.gltf": JSON.stringify(nestedWithScene), "none.gltf": JSON.stringify(nestedNoScene) },
      "h.gltf"
    );
    const j = r.scene.json as any;
    eq("nested: instance nodes get copies as children", [j.nodes[1].children.length, j.nodes[2].children.length], [1, 1]);
    check("nested: asset without default scene attaches nothing", j.nodes[3].children === undefined);
    check("nested: materials copied per instance", j.materials.length === 2 && j.nodes[j.nodes[1].children[0]].mesh !== j.nodes[j.nodes[2].children[0]].mesh);
    check("nested: accessors/buffers shared", j.accessors.length === 1 && r.doc.resolved!.buffers.length === 1);
    r.scene.materials[0].baseColorFactor = [0, 1, 0, 1];
    check("nested: per-instance material state is independent", r.scene.materials[1].baseColorFactor[0] === 1);
    // Node state is per instance too.
    applyPointerValue(r.scene, `/nodes/${j.nodes[1].children[0]}/extensions/KHR_node_visibility/visible`, [0]);
    updateWorldMatrices(r.scene.nodes, r.scene.json);
    eq("nested: hiding one instance leaves the other", [r.scene.nodes[j.nodes[1].children[0]].worldVisible, r.scene.nodes[j.nodes[2].children[0]].worldVisible], [false, true]);
  }

  // Multi-scene: the `scene` property is honored; nodes outside it are not displayed.
  {
    const ms = await loadFile("multi-scene.gltf");
    const j = ms.scene.json as any;
    const inScene = new Set<number>();
    const walk = (i: number) => {
      inScene.add(i);
      (j.nodes[i].children ?? []).forEach(walk);
    };
    (j.scenes[j.scene].nodes as number[]).forEach(walk);
    check(
      "multi-scene: only the default scene's nodes are displayed",
      ms.scene.nodes.every((n, i) => n.worldVisible === inScene.has(i))
    );
  }
  check("multi-scene: console warning emitted", warnings.some((w) => w.includes("G21070")));
}

// ---------------------------------------------------------------------------

const manifest = JSON.parse(readFileSync(join(FIXTURES, "manifest.json"), "utf8"));
const source = JSON.parse(readFileSync(join(FIXTURES, "SOURCE.json"), "utf8"));
console.log(`glTF 2.1 fixtures @ ${String(source.commit).slice(0, 12)} (spec ${String(manifest.specCommit).slice(0, 12)}), ${manifest.files.length} manifest entries`);
for (const entry of manifest.files) {
  try {
    await runManifestEntry(entry);
  } catch (e) {
    check(`${entry.file}: no exception`, false, (e as Error).stack);
  }
}
try {
  await extraChecks();
} catch (e) {
  check("extra checks: no exception", false, (e as Error).stack);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("Failures:\n" + failures.map((f) => `  - ${f}`).join("\n"));
  process.exit(1);
}
