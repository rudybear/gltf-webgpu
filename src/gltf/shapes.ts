// glTF 2.1 shapes and node bounding volumes (spec "Bounding Volumes" and
// "Shapes"): wireframe geometry for the debug overlay and world-space bounds
// for culling/inspection. Pure math, no DOM.

export type Vec3 = [number, number, number];

export type ShapeDef = {
  name?: string;
  type: string;
  box?: { size: number[] };
  sphere?: { radius: number };
  capsule?: { height: number; radiusTop?: number; radiusBottom?: number };
  cylinder?: { height: number; radiusTop?: number; radiusBottom?: number };
  plane?: { sizeX?: number; sizeZ?: number };
  mesh?: { mesh: number };
  convexMesh?: { mesh: number };
};

export type BoundingVolumeDef = {
  shape: number;
  translation?: Vec3;
  rotation?: [number, number, number, number];
  scale?: Vec3;
};

/** Positions + optional indices of a mesh's single primitive, for mesh-based shapes. */
export type ShapeMeshData = { positions: Float32Array; indices?: ArrayLike<number> };
export type ShapeMeshProvider = (meshIndex: number) => ShapeMeshData | null;

export type Aabb = { min: Vec3; max: Vec3 };

const CIRCLE_SEGMENTS = 32;
const MAX_MESH_SEGMENTS = 20000;
/** Visual extent used when drawing a plane that has infinite extents. */
export const INFINITE_PLANE_DRAW_SIZE = 10;

function pushSeg(out: number[], a: Vec3, b: Vec3) {
  out.push(a[0], a[1], a[2], b[0], b[1], b[2]);
}

/** Circle in plane (axisA, axisB) around `center`. */
function circle(out: number[], center: Vec3, radius: number, axisA: 0 | 1 | 2, axisB: 0 | 1 | 2, from = 0, to = Math.PI * 2) {
  if (radius <= 0) {
    return;
  }
  const steps = Math.max(2, Math.round((CIRCLE_SEGMENTS * (to - from)) / (Math.PI * 2)));
  let prev: Vec3 | null = null;
  for (let i = 0; i <= steps; i += 1) {
    const t = from + ((to - from) * i) / steps;
    const p: Vec3 = [center[0], center[1], center[2]];
    p[axisA] += Math.cos(t) * radius;
    p[axisB] += Math.sin(t) * radius;
    if (prev) {
      pushSeg(out, prev, p);
    }
    prev = p;
  }
}

/** Local-space axis-aligned bounds of a shape (undefined if unbounded/unknown). */
export function shapeLocalBounds(shape: ShapeDef, meshes?: ShapeMeshProvider): Aabb | undefined {
  switch (shape.type) {
    case "box": {
      const s = shape.box?.size ?? [1, 1, 1];
      return { min: [-s[0] / 2, -s[1] / 2, -s[2] / 2], max: [s[0] / 2, s[1] / 2, s[2] / 2] };
    }
    case "sphere": {
      const r = shape.sphere?.radius ?? 0.5;
      return { min: [-r, -r, -r], max: [r, r, r] };
    }
    case "capsule":
    case "cylinder": {
      const d = (shape as any)[shape.type] ?? {};
      const h = d.height ?? 1;
      const rt = d.radiusTop ?? 0.5;
      const rb = d.radiusBottom ?? 0.5;
      const r = Math.max(rt, rb);
      const capsule = shape.type === "capsule";
      return { min: [-r, -h / 2 - (capsule ? rb : 0), -r], max: [r, h / 2 + (capsule ? rt : 0), r] };
    }
    case "plane": {
      const hx = (shape.plane?.sizeX ?? INFINITE_PLANE_DRAW_SIZE) / 2;
      const hz = (shape.plane?.sizeZ ?? INFINITE_PLANE_DRAW_SIZE) / 2;
      return { min: [-hx, 0, -hz], max: [hx, 0, hz] };
    }
    case "mesh":
    case "convexMesh": {
      const index = shape.type === "mesh" ? shape.mesh?.mesh : shape.convexMesh?.mesh;
      const data = index === undefined ? null : meshes?.(index) ?? null;
      if (!data || data.positions.length < 3) {
        return undefined;
      }
      const min: Vec3 = [Infinity, Infinity, Infinity];
      const max: Vec3 = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i + 2 < data.positions.length; i += 3) {
        for (let k = 0; k < 3; k += 1) {
          min[k] = Math.min(min[k], data.positions[i + k]);
          max[k] = Math.max(max[k], data.positions[i + k]);
        }
      }
      return { min, max };
    }
    default:
      return undefined;
  }
}

/** Line-segment list (xyz,xyz per segment, local space) approximating a shape's surface. */
export function shapeLines(shape: ShapeDef, meshes?: ShapeMeshProvider): Float32Array {
  const out: number[] = [];
  switch (shape.type) {
    case "box": {
      const [sx, sy, sz] = (shape.box?.size ?? [1, 1, 1]).map((v) => v / 2);
      const c: Vec3[] = [];
      for (let i = 0; i < 8; i += 1) {
        c.push([i & 1 ? sx : -sx, i & 2 ? sy : -sy, i & 4 ? sz : -sz]);
      }
      for (let i = 0; i < 8; i += 1) {
        for (const bit of [1, 2, 4]) {
          if (!(i & bit)) {
            pushSeg(out, c[i], c[i | bit]);
          }
        }
      }
      break;
    }
    case "sphere": {
      const r = shape.sphere?.radius ?? 0.5;
      circle(out, [0, 0, 0], r, 0, 1);
      circle(out, [0, 0, 0], r, 1, 2);
      circle(out, [0, 0, 0], r, 0, 2);
      break;
    }
    case "capsule": {
      const d = shape.capsule ?? { height: 1 };
      const h = d.height / 2;
      const rt = d.radiusTop ?? 0.5;
      const rb = d.radiusBottom ?? 0.5;
      circle(out, [0, h, 0], rt, 0, 2);
      circle(out, [0, -h, 0], rb, 0, 2);
      // Hemispherical caps in the XY and ZY planes.
      circle(out, [0, h, 0], rt, 0, 1, 0, Math.PI);
      circle(out, [0, h, 0], rt, 2, 1, 0, Math.PI);
      circle(out, [0, -h, 0], rb, 0, 1, Math.PI, Math.PI * 2);
      circle(out, [0, -h, 0], rb, 2, 1, Math.PI, Math.PI * 2);
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        pushSeg(out, [x * rt, h, z * rt], [x * rb, -h, z * rb]);
      }
      break;
    }
    case "cylinder": {
      const d = shape.cylinder ?? { height: 1 };
      const h = d.height / 2;
      const rt = d.radiusTop ?? 0.5;
      const rb = d.radiusBottom ?? 0.5;
      circle(out, [0, h, 0], rt, 0, 2);
      circle(out, [0, -h, 0], rb, 0, 2);
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        pushSeg(out, [x * rt, h, z * rt], [x * rb, -h, z * rb]);
      }
      break;
    }
    case "plane": {
      const hx = (shape.plane?.sizeX ?? INFINITE_PLANE_DRAW_SIZE) / 2;
      const hz = (shape.plane?.sizeZ ?? INFINITE_PLANE_DRAW_SIZE) / 2;
      const c: Vec3[] = [[-hx, 0, -hz], [hx, 0, -hz], [hx, 0, hz], [-hx, 0, hz]];
      for (let i = 0; i < 4; i += 1) {
        pushSeg(out, c[i], c[(i + 1) % 4]);
      }
      pushSeg(out, [0, 0, 0], [0, Math.min(hx, hz) * 0.5, 0]); // +Y normal
      if (shape.plane?.sizeX === undefined || shape.plane?.sizeZ === undefined) {
        pushSeg(out, c[0], c[2]); // cross marks an unbounded plane drawn at finite size
        pushSeg(out, c[1], c[3]);
      }
      break;
    }
    case "mesh":
    case "convexMesh": {
      const index = shape.type === "mesh" ? shape.mesh?.mesh : shape.convexMesh?.mesh;
      const data = index === undefined ? null : meshes?.(index) ?? null;
      if (!data) {
        break;
      }
      const count = data.indices ? data.indices.length : data.positions.length / 3;
      const triangles = Math.floor(count / 3);
      const stride = Math.max(1, Math.ceil((triangles * 3) / MAX_MESH_SEGMENTS));
      const vertex = (i: number): Vec3 => {
        const v = (data.indices ? data.indices[i] : i) * 3;
        return [data.positions[v], data.positions[v + 1], data.positions[v + 2]];
      };
      for (let t = 0; t < triangles; t += stride) {
        const a = vertex(t * 3);
        const b = vertex(t * 3 + 1);
        const c = vertex(t * 3 + 2);
        pushSeg(out, a, b);
        pushSeg(out, b, c);
        pushSeg(out, c, a);
      }
      break;
    }
    default:
      break;
  }
  return new Float32Array(out);
}

/** Column-major 4x4 from T, R (unit quaternion xyzw), S. */
export function trsToMat4(t: Vec3 = [0, 0, 0], r: [number, number, number, number] = [0, 0, 0, 1], s: Vec3 = [1, 1, 1]): Float32Array {
  const [x, y, z, w] = r;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
  return new Float32Array([
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0,
    (xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0,
    (xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1
  ]);
}

export function mulMat4(a: ArrayLike<number>, b: ArrayLike<number>): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += a[k * 4 + r] * b[c * 4 + k];
      }
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

export function transformPoint(m: ArrayLike<number>, p: Vec3): Vec3 {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]
  ];
}

/** Axis-aligned bounds of a local AABB after an arbitrary (possibly skewed) transform. */
export function transformAabb(m: ArrayLike<number>, box: Aabb): Aabb {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i += 1) {
    const p = transformPoint(m, [i & 1 ? box.max[0] : box.min[0], i & 2 ? box.max[1] : box.min[1], i & 4 ? box.max[2] : box.min[2]]);
    for (let k = 0; k < 3; k += 1) {
      min[k] = Math.min(min[k], p[k]);
      max[k] = Math.max(max[k], p[k]);
    }
  }
  return { min, max };
}

/** Local matrix of a bounding volume (its own TRS, applied before the node's world matrix). */
export function boundingVolumeMatrix(bv: BoundingVolumeDef): Float32Array {
  return trsToMat4(bv.translation, bv.rotation, bv.scale);
}

export type BoundingVolumeWorld = {
  type: "box" | "sphere";
  /** AABB enclosing the transformed volume (the form most engines cull with). */
  aabb: Aabb;
  center: Vec3;
  /** World radius for spheres (radius * largest axis scale); box: radius of the circumscribed sphere. */
  radius: number;
};

/** World-space bounds of a node's bounding volume: nodeWorld * bvLocal applied to the shape. */
export function boundingVolumeWorld(nodeWorld: ArrayLike<number>, bv: BoundingVolumeDef, shape: ShapeDef): BoundingVolumeWorld | undefined {
  if (shape.type !== "box" && shape.type !== "sphere") {
    return undefined;
  }
  const local = shapeLocalBounds(shape);
  if (!local) {
    return undefined;
  }
  const m = mulMat4(nodeWorld, boundingVolumeMatrix(bv));
  const center = transformPoint(m, [0, 0, 0]);
  let aabb = transformAabb(m, local);
  if (shape.type === "sphere") {
    // Tight AABB of the (possibly sheared / non-uniformly scaled) ellipsoid: r * |row_i of the linear part|.
    const r = shape.sphere?.radius ?? 0.5;
    const half: Vec3 = [0, 1, 2].map((i) => r * Math.hypot(m[i], m[4 + i], m[8 + i])) as Vec3;
    aabb = {
      min: [center[0] - half[0], center[1] - half[1], center[2] - half[2]],
      max: [center[0] + half[0], center[1] + half[1], center[2] + half[2]]
    };
  }
  const scale = Math.max(
    Math.hypot(m[0], m[1], m[2]),
    Math.hypot(m[4], m[5], m[6]),
    Math.hypot(m[8], m[9], m[10])
  );
  const localRadius =
    shape.type === "sphere"
      ? shape.sphere?.radius ?? 0.5
      : Math.hypot(local.max[0], local.max[1], local.max[2]);
  return { type: shape.type, aabb, center, radius: localRadius * scale };
}
