// House-estimate floor for commodes (code computes the figure; the model's prose carries no prices).
// Diagnosis (commode_lowdiag, 2 Dec 2026): the model's high for French commodes echoed the prompt's single provincial
// anchor and ranked hammers poorly (rank correlation ~0.25), while the auction house's own estimate ranked them well
// (~0.81). The prompt already asks for a range within 0.7x–2.0x of a given estimate, but the model did not reliably
// follow it. So when a house estimate is known (typed in the description, or read from the lot page) and the piece is
// a commode, the computed high is raised to at least ESTIMATE_HIGH_MIN_RATIO x the estimate low. It only ever RAISES
// the high (never lowers anything), leaves the floor where it is (so a cheap plain lot keeps its low end), and does
// nothing for other piece types or when no estimate is known.

/** The computed high is at least this multiple of the house estimate low (the prompt's 0.7x lower bound). */
export const ESTIMATE_HIGH_MIN_RATIO = 0.7;

export interface TypedEstimate { low: number; high: number; currency: 'EUR' | 'GBP' | 'SEK' | 'USD' }

/** "1 200", "1.200", "1,200" -> 1200; "1200,50" -> 1200.5. */
const num = (s: string): number => {
  const t = s.trim().replace(/[\u00a0\u202f]/g, ' ');
  const m = t.match(/^(\d{1,3}(?:[ .,]\d{3})+|\d+)(?:[.,](\d{1,2}))?$/);
  if (!m) return NaN;
  return Number(m[1].replace(/[ .,]/g, '') + (m[2] ? `.${m[2]}` : ''));
};

const CUR: Record<string, TypedEstimate['currency']> = { '€': 'EUR', eur: 'EUR', euro: 'EUR', euros: 'EUR', '£': 'GBP', gbp: 'GBP', sek: 'SEK', kr: 'SEK', '$': 'USD', usd: 'USD' };
const N = String.raw`\d[\d\s\u00a0\u202f.,]*\d|\d`;
const C = String.raw`€|eur(?:os?)?\b|£|gbp\b|sek\b|kr\b|\$|usd\b`;
const KEY = String.raw`(?:\b(?:estimations?|estimate|estimated|estim\.|utrop|uppskattning)|\best\.)`;
const RE = new RegExp(String.raw`${KEY}\s*(?:de\s+l'expert\s*|basse\s*|haute\s*)?[:：]?\s*(${C})?\s*(${N})\s*(${C})?\s*(?:(?:-|–|—|/|à|a|to|till)\s*(${C})?\s*(${N})\s*(${C})?)?`, 'i');

/** A house estimate typed in the description ("Estimation : 800 - 1 200 €", "Est. €800–1,200", "estimate 800/1200 EUR").
 *  Needs the word estimate/estimation; a bare price (asking price, hammer, dimensions) is never read as one. */
export const typedEstimateOf = (text?: string): TypedEstimate | null => {
  const m = String(text || '').match(RE);
  if (!m) return null;
  const a = num(m[2]), b = m[5] ? num(m[5]) : a;
  if (!(a > 0) || !(b > 0)) return null;
  const cur = [m[1], m[3], m[4], m[6]].find(Boolean);
  const currency = (cur && CUR[cur.toLowerCase()]) || 'EUR';
  const low = Math.min(a, b), high = Math.max(a, b);
  if (low < 10 || high > 50_000_000 || high > low * 20) return null; // dimensions or noise, not an estimate
  return { low, high, currency };
};

const roundFig = (x: number) => x >= 1000 ? Math.round(x / 50) * 50 : Math.round(x / 10) * 10;

/** The estimate floor on the computed (auction-level) range. Returns null when it does not apply or changes nothing. */
export const estimateFloorHigh = (r: { low: number; high: number; estimateLow: number; isCommode: boolean }): { low: number; high: number; from: number } | null => {
  if (!r.isCommode || !(r.estimateLow > 0) || !(r.high > 0)) return null;
  const min = roundFig(r.estimateLow * ESTIMATE_HIGH_MIN_RATIO);
  if (r.high >= min) return null;
  return { low: Math.min(r.low, min), high: min, from: r.high };
};
