// Builds src/data/trendFactors.json from src/data/soldComps.json (see src/services/trend.ts for the method).
// Evaluation hygiene: only lots with sha256(id) mod 3 == 1 (the train half) are used, so the held-out half (2) is never
// in the table and the sealed set (0) is never read. Run: npx tsx scripts/build-trends.ts [pool.json] [out.json]
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pieceFeatures, scoreLot } from "../src/services/soldComps.ts";
import { TREND_CFG, trendFactor, trendGroupOf } from "../src/services/trend.ts";

const half = (id: string) => Number(BigInt('0x' + createHash('sha256').update(id).digest('hex')) % 3n);
const poolPath = process.argv[2] || "src/data/soldComps.json", outPath = process.argv[3] || "src/data/trendFactors.json";
const src = JSON.parse(readFileSync(poolPath, "utf8"));
const lots = (src.lots as any[]).filter(l => half(l.id) === 1 && l.h > 0);
const F = lots.map(l => pieceFeatures(l.t, l.rg === 'NORDIC' ? 'NORDIC' : undefined));
const day = (s: string) => Date.parse(String(s).slice(0, 10)) / 864e5;
const D = lots.map(l => day(l.d));
const ref = day(src.built);
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const recent: Record<string, { a: number; r: number }[]> = {};
for (let i = 0; i < lots.length; i++) {
  if (!F[i].type || ref - D[i] >= TREND_CFG.windowDays || D[i] > ref) continue;
  const c: { s: number; h: number }[] = [];
  for (let j = 0; j < lots.length; j++) {
    if (j === i || D[j] >= D[i] || D[i] - D[j] > TREND_CFG.lookbackDays || F[j].type !== F[i].type) continue;
    const s = scoreLot(F[i], F[j]); if (!s || s.score < TREND_CFG.compScore) continue;
    c.push({ s: s.score, h: lots[j].h / Math.max(1, F[j].pieces) });
  }
  if (c.length < TREND_CFG.minComps) continue;
  c.sort((a, b) => b.s - a.s);
  const g = trendGroupOf(lots[i].t, lots[i].rg === 'NORDIC' ? 'NORDIC' : undefined)!;
  (recent[g] ||= []).push({ a: ref - D[i], r: Math.log(lots[i].h / Math.max(1, F[i].pieces) / med(c.slice(0, 8).map(x => x.h))) });
}
const wmed = (xs: { a: number; r: number }[]) => {
  const z = xs.map(x => ({ v: x.r, w: Math.exp(-x.a / TREND_CFG.tauDays) })).sort((a, b) => a.v - b.v);
  const tot = z.reduce((s, x) => s + x.w, 0); let c = 0; for (const x of z) { c += x.w; if (c >= tot / 2) return x.v; } return 0;
};
const groups: Record<string, { f: number; n: number; raw: number }> = {};
for (const [g, xs] of Object.entries(recent).sort()) {
  if (xs.length < TREND_CFG.minN) continue;
  const m = wmed(xs);
  groups[g] = { f: g.includes(':none:') ? 1 : trendFactor(m, xs.length), n: xs.length, raw: Math.round(Math.exp(m) * 1000) / 1000 };
}
writeFileSync(outPath, JSON.stringify({ built: src.built, from: `${poolPath.split('/').pop()} (train half only, ${lots.length} lots)`, cfg: TREND_CFG, groups }, null, 1) + "\n");
console.log(Object.keys(groups).length, "groups;", Object.values(groups).filter(g => g.f !== 1).length, "fired");
