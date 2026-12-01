// GLB container parsing for GLBv2 and GLBv3 (glTF 2.1 draft @895b1e2,
// "GLB File Format Specification"). Read-only and DOM-free so it can run in
// both the browser and a plain Node test harness.
//
// GLBv3 differences handled here:
//  - header length is a u64 (header = 16 bytes), chunk header = type u32,
//    encoding u32, chunkLength u64 (16 bytes);
//  - chunks are 8-byte aligned (padding lives outside chunkLength);
//  - any number of JSON/BIN chunks; the *first* JSON chunk is the main glTF
//    JSON and need not be chunk 0;
//  - `buffer.chunk` selects the chunk backing a buffer; buffers[0] without
//    `uri`/`chunk` implicitly uses chunk 1 (which must be BIN);
//  - a non-zero chunk encoding is unknown: the main JSON chunk refuses to
//    load, any other chunk throws only when something actually reads it.

export const GLB_MAGIC = 0x46546c67;
export const CHUNK_JSON = 0x4e4f534a;
export const CHUNK_BIN = 0x004e4942;
export const GLB_CHUNK_ENCODING_PLAIN = 0;

export type GlbChunk = { type: number; encoding: number; bytes: Uint8Array };

export type Container = {
  kind: "glb" | "gltf";
  /** GLB container version; undefined for plain .gltf JSON. */
  glbVersion?: 2 | 3;
  chunks: GlbChunk[];
  /** Index of the main JSON chunk (-1 for plain glTF). */
  jsonChunkIndex: number;
  json: any;
};

export function isGlbBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) {
    return false;
  }
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true) === GLB_MAGIC;
}

function readU64(view: DataView, offset: number, what: string): number {
  const value = view.getBigUint64(offset, true);
  if (value >> 63n !== 0n) {
    throw new Error(`GLB ${what} has its most significant bit set.`);
  }
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`GLB ${what} exceeds Number.MAX_SAFE_INTEGER and is not supported.`);
  }
  return Number(value);
}

function parseJsonText(text: string): any {
  const json = JSON.parse(text);
  if (!json || typeof json !== "object" || !json.asset?.version) {
    throw new Error("Invalid glTF asset.");
  }
  return json;
}

export function parseContainer(input: Uint8Array | ArrayBuffer | string): Container {
  if (typeof input === "string") {
    return { kind: "gltf", chunks: [], jsonChunkIndex: -1, json: parseJsonText(input) };
  }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isGlbBytes(bytes)) {
    return { kind: "gltf", chunks: [], jsonChunkIndex: -1, json: parseJsonText(new TextDecoder().decode(bytes)) };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint32(4, true);
  if (version !== 2 && version !== 3) {
    throw new Error(`Unsupported GLB container version ${version} (expected 2 or 3).`);
  }
  return version === 2 ? parseGlbV2(bytes, view) : parseGlbV3(bytes, view);
}

function parseGlbV2(bytes: Uint8Array, view: DataView): Container {
  if (view.getUint32(8, true) !== bytes.byteLength) {
    throw new Error("GLB length mismatch.");
  }
  const chunks: GlbChunk[] = [];
  let jsonChunkIndex = -1;
  let json: any;
  let offset = 12;
  while (offset < bytes.byteLength) {
    if (offset + 8 > bytes.byteLength) {
      throw new Error("GLB chunk header out of bounds.");
    }
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.byteLength) {
      throw new Error("GLB chunk out of bounds.");
    }
    const chunkBytes = bytes.slice(start, end);
    chunks.push({ type, encoding: GLB_CHUNK_ENCODING_PLAIN, bytes: chunkBytes });
    if (type === CHUNK_JSON && jsonChunkIndex === -1) {
      jsonChunkIndex = chunks.length - 1;
      json = parseJsonText(new TextDecoder().decode(chunkBytes));
    }
    offset = end;
  }
  if (jsonChunkIndex === -1) {
    throw new Error("GLB missing JSON chunk.");
  }
  return { kind: "glb", glbVersion: 2, chunks, jsonChunkIndex, json };
}

function parseGlbV3(bytes: Uint8Array, view: DataView): Container {
  if (bytes.byteLength < 16) {
    throw new Error("GLB too short for a version 3 header.");
  }
  const total = readU64(view, 8, "length");
  if (total !== bytes.byteLength) {
    throw new Error("GLB length mismatch.");
  }
  const chunks: GlbChunk[] = [];
  let jsonChunkIndex = -1;
  let json: any;
  let offset = 16;
  while (offset < total) {
    if (offset + 16 > total) {
      throw new Error("GLB chunk header out of bounds.");
    }
    const type = view.getUint32(offset, true);
    const encoding = view.getUint32(offset + 4, true);
    const length = readU64(view, offset + 8, "chunkLength");
    const start = offset + 16;
    const end = start + length;
    if (end > total) {
      throw new Error("GLB chunk out of bounds.");
    }
    chunks.push({ type, encoding, bytes: bytes.slice(start, end) });
    if (type === CHUNK_JSON && jsonChunkIndex === -1) {
      if (encoding !== GLB_CHUNK_ENCODING_PLAIN) {
        throw new Error(`GLB main JSON chunk has unknown chunk encoding 0x${encoding.toString(16)}; refusing to load.`);
      }
      jsonChunkIndex = chunks.length - 1;
      json = parseJsonText(new TextDecoder().decode(chunks[jsonChunkIndex].bytes));
    }
    // Padding (up to the next 8-byte boundary) sits outside chunkLength and is
    // only mandatory between chunks; tolerate a short trailing run.
    offset = Math.min(Math.ceil(end / 8) * 8, total);
  }
  if (jsonChunkIndex === -1) {
    throw new Error("GLB missing JSON chunk.");
  }
  return { kind: "glb", glbVersion: 3, chunks, jsonChunkIndex, json };
}

export function getChunkBytes(container: Container, index: number): Uint8Array {
  const chunk = container.chunks[index];
  if (!chunk) {
    throw new Error(`GLB has no chunk ${index}.`);
  }
  if (chunk.encoding !== GLB_CHUNK_ENCODING_PLAIN) {
    throw new Error(`GLB chunk ${index} has unknown chunk encoding 0x${chunk.encoding.toString(16)}; refusing to load.`);
  }
  return chunk.bytes;
}

/**
 * Chunk index backing `json.buffers[bufferIndex]`: explicit `chunk`, else the
 * implicit rule (buffer 0 without uri/chunk uses chunk 1). Undefined if the
 * buffer is not GLB-stored.
 */
export function bufferChunkIndex(json: any, bufferIndex: number): number | undefined {
  const buffer = json?.buffers?.[bufferIndex];
  if (!buffer || typeof buffer !== "object") {
    return undefined;
  }
  if (typeof buffer.chunk === "number") {
    return buffer.chunk;
  }
  if (bufferIndex === 0 && buffer.uri === undefined) {
    return 1;
  }
  return undefined;
}

/** Bytes of a GLB-stored buffer (trimmed to byteLength), or undefined if the buffer has no chunk. */
export function getBufferBytes(container: Container, bufferIndex: number): Uint8Array | undefined {
  if (container.kind !== "glb") {
    return undefined;
  }
  const chunkIndex = bufferChunkIndex(container.json, bufferIndex);
  if (chunkIndex === undefined) {
    return undefined;
  }
  const buffer = container.json.buffers[bufferIndex];
  let chunk = container.chunks[chunkIndex];
  if (container.glbVersion === 2 && typeof buffer.chunk !== "number") {
    // GLBv2 has exactly one BIN chunk; do not insist on its position.
    chunk = container.chunks.find((c) => c.type === CHUNK_BIN) as GlbChunk;
    if (!chunk) {
      throw new Error("GLB binary chunk missing.");
    }
    return trimToBuffer(chunk.bytes, buffer.byteLength, bufferIndex, container.chunks.indexOf(chunk));
  }
  if (!chunk) {
    throw new Error(`buffers[${bufferIndex}] references missing GLB chunk ${chunkIndex}.`);
  }
  if (typeof buffer.chunk !== "number" && chunk.type !== CHUNK_BIN) {
    throw new Error("buffers[0] implicitly references chunk 1, which is not a BIN chunk.");
  }
  return trimToBuffer(getChunkBytes(container, chunkIndex), buffer.byteLength, bufferIndex, chunkIndex);
}

function trimToBuffer(bytes: Uint8Array, byteLength: unknown, bufferIndex: number, chunkIndex: number): Uint8Array {
  if (typeof byteLength === "number") {
    if (byteLength > bytes.length) {
      throw new Error(`buffers[${bufferIndex}].byteLength (${byteLength}) exceeds chunk ${chunkIndex} length (${bytes.length}).`);
    }
    return bytes.subarray(0, byteLength);
  }
  return bytes;
}
