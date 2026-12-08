// Recent-sales trend check (code-computed; the model never sees or writes these figures).
// For each style/type group (region : piece type : period or century : period piece vs later style, plus "shaped" for
// French commodes), scripts/build-trends.ts measures how recent hammers compare with the hammers of their own close
// comparables sold BEFORE them (per-lot log ratio, so a sale with an unusual mix does not read as a trend), takes the
// recency-weighted median over the last TREND_CFG.windowDays, shrinks it toward 1 by n/(n+shrinkK) and caps it.
// Groups with fewer than minN recent lots, or with no period / century in the key, stay neutral (factor 1).
//
// Applying it is deliberately one-sided so it can never push a modest piece's floor up (the #58 failure):
//  - factor > 1 (demand running strong): only the HIGH (and so the auction walk-away) is raised; the low stays.
//  - factor < 1 (running soft): only the LOW is lowered; the high (walk-away) stays.
// So the trend only ever widens the shown range toward where recent sales went.
import table from "../data/trendFactors.json";
import { pieceFeatures } from "./soldComps";

export const TREND_CFG = { windowDays: 90, tauDays: 60, shrinkK: 32, minN: 8, minComps: 4, compScore: 4, lookbackDays: 365, cap: [0.75, 1.6] as [number, number], deadband: 0.02 };

export interface TrendGroup { f: number; n: number; raw: number }
export interface TrendTable { built: string; from: string; cfg: typeof TREND_CFG; groups: Record<string, TrendGroup> }

const fold = (s: string) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const SHAPED = /\b(galbe\w*|tombeau|arbalete|sauteuse|bombe\w*|serpentine|chantourn\w*|mouvement\w*)\b/;

/** The trend group of a piece description, or null when it has no piece type. */
export const trendGroupOf = (text: string, regionHint?: string): string | null => {
  const f = pieceFeatures(text, regionHint);
  if (!f.type) return null;
  const per = f.periods[0] || (f.centuries.includes('c18') ? 'c18' : f.centuries.includes('c19') ? 'c19' : f.centuries.includes('c20') ? 'c20' : 'none');
  const shaped = f.type === 'commode' && f.region === 'FR' && SHAPED.test(fold(text)) ? ':shaped' : '';
  return `${f.region}:${f.type}:${per}:${f.styleOnly ? 'style' : 'period'}${shaped}`;
};

/** Shrunk, capped, dead-banded factor from a group's recency-weighted median log ratio over n recent lots. */
export const trendFactor = (medianLogRatio: number, n: number, cfg = TREND_CFG): number => {
  if (!(n >= cfg.minN) || !Number.isFinite(medianLogRatio)) return 1;
  const lf = Math.max(Math.log(cfg.cap[0]), Math.min(Math.log(cfg.cap[1]), medianLogRatio * n / (n + cfg.shrinkK)));
  return Math.abs(lf) < cfg.deadband ? 1 : Math.round(Math.exp(lf) * 1000) / 1000;
};

export const TREND_TABLE = table as unknown as TrendTable;

/** The factor for a piece (1 when its group is unknown, vague or has too few recent sales). */
export const trendFor = (text: string, t: TrendTable = TREND_TABLE): { group: string | null; factor: number; n: number } => {
  const group = trendGroupOf(text);
  if (!group || group.includes(':none:')) return { group, factor: 1, n: 0 };
  const g = t.groups[group];
  return g && g.n >= t.cfg.minN ? { group, factor: g.f, n: g.n } : { group, factor: 1, n: g?.n || 0 };
};

const roundFig = (x: number) => x >= 1000 ? Math.round(x / 50) * 50 : Math.round(x / 10) * 10;

/** One-sided nudge: raises only the high when f > 1, lowers only the low when f < 1. Null when neutral. */
export const applyTrend = (r: { low: number; high: number; factor: number }): { low: number; high: number } | null => {
  const { low, high, factor: f } = r;
  if (!(low > 0) || !(high >= low) || f === 1 || !Number.isFinite(f)) return null;
  if (f > 1) { const hi = roundFig(high * f); return hi > high ? { low, high: hi } : null; }
  const lo = Math.max(1, roundFig(low * f)); return lo < low ? { low: lo, high } : null;
};
