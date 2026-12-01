// glTF 2.1 (draft @895b1e2) helpers that do not depend on the renderer:
// feature gating, structural validation, unique-ID lookup and JSON pointers.
// DOM-free so the node test harness can import it.

import { bufferChunkIndex, type Container } from "./container";
import { compareVersions, minVersionAtLeast, tryParseVersion } from "./version";

export type Diagnostic = {
  code: string;
  severity: "error" | "warning";
  message: string;
  pointer?: string;
};

export class Gltf21ValidationError extends Error {
  diagnostics: Diagnostic[];
  constructor(diagnostics: Diagnostic[]) {
    super(diagnostics.map((d) => `${d.code}: ${d.message}`).join("; "));
    this.name = "Gltf21ValidationError";
    this.diagnostics = diagnostics;
  }
}

/**
 * glTF 2.1 core features (node.visible, material.emissiveStrength, WebP,
 * quantized attributes, ...) are active only when `asset.minVersion >= 2.1`.
 * `asset.version` alone never activates them.
 */
export function core21Active(json: any): boolean {
  return minVersionAtLeast(json, "2.1");
}

export const BUILTIN_SHAPES = ["box", "capsule", "convexMesh", "cylinder", "mesh", "plane", "sphere"];
// Forbidden unique ID characters (spec "Unique IDs") plus control characters.
const UID_FORBIDDEN = /["#*,.:|?@<>{}\[\]/\\%\u0000-\u001f\u007f-\u009f]/;

const isObj = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const isIndex = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const escapePtr = (s: string) => s.replace(/~/g, "~0").replace(/\//g, "~1");

/** Resolve an RFC 6901 JSON pointer; `found: false` if it does not resolve. */
export function resolveJsonPointer(root: any, pointer: string): { found: boolean; value?: any } {
  if (pointer === "") {
    return { found: true, value: root };
  }
  if (!pointer.startsWith("/")) {
    return { found: false };
  }
  let cur = root;
  for (const raw of pointer.slice(1).split("/")) {
    if (/~(?![01])/.test(raw)) {
      return { found: false };
    }
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= cur.length) {
        return { found: false };
      }
      cur = cur[Number(key)];
    } else if (isObj(cur) && Object.prototype.hasOwnProperty.call(cur, key)) {
      cur = cur[key];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: cur };
}

/** Quantized (non-float) POSITION/NORMAL/TANGENT/TEXCOORD accessors, per 2.1 vertex attribute table. */
function usesQuantizedAttributes(json: any): boolean {
  for (const mesh of arr(json.meshes)) {
    for (const prim of arr(mesh?.primitives)) {
      for (const [semantic, accessorIndex] of Object.entries(prim?.attributes ?? {})) {
        if (!/^(POSITION|NORMAL|TANGENT|TEXCOORD_\d+)$/.test(semantic)) {
          continue;
        }
        const accessor = json.accessors?.[accessorIndex as number];
        if (accessor && accessor.componentType !== undefined && accessor.componentType !== 5126) {
          return true;
        }
      }
    }
  }
  return false;
}

export function validate21(json: any, container?: Container): Diagnostic[] {
  const out: Diagnostic[] = [];
  const err = (code: string, pointer: string, message: string) => out.push({ code, severity: "error", pointer, message });
  const warn = (code: string, pointer: string, message: string) => out.push({ code, severity: "warning", pointer, message });
  if (!isObj(json)) {
    err("G21001", "", "glTF root must be a JSON object.");
    return out;
  }
  const active = core21Active(json);

  // Versions
  const asset = json.asset;
  if (!isObj(asset)) {
    err("G21001", "/asset", "asset is required.");
  } else {
    const v = tryParseVersion(asset.version);
    if (!v) {
      err("G21001", "/asset/version", `asset.version ${JSON.stringify(asset.version)} does not match the version grammar.`);
    }
    if (asset.minVersion !== undefined) {
      const m = tryParseVersion(asset.minVersion);
      if (!m) {
        err("G21002", "/asset/minVersion", `asset.minVersion ${JSON.stringify(asset.minVersion)} does not match the version grammar.`);
      } else if (v && compareVersions(m, v) > 0) {
        err("G21003", "/asset/minVersion", `asset.minVersion ${asset.minVersion} is greater than asset.version ${asset.version}.`);
      }
    }
  }

  // Unique IDs
  if (json.uniqueIds !== undefined) {
    if (!isObj(json.uniqueIds)) {
      err("G21010", "/uniqueIds", "uniqueIds must be an object.");
    } else {
      for (const [key, entry] of Object.entries(json.uniqueIds)) {
        const base = `/uniqueIds/${escapePtr(key)}`;
        if (key === "") {
          err("G21010", base, "Unique IDs must not be empty strings.");
        } else if (UID_FORBIDDEN.test(key)) {
          err("G21010", base, `Unique ID ${JSON.stringify(key)} contains a forbidden character.`);
        }
        if (!isObj(entry) || typeof entry.pointer !== "string") {
          err("G21011", base, "Unique ID entry must be an object with a string `pointer`.");
          continue;
        }
        const p: string = entry.pointer;
        if (p === "") {
          err("G21011", `${base}/pointer`, "Unique ID pointer must not be an empty string.");
        } else if (p === "/uniqueIds" || p.startsWith("/uniqueIds/")) {
          err("G21012", `${base}/pointer`, "Unique ID pointer must not point into uniqueIds.");
        } else if (!resolveJsonPointer(json, p).found) {
          err("G21013", `${base}/pointer`, `Unique ID pointer ${JSON.stringify(p)} does not resolve to an element of the asset.`);
        }
      }
    }
  }

  // Files and external assets
  const bufferViews = arr(json.bufferViews);
  const files = arr(json.files);
  files.forEach((file, i) => {
    const base = `/files/${i}`;
    if (!isObj(file)) {
      err("G21030", base, "file must be an object.");
      return;
    }
    if (typeof file.mimeType !== "string" || file.mimeType === "") {
      err("G21031", `${base}/mimeType`, "file.mimeType is required.");
    }
    const hasUri = file.uri !== undefined;
    const hasBv = file.bufferView !== undefined;
    if (hasUri === hasBv) {
      err("G21032", base, "file must define exactly one of uri or bufferView.");
    }
    if (hasBv) {
      if (!isIndex(file.bufferView) || file.bufferView >= bufferViews.length) {
        err("G21033", `${base}/bufferView`, "file.bufferView does not reference an existing bufferView.");
      } else if (container?.kind === "glb") {
        const bv = bufferViews[file.bufferView];
        const ci = isObj(bv) && isIndex(bv.buffer) ? bufferChunkIndex(json, bv.buffer) : undefined;
        if (ci !== undefined && ci === container.jsonChunkIndex) {
          err("G21034", `${base}/bufferView`, "file data must not come from the main (first) JSON chunk.");
        }
      }
    }
    for (const [j, alias] of arr(file.aliases).entries()) {
      if (!isObj(alias) || typeof alias.alias !== "string" || !isIndex(alias.file) || alias.file >= files.length) {
        err("G21035", `${base}/aliases/${j}`, "alias must have a string `alias` and a `file` index into files.");
      }
    }
  });
  const externalAssets = arr(json.externalAssets);
  externalAssets.forEach((ea, i) => {
    const base = `/externalAssets/${i}`;
    if (!isObj(ea) || !isIndex(ea.file) || ea.file >= files.length) {
      err("G21036", `${base}/file`, "externalAsset.file must reference an existing file.");
      return;
    }
    const mime = files[ea.file]?.mimeType;
    if (mime !== "model/gltf+json" && mime !== "model/gltf-binary") {
      err("G21037", `${base}/file`, "externalAsset must reference a file with mimeType model/gltf+json or model/gltf-binary.");
    }
  });

  // Nodes
  const shapes = arr(json.shapes);
  arr(json.nodes).forEach((node, i) => {
    if (!isObj(node)) {
      return;
    }
    const base = `/nodes/${i}`;
    if (node.externalAsset !== undefined) {
      if (!isIndex(node.externalAsset) || node.externalAsset >= externalAssets.length) {
        err("G21038", `${base}/externalAsset`, "node.externalAsset does not reference an existing externalAssets entry.");
      }
      if (node.mesh !== undefined) {
        err("G21040", base, "A node must not define both externalAsset and mesh.");
      }
    }
    if (node.boundingVolume !== undefined) {
      const bv = node.boundingVolume;
      const shapeIndex = isObj(bv) ? bv.shape : undefined;
      if (!isIndex(shapeIndex) || shapeIndex >= shapes.length) {
        err("G21041", `${base}/boundingVolume/shape`, "boundingVolume.shape must reference an existing shape.");
      } else if (shapes[shapeIndex]?.type !== "box" && shapes[shapeIndex]?.type !== "sphere") {
        err("G21041", `${base}/boundingVolume/shape`, "boundingVolume shapes must be of type box or sphere.");
      }
    }
    if (node.visible !== undefined && !active) {
      warn("G21090", `${base}/visible`, "node.visible is ignored because asset.minVersion is below 2.1.");
    }
  });

  // Shapes
  shapes.forEach((shape, i) => {
    const base = `/shapes/${i}`;
    if (!isObj(shape) || typeof shape.type !== "string") {
      err("G21042", `${base}/type`, "shape.type is required.");
      return;
    }
    if (BUILTIN_SHAPES.includes(shape.type)) {
      for (const other of BUILTIN_SHAPES) {
        if (other !== shape.type && shape[other] !== undefined) {
          err("G21043", `${base}/${other}`, `A ${shape.type} shape must not define a ${other} property.`);
        }
      }
      if ((shape.type === "mesh" || shape.type === "convexMesh") && !isObj(shape[shape.type])) {
        err("G21044", `${base}/${shape.type}`, `A ${shape.type} shape must define its ${shape.type} property.`);
      }
    }
  });

  // Gated core features, scenes, quantization (warnings)
  for (const [i, mat] of arr(json.materials).entries()) {
    if (isObj(mat) && mat.emissiveStrength !== undefined && !active) {
      warn("G21092", `/materials/${i}/emissiveStrength`, "material.emissiveStrength is ignored because asset.minVersion is below 2.1.");
    }
  }
  for (const [i, anim] of arr(json.animations).entries()) {
    for (const [j, ch] of arr(anim?.channels).entries()) {
      if (ch?.target?.path === "visible" && !active) {
        warn("G21091", `/animations/${i}/channels/${j}`, "The animation `visible` path is ignored because asset.minVersion is below 2.1.");
      }
    }
  }
  for (const [i, img] of arr(json.images).entries()) {
    if (img?.mimeType === "image/webp" && !active && !arr(json.extensionsUsed).includes("EXT_texture_webp")) {
      warn("G21093", `/images/${i}`, "image/webp requires asset.minVersion >= 2.1 (or EXT_texture_webp).");
    }
  }
  if (!active && !arr(json.extensionsUsed).includes("KHR_mesh_quantization") && usesQuantizedAttributes(json)) {
    warn("G21094", "/meshes", "Quantized vertex attributes require asset.minVersion >= 2.1 (or KHR_mesh_quantization); decoding anyway.");
  }
  if (arr(json.scenes).length > 1) {
    warn("G21070", "/scenes", "More than one scene is deprecated in glTF 2.1.");
  }
  if (typeof json.scene === "number" && json.scene !== 0) {
    warn("G21071", "/scene", "A `scene` other than 0 is deprecated in glTF 2.1.");
  }
  return out;
}

export type UniqueIdEntry = { id: string; pointer: string; value: any };

/** Lookup of unique IDs (uid -> JSON pointer -> resolved object) for one asset. */
export class UniqueIdIndex {
  private entries = new Map<string, UniqueIdEntry>();
  private byPointer = new Map<string, string[]>();

  constructor(json: any) {
    const ids = isObj(json?.uniqueIds) ? json.uniqueIds : {};
    for (const [id, entry] of Object.entries(ids)) {
      const pointer = isObj(entry) && typeof (entry as any).pointer === "string" ? (entry as any).pointer : undefined;
      if (pointer === undefined) {
        continue;
      }
      const resolved = resolveJsonPointer(json, pointer);
      if (!resolved.found) {
        continue;
      }
      this.entries.set(id, { id, pointer, value: resolved.value });
      const list = this.byPointer.get(pointer) ?? [];
      list.push(id);
      this.byPointer.set(pointer, list);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Exact, case-sensitive lookup. */
  get(id: string): UniqueIdEntry | undefined {
    return this.entries.get(id);
  }

  list(): UniqueIdEntry[] {
    return [...this.entries.values()];
  }

  /** UIDs that point at the given pointer (e.g. "/nodes/3"). */
  idsFor(pointer: string): string[] {
    return this.byPointer.get(pointer) ?? [];
  }
}

/** Effective emissive color of a material: emissiveFactor * emissiveStrength when 2.1 core is active. */
export function effectiveEmissive(material: any, active: boolean): [number, number, number] {
  const f = material?.emissiveFactor ?? [0, 0, 0];
  const s = active && typeof material?.emissiveStrength === "number" ? material.emissiveStrength : 1;
  return [f[0] * s, f[1] * s, f[2] * s];
}
