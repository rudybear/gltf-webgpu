# glTF 2.1 (draft) support

Pinned to KhronosGroup/glTF `draft-2.1` @ `895b1e2a5e0016ec371449a6ab320b0888a5af76`
(`specification/2.1/`). Decisions follow the reference implementation in
`gltf-interactivity` (`packages/gltf`, `docs/design/gltf-2.1.md`) so both
engines agree on the shared fixtures.

## Where the code lives

| File | Role |
| --- | --- |
| `src/gltf/version.ts` | `version`/`minVersion` grammar, numeric compare, `minVersionAtLeast` (ported) |
| `src/gltf/container.ts` | GLBv2 + GLBv3 parsing, chunk list, `buffer.chunk`, implicit buffer 0, chunk-encoding refusal |
| `src/gltf/gltf21.ts` | Gating (`core21Active`), structural validation (`validate21`), `UniqueIdIndex`, JSON pointers |
| `src/gltf/external.ts` | `files` / `externalAssets` / `node.externalAsset` resolution by flattening |
| `src/gltf/shapes.ts` | Shape wireframes, bounding-volume world bounds (pure math) |
| `src/gltf/index.ts` | The loader: wires the above into `RenderScene` |
| `src/viewer/shapes-overlay.ts` | Debug overlay (2D canvas over the WebGPU canvas) |
| `tests/gltf21/run.ts` | Headless conformance run over the shared fixtures |

All of `container`, `gltf21`, `external`, `shapes` are DOM-free and run under plain Node.

## Gating rules

glTF 2.1 *core* features are active only when `asset.minVersion >= 2.1`
(`RenderScene.core21`). `asset.version` alone never activates them, and a missing
or malformed `minVersion` counts as inactive. Without `minVersion` the properties
are ignored (forward-compatibility rule) and a console warning plus a diagnostic is
recorded (`G21090` visible, `G21091` visible animation, `G21092` emissiveStrength,
`G21093` WebP, `G21094` quantization). The equivalent extensions
(`KHR_node_visibility`, `KHR_materials_emissive_strength`, `EXT_texture_webp`,
`KHR_mesh_quantization`) keep working independently of the gate.

Structural features that are not "core behavior" (uniqueIds, files, externalAssets,
shapes, boundingVolume, GLBv3) are always parsed and validated.

## Support matrix

| Feature | Status | Notes |
| --- | --- | --- |
| GLBv3 container | Done | u64 lengths, 16-byte chunk headers, 8-byte alignment, several JSON/BIN chunks, non-JSON-first, trailing padding tolerated |
| `buffer.chunk`, implicit buffer 0 | Done | Implicit buffer 0 = chunk 1 (must be BIN) in GLBv3; GLBv2 uses its single BIN chunk |
| `chunkEncoding` | Refuse | Main JSON chunk with unknown encoding fails the load; other chunks fail (`unknown chunk encoding`) only when a buffer reads them |
| `minVersion` parse/compare/gating | Done | Numeric, grammar-checked |
| Core `node.visible` | Done | Hierarchical; effective = core AND `KHR_node_visibility`; hidden subtree has no draw instances and is skipped by picking |
| Animation channel `visible` | Done | STEP, uint8 SCALAR output; handled by the viewer's animation player (`path: "visible"`); only with minVersion >= 2.1 |
| `/nodes/{}/visible` pointer | Done | `KHR_animation_pointer` and the interactivity runtime (set via the scene adapter, get with default `true`, both gated on minVersion) |
| Core `emissiveStrength` | Done | Multiplies the emissive factor at upload; `/materials/{}/emissiveStrength` pointer; falls back to `KHR_materials_emissive_strength` when not active |
| Quantized attributes | Done (CPU decode) | The loader already reads every accessor component type and expands to float32, honoring `normalized`; no `KHR_mesh_quantization` required |
| TEXCOORD/COLOR gaps | Done | Attributes are addressed by their own index, never by ordinal position; a material's `texCoord` keeps meaning `TEXCOORD_n`. The renderer consumes `TEXCOORD_0/1` and `COLOR_0` |
| WebP images | Done | Decoded by the browser (`createImageBitmap`); also `EXT_texture_webp` source is preferred when present |
| `files` + aliases | Done | `uri` (relative to the parent's base URI, absolute, data URLs) or `bufferView` (embedded glTF/GLB, also a buffer that references a second JSON chunk) |
| `externalAssets`, `node.externalAsset` | Done | Recursive, cycle-checked, depth limit 16; GLBv2 and GLBv3 mix freely |
| Per-instance copies | Done | Nodes, meshes, materials and skins are copied per instance; buffers, accessors, images, samplers, textures are shared |
| `boundingVolume`, `shapes` | Computed + debug overlay | World AABB / sphere via `getWorldBoundingVolumes`; the renderer does no frustum culling, so nothing consumes them for culling yet |
| Shapes overlay | Done | "Shapes" toolbar toggle; all 7 shape types, mesh/convexMesh from their mesh (capped at 20k segments) |
| `uniqueIds` | Done | `UniqueIdIndex`, `resolveUniqueId(scene, uid)`, `uniqueIdToNodeIndex`; listed in the Scene inspector panel |
| Multiple scenes | Done | `scene` is honored; nodes outside the active scene are not displayed; `G21070/G21071` warnings |

## Decisions

- **External assets are flattened.** The loader returns one ordinary JSON; original
  node indices never change (nested content is appended), so interactivity pointers
  and audio keep addressing the root asset. Added nodes are reachable via
  `RenderScene.externalAssetInstances`.
- **Default scene only.** An instantiated asset contributes the roots of
  `scenes[scene]`; with no `scene` property (or no scenes) it attaches nothing,
  per the spec, even when it has exactly one scene.
- **Per-instance copies.** Following the spec's implementation note, each
  instance copies nodes/meshes/materials/skins; heavy immutable data is shared.
  Animations, cameras, lights, audio emitters and other top-level collections of a
  nested asset are *not* merged (their node/extension references would dangle);
  only `KHR_node_visibility/selectability/hoverability` node extensions are kept.
- **Gating across assets.** A merged scene has one gate (the root's). Nested
  assets are normalized to it: nested-active into inactive-root bakes `visible` into
  `KHR_node_visibility` and `emissiveStrength` into the factor; the reverse strips
  the ignored properties.
- **Aliases** are declared on the referenced file, are looked up for every resource
  of that asset (buffers, images, files), point at files of the referencing asset,
  and are not inherited by deeper assets.
- **Base URIs.** URI files resolve against the parent's directory; embedded
  assets (data URL / bufferView) inherit the parent's base.
- **Resources.** Buffers and images are resolved eagerly at load (through the
  dropped-file map by path/basename, or `fetch` when a base URL is known). A
  missing image yields no texture (white) as before; a missing buffer fails the load.
- **Picking.** `worldVisible` (hierarchy + active scene) replaces `visible` in the
  picker. Fixed along the way: a primitive whose every owning node was hidden
  previously fell back to one identity-matrix instance and was still drawn.
- **Validation.** `validate21` errors abort the load with `Gltf21ValidationError`
  (codes `G21010`-`G21044`); warnings are kept in `doc.diagnostics` and shown in the
  inspector. Diagnostic codes match the reference implementation.
- **GLB padding**: accepted verbatim (viewer is read-only), 0-7 trailing bytes after
  the last GLBv3 chunk are tolerated.

## Known gaps

- No frustum culling exists in the renderer, so bounding volumes are only
  computed/visualized. Shapes have no physics consumer.
- Animations of nested external assets are not instantiated.
- Audio emitters (`KHR_audio`) are not hidden by `visible` (audio is not a "visual feature").
- `KHR_materials_emissive_strength` and core `emissiveStrength` are not combined:
  core wins when active.
- TEXCOORD_n / COLOR_n with n >= 2 (and COLOR_1) are parsed but not rendered.
- Draco/meshopt-compressed or morph-target meshes remain unsupported, as before.
- The WebP decoder is the browser's; the node test verifies the file and RIFF
  header, pixel values are verified in the browser run.
- `chunkEncoding` values other than 0 are refused rather than decoded.
- Loading a `.glb`/`.gltf` by URL with nested external assets relies on `fetch`
  fallback; dragged-in files are matched by relative path, then basename.

## Spec ambiguities (shared with the reference implementation)

- Implicit buffer-0 rule vs GLBv3 files whose first chunk is not the JSON: treated
  as chunk 1 regardless; such files should use explicit `buffer.chunk`.
- Trailing padding after the last GLBv3 chunk is not required by the spec; accepted.
- A bounding volume must be box/sphere while `shapes[i].type` is an open string;
  non-built-in types are rejected for bounding volumes.
- Whether `KHR_animation_pointer` can drive the core `visible` property with a
  uint8 output is unspecified; the player treats any non-zero value as `true`.
- `asset.version` 2.1 without `minVersion`: features stay off (literal reading).
- The draft JSON schemas do not define `node.visible`/`material.emissiveStrength`
  although the prose does; we follow the prose.

## Testing

- `npm run test:gltf21` - bundles `tests/gltf21/run.ts` with esbuild and runs every
  entry of `test-fixtures/gltf-2.1/manifest.json` through the real loader
  (container -> validation -> external assets -> `buildRenderScene`), plus extra
  behavior checks (gating, pointers, cycles, per-instance state, multi-scene).
- `npm run sync:gltf21-fixtures` - refreshes `test-fixtures/gltf-2.1/` from the
  gltf-interactivity repo and records the source commit in `SOURCE.json`. The copies
  are generated; do not hand-edit them.
- `node scripts/render-verify-gltf21.mjs` - renders fixtures in the real viewer
  (Chrome + WebGPU), checks state via `window.__gltf21State()` and writes
  screenshots to `reports/gltf21/`. Headless Chrome on the dev box loses the WebGPU
  device, so the script opens a headful window parked off-screen when a display
  exists (`--headless` forces headless).
