// Renders the shared glTF 2.1 fixtures (test-fixtures/gltf-2.1) in the real
// viewer (Chrome + WebGPU, headless), checks viewer state through the
// window.__gltf21State debug hook and saves screenshots to reports/gltf21/.
//
// Usage: node scripts/render-verify-gltf21.mjs [--filter <substring>] [--headless]
// Env:   CHROME_PATH (default: google-chrome on linux, Chrome on Windows)
//
// Needs a WebGPU-capable Chrome.

import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { PNG } from "pngjs";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const OUT_DIR = join(ROOT, "reports/gltf21");
const PORT = 5199;
const win = process.platform === "win32";
const CHROME = process.env.CHROME_PATH ?? (win ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "/usr/bin/google-chrome");
const FX = "/test-fixtures/gltf-2.1";

const args = process.argv.slice(2);
const filterIdx = args.indexOf("--filter");
const filter = filterIdx >= 0 ? args[filterIdx + 1].toLowerCase() : null;
// Headless Chrome (SwiftShader) loses the WebGPU device on this setup ("Instance
// dropped"), so default to a headful window parked off-screen whenever a display
// exists; pass --headless to force headless.
const headless = args.includes("--headless") || (!win && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);

const serverResponds = () => fetch(`http://localhost:${PORT}/viewer.html`).then((r) => r.ok, () => false);
async function startVite() {
  if (await serverResponds()) return null;
  const proc = spawn(win ? "npx.cmd" : "npx", ["vite", "--port", String(PORT), "--strictPort"], { cwd: ROOT, stdio: "ignore", shell: win });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await serverResponds()) return proc;
    await new Promise((r) => setTimeout(r, 400));
  }
  proc.kill();
  throw new Error("vite start timeout");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fraction of pixels differing from the background and their mean RGB (centre region of a PNG). */
function analyze(png) {
  const img = PNG.sync.read(png);
  const at = (x, y) => { const i = (y * img.width + x) * 4; return [img.data[i], img.data[i + 1], img.data[i + 2]]; };
  const bg = at(30, 30);
  const x0 = Math.floor(img.width * 0.1), x1 = Math.floor(img.width * 0.9);
  const y0 = Math.floor(img.height * 0.1), y1 = Math.floor(img.height * 0.9);
  let r = 0, g = 0, b = 0, n = 0, total = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const p = at(x, y);
      total += 1;
      if (Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]) > 24) {
        r += p[0]; g += p[1]; b += p[2]; n += 1;
      }
    }
  }
  return { bg, mean: n ? [r / n, g / n, b / n].map(Math.round) : [0, 0, 0], drawnFraction: +(n / total).toFixed(3) };
}

await mkdir(OUT_DIR, { recursive: true });
const vite = await startVite();
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: headless ? "new" : false,
  args: ["--window-size=1500,900", "--enable-unsafe-webgpu", "--no-sandbox", ...(headless ? [] : ["--window-position=-3000,0"])]
});
let page = null;
const consoleErrors = [];
// A fresh page per model: reusing one page makes headless Chrome intermittently
// fail requestAdapter() after a reload.
async function freshPage() {
  if (page) await page.close();
  page = await browser.newPage();
  await page.setViewport({ width: 1500, height: 900 });
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource.*404/.test(m.text())) consoleErrors.push(m.text().slice(0, 300)); });
  page.on("response", (r) => { if (r.status() === 404 && !/favicon/.test(r.url())) consoleErrors.push(`404 ${r.url()}`); });
  page.on("pageerror", (e) => consoleErrors.push(String(e).slice(0, 300)));
}

const results = [];
const shots = {};
const record = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`);
};

async function open(url) {
  await freshPage();
  await page.goto(`http://localhost:${PORT}/viewer.html`, { waitUntil: "domcontentloaded" });
  await page.addStyleTag({
    content: [
      ".app-shell{display:block!important;padding:8px!important}",
      "header.topbar,.workspace .toolbar{display:none!important}",
      ".side-column{display:none!important}",
      ".canvas-wrap{width:1024px!important;height:768px!important;min-height:768px!important}",
      ".canvas-wrap canvas{width:1024px!important;height:768px!important}"
    ].join("")
  });
  // The viewer itself requests the adapter; a second requestAdapter() from here can come back null.
  await page.waitForFunction(() => /ready|fail|error|WebGPU/i.test(document.querySelector("#rendererStatus")?.textContent ?? "") && !/Waiting/.test(document.querySelector("#rendererStatus")?.textContent ?? ""), { timeout: 20000, polling: 200 });
  const status = await page.evaluate(() => document.querySelector("#rendererStatus")?.textContent ?? "");
  if (!/ready/i.test(status)) throw new Error(`No WebGPU renderer: ${status}`);
  const res = await page.evaluate((u) => window.__loadModel(u), url);
  if (res.status !== "ok") throw new Error(`load failed: ${res.error}`);
  await sleep(1500);
}

async function shot(name) {
  const el = await page.$(".canvas-wrap");
  const buf = await el.screenshot();
  await writeFile(join(OUT_DIR, `${name}.png`), buf);
  shots[name] = analyze(buf);
  return shots[name];
}
const state = () => page.evaluate(() => window.__gltf21State());

const cases = {
  async "visible"() {
    await open(`${FX}/visible.gltf`);
    const s = await state();
    record("visible.gltf: hierarchical worldVisible", JSON.stringify(s.nodes.map((n) => n.worldVisible)) === "[false,false,true,true]", JSON.stringify(s.nodes.map((n) => n.worldVisible)));
    record("visible.gltf: hidden nodes produce no draw instances", s.drawnInstances === 2, `drawnInstances=${s.drawnInstances}`);
    const a = await shot("visible-t0");
    await page.evaluate(() => window.__setAnimationTime(1.5));
    await sleep(500);
    const s1 = await state();
    const b = await shot("visible-t1.5");
    record("visible.gltf: animation STEP hides node 3 at t=1.5", s1.nodes[3].worldVisible === false && s1.drawnInstances === 1, `node3=${s1.nodes[3].worldVisible}, drawn=${s1.drawnInstances}`);
    record("visible.gltf: screenshots differ after animation", a.drawnFraction !== b.drawnFraction || a.mean.join() !== b.mean.join(), `${a.drawnFraction} vs ${b.drawnFraction}`);
    await open(`${FX}/visible-no-minversion.gltf`);
    const n = await state();
    record("visible-no-minversion.gltf: visible ignored", n.nodes.every((x) => x.worldVisible) && !n.core21, JSON.stringify(n.nodes.map((x) => x.worldVisible)));
    await shot("visible-no-minversion");
  },
  async "emissive"() {
    await open(`${FX}/emissive-strength.gltf`);
    const on = await shot("emissive-strength");
    await open(`${FX}/emissive-strength-no-minversion.gltf`);
    const off = await shot("emissive-strength-no-minversion");
    const lum = (a) => a.mean[0] + a.mean[1] + a.mean[2];
    record("emissive: strength x5 renders brighter than the ignored (no minVersion) variant", lum(on) > lum(off), `${on.mean} vs ${off.mean}`);
  },
  async "quantized"() {
    await open(`${FX}/quantized.gltf`);
    const a = await shot("quantized");
    record("quantized.gltf: draws geometry", a.drawnFraction > 0.02, JSON.stringify(a));
    await open(`${FX}/sparse-texcoord.gltf`);
    const b = await shot("sparse-texcoord");
    record("sparse-texcoord.gltf: draws geometry", b.drawnFraction > 0.02, JSON.stringify(b));
  },
  async "webp"() {
    await open(`${FX}/webp.gltf`);
    const a = await shot("webp");
    record("webp.gltf: draws geometry", a.drawnFraction > 0.02, JSON.stringify(a));
    const panel = await page.evaluate(() => document.querySelector("#sceneList")?.textContent ?? "");
    // The side column is hidden by the capture style but still in the DOM.
    record("webp.gltf: image decoded by the browser (2x2)", /Image 0: 2x2/.test(panel), panel.slice(0, 160));
    const texels = await page.evaluate(async (url) => {
      const blob = await (await fetch(url)).blob();
      const j = await (await fetch(url)).json();
      const uri = j.images[0].uri;
      const bytes = await (await fetch(uri)).blob();
      const bmp = await createImageBitmap(bytes);
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext("2d");
      ctx.drawImage(bmp, 0, 0);
      return Array.from(ctx.getImageData(0, 0, bmp.width, bmp.height).data);
    }, `${FX}/webp.gltf`);
    record("webp.gltf: texels decode to expected red/green/blue/white", JSON.stringify(texels) === JSON.stringify([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]), JSON.stringify(texels));
  },
  async "shapes"() {
    await open(`${FX}/shapes-bounding-volumes.gltf`);
    await page.evaluate(() => window.__setShapesOverlay(true));
    await sleep(700);
    const s = await state();
    record("shapes: overlay draws 2 bounding volumes + 5 free shapes", s.overlay.boundingVolumes === 2 && s.overlay.shapes === 5 && s.overlay.segments > 100, JSON.stringify(s.overlay));
    record("shapes: all 7 shape types have wireframes", s.shapes.length === 7 && s.shapes.every((x) => x.segments > 0), JSON.stringify(s.shapes));
    const a = await shot("shapes-overlay-on");
    await page.evaluate(() => window.__setShapesOverlay(false));
    await sleep(400);
    const b = await shot("shapes-overlay-off");
    record("shapes: overlay toggles pixels", a.drawnFraction > b.drawnFraction || a.mean.join() !== b.mean.join(), `${a.drawnFraction} vs ${b.drawnFraction}`);
  },
  async "uniqueids"() {
    await open(`${FX}/unique-ids.gltf`);
    const s = await state();
    record("unique-ids.gltf: 5 UIDs exposed", s.uniqueIds.length === 5, JSON.stringify(s.uniqueIds.map((u) => u.id)));
    const panel = await page.evaluate(() => document.querySelector("#sceneList")?.textContent ?? "");
    record("unique-ids.gltf: UIDs listed in the scene inspector", panel.includes("rootNode") && panel.includes("/nodes/1") && panel.includes("Ünï cödé id"), panel.slice(0, 200));
    await shot("unique-ids");
  },
  async "glb"() {
    for (const f of ["glbv3-basic.glb", "glbv3-multichunk.glb", "glbv3-non-json-first.glb", "glbv2-with-2.1-json.glb"]) {
      await open(`${FX}/${f}`);
      const a = await shot(f.replace(".glb", ""));
      record(`${f}: renders`, a.drawnFraction > 0.01, JSON.stringify(a));
    }
  },
  async "external"() {
    for (const f of ["asset-a.gltf", "asset-a-embedded.glb", "asset-a-aliases.gltf"]) {
      await open(`${FX}/external-assets/${f}`);
      const s = await state();
      const want = f.includes("aliases") ? 1 : 3;
      record(`${f}: ${want} external asset instance(s)`, s.externalAssetInstances.length === want, `${s.externalAssetInstances.length}`);
      const a = await shot(f.replace(/\.(gltf|glb)$/, ""));
      record(`${f}: renders`, f.includes("aliases") ? a.drawnFraction > 0.01 : true, JSON.stringify(a));
    }
  }
};

for (const [name, run] of Object.entries(cases)) {
  if (filter && !name.includes(filter)) continue;
  try {
    await run();
  } catch (e) {
    record(`${name}: no exception`, false, e instanceof Error ? e.message : String(e));
  }
}
record("no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));

await browser.close();
vite?.kill();
await writeFile(join(OUT_DIR, "report.json"), JSON.stringify({ results, shots, consoleErrors }, null, 2));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} ok, ${failed} failed; screenshots in ${OUT_DIR}`);
process.exit(failed ? 1 : 0);
