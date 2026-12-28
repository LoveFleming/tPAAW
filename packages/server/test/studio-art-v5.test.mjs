/**
 * My Studio 即興創作 v5 — 程序化元素／patterns／motions 清理器與 SVG builder 測試
 * 跑法：node packages/server/test/studio-art-v5.test.mjs
 */
import { strict as assert } from "assert";
import { cleanArt, cleanShape, cleanGrads, shapeSummary } from "../src/routes/coding-studio-art.mjs";
import { buildSvg, finGeometry, petalPath, chainGeometry } from "../src/lib/studio-art-vision.mjs";

let passed = 0, failed = 0;
const t = (name, fn) => { try { fn(); passed++; console.log(`  ✅ ${name}`); } catch (e) { failed++; console.log(`  ❌ ${name}: ${e.message}`); } };

const grads = new Set(["g1", "pat_scales"]);
const clean = (s) => cleanShape(s, grads, 0, { count: 0 });

console.log("─ 程序化元素驗證");
t("fin 接受合法參數並夾住 rays", () => {
  const f = clean({ k: "fin", root: [200, 100], a: [230, 60, 250, 80, 240, 110], b: [230, 140, 240, 130, 240, 110], rays: 40, fill: "url(#g1)" });
  assert.ok(f && f.k === "fin" && f.rays === 20);
});
t("fin 拒絕非數字控制點（不可執行程式碼）", () => {
  assert.equal(clean({ k: "fin", root: [200, 100], a: ["x", 0, 0, 0, 1, 1], b: [0, 0, 0, 0, 1, 1], rays: 8, fill: "#fff000" }), null);
});
t("petals 合法 + inner", () => {
  const p = clean({ k: "petals", cx: 160, cy: 100, count: 7, len: 60, wide: 20, fill: "#ff88aa", inner: { count: 4, scale: 0.6 } });
  assert.ok(p && p.count === 7 && p.inner.count === 4);
});
t("chain 合法", () => {
  const c = clean({ k: "chain", from: [10, 10], to: [100, 50], segs: 8, width: 6, stroke: "#3a8a3a" });
  assert.ok(c && c.segs === 8);
});

console.log("─ patterns 與 fill");
t("pattern 產生的 url(#pat_x) 可以當 fill", () => {
  const s = clean({ k: "path", d: "M 10 10 C 20 20 30 10 40 10 Z", fill: "url(#pat_scales)", stroke: "#222222" });
  assert.ok(s);
});
t("未定義 pattern 的 fill 退回 none（不整件爆）", () => {
  const s = clean({ k: "path", d: "M 10 10 L 20 20 Z", fill: "url(#pat_nope)", stroke: "#222222" });
  assert.ok(s && s.fill === "none" && s.stroke === "#222222");
});

console.log("─ 幾何");
t("finGeometry 主瓣 + rays 數", () => {
  const g = finGeometry({ k: "fin", root: [10, 10], a: [20, 0, 30, 0, 30, 10], b: [20, 20, 30, 20, 30, 10], rays: 6, width: 1 });
  assert.equal(g.rays.length, 6);
  assert.ok(g.lobe.startsWith("M 10 10"));
  assert.ok(g.rays.every(r => r.d.startsWith("M 10 10"))); // 根固定
});
t("petalPath 閉合回圓心", () => assert.ok(petalPath(0, 0, 0, 10, 4).endsWith("Z")));
t("chainGeometry 帶寬度", () => assert.ok(chainGeometry({ k: "chain", from: [0, 0], to: [10, 0], segs: 4, width: 4 }).d.includes("L")));

console.log("─ 整件作品（v5）");
const art = {
  version: 5, title: "金魚", note: "游",
  grads: [{ id: "g1", kind: "radial", x1: 0.5, y1: 0.5, x2: 0.6, stops: [{ o: 0, c: "#ff8844" }, { o: 1, c: "#aa3311" }] }],
  patterns: [{ id: "scales", w: 14, h: 12, d: "M0 12 Q7 0 14 12", stroke: "#7a2b12", width: 1, op: 0.6 }],
  shapes: [
    { k: "ellipse", id: "body", cx: 150, cy: 100, rx: 50, ry: 30, fill: "url(#g1)", stroke: "#662211", width: 2 },
    { k: "g", clip: "body", children: [{ k: "rect", x: 90, y: 60, w: 120, h: 80, fill: "url(#pat_scales)", stroke: "none" }] },
    { k: "fin", id: "tail", root: [195, 100], a: [230, 50, 260, 70, 240, 110], b: [230, 150, 250, 140, 240, 110], rays: 10, fill: "url(#g1)" },
    { k: "chain", id: "stem", from: [20, 180], to: [60, 90], segs: 8, width: 6, stroke: "#3a8a3a" },
  ],
  motions: [
    { target: "body", kind: "path", d: "M 0 0 C 40 20 80 10 120 20", dur: 8000 },
    { target: "tail", kind: "fin", speed: 1.2, amp: 10, lag: 0.25, spread: 0.6 },
    { target: "stem", kind: "chain", speed: 1, amp: 12, lag: 0.15 },
    { target: "nope", kind: "fin" },
    { target: "body", kind: "breath", ampX: 0.03 },
  ],
  choices: [{ label: "碰一下", result: "它動了" }, { label: "再看", result: "它停著" }],
};
t("cleanArt 保留 v5 版本與程序化欄位", () => {
  const a = cleanArt(art);
  assert.equal(a.version, 5);
  assert.equal(a.patterns.length, 1);
  assert.equal(a.motions.length, 5); // 清理器只驗形狀；target 存在性由 pipeline／renderer 過濾
  assert.ok(a.shapes.some(s => s.k === "fin"));
});
t("buildSvg 產生 pattern / clipPath / fin 鰭條", () => {
  const svg = buildSvg(cleanArt(art));
  assert.ok(svg.includes("<pattern id=\"pat_scales\""));
  assert.ok(svg.includes("clip-path=\"url(#clip_body)\""));
  assert.ok(svg.includes("viewBox=\"0 0 320 200\""));
  assert.ok(svg.includes("width=\"640\""));
});
t("剪影模式全黑、不畫漸層填色", () => {
  const svg = buildSvg(cleanArt(art), { mode: "silhouette" });
  assert.ok(!svg.includes("url(#g1)"));
  assert.ok(svg.includes("fill=\"#000\""));
});
t("舊 v4 作品以 scale(2) 呈現（不會變成小小圖）", () => {
  const legacy = { version: 4, title: "舊", note: "x", grads: [], shapes: [{ k: "path", d: "M 10 10 C 20 20 30 10 40 10", stroke: "#222222" }, { k: "circle", cx: 40, cy: 40, r: 5, fill: "#222222" }], choices: [{ label: "a", result: "b" }, { label: "c", result: "d" }] };
  const svg = buildSvg(legacy);
  assert.ok(svg.includes("transform=\"scale(2)\""));
});
t("shapeSummary 不會炸在程序化元素上", () => {
  assert.ok(typeof shapeSummary(cleanArt(art).shapes) === "string");
});

console.log(`\n${failed === 0 ? "🎉 ALL PASS" : "💥 FAILED"} — ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
