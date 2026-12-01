// Debug overlay (2D canvas stacked over the WebGPU canvas) that draws glTF 2.1
// shapes and node bounding volumes as wireframes. Projecting the segments on
// the CPU keeps this independent of the renderer's pipelines.

import type { RenderScene } from "../gltf";
import { boundingVolumeMatrix, mulMat4, shapeLocalBounds } from "../gltf/shapes";

const BV_COLOR = "#ff9d2e";
const SHAPE_COLOR = "#22c5d6";

export class ShapesOverlay {
  enabled = false;
  private ctx: CanvasRenderingContext2D | null;

  constructor(private overlay: HTMLCanvasElement, private host: HTMLCanvasElement) {
    this.ctx = overlay.getContext("2d");
  }

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    if (!enabled) {
      this.clear();
    }
  }

  private clear() {
    this.ctx?.clearRect(0, 0, this.overlay.width, this.overlay.height);
  }

  /** Statistics of the last draw, for automated checks. */
  lastDrawn = { boundingVolumes: 0, shapes: 0, segments: 0 };

  draw(scene: RenderScene | null, viewProj: Float32Array) {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    if (this.overlay.width !== this.host.width || this.overlay.height !== this.host.height) {
      this.overlay.width = this.host.width;
      this.overlay.height = this.host.height;
    }
    this.clear();
    this.lastDrawn = { boundingVolumes: 0, shapes: 0, segments: 0 };
    if (!this.enabled || !scene || scene.shapes.length === 0) {
      return;
    }
    const used = new Set<number>();
    ctx.lineWidth = Math.max(1, this.overlay.width / 640);

    // Node bounding volumes: nodeWorld * bvLocal applied to the shape.
    ctx.strokeStyle = BV_COLOR;
    for (const bv of scene.boundingVolumes) {
      const node = scene.nodes[bv.nodeIndex];
      const shape = scene.shapes[bv.shapeIndex];
      if (!node || !shape) {
        continue;
      }
      used.add(bv.shapeIndex);
      this.lastDrawn.boundingVolumes += 1;
      this.drawLines(ctx, shape.lines, mulMat4(node.worldMatrix, boundingVolumeMatrix(bv.def)), viewProj);
    }

    // Shapes not used by a bounding volume: laid out in a row under the scene.
    ctx.strokeStyle = SHAPE_COLOR;
    const bounds = scene.bounds;
    let x = bounds ? bounds.min[0] : 0;
    const y = bounds ? bounds.min[1] - 1 : -1;
    for (const shape of scene.shapes) {
      if (used.has(shape.index)) {
        continue;
      }
      const local = shapeLocalBounds(shape.def);
      const width = local ? Math.min(4, local.max[0] - local.min[0]) : 1;
      const cx = x + width / 2 - (local ? (local.min[0] + local.max[0]) / 2 : 0);
      x += width + 0.5;
      this.lastDrawn.shapes += 1;
      const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, cx, y - (local ? local.min[1] : 0), bounds ? bounds.center[2] : 0, 1]);
      this.drawLines(ctx, shape.lines, m, viewProj);
    }
  }

  private drawLines(ctx: CanvasRenderingContext2D, lines: Float32Array, model: ArrayLike<number>, viewProj: Float32Array) {
    const mvp = mulMat4(viewProj, model);
    const w = this.overlay.width;
    const h = this.overlay.height;
    ctx.beginPath();
    for (let i = 0; i + 5 < lines.length; i += 6) {
      const a = clip(mvp, lines[i], lines[i + 1], lines[i + 2]);
      const b = clip(mvp, lines[i + 3], lines[i + 4], lines[i + 5]);
      const eps = 1e-4;
      if (a[3] <= eps && b[3] <= eps) {
        continue;
      }
      let pa = a;
      let pb = b;
      if (a[3] <= eps || b[3] <= eps) {
        // Clip against the near side of the eye plane (w = eps).
        const t = (eps - a[3]) / (b[3] - a[3]);
        const mid: [number, number, number, number] = [
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          a[2] + (b[2] - a[2]) * t,
          eps
        ];
        if (a[3] <= eps) {
          pa = mid;
        } else {
          pb = mid;
        }
      }
      ctx.moveTo((pa[0] / pa[3] * 0.5 + 0.5) * w, (1 - (pa[1] / pa[3] * 0.5 + 0.5)) * h);
      ctx.lineTo((pb[0] / pb[3] * 0.5 + 0.5) * w, (1 - (pb[1] / pb[3] * 0.5 + 0.5)) * h);
      this.lastDrawn.segments += 1;
    }
    ctx.stroke();
  }
}

function clip(m: ArrayLike<number>, x: number, y: number, z: number): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15]
  ];
}
