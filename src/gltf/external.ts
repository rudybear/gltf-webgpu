// glTF 2.1 file references + external assets (spec "File References" and
// "Referencing External Assets"), implemented by *flattening*: every node with
// `externalAsset` receives its own copy of the nested asset's default-scene
// root nodes as children. The result is one ordinary glTF JSON (original
// indices unchanged, nested content appended) plus the resolved bytes of all
// buffers/images, so the rest of the loader and renderer need no knowledge of
// nesting. Heavy, immutable data (buffers, accessors, bufferViews, images,
// samplers, textures) is shared between instances; nodes, meshes, materials
// and skins are copied per instance, as the spec's implementation note
// requires. DOM-free so it can run in the node test harness.

import { bufferChunkIndex, getBufferBytes, isGlbBytes, parseContainer, type Container } from "./container";
import { Gltf21ValidationError, core21Active, validate21, type Diagnostic } from "./gltf21";

/** Reads the bytes behind a (base-joined) resource path or URL. */
export type UriResolver = (uri: string) => Promise<Uint8Array>;

export type ImageSource = { bytes: Uint8Array; mimeType?: string } | null;

export type ExternalAssetInstance = {
  /** Host node index carrying `externalAsset`. */
  node: number;
  externalAsset: number;
  /** Identity (resolved URI or embedded location) of the nested asset. */
  identity: string;
  /** Host indices of the instantiated roots (children appended to `node`). */
  roots: number[];
};

export type FlatAsset = {
  json: any;
  container: Container;
  buffers: ArrayBuffer[];
  images: ImageSource[];
  instances: ExternalAssetInstance[];
  diagnostics: Diagnostic[];
};

type Ctx = {
  resolver: UriResolver;
  /** Directory (with trailing "/") against which relative URIs resolve. */
  base: string;
  /** Aliases visible to this asset only (not inherited), alias -> file loader. */
  aliases: Map<string, () => Promise<Resource>>;
  identity: string;
  stack: string[];
  cache: Map<string, Promise<FlatAsset>>;
  depth: number;
};

type Resource = { bytes: Uint8Array; identity: string; base: string };

const MAX_DEPTH = 16;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i + 1);
}

/** Join a relative URI to a base directory, normalizing "." and ".." segments. */
export function joinUri(base: string, rel: string): string {
  if (SCHEME.test(rel) || rel.startsWith("/")) {
    return rel;
  }
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)?(.*)$/i.exec(base) as RegExpExecArray;
  const origin = m[1] ?? "";
  const path = m[2];
  const out = path.split("/").filter((p) => p !== "");
  for (const seg of rel.split("/")) {
    if (seg === "." || seg === "") {
      continue;
    }
    if (seg === ".." && out.length > 0 && out[out.length - 1] !== "..") {
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return origin + (path.startsWith("/") ? "/" : "") + out.join("/");
}

export function decodeDataUrl(uri: string): { bytes: Uint8Array; mimeType: string } {
  const comma = uri.indexOf(",");
  if (comma < 0) {
    throw new Error("Invalid data URI.");
  }
  const header = uri.slice(5, comma);
  const payload = uri.slice(comma + 1);
  const mimeType = header.split(";")[0] || "application/octet-stream";
  if (/;base64$/i.test(header)) {
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return { bytes, mimeType };
  }
  return { bytes: new TextEncoder().encode(decodeURIComponent(payload)), mimeType };
}

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);

async function readResource(ctx: Ctx, uri: string): Promise<Resource> {
  const alias = ctx.aliases.get(uri);
  if (alias) {
    return alias();
  }
  if (uri.startsWith("data:")) {
    return { bytes: decodeDataUrl(uri).bytes, identity: `data:${uri.length}:${uri.slice(-24)}`, base: ctx.base };
  }
  const full = joinUri(ctx.base, uri);
  return { bytes: await ctx.resolver(full), identity: full, base: dirname(full) };
}

function resolveAssetBuffers(json: any, container: Container, ctx: Ctx): Promise<ArrayBuffer[]> {
  return Promise.all(
    (json.buffers ?? []).map(async (buffer: any, i: number): Promise<ArrayBuffer> => {
      if (buffer.uri !== undefined) {
        return toArrayBuffer((await readResource(ctx, buffer.uri)).bytes);
      }
      const bytes = getBufferBytes(container, i);
      if (!bytes) {
        throw new Error(`buffers[${i}] has no uri and no GLB chunk.`);
      }
      return toArrayBuffer(bytes);
    })
  );
}

async function resolveAssetImages(json: any, buffers: ArrayBuffer[], ctx: Ctx): Promise<ImageSource[]> {
  const out: ImageSource[] = [];
  for (const image of json.images ?? []) {
    try {
      if (image.uri !== undefined) {
        const bytes = image.uri.startsWith("data:") ? decodeDataUrl(image.uri) : undefined;
        if (bytes) {
          out.push({ bytes: bytes.bytes, mimeType: image.mimeType ?? bytes.mimeType });
        } else {
          out.push({ bytes: (await readResource(ctx, image.uri)).bytes, mimeType: image.mimeType });
        }
      } else if (image.bufferView !== undefined) {
        const view = json.bufferViews[image.bufferView];
        const start = view.byteOffset ?? 0;
        out.push({ bytes: new Uint8Array(buffers[view.buffer], start, view.byteLength), mimeType: image.mimeType });
      } else {
        out.push(null);
      }
    } catch {
      out.push(null);
    }
  }
  return out;
}

/** Load a file object's bytes (uri or bufferView) relative to the asset it belongs to. */
function fileLoader(json: any, buffers: ArrayBuffer[], ctx: Ctx, fileIndex: number): () => Promise<Resource> {
  return async () => {
    const file = json.files[fileIndex];
    if (file.uri !== undefined) {
      return readResource(ctx, file.uri);
    }
    const view = json.bufferViews?.[file.bufferView];
    if (!view) {
      throw new Error(`files[${fileIndex}] references a missing bufferView.`);
    }
    const start = view.byteOffset ?? 0;
    // Embedded assets resolve their relative URIs against the parent's base.
    return {
      bytes: new Uint8Array(buffers[view.buffer], start, view.byteLength),
      identity: `${ctx.identity}#files/${fileIndex}`,
      base: ctx.base
    };
  };
}

/**
 * Parse `source` (a .gltf/.glb file's bytes or text), resolve all of its
 * buffers and images and recursively instantiate nested external assets.
 */
export async function loadFlatAsset(
  source: Uint8Array | ArrayBuffer | string,
  options: { resolver: UriResolver; baseUri?: string; identity?: string }
): Promise<FlatAsset> {
  const ctx: Ctx = {
    resolver: options.resolver,
    base: options.baseUri ?? "",
    aliases: new Map(),
    identity: options.identity ?? "root",
    stack: [],
    cache: new Map(),
    depth: 0
  };
  return loadFromBytes(source, ctx);
}

async function loadFromBytes(source: Uint8Array | ArrayBuffer | string, ctx: Ctx): Promise<FlatAsset> {
  const container = parseContainer(source);
  const diagnostics = validate21(container.json, container);
  const errors = diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    throw new Gltf21ValidationError(errors);
  }
  const json = structuredClone(container.json);
  const buffers = await resolveAssetBuffers(json, container, ctx);
  const images = await resolveAssetImages(json, buffers, ctx);
  const host: FlatAsset = { json, container: { ...container, json }, buffers, images, instances: [], diagnostics };
  await instantiateExternalAssets(host, ctx);
  return host;
}

async function loadNested(host: FlatAsset, ctx: Ctx, externalAsset: number): Promise<{ flat: FlatAsset; identity: string }> {
  const json = host.json;
  const fileIndex = json.externalAssets[externalAsset].file;
  const file = json.files[fileIndex];
  const resource = await fileLoader(json, host.buffers, ctx, fileIndex)();
  const cycle = ctx.stack.indexOf(resource.identity);
  if (cycle >= 0 || resource.identity === ctx.identity) {
    throw new Error(
      `External asset cycle detected: ${[...ctx.stack, ctx.identity, resource.identity].join(" -> ")}`
    );
  }
  if (ctx.depth + 1 > MAX_DEPTH) {
    throw new Error(`External asset nesting deeper than ${MAX_DEPTH} levels.`);
  }
  // Aliases are declared on the referenced file object and are not inherited.
  const aliases = new Map<string, () => Promise<Resource>>();
  for (const alias of file.aliases ?? []) {
    aliases.set(alias.alias, fileLoader(json, host.buffers, ctx, alias.file));
  }
  const nestedCtx: Ctx = {
    resolver: ctx.resolver,
    base: resource.base,
    aliases,
    identity: resource.identity,
    stack: [...ctx.stack, ctx.identity],
    cache: ctx.cache,
    depth: ctx.depth + 1
  };
  const key = `${ctx.identity}|${fileIndex}`;
  let pending = ctx.cache.get(key);
  if (!pending) {
    pending = loadFromBytes(resource.bytes, nestedCtx);
    ctx.cache.set(key, pending);
  }
  return { flat: await pending, identity: resource.identity };
}

async function instantiateExternalAssets(host: FlatAsset, ctx: Ctx): Promise<void> {
  const json = host.json;
  const originalCount = (json.nodes ?? []).length;
  const pools = new Map<FlatAsset, PoolOffsets>();
  for (let n = 0; n < originalCount; n += 1) {
    const node = json.nodes[n];
    if (node.externalAsset === undefined) {
      continue;
    }
    if (node.mesh !== undefined) {
      throw new Error(`nodes[${n}] defines both externalAsset and mesh.`);
    }
    const ea = json.externalAssets?.[node.externalAsset];
    if (!ea || json.files?.[ea.file] === undefined) {
      throw new Error(`nodes[${n}].externalAsset does not reference a valid external asset/file.`);
    }
    const { flat, identity } = await loadNested(host, ctx, node.externalAsset);
    for (const d of flat.diagnostics) {
      if (!host.diagnostics.includes(d)) {
        host.diagnostics.push({ ...d, message: `[${identity}] ${d.message}` });
      }
    }
    const roots = instantiate(host, flat, pools, n);
    host.instances.push({ node: n, externalAsset: node.externalAsset, identity, roots });
  }
}

type PoolOffsets = { buffer: number; bufferView: number; accessor: number; image: number; sampler: number; texture: number };

const arrOf = (json: any, key: string): any[] => (json[key] ??= []);

function appendPools(host: FlatAsset, nested: FlatAsset): PoolOffsets {
  const h = host.json;
  const n = nested.json;
  const off: PoolOffsets = {
    buffer: host.buffers.length,
    bufferView: arrOf(h, "bufferViews").length,
    accessor: arrOf(h, "accessors").length,
    image: arrOf(h, "images").length,
    sampler: arrOf(h, "samplers").length,
    texture: arrOf(h, "textures").length
  };
  for (const [i, b] of nested.buffers.entries()) {
    host.buffers.push(b);
    arrOf(h, "buffers").push({ byteLength: n.buffers?.[i]?.byteLength ?? b.byteLength });
  }
  for (const bv of n.bufferViews ?? []) {
    h.bufferViews.push({ ...structuredClone(bv), buffer: bv.buffer + off.buffer });
  }
  for (const acc of n.accessors ?? []) {
    const copy = structuredClone(acc);
    if (copy.bufferView !== undefined) {
      copy.bufferView += off.bufferView;
    }
    if (copy.sparse) {
      copy.sparse.indices.bufferView += off.bufferView;
      copy.sparse.values.bufferView += off.bufferView;
    }
    h.accessors.push(copy);
  }
  for (const [i, img] of (n.images ?? []).entries()) {
    const copy = structuredClone(img);
    // Bytes are already resolved; point the entry at them without a URI.
    delete copy.uri;
    delete copy.bufferView;
    h.images.push(copy);
    host.images.push(nested.images[i] ?? null);
  }
  for (const s of n.samplers ?? []) {
    h.samplers.push(structuredClone(s));
  }
  for (const t of n.textures ?? []) {
    const copy = structuredClone(t);
    if (copy.source !== undefined) {
      copy.source += off.image;
    }
    if (copy.sampler !== undefined) {
      copy.sampler += off.sampler;
    }
    const webp = copy.extensions?.EXT_texture_webp;
    if (webp?.source !== undefined) {
      webp.source += off.image;
    }
    h.textures.push(copy);
  }
  return off;
}

const KEPT_NODE_EXTENSIONS = ["KHR_node_visibility", "KHR_node_selectability", "KHR_node_hoverability"];

function remapTextureRefs(value: any, textureOffset: number) {
  if (Array.isArray(value)) {
    value.forEach((v) => remapTextureRefs(v, textureOffset));
  } else if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value)) {
      if (/texture$/i.test(key) && v && typeof v === "object" && typeof (v as any).index === "number") {
        (v as any).index += textureOffset;
      }
      remapTextureRefs(v, textureOffset);
    }
  }
}

function instantiate(host: FlatAsset, nested: FlatAsset, pools: Map<FlatAsset, PoolOffsets>, hostNode: number): number[] {
  const nj = nested.json;
  const hj = host.json;
  const sceneIndex = typeof nj.scene === "number" ? nj.scene : undefined;
  // Assets with no scenes array or no default scene are valid but attach nothing.
  const rootNodes: number[] | undefined = sceneIndex === undefined ? undefined : nj.scenes?.[sceneIndex]?.nodes;
  if (!rootNodes || rootNodes.length === 0) {
    return [];
  }
  let off = pools.get(nested);
  if (!off) {
    off = appendPools(host, nested);
    pools.set(nested, off);
  }
  const hostActive = core21Active(hj);
  const nestedActive = core21Active(nj);

  // Subtree of nodes reachable from the default scene's roots.
  const order: number[] = [];
  const seen = new Set<number>();
  const visit = (i: number) => {
    if (seen.has(i) || !nj.nodes?.[i]) {
      return;
    }
    seen.add(i);
    order.push(i);
    (nj.nodes[i].children ?? []).forEach(visit);
  };
  rootNodes.forEach(visit);

  const nodeMap = new Map<number, number>();
  const base = arrOf(hj, "nodes").length;
  order.forEach((old, k) => nodeMap.set(old, base + k));
  const meshMap = new Map<number, number>();
  const materialMap = new Map<number, number>();
  const skinMap = new Map<number, number>();

  const cloneMaterial = (old: number): number => {
    let idx = materialMap.get(old);
    if (idx === undefined) {
      const mat = structuredClone(nj.materials[old]);
      remapTextureRefs(mat, off!.texture);
      if (nestedActive && !hostActive && typeof mat.emissiveStrength === "number") {
        // Host ignores the core property: bake it into the factor.
        const f = mat.emissiveFactor ?? [0, 0, 0];
        mat.emissiveFactor = f.map((c: number) => c * mat.emissiveStrength);
      }
      if (nestedActive !== hostActive || !hostActive) {
        delete mat.emissiveStrength;
      }
      idx = arrOf(hj, "materials").length;
      hj.materials.push(mat);
      materialMap.set(old, idx);
    }
    return idx;
  };
  const cloneMesh = (old: number): number => {
    let idx = meshMap.get(old);
    if (idx === undefined) {
      const mesh = structuredClone(nj.meshes[old]);
      for (const prim of mesh.primitives ?? []) {
        for (const [k, a] of Object.entries(prim.attributes ?? {})) {
          prim.attributes[k] = (a as number) + off!.accessor;
        }
        if (prim.indices !== undefined) {
          prim.indices += off!.accessor;
        }
        for (const target of prim.targets ?? []) {
          for (const [k, a] of Object.entries(target)) {
            target[k] = (a as number) + off!.accessor;
          }
        }
        if (prim.material !== undefined) {
          prim.material = cloneMaterial(prim.material);
        }
      }
      idx = arrOf(hj, "meshes").length;
      hj.meshes.push(mesh);
      meshMap.set(old, idx);
    }
    return idx;
  };
  const cloneSkin = (old: number): number | undefined => {
    let idx = skinMap.get(old);
    if (idx === undefined) {
      const skin = structuredClone(nj.skins[old]);
      const joints = (skin.joints as number[]).map((j) => nodeMap.get(j));
      if (joints.some((j) => j === undefined)) {
        return undefined; // joints outside the instantiated subtree: cannot be represented
      }
      skin.joints = joints;
      if (skin.skeleton !== undefined) {
        const s = nodeMap.get(skin.skeleton);
        if (s === undefined) {
          delete skin.skeleton;
        } else {
          skin.skeleton = s;
        }
      }
      if (skin.inverseBindMatrices !== undefined) {
        skin.inverseBindMatrices += off!.accessor;
      }
      idx = arrOf(hj, "skins").length;
      hj.skins.push(skin);
      skinMap.set(old, idx);
    }
    return idx;
  };

  for (const old of order) {
    const copy = structuredClone(nj.nodes[old]);
    copy.children = (copy.children ?? []).map((c: number) => nodeMap.get(c)).filter((c: number | undefined) => c !== undefined);
    if (copy.children.length === 0) {
      delete copy.children;
    }
    if (copy.mesh !== undefined) {
      copy.mesh = cloneMesh(copy.mesh);
    }
    if (copy.skin !== undefined) {
      const skin = cloneSkin(copy.skin);
      if (skin === undefined) {
        delete copy.skin;
      } else {
        copy.skin = skin;
      }
    }
    // Resources of the nested asset's top-level arrays that we do not merge.
    delete copy.camera;
    delete copy.uniqueIds;
    if (copy.extensions) {
      for (const name of Object.keys(copy.extensions)) {
        if (!KEPT_NODE_EXTENSIONS.includes(name)) {
          delete copy.extensions[name];
        }
      }
    }
    // Reconcile 2.1 core gating between the nested asset and its host.
    if (copy.visible !== undefined) {
      if (nestedActive && !hostActive) {
        copy.extensions = { ...(copy.extensions ?? {}), KHR_node_visibility: { visible: copy.visible } };
      }
      if (!hostActive || !nestedActive) {
        delete copy.visible;
      }
    }
    hj.nodes.push(copy);
  }

  const roots = rootNodes.filter((r) => nodeMap.has(r)).map((r) => nodeMap.get(r) as number);
  const host_node = hj.nodes[hostNode];
  host_node.children = [...(host_node.children ?? []), ...roots];
  return roots;
}

// Re-exported for the loader.
export { isGlbBytes, bufferChunkIndex };
