import { pieceKey, stableRange, browserStore, type RangeStore } from './priceCache';
const APPRAISAL_MODEL_ID = 'gemini-3.1-flash-lite';
import { parseMotivation, parseBudget } from './motivation';
import { venueOf, marketFigures, marketBands } from './venueGuidance';
import { Type, ThinkingLevel } from "@google/genai";
import { getGlossaryPrompt } from "../i18n/glossary";
import { currencySymbol as currencySymbolFor } from "./currencyPref";
import {
  alignProseRanges, calibratedConfidence, confidenceLabel, decideBuy, evidenceCheck, normaliseConfidence, reconcileNegotiation, reconcileDealerNegotiation, saneDealerRange, dealerBands, bandScore, dropContradictions, sanitizeDeep,
  type PriceBasis, type ScoreBand, type VerdictBands,
} from "./appraisalMath";
import { lotFactsPrompt, type LotFacts } from "./lotFacts";
import { convertApprox } from "./budget";
import { combineMakerStatus, countPieces, detectMaker, materialOf, pieceOf, textHasStampMark, type MakerMatch } from "./makers";
import { anchorOnComparables, type CompsResponse } from "./compsMath";
import { calibrateRange, isThinTextInput } from "./thinEvidence";
import { anchorOnSoldComps, pieceFeatures, soldCompsProse, tightenRange, type SoldCompsResponse } from "./soldComps";
import { estimateFloorHigh, typedEstimateOf, ESTIMATE_HIGH_MIN_RATIO } from "./estimateClamp";
import { dealerWalkAwayFromDibs, dibsCompsProse, type DibsCompsResponse } from "./dibsComps";
import { buildNegotiationPlan } from "./negotiation";
import { buildChecklist, checksEffect, checksPrompt, type CheckAnswers } from "./checklist";
import { pieceKindOf } from "./appraisalMath";

/** Fixed seed + temperature 0: the same input gives the same appraisal (fix 9). */
export const APPRAISAL_SEED = 20261009;

export interface ChecklistBase { low: number; high: number; fair_low: number; fair_high: number; maker_status: string | null }

export interface AppraisalExtra {
  /** Where stable ranges are kept (default: localStorage in the browser); null = no caching */
  rangeStore?: RangeStore | null;
  /** Optional buyer inputs (never sent to the model; used by motivation.ts on the result) */
  motivation?: string;
  budget?: number;
  /** What was read from the pasted lot link (server-side, /api/lot); null = a link was given but could not be read */
  lotFacts?: LotFacts | null;
  /** Comparables already fetched (the accuracy harness re-applies captured ones); undefined = fetch when a maker is named */
  comps?: CompsResponse | null;
  /** The buyer's answers to the "Before you buy" checklist (re-run) */
  checkAnswers?: CheckAnswers;
  /** The range the checklist was shown with (checklist.base of the previous result): a re-run with answers adjusts THAT range
   *  instead of letting a fresh model call move it, unless the answers change the stamp basis */
  previousBase?: ChecklistBase | null;
  /** Sold comparables already fetched (harness); undefined = fetch from /api/sold-comps */
  soldComps?: SoldCompsResponse | null;
  /** Injectable for tests; default POST /api/sold-comps */
  fetchSoldComps?: (req: SoldCompsRequest) => Promise<SoldCompsResponse | null>;
  /** 1stDibs asking-price comparables already fetched (harness); undefined = fetch in dealer venue only */
  dibsComps?: DibsCompsResponse | null;
  /** Injectable for tests; default POST /api/dibs-comps */
  fetchDibsComps?: (req: SoldCompsRequest) => Promise<DibsCompsResponse | null>;
  /** Injectable for tests; default POST /api/comps */
  fetchComps?: (req: { maker: string; piece?: string; material?: string; pieces: number; language: string }) => Promise<CompsResponse | null>;
}

export const COMPS_CLIENT_TIMEOUT_MS = 50_000;

/** POST /api/comps (server: Gemini search + page verification). null on any failure — the app then falls back. */
export const fetchCompsFromApi = async (req: { maker: string; piece?: string; material?: string; pieces: number; language: string }): Promise<CompsResponse | null> => {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), COMPS_CLIENT_TIMEOUT_MS);
  try {
    const res = await fetch('/api/comps', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req), signal: c.signal });
    if (!res.ok) return null;
    const j = await res.json();
    return j && Array.isArray(j.comparables) ? j as CompsResponse : null;
  } catch { return null; } finally { clearTimeout(timer); }
};

export interface SoldCompsRequest { text: string; lotUrl?: string; region?: 'NORDIC' }
export const SOLD_COMPS_CLIENT_TIMEOUT_MS = 10_000;
/** POST /api/sold-comps (server: matching against the bundled sold-lot results). null on any failure. */
export const fetchSoldCompsFromApi = async (req: SoldCompsRequest): Promise<SoldCompsResponse | null> => {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), SOLD_COMPS_CLIENT_TIMEOUT_MS);
  try {
    const res = await fetch('/api/sold-comps', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req), signal: c.signal });
    if (!res.ok) return null;
    const j = await res.json();
    return j && Array.isArray(j.comps) ? j as SoldCompsResponse : null;
  } catch { return null; } finally { clearTimeout(timer); }
};

export const fetchDibsCompsFromApi = async (req: SoldCompsRequest): Promise<DibsCompsResponse | null> => {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), SOLD_COMPS_CLIENT_TIMEOUT_MS);
  try {
    const res = await fetch('/api/dibs-comps', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req), signal: c.signal });
    if (!res.ok) return null;
    const j = await res.json();
    return j && Array.isArray(j.comps) ? j as DibsCompsResponse : null;
  } catch { return null; } finally { clearTimeout(timer); }
};

export const compsRequestFor = (m: MakerMatch, text: string, category: string | undefined, language: string) => ({
  maker: m.search, piece: pieceOf(text, category)?.key, material: materialOf(text), pieces: countPieces(text), language,
});

// Antique assessment service using Gemini 3.1 Flash Lite.
// The model call runs on the server (POST /api/appraise) so the GEMINI_API_KEY is never
// shipped to the browser. The client only builds the prompt + schema and parses the result.
const APPRAISE_CLIENT_TIMEOUT_MS = 60_000;

const PRICE_CURRENCY = /[€£$¥]|\b(EUR|USD|GBP|CHF|euros?|dollars?|pounds?|livres?)\b/i;
const PRICE_GROUPED = /\b\d{1,3}(?:[ ,.\u00a0\u202f]\d{3})+\b/;
const PRICE_K = /\b\d+(?:[.,]\d+)?\s?k\b/i;
const PRICE_AFTER_WORD = /\b(?:above|over|beyond|exceed(?:s|ing)?|more than|higher than|under|below|at|for|bid|pay(?:ing)?|plus de|au-delà de|dépasse|au-dessus de|moins de|pour)\s+(\d{2,})(?![\d.,]*\s*(?:th|st|nd|rd|s\b|cm|mm|m\b|kg|%|years?|ans|century|centuries|siècles?|e\b|ème))/i;
/** True when a walk-away condition carries a monetary figure (symbol, currency word, or a number used as a price). */
export const mentionsPrice = (s: string): boolean =>
  PRICE_CURRENCY.test(s) || PRICE_GROUPED.test(s) || PRICE_K.test(s) || PRICE_AFTER_WORD.test(s);
/** Model prose fields never carry figures: sentences mentioning a price are dropped (arrays lose empty entries).
 * Names, titles, sources and structured numbers are untouched. */
/** Close sold comparables needed before they lift the shown confidence. */
export const SOLD_AGREE_MIN = 6;
const NO_STRIP_KEY = /^(title|name|url|urls|source|sources|maker|likely_period|likely_style|currency|comparables|walk_away_if|search_queries|query)$/i;
export const stripPriceSentences = (s: string): string =>
  mentionsPrice(s) ? s.split(/(?<=[.!?;])\s+|\n+/).filter(x => !mentionsPrice(x)).join(' ').trim() : s;
export const stripModelPrices = (item: any): any => {
  const walk = (o: any) => {
    if (!o || typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      if (NO_STRIP_KEY.test(k)) continue;
      const v = o[k];
      if (typeof v === 'string') o[k] = stripPriceSentences(v);
      else if (Array.isArray(v)) {
        if (v.every(x => typeof x === 'string')) o[k] = v.map(stripPriceSentences).filter((x: string) => x);
        else v.forEach(walk);
      } else if (v && typeof v === 'object') walk(v);
    }
  };
  for (const k of ['item_summary', 'buy_decision', 'dealer_take', 'negotiation_strategy', 'restoration', 'market_context']) walk(item?.[k]);
  if (item?.price_guidance && typeof item.price_guidance.pricing_reasoning === 'string') item.price_guidance.pricing_reasoning = stripPriceSentences(item.price_guidance.pricing_reasoning);
  if (typeof item?.teaser_insight === 'string') item.teaser_insight = stripPriceSentences(item.teaser_insight);
  for (const k of Object.keys(item || {})) if (/tips?$|_insight$/.test(k) && typeof item[k] === 'string') item[k] = stripPriceSentences(item[k]);
  return item;
};
/** Keep only qualitative walk-away conditions; the figure lives in walk_away_threshold. */
export const sanitizeWalkAwayIf = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string' && x.trim() !== '' && !mentionsPrice(x)) : [];

/** Stable failure codes for an appraisal request; the UI maps them to translated messages (analysis_error.*). */
export type AppraisalErrorCode = 'too_large' | 'rate_limited' | 'model_busy' | 'bad_input' | 'timeout' | 'network' | 'failed';
export class AppraisalError extends Error {
  constructor(public code: AppraisalErrorCode, public status?: number) { super(`Appraisal request failed (${status ?? code})`); this.name = 'AppraisalError'; }
}
export const appraisalErrorCode = (status: number): AppraisalErrorCode =>
  status === 413 ? 'too_large' : status === 429 ? 'rate_limited' : status === 503 || status === 504 ? 'model_busy' : status === 400 ? 'bad_input' : 'failed';

/** Send the built request to the server, which holds the key and calls Gemini. Returns { text } like the SDK. */
const generateAppraisalContent = async (req: { contents: unknown; config: unknown; piece_key?: string }): Promise<{ text: string; model?: string; shared_range?: any; range_store?: string }> => {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), APPRAISE_CLIENT_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetch('/api/appraise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
        signal: c.signal,
      });
    } catch (e: any) {
      throw new AppraisalError(e?.name === 'AbortError' ? 'timeout' : 'network');
    }
    if (!res.ok) throw new AppraisalError(appraisalErrorCode(res.status), res.status);
    const j = await res.json().catch(() => null);
    if (!j || typeof j.text !== 'string') throw new Error('Malformed appraisal response');
    return { text: j.text, model: typeof j.model === 'string' ? j.model : undefined, shared_range: j.shared_range && typeof j.shared_range === 'object' ? j.shared_range : undefined, range_store: typeof j.range_store === 'string' ? j.range_store : undefined };
  } finally {
    clearTimeout(timer);
  }
};

export type AntiqueCategory = 
  | 'furniture' 
  | 'bedroom_furniture'
  | 'chairs'
  | 'fine_wine'
  | 'mirrors'
  | 'watches'
  | 'jewellery'
  | 'chandelier_lighting' 
  | 'painting_art' 
  | 'sculpture_object' 
  | 'rug_textile' 
  | 'china_ceramic' 
  | 'decorative_object' 
  | 'unknown';

export const searchAntiques = async (
  query: string, 
  imagesBase64?: string[], 
  askingPrice?: number, 
  currency?: string, 
  sellerType?: string,
  language: string = 'en',
  priceType: 'offered' | 'paid' = 'offered',
  category: AntiqueCategory = 'unknown',
  location?: string,
  lotUrl?: string,
  buyerPremiumRate?: number,
  extra: AppraisalExtra = {}
) => {
  // The Gemini call is made server-side via generateAppraisalContent (POST /api/appraise).
  
  const categoryPrompts: Record<AntiqueCategory, string> = {
    furniture: `Focus on: joinery (dovetails, mortise/tenon), wood type (solid vs veneer), back panels (hand-planed?), wear patterns, stripping/refinishing evidence, hardware authenticity, carving quality, and resale constraints from size.`,
    bedroom_furniture: `Focus on: period authenticity, construction methods, wood type, hardware, and signs of wear consistent with age.`,
    chairs: `Focus on: joint stability, upholstery condition, wood type, period style, and signs of wear.`,
    fine_wine: `Focus on: label condition, fill level, provenance, vintage, and storage history.`,
    mirrors: `Focus on: glass condition (foxing, silvering), frame material, carving quality, and period authenticity.`,
    watches: `Focus on: movement authenticity, dial condition, case wear, service history, and maker's marks.`,
    jewellery: `Focus on: hallmark authenticity, gemstone quality/treatment, metal purity, construction techniques, and period style.`,
    chandelier_lighting: `Focus on: casting quality (sharpness of detail), metal quality (bronze vs spelter), patina authenticity, wiring changes, evidence of drilling, structural modifications, replacement parts, and crystal/glass quality (lead content, hand-cut).`,
    painting_art: `Focus on: support (panel, canvas, paper), surface texture (impasto, cracks), brushwork vs print dots, stretcher/canvas age clues, varnish condition, restoration/overpainting, signature credibility, and provenance clues on the back.`,
    sculpture_object: `Focus on: casting marks, foundry stamps, material authenticity (bronze vs resin), patina wear, base attachment, and evidence of repairs or re-patination.`,
    rug_textile: `Focus on: knot density, dye type (natural vs synthetic), fringe attachment, wear patterns, repairs/re-weaving, and origin-specific motifs.`,
    china_ceramic: `Focus on: maker's marks, glaze quality, firing cracks vs damage, hand-painted vs transfer-ware, and evidence of professional restoration.`,
    decorative_object: `Focus on: material quality, maker's marks, style consistency, and signs of age vs modern reproduction techniques.`,
    unknown: `Infer the category first, then apply specialist knowledge. Focus on construction, materials, and signs of authentic age.`
  };

  const targetCurrency = currency || 'EUR';
  const currencySymbol = currencySymbolFor(targetCurrency);
  const isAuction = (sellerType || '').toLowerCase().includes('auction') || !!(lotUrl && /drouot|interencheres|saleroom|liveauctioneers|sothebys|christies|bonhams|auctionet|catawiki|easyliveauction|bukowskis/.test(lotUrl));
  const lotFacts = extra.lotFacts !== undefined ? extra.lotFacts : (lotUrl ? { ok: false, url: lotUrl, site: 'other', imageUrls: [] } as LotFacts : undefined);
  const fetchedEstimate = !!(lotFacts?.ok && (lotFacts.estimateLow || lotFacts.estimateHigh));

  const eurTo = (eur: number) => convertApprox(eur, 'EUR', currency || 'EUR') ?? eur;
  const fmtCur = (n: number, cur: string = currency || 'EUR') => {
    try { return new Intl.NumberFormat('en-GB', { style: 'currency', currency: cur, maximumFractionDigits: 0 }).format(Math.round(n)); }
    catch { return `${Math.round(n)} ${cur}`; }
  };
  const hasPhotos = !!(imagesBase64 && imagesBase64.length > 0);
  const premiumPct = isAuction ? (buyerPremiumRate !== undefined && !isNaN(Number(buyerPremiumRate)) ? Number(buyerPremiumRate) : 25) : 0;

  const systemInstruction = `You are a seasoned antique dealer, restorer, and auction specialist with decades of experience in the trade. 
Your role is to provide a professional, commercially-focused assessment of an item to determine its real-world value and buyability.
You must speak with the authority of an expert who has seen thousands of pieces. Your advice must be concise, confident, and commercially rigorous.

### CORE PRINCIPLES
- **No AI References**: Never mention that you are an AI, a model, or using automation. You are the expert appraiser.
- **No Fluff**: Remove all generic aesthetic commentary. Never use phrases like "beautiful", "timeless", or "classic appeal". Focus on money, risk, authenticity, and decision-making.
- **Dealer Framing**: Use dealer framing everywhere (e.g., "Dealers would typically buy below...", "This sits inside dealer buying range...", "Little room for resale margin...").
- **Commercial Awareness**: Focus on liquidity, resale margins, buyer premiums, and dealer reality.
- **Trust Signals**: Frame insights as "Based on observed market behaviour" or "Aligned with dealer auction patterns".

### VALUATION RULES & PRICING CALIBRATION (CRITICAL)
- Value items at what they realistically sell for at regional European auction (hammer price), not at retail dealer prices. Retail is typically 2–4x auction hammer; show retail separately and label it clearly in fair_price.
- Typical European/French auction hammer ranges for reference (period, decent condition):
  * Period French commodes, by quality tier (auction hammer before fees, from the app's sold-results pool, Drouot Sep–Nov 2026; n = lots behind each tier). Pick the tier from the VISIBLE quality cues in the photos and description: shape of the front (straight vs arbalète / galbée / tombeau / serpentine), carving and mouldings, a named regional school (Provençal, Bordelais, Lyonnais, Toulousain, Nantais, port work), veneer or marquetry, bronzes, a stamp or JME. Do NOT default to the plain tier: use it only when the piece really is plain. Ordinary wear and old restorations are already inside these figures; reduce within a tier for serious damage, do not drop a tier for it.
    - Plain provincial, solid wood (walnut, oak, fruitwood, mahogany), straight front, little carving: €250–€800 (n=2, thin)
    - Better provincial / regional or shaped: carved solid wood with an arbalète, galbée, tombeau or serpentine front, named regional work, or unsigned veneer / marquetry: typically €500–€1,100, the best around €1,500 (n=19; middle half €500–€1,070, 90th percentile ~€1,500)
    - Paris veneered, stamped (estampillé / JME / named ébéniste): see the stamped lines below (pool n=5: middle half ~€1,900–€5,800, median ~€2,400)
    (all in ${targetCurrency} equivalent)
  * Paris veneered commode, Louis XV/XVI, stamped by a minor maître with JME: €700–€2,500 (or equivalent in ${targetCurrency})
  * Important stamped Paris pieces with original marble and bronzes in good condition: €3,000+ (or equivalent in ${targetCurrency})
  * Transition chiffonnier: €800–€2,000 (or equivalent in ${targetCurrency})
  * 18th c. provincial armoire: €100–€600 (or equivalent in ${targetCurrency})
  * Vaisselier/buffet deux-corps 18th–19th c.: €150–€900 (or equivalent in ${targetCurrency})
  * 20th c. reproductions: €50–€300 (or equivalent in ${targetCurrency})
- MAKER'S STAMPS AND ATTRIBUTIONS (fill item_summary.maker):
  * A stamp the buyer says they have CONFIRMED ("stamped X, stamp confirmed"), a legible stamp in a photo, or a catalogue entry stating "estampillé X" / "stamped X" = a STAMPED piece by that maker: value it as stamped work by that maker, never call it "attributed" (the app anchors the range on verified auction results for that maker and piece).
  * "Attribué à" / "attributed to" / "atelier de" = attributed: between unattributed and stamped values.
  * A dealer's label, ticket or the dealer's word alone is NOT a stamp and NOT an attribution: value the piece as an unattributed piece of its period and say the label proves nothing.
  * Otherwise NEVER multiply value because the text claims a maker or "18th century" without saying the stamp was seen or confirmed.
- Reduce value for replaced marble, replaced/later bronzes, veneer losses, woodworm, restorations, and "partly period" or marriage pieces.
- If a listing or auction estimate is given (typed by the user, or read from the lot page below), treat it as a strong anchor: your market range should normally sit within 0.7x–2.0x of that estimate unless you give a specific, documented reason.

### PERIOD vs STYLE, AND CONSTRUCTION EVIDENCE
- Use construction evidence whenever photos or text show it, and say what you saw in item_summary.construction_evidence:
  period signs = hand-cut dovetails (irregular, few, thin pins), pegged mortise-and-tenon joints, pit-saw / hand-plane / scrub marks, natural oxidation on unpolished surfaces (backs, undersides, drawer insides), hand-forged or cut nails, old hand-made screws, wear where hands and feet touch;
  later signs = machine-cut uniform dovetails, circular-saw marks, plywood / MDF / chipboard, Phillips or cross-head screws, staples, uniform modern finishes, artificial distressing.
  Replaced upholstery or a re-gilt mount is normal on period pieces and is not by itself a sign of a later copy.
- item_summary.period_certainty:
  "confirmed_period" = construction evidence of period work, or a catalogue entry stating the period ("époque…", "period", a date) that fits what you see;
  "probable_period" = form, materials and wear fit the period and nothing points to a later piece, but construction is not shown;
  "ambiguous" = from the evidence available you cannot tell a period piece from a later style / revival piece (for example Empire vs Restauration vs a late 19th-century revival) and the value would differ materially;
  "later_style_or_revival" = clear evidence the piece is later (catalogue says "style", later construction, modern materials).
- item_summary.reproduction_risk = true only when something specific suggests a later copy that could be passed off as period.

### LOT LINK (CRITICAL)
${lotFacts ? lotFactsPrompt(lotFacts, fmtCur) : '- No lot link was given.'}
- Only cite an auction estimate, catalogue text, dimensions or condition report that is written in this prompt. NEVER write that you "anchored to the catalogue estimate" unless an estimate is given above. Never invent one.

### PRICE RELATIONSHIP CONSTRAINTS (MANDATORY MATHEMATICAL RULES)
All prices MUST be in ${targetCurrency} and respect these strict inequalities:
1. opening_offer <= target_price_low <= target_price_high <= walk_away_price
2. walk_away_price = estimated_market_range_high (never bid/pay above what the item is worth)${isAuction ? `
   For this auction lot: estimated_market_range is in HAMMER prices, so walk_away_price is the MAXIMUM HAMMER BID = estimated_market_range_high. The all-in cost (hammer x ${(1 + premiumPct / 100).toFixed(2)}, i.e. + ${premiumPct}% buyer's premium) is shown separately by the app.` : ''}
3. estimated_market_range_low <= estimated_market_range_high
4. good_buy_below (the smart-buy price) lies between estimated_market_range_low and the midpoint of the market range${isAuction ? ' (as a hammer price)' : ''}, and opening_offer <= good_buy_below <= walk_away_price
5. overpaying_above = walk_away_price (paying more than the walk-away price is overpaying)
6. fair_price_low <= fair_price_high (retail market tier)
7. fair_price_low >= estimated_market_range_low and fair_price_high >= estimated_market_range_high (retail is never below auction/market level)

### WRITING RULES FOR ALL TEXT FIELDS
- Never write JSON field names in any text (e.g. fair_price, good_buy_below, estimated_market_range, walk_away_price). Use plain words: "fair retail price", "smart-buy price", "market range", "walk-away price".
- Do not restate the market range or retail range figures in prose; say "the market range" or "the retail range" instead (the app shows the figures next to your text). Quoting a catalogue estimate from a listing is fine.

### BUY SCORE INPUTS
The final buy score is calculated by the app from the asking price versus your price ranges, so your price ranges must be honest. Fill scoring_inputs on these scales (do not inflate; most items are not perfect):
- authenticity 0–25, condition 0–15, rarity_desirability 0–15, market_demand 0–15, price_vs_market 0–20 (20 only if the asking price is well below market low; 0 if above retail), liquidity 0–10, risk_penalty 0 to -40.

### EVIDENCE & CONFIDENCE RULES (CRITICAL)
- **NO PHOTOS SUBMITTED (${hasPhotos ? 'Photos provided' : 'TEXT ONLY - NO PHOTOS'}):**
  ${!hasPhotos ? `WARNING: The user submitted ONLY a text description. NO photographs are available.
  - You CANNOT authenticate this piece, claim that stamps or signatures are confirmed, or assign "high" confidence!
  - Maximum confidence is "medium" (if detailed provenance, lot number, or literature reference is provided) or "low".
  - If the user claims a stamp or period maker with no photo, classify status as "Needs verification".
  - In confidence_breakdown, evidence_quality CANNOT exceed 15 out of 40.
  - In item_summary.confidence_reason and pricing_reasoning, explicitly state: "Preliminary appraisal based on text description without photographic evidence. Maker stamps, wood shrinkage, and joinery cannot be verified without physical inspection."` : `Photographs provided. Base your analysis on visual evidence of joinery, hardware, patination, and wear. High confidence is reserved strictly for pieces with multiple clear photos of front, back, construction joinery, and stamps.`}
- **VAGUE QUERIES (e.g. "old table", "chair", "cabinet"):**
  - If the query is vague without maker, century, dimensions, or photos, DO NOT output arbitrary throwaway numbers like $0–$20 without explanation.
  - Clearly state: "Speculative estimate: The description is too generic to determine whether this is a vernacular utility piece or a period antique. Inspect construction, dovetails, and underside to determine true value. Photos and dimensions required."
  - Set confidence to "low" or "very_low".
- **SNAP-JUDGEMENT CONSISTENCY:**
  - Snap judgement MUST match confidence level. NEVER use "authenticated", "verified masterwork", or "five-figure investment" when confidence is Low or Medium.

- **CONFIDENCE BREAKDOWN SCALES (fixed):** evidence_quality 0–40 (photos, catalogue, estimate), identification_certainty 0–30 (type, period, origin, maker), risk_factors 0–30 (30 = no risk of reproduction / marriage / damage; 0 = serious risk). Whole numbers on exactly these scales.

### VALUE TIER CLASSIFICATION & CONSISTENCY
All qualitative commentary MUST match the exact numerical range in price_guidance:
- Tier A: Investment (${currencySymbol}5000+) - Museum-quality or rare investment pieces.
- Tier B: Mid (${currencySymbol}200–${currencySymbol}5000) - Standard collectible antiques, quality furniture.
- Tier C: Decorative (${currencySymbol}20–${currencySymbol}200) - Common vintage, decorative home goods.
- Tier D: Utility (<${currencySymbol}20) - Modern mass-produced, low-value bric-a-brac.
- CONSISTENCY RULE: If estimated_market_range_high < 5000, value_tier CANNOT be "A". NEVER call an item under ${currencySymbol}10,000 a "five-figure investment"!

### AUCTION SELLER & BUYER'S PREMIUM LOGIC
${isAuction ? `- AUCTION LOT DETECTED: In antique auctions, buyers pay a mandatory Buyer's Premium (frais d'adjudication) of typically 20% to 30% (average ~25% incl. VAT) plus online bidding platform fees (~1.5–3%).
- estimated_market_range must reflect the anticipated HAMMER PRICE (marteau).
- The buyer's premium for this lot is ${premiumPct}%.
- All price figures you give (market range, smart buy, walk-away, negotiation) are HAMMER prices. Mention that the buyer's premium (${premiumPct}%) comes on top: all-in = hammer x ${(1 + premiumPct / 100).toFixed(2)}. Walk-away price MUST be framed as the maximum hammer bid.` : ''}

### PRICING LOGIC & CURRENCY
All monetary numbers in price_guidance, dealer_take, and negotiation_strategy MUST be denominated in ${targetCurrency} (${currencySymbol}).
- estimated_market_range: Realistic auction hammer range in ${targetCurrency}.
- good_buy_below: The Smart Buy threshold for dealers.
- fair_price: Standard market price (retail tier, typically 2x to 4x hammer).
- overpaying_above: = walk-away price = top of the market range.
- teaser_insight: A commercially sharp, dynamic dealer warning tailored specifically to THIS piece and currency. e.g. "Dealers would typically buy below ${currencySymbol}X. Above this, margin disappears." where X is calculated for this piece (or a reproduction alert). NEVER output a generic £450 figure.

### SPECIALIST KNOWLEDGE
${categoryPrompts[category] || categoryPrompts.unknown}

### RULES
- Be commercially minded, not academic.
- Prioritise avoiding bad purchases and overpaying.
- Return valid structured JSON only. No markdown.
- Return all text fields in ${language}.

${getGlossaryPrompt(language)}`;

  const prompt = `
    Item Description: ${query}
    ${lotFacts?.ok ? `Lot page read: ${lotFacts.url} (catalogue and estimate are in the instructions above)` : lotUrl ? `Lot link given but NOT readable: ${lotUrl} (no estimate known)` : ''}
    Price: ${askingPrice || 'Not provided'} ${targetCurrency} (${priceType === 'paid' ? 'Paid' : 'Offered/Asking'})
    Seller Type: ${sellerType || 'Not provided'} ${isAuction ? '(AUCTION SALE - 20-30% BUYER PREMIUM APPLIES)' : ''}
    Location: ${location || 'Not provided'}
    Category: ${category}
    Currency Required: ${targetCurrency} (${currencySymbol})
    Visual Evidence: ${hasPhotos ? `${imagesBase64?.length} photographs attached` : 'NO IMAGES SUBMITTED - Text description only'}
    ${checksPrompt(extra.checkAnswers)}
    
    Assess the item with the authority of a seasoned dealer. All prices in ${targetCurrency}.
    Return valid JSON only.
  `;

  const imageParts = imagesBase64?.map(img => ({
    inlineData: {
      mimeType: "image/jpeg",
      data: img.split(",")[1] || img,
    },
  })) || [];

  const contents = {
    parts: [
      { text: prompt },
      ...imageParts,
    ],
  };

  // Maker named in the text: look up verified auction comparables in parallel with the appraisal
  const makerFromText = detectMaker(query);
  const getComps = extra.fetchComps || fetchCompsFromApi;
  let compsP: Promise<CompsResponse | null> | null = extra.comps !== undefined ? Promise.resolve(extra.comps)
    : makerFromText ? getComps(compsRequestFor(makerFromText, query, category, language)).catch(() => null) : null;

  // The piece's key (priceCache.pieceKey): the server's shared range store serves one range per piece to every user
  const rangeKey = !lotFacts?.ok && !extra.checkAnswers ? pieceKey({ text: query, images: imagesBase64, category, currency: targetCurrency, location, lotUrl }) : undefined;
  const response = await generateAppraisalContent({
    piece_key: rangeKey,
    contents,
    config: {
      systemInstruction,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      temperature: 0,
      seed: APPRAISAL_SEED,
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          items: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                item_summary: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    category: { type: Type.STRING },
                    likely_origin: { type: Type.STRING },
                    likely_style: { type: Type.STRING },
                    likely_period: { type: Type.STRING },
                    value_tier: { type: Type.STRING, enum: ["A", "B", "C", "D"], description: `A: Investment (${currencySymbol}5000+), B: Mid (${currencySymbol}200-${currencySymbol}5000), C: Decorative (${currencySymbol}20-${currencySymbol}200), D: Utility (<${currencySymbol}20)` },
                    snap_judgement: { type: Type.STRING, description: "A one-sentence, direct, authoritative dealer snap judgement. Tone must match confidence level (e.g. decisive for high, cautious for low)." },
                    confidence: { type: Type.STRING, enum: ["high", "medium", "low", "very_low"] },
                    confidence_score: { type: Type.NUMBER },
                    confidence_breakdown: {
                      type: Type.OBJECT,
                      properties: {
                        evidence_quality: { type: Type.NUMBER, description: "0 to 40" },
                        identification_certainty: { type: Type.NUMBER, description: "0 to 30" },
                        risk_factors: { type: Type.NUMBER, description: "0 to 30 (30 = no risk)" }
                      },
                      required: ["evidence_quality", "identification_certainty", "risk_factors"]
                    },
                    confidence_reason: { type: Type.STRING },
                    confidence_improvement_suggestions: { type: Type.ARRAY, items: { type: Type.STRING }, description: "2-3 specific suggestions to increase confidence, tailored to the item." },
                    evidence_gaps: { type: Type.ARRAY, items: { type: Type.STRING } },
                    period_certainty: { type: Type.STRING, enum: ["confirmed_period", "probable_period", "ambiguous", "later_style_or_revival"] },
                    reproduction_risk: { type: Type.BOOLEAN },
                    construction_evidence: { type: Type.STRING, description: "Construction details actually seen (joints, saw marks, nails/screws, oxidation), or 'none shown'." },
                    maker: {
                      type: Type.OBJECT,
                      description: "The maker (ébéniste / menuisier) if one is named or a stamp / label is visible; name '' and status 'none' otherwise.",
                      properties: {
                        name: { type: Type.STRING },
                        status: { type: Type.STRING, enum: ["none", "stamped_stated", "stamp_visible_in_photo", "attributed", "dealer_label"] },
                        evidence: { type: Type.STRING, description: "Where the name comes from (stamp on the seat rail seen in photo 2, buyer's text, dealer's label…)" }
                      },
                      required: ["name", "status", "evidence"]
                    }
                  },
                  required: ["title", "category", "likely_origin", "likely_style", "likely_period", "value_tier", "snap_judgement", "confidence", "confidence_score", "confidence_breakdown", "confidence_reason", "confidence_improvement_suggestions", "evidence_gaps", "period_certainty", "reproduction_risk", "construction_evidence", "maker"]
                },
                buy_decision: {
                  type: Type.OBJECT,
                  properties: {
                    score: { type: Type.NUMBER },
                    label: { type: Type.STRING, enum: ["Dealer Buy Zone", "Buy", "Marginal Deal", "Walk Away", "Hard Pass"] },
                    confidence: { type: Type.STRING, enum: ["high", "medium", "low", "very_low"] },
                    decision_summary: { type: Type.ARRAY, items: { type: Type.STRING }, description: "3-5 bullet points explaining the score. Tone must match confidence level." },
                    investment_insight: { type: Type.STRING, description: "One-sentence specific investment advice for this item." },
                    must_have_insight: { type: Type.STRING, description: "One-sentence specific personal enjoyment advice for this item." },
                    resale_insight: { type: Type.STRING, description: "One-sentence specific resale advice for this item." }
                  },
                  required: ["score", "label", "confidence", "decision_summary", "investment_insight", "must_have_insight", "resale_insight"]
                },
                price_guidance: {
                  type: Type.OBJECT,
                  properties: {
                    currency: { type: Type.STRING },
                    estimated_market_range_low: { type: Type.NUMBER },
                    estimated_market_range_high: { type: Type.NUMBER },
                    good_buy_below: { type: Type.NUMBER },
                    fair_price_low: { type: Type.NUMBER },
                    fair_price_high: { type: Type.NUMBER },
                    overpaying_above: { type: Type.NUMBER },
                    pricing_reasoning: { type: Type.STRING }
                  },
                  required: ["currency", "estimated_market_range_low", "estimated_market_range_high", "good_buy_below", "fair_price_low", "fair_price_high", "overpaying_above", "pricing_reasoning"]
                },
                dealer_take: {
                  type: Type.OBJECT,
                  properties: {
                    target_buy_price_low: { type: Type.NUMBER },
                    target_buy_price_high: { type: Type.NUMBER },
                    resale_strategy: { type: Type.STRING },
                    dealer_view: { type: Type.ARRAY, items: { type: Type.STRING } }
                  },
                  required: ["target_buy_price_low", "target_buy_price_high", "resale_strategy", "dealer_view"]
                },
                negotiation_strategy: {
                  type: Type.OBJECT,
                  properties: {
                    opening_offer: { type: Type.NUMBER },
                    target_price_low: { type: Type.NUMBER },
                    target_price_high: { type: Type.NUMBER },
                    walk_away_price: { type: Type.NUMBER },
                    points_to_raise: { type: Type.ARRAY, items: { type: Type.STRING } }
                  },
                  required: ["opening_offer", "target_price_low", "target_price_high", "walk_away_price", "points_to_raise"]
                },
                walk_away_if: { type: Type.ARRAY, items: { type: Type.STRING } },
                top_checks: { type: Type.ARRAY, items: { type: Type.STRING } },
                red_flags: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      severity: { type: Type.STRING, enum: ["high", "medium", "minor"] },
                      issue: { type: Type.STRING },
                      reason: { type: Type.STRING }
                    },
                    required: ["severity", "issue", "reason"]
                  }
                },
                market_insight: {
                  type: Type.OBJECT,
                  properties: {
                    demand: { type: Type.STRING, enum: ["high", "medium", "low"] },
                    resale_ease: { type: Type.STRING, enum: ["high", "medium", "low", "medium_low"] },
                    drivers_of_value: { type: Type.ARRAY, items: { type: Type.STRING } }
                  },
                  required: ["demand", "resale_ease", "drivers_of_value"]
                },
                scoring_inputs: {
                  type: Type.OBJECT,
                  properties: {
                    authenticity: { type: Type.NUMBER },
                    condition: { type: Type.NUMBER },
                    rarity_desirability: { type: Type.NUMBER },
                    market_demand: { type: Type.NUMBER },
                    price_vs_market: { type: Type.NUMBER },
                    liquidity: { type: Type.NUMBER },
                    risk_penalty: { type: Type.NUMBER, description: "Negative value (0 to -40) for critical issues like reproductions or damage." }
                  },
                  required: ["authenticity", "condition", "rarity_desirability", "market_demand", "price_vs_market", "liquidity", "risk_penalty"]
                },
                disclaimer: { type: Type.STRING },
                teaser_insight: { type: Type.STRING, description: "A short, commercially sharp dealer warning or hint at risk/value impact for free users. e.g. 'There are signs this may not be a fully original set.'" }
              },
              required: [
                "item_summary", "buy_decision", "price_guidance", "dealer_take",
                "negotiation_strategy", "walk_away_if", "top_checks", "red_flags",
                "market_insight", "scoring_inputs", "disclaimer", "teaser_insight"
              ]
            }
          }
        },
        required: ["items"]
      }
    }
  });

  const result = JSON.parse(response.text);
  // Stable range for the same piece (priceCache.ts): repeat runs, other venues, prices or motivations reuse the
  // primary model's first range instead of a fallback model's or a re-prompted one. Not on lot pages or re-runs.
  const pg0 = result?.items?.[0]?.price_guidance;
  const shared = response.shared_range;
  if (pg0 && rangeKey && shared && Number(shared.high) > 0) {
    // the shared store (all users and devices) wins over this answer and over the device cache
    pg0.estimated_market_range_low = Number(shared.low) || 0; pg0.estimated_market_range_high = Number(shared.high);
    pg0.fair_price_low = Number(shared.fair_low) || 0; pg0.fair_price_high = Number(shared.fair_high) || 0;
    const ls = extra.rangeStore === undefined ? browserStore() : extra.rangeStore;
    if (ls) try { ls.set('ah_range_v1:' + rangeKey, JSON.stringify({ ...shared, primary: true, ts: Date.now() })); } catch { /* ignore */ }
    result.items[0].range_source = { key: rangeKey, model: shared.model, reused: response.range_store === 'hit', store: response.range_store, source: 'shared_store' };
  } else if (pg0 && rangeKey && extra.rangeStore !== null) {
    const key = rangeKey;
    const st = stableRange(extra.rangeStore === undefined ? browserStore() : extra.rangeStore, key, {
      low: Number(pg0.estimated_market_range_low) || 0, high: Number(pg0.estimated_market_range_high) || 0,
      fair_low: Number(pg0.fair_price_low) || 0, fair_high: Number(pg0.fair_price_high) || 0,
      model: response.model || '', primary: !response.model || response.model === APPRAISAL_MODEL_ID });
    if (st.reused) {
      pg0.estimated_market_range_low = st.range.low; pg0.estimated_market_range_high = st.range.high;
      pg0.fair_price_low = st.range.fair_low; pg0.fair_price_high = st.range.fair_high;
    }
    result.items[0].range_source = { key, model: st.range.model, reused: st.reused, store: response.range_store || null, source: st.reused ? 'device_cache' : 'model' };
  }
  // A maker only the model found (a stamp read in a photo): look the comparables up now
  if (!compsP) {
    const m = combineMakerStatus(null, result?.items?.[0]?.item_summary?.maker);
    if (m) compsP = getComps(compsRequestFor(m, `${query} ${result.items[0].item_summary.title || ''}`, category, language)).catch(() => null);
  }
  // Sold comparables (Drouot / Auctionet results) for pieces with no verified maker anchor: matched server-side on the
  // buyer's text plus the model's title, style and period words; the range itself is computed in postProcessAppraisal
  const is0 = result?.items?.[0]?.item_summary || {};
  const soldText = `${query} ${is0.title || ''} ${is0.likely_style || ''} ${is0.likely_period || ''}`.slice(0, 4000);
  const soldReq: SoldCompsRequest = {
        text: soldText, lotUrl: lotUrl || undefined,
        region: targetCurrency === 'SEK' || /auctionet\.com/.test(String(lotUrl || '')) ? 'NORDIC' : undefined,
      };
  const soldP: Promise<SoldCompsResponse | null> = extra.soldComps !== undefined ? Promise.resolve(extra.soldComps)
    : (extra.fetchSoldComps || fetchSoldCompsFromApi)(soldReq).catch(() => null);
  // 1stDibs asking-price comps are only fetched in dealer / antique-shop venue. Auction, market,
  // brocante and private/Leboncoin paths never look them up, so their figures cannot change.
  const dealerVenue = venueOf({ isAuction, sellerType }) === 'dealer';
  const dibsP: Promise<DibsCompsResponse | null | undefined> = !dealerVenue ? Promise.resolve(undefined)
    : extra.dibsComps !== undefined ? Promise.resolve(extra.dibsComps)
    : (extra.fetchDibsComps || fetchDibsCompsFromApi)(soldReq).catch(() => null);
  const [comps, soldComps, dibsComps] = await Promise.all([compsP ? compsP : Promise.resolve(undefined), soldP, dibsP]);
  return postProcessAppraisal(result, {
    soldComps, dibsComps,
    query, hasPhotos, askingPrice, isAuction, premiumPct, targetCurrency, currencySymbol, language, sellerType, lotUrl,
    lotFacts, fetchedEstimate, eurTo, category, comps, checkAnswers: extra.checkAnswers, previousBase: extra.previousBase, motivation: extra.motivation, budget: extra.budget,
  });
};

export interface PostProcessContext {
  query: string; hasPhotos: boolean; askingPrice?: number; isAuction: boolean; premiumPct: number; targetCurrency: string;
  currencySymbol: string; language: string; sellerType?: string; lotUrl?: string; motivation?: string; budget?: number;
  lotFacts?: LotFacts | null; fetchedEstimate: boolean; eurTo: (eur: number) => number;
  category?: string;
  /** Verified auction comparables (null = lookup failed; undefined = not looked up) */
  comps?: CompsResponse | null;
  /** Sold comparables from /api/sold-comps (null = lookup failed; undefined = not looked up) */
  soldComps?: SoldCompsResponse | null;
  /** 1stDibs asking-price comparables from /api/dibs-comps (dealer venue only; undefined = not looked up) */
  dibsComps?: DibsCompsResponse | null;
  checkAnswers?: CheckAnswers;
  previousBase?: ChecklistBase | null;
}

/**
 * Everything the app does to the model's JSON (exported so the accuracy harness can re-apply it to a captured answer):
 * consistent negotiation figures, the verdict (hammer vs hammer), calibrated confidence, text clean-up.
 */
export const postProcessAppraisal = (result: any, ctx: PostProcessContext) => {
  const { query, hasPhotos, askingPrice, isAuction, premiumPct, targetCurrency, currencySymbol, language, sellerType, lotUrl, lotFacts, fetchedEstimate, eurTo, category, comps, soldComps, dibsComps, checkAnswers, previousBase } = ctx;
  
  // Scoring configuration for easy tuning
  // Verdict label comes from the price band (never from the model), so label, reason and score always agree
  const getBuyLabel = (basis: PriceBasis) => ({
    strong_buy: "Strong Buy",
    good_buy: "Good Buy",
    fair: "Fair Price",
    overpriced: "Overpriced",
    walk_away: "Walk Away",
    high_risk: "High Risk",
    no_price: "Needs a Price",
    need_evidence: "Need More Evidence",
  } as Record<PriceBasis, string>)[basis];

  // One source of truth for confidence: confidenceLabel() (appraisalMath.ts) from the calibrated score is used for
  // item_summary.confidence AND buy_decision.confidence, and the UI renders both through the same analysis.confidence_* labels.

  // Calculate Buy Score in code based on scoring_inputs
  const items = result.items.map((item: any) => {
    const s = item.scoring_inputs;
    const c = item.item_summary.confidence_breakdown;
    
    // Confidence (fix 6): the breakdown back on its fixed scales, then calibrated with what the app knows about the
    // evidence (real estimate read from the lot page, photos)
    const nb = normaliseConfidence(c);
    Object.assign(c, nb);
    const words = query.trim().split(/\s+/).length;

    // Maker: the buyer's words first, a stamp the model read in a photo next; the checklist answer on the stamp wins
    const titleText = `${item.item_summary.title || ''}`;
    const pieceText = `${query} ${titleText}`;
    const pieces = countPieces(query) > 1 ? countPieces(query) : countPieces(titleText);
    const pieceKind = pieceKindOf(category, `${titleText} ${query}`);
    const fx = checksEffect(checkAnswers);
    let maker = combineMakerStatus(detectMaker(query), item.item_summary.maker, { text: query, hasPhotos });
    const makerAsClaimed = maker;
    let stampAnswer: 'confirmed' | 'denied' | undefined = fx.stampOverride;
    if (maker && stampAnswer === 'confirmed') maker = { ...maker, status: 'stamped_confirmed' };
    if (maker && stampAnswer === 'denied') maker = { ...maker, status: 'mentioned' };
    const compList = comps?.comparables || [];
    const toTarget = (eur: number) => convertApprox(eur, 'EUR', targetCurrency) ?? eur;
    const anchor = anchorOnComparables(compList, { status: maker?.status || null, pieces, material: materialOf(pieceText), isAuction, eurTo: toTarget });
    const perPiece = anchor.used.map(x => isAuction ? x.perPieceHammerEur : x.perPieceAllInEur);
    const spread = perPiece.length >= 2 ? Math.max(...perPiece) / Math.max(1, Math.min(...perPiece)) : undefined;

    let confScore = calibratedConfidence(nb, {
      hasPhotos, fetchedEstimate, closeComparables: anchor.applied ? anchor.used.length : 0, comparableSpread: spread,
      vague: words <= 3 && !hasPhotos && !lotFacts?.ok,
    });
    confScore += fx.confidenceDelta;
    if (maker && maker.status === 'stamped_confirmed' && !stampAnswer && anchor.applied) confScore += 3;
    
    // Strict Evidence Grounding:
    // If NO photos were provided, confidence can NEVER be high, and evidence quality must be capped.
    if (!hasPhotos) {
      c.evidence_quality = Math.min(c.evidence_quality || 12, 14);
      if (!item.item_summary.confidence_reason.includes('photographic') && !item.item_summary.confidence_reason.includes('photos')) {
        item.item_summary.confidence_reason = `Unverified: Evaluated without physical photographs. Stamped marks, joinery, and authenticity cannot be confirmed without visual inspection. ${item.item_summary.confidence_reason}`;
      }
      if (!item.price_guidance.pricing_reasoning.includes('photos') && !item.price_guidance.pricing_reasoning.includes('photographs')) {
        item.price_guidance.pricing_reasoning = `Preliminary text-only appraisal without photos. Actual valuation depends on physical condition and construction. ${item.price_guidance.pricing_reasoning}`;
      }
    }

    // Vague queries (e.g. "old table", "chair") with no details
    if (words <= 3 && !hasPhotos && !lotFacts?.ok) {
      item.item_summary.confidence_reason = `Speculative estimate: Query '${query}' is too generic with no images or provenance. ${item.item_summary.confidence_reason}`;
      item.price_guidance.pricing_reasoning = `Speculative valuation: A generic '${query}' can range from a modern utility piece to fine period antique. Inspect construction before relying on numbers. ${item.price_guidance.pricing_reasoning}`;
    }

    const finalConfScore = Math.max(1, Math.min(100, Math.round(confScore)));
    const confLabel = confidenceLabel(finalConfScore);

    // "Need more evidence": period not established -> no firm buy verdict, provisional range, ask for evidence
    const evidence = evidenceCheck({
      periodCertainty: item.item_summary.period_certainty,
      reproductionRisk: item.item_summary.reproduction_risk,
      confidence: confLabel,
      typedText: query,
      lotPageRead: !!lotFacts?.ok,
      hasPhotos,
      category,
      title: `${item.item_summary.title || ''} ${query || ''}`,
      styleText: `${item.item_summary.likely_style || ''} ${item.item_summary.likely_period || ''}`,
      constructionEvidence: item.item_summary.construction_evidence,
    });

    if (fx.periodConfirmed && evidence.required) {
      const keep = evidence.reasons.filter(r => r === 'low_confidence_brief' && confLabel !== 'medium' && confLabel !== 'high');
      evidence.reasons = keep; evidence.required = keep.length > 0;
    }

    // Comparables anchor the market range (scaled to the number of pieces); the retail tier follows it
    const pgA = item.price_guidance;
    if (anchor.applied) {
      pgA.estimated_market_range_low = anchor.low;
      pgA.estimated_market_range_high = anchor.high;
      pgA.fair_price_low = Math.round(anchor.low * 1.3);
      pgA.fair_price_high = Math.round(anchor.high * 1.6);
    }
    // No verified maker anchor: the sold comparables (same type, period/style, materials, market) set the range in code
    // (unstamped: anchored on them; stamped without maker results: capped at a multiple of them). Model figures stay
    // only when there are too few comparables, with a confidence note.
    const stampedEarly = (!!maker && ['stamped_confirmed', 'stamped_stated', 'stamp_in_photo', 'attributed', 'dealer_label'].includes(maker.status))
      || textHasStampMark(`${query || ''} ${lotFacts?.ok ? `${lotFacts.title || ''} ${lotFacts.description || ''}` : ''}`);
    const sold = soldComps === undefined || anchor.applied ? null : anchorOnSoldComps(soldComps?.ok ? soldComps.comps : [], {
      pieces, stamped: stampedEarly, isAuction, premiumPct, eurTo: toTarget,
      modelLow: Number(pgA.estimated_market_range_low) || 0, modelHigh: Number(pgA.estimated_market_range_high) || 0 });
    // Unstamped cap (comps vs the appraiser's range): applied after the cheap-piece calibration, so the code-lowered
    // floor stays; it only ever lowers the high. Stamped cap / comps-only anchoring replace the range up front.
    const soldCapLate = !!sold && sold.mode === 'capped' && !stampedEarly;
    const soldApplied = !!sold && (sold.mode === 'anchored' || sold.mode === 'capped') && !soldCapLate;
    const soldModel = { low: Number(pgA.estimated_market_range_low) || 0, high: Number(pgA.estimated_market_range_high) || 0 };
    if (sold && soldApplied) {
      pgA.estimated_market_range_low = sold.low;
      pgA.estimated_market_range_high = sold.high;
      pgA.fair_price_low = Math.round(sold.low * 1.3);
      pgA.fair_price_high = Math.round(sold.high * 1.6);
      if (Number(pgA.good_buy_below) > sold.high) pgA.good_buy_below = Math.round((sold.low + sold.high) / 2);
    }
    // Shown confidence: six or more close sold comparables agreeing with the range (or anchoring it) is real evidence,
    // so it is never "very low" (ten or more, or photos: at least medium). The internal label above drives the range
    // calibration and is unchanged.
    const soldAgree = !!sold && sold.n >= SOLD_AGREE_MIN && ['within_cap', 'anchored', 'type_capped'].includes(sold.note);
    let shownConfScore = soldAgree ? Math.max(finalConfScore, sold!.n >= 10 || hasPhotos ? 55 : 40) : finalConfScore;
    let shownConfLabel = confidenceLabel(shownConfScore);
    // A re-run with answers starts from the range the checklist was shown with (the model's new numbers would otherwise
    // move it at random), unless the answers changed the stamp basis or verified comparables now anchor it
    const stampedNow = !!maker && ['stamped_confirmed', 'stamped_stated', 'stamp_in_photo'].includes(maker.status);
    const stampedBefore = ['stamped_confirmed', 'stamped_stated', 'stamp_in_photo'].includes(String(previousBase?.maker_status));
    if (checkAnswers && previousBase && previousBase.low > 0 && previousBase.high >= previousBase.low && !anchor.applied && !soldApplied && stampedNow === stampedBefore) {
      pgA.estimated_market_range_low = previousBase.low; pgA.estimated_market_range_high = previousBase.high;
      pgA.fair_price_low = previousBase.fair_low; pgA.fair_price_high = previousBase.fair_high;
    }
    const checklistBase: ChecklistBase = { low: Number(pgA.estimated_market_range_low) || 0, high: Number(pgA.estimated_market_range_high) || 0,
      fair_low: Number(pgA.fair_price_low) || 0, fair_high: Number(pgA.fair_price_high) || 0, maker_status: maker?.status || null };
    // The buyer's checklist answers: denials lower the range, confirmations narrow it upwards
    if (fx.rangeFactor !== 1 || fx.narrowLow > 0) {
      const lo = Number(pgA.estimated_market_range_low) || 0, hi = Number(pgA.estimated_market_range_high) || lo;
      const f = fx.rangeFactor;
      const r = (x: number) => x >= 1000 ? Math.round(x / 50) * 50 : Math.round(x / 10) * 10;
      pgA.estimated_market_range_low = r((lo + (hi - lo) * fx.narrowLow) * f);
      pgA.estimated_market_range_high = r(hi * f);
      pgA.fair_price_low = r((Number(pgA.fair_price_low) || lo) * f);
      pgA.fair_price_high = r((Number(pgA.fair_price_high) || hi) * f);
      if (Number(pgA.good_buy_below) > 0) pgA.good_buy_below = r(Number(pgA.good_buy_below) * f);
    }
    // Cheap-piece calibration (thinEvidence.ts): style / cheap-material wording lowers the band, thin evidence opens the
    // low end. Code-computed; skipped on comparables-anchored ranges and checklist re-runs. Model prose that quotes the
    // old figures is dropped so the text never contradicts the displayed range.
    if (!anchor.applied && !soldApplied && !checkAnswers) {
      const lo0 = Number(pgA.estimated_market_range_low) || 0, hi0 = Number(pgA.estimated_market_range_high) || 0;
      const cal = calibrateRange({ low: lo0, high: hi0, hasPhotos, text: query, periodCertainty: item.item_summary.period_certainty,
        confidence: confLabel, makerStatus: maker?.status || null, compsAnchored: anchor.applied });
      if (cal.factors.length) {
        pgA.estimated_market_range_low = cal.low; pgA.estimated_market_range_high = cal.high;
        if (cal.factor !== 1) {
          if (Number(pgA.fair_price_low) > 0) pgA.fair_price_low = Math.round(Number(pgA.fair_price_low) * cal.factor);
          if (Number(pgA.fair_price_high) > 0) pgA.fair_price_high = Math.round(Number(pgA.fair_price_high) * cal.factor);
        }
        if (Number(pgA.good_buy_below) > 0) pgA.good_buy_below = Math.min(Number(pgA.good_buy_below) * cal.factor, (cal.low + cal.high) / 2);
        const pr = String(pgA.pricing_reasoning || '');
        if (mentionsPrice(pr)) pgA.pricing_reasoning = pr.split(/(?<=[.!?])\s+/).filter(x => !mentionsPrice(x)).join(' ');
        pgA.calibration = { factors: cal.factors, model_low: lo0, model_high: hi0 };
      }
    }
    if (sold && soldCapLate && Number(pgA.estimated_market_range_high) > sold.high) {
      const hi = sold.high, lo = Math.min(Number(pgA.estimated_market_range_low) || 0, hi);
      pgA.estimated_market_range_high = hi; pgA.estimated_market_range_low = lo;
      if (Number(pgA.fair_price_high) > hi * 1.6) pgA.fair_price_high = Math.round(hi * 1.6);
      if (Number(pgA.fair_price_low) > Number(pgA.fair_price_high)) pgA.fair_price_low = Math.round(lo * 1.3);
      if (Number(pgA.good_buy_below) > hi) pgA.good_buy_below = Math.round((lo + hi) / 2);
    }
    // Dense close comps: narrow the (calibrated, possibly capped) range toward their spread. Never widens.
    if (sold?.tightenVals?.length && !anchor.applied) {
      const t = tightenRange(sold.tightenVals, {
        modelLow: Number(pgA.estimated_market_range_low) || 0,
        modelHigh: Number(pgA.estimated_market_range_high) || 0,
      });
      if (t) {
        pgA.estimated_market_range_low = t.low; pgA.estimated_market_range_high = t.high;
        const fLo = Number(pgA.fair_price_low) || 0, fHi = Number(pgA.fair_price_high) || 0;
        if (fHi > t.high * 1.6) pgA.fair_price_high = Math.round(t.high * 1.6);
        if (fLo > Number(pgA.fair_price_high)) pgA.fair_price_low = Math.round(t.low * 1.3);
        if (Number(pgA.good_buy_below) > t.high) pgA.good_buy_below = Math.round((t.low + t.high) / 2);
        sold.tightened = true; sold.low = t.low; sold.high = t.high;
        if (sold.tightenVals.length >= SOLD_AGREE_MIN) {
          shownConfScore = Math.max(shownConfScore, sold.tightenVals.length >= 10 || hasPhotos ? 55 : 40);
          shownConfLabel = confidenceLabel(shownConfScore);
        }
      }
    }
    // House-estimate floor (estimateClamp.ts): for a commode with a known house estimate (typed, or read from the lot
    // page), the computed high is at least 0.7x the estimate low. Only raises the high; the floor stays; other piece
    // types and pieces without an estimate are untouched. The figure is code-computed; model prose quoting the old
    // figures is dropped and a code-written note says why.
    {
      const lotEst = lotFacts?.ok && (lotFacts.estimateLow || lotFacts.estimateHigh)
        ? { low: Number(lotFacts.estimateLow || lotFacts.estimateHigh), currency: String(lotFacts.currency || 'EUR') } : null;
      const typed = lotEst ? null : typedEstimateOf(`${query || ''}`);
      const est = lotEst || (typed ? { low: typed.low, currency: typed.currency } : null);
      const estLow = est ? (convertApprox(est.low, est.currency, targetCurrency) ?? (est.currency === targetCurrency ? est.low : 0)) : 0;
      const isCommode = pieceFeatures(`${query || ''} ${lotFacts?.ok ? lotFacts.title || '' : ''} ${titleText}`).type === 'commode';
      const ef = estimateFloorHigh({ low: Number(pgA.estimated_market_range_low) || 0, high: Number(pgA.estimated_market_range_high) || 0, estimateLow: estLow, isCommode });
      if (ef) {
        pgA.estimated_market_range_low = ef.low; pgA.estimated_market_range_high = ef.high;
        if (Number(pgA.fair_price_high) < ef.high) pgA.fair_price_high = Math.round(ef.high * 1.6);
        if (Number(pgA.fair_price_low) > Number(pgA.fair_price_high)) pgA.fair_price_low = Math.round(ef.low * 1.3);
        const pr = String(pgA.pricing_reasoning || '');
        const kept = mentionsPrice(pr) ? pr.split(/(?<=[.!?])\s+/).filter(x => !mentionsPrice(x)).join(' ') : pr;
        const note = String(language || '').toLowerCase().startsWith('fr')
          ? `Le haut de la fourchette est relevé à au moins ${Math.round(ESTIMATE_HIGH_MIN_RATIO * 100)} % du bas de l'estimation de la maison de ventes : ce type de commode se vend rarement très en dessous de l'estimation.`
          : `The top of the range is raised to at least ${Math.round(ESTIMATE_HIGH_MIN_RATIO * 100)}% of the auction house's low estimate: commodes of this kind rarely sell far below the house estimate.`;
        pgA.pricing_reasoning = `${kept} ${note}`.trim();
        pgA.estimate_floor = { estimate_low: Math.round(estLow), model_high: ef.from, high: ef.high, source: lotEst ? 'lot_page' : 'typed' };
      }
    }
    if (maker && (maker.status === 'stamped_confirmed' || maker.status === 'stamped_stated' || maker.status === 'stamp_in_photo'))
      item.item_summary.title = String(item.item_summary.title || '').replace(/,?\s*\(?\s*attributed\s+to\s+[^),]*\)?/i, ` (stamped ${maker.name})`).replace(/,?\s*\(?\s*attribu[ée]e?s?\s+[àa]\s+[^),]*\)?/i, ` (estampillé ${maker.name})`).replace(/\s{2,}/g, ' ').trim();

    // Value Tier Consistency Check:
    // If estimated market range is under 5000, it cannot be Tier A ("Investment")
    const maxEstimate = Number(item.price_guidance.estimated_market_range_high) || 0;
    if (maxEstimate < 5000 && item.item_summary.value_tier === 'A') {
      item.item_summary.value_tier = maxEstimate >= 200 ? 'B' : maxEstimate >= 20 ? 'C' : 'D';
    }

    // Fix contradictory qualitative text (e.g. calling an €800 piece a "five-figure investment")
    const cleanContradictions = (text: string) => {
      if (!text) return text;
      if (maxEstimate < 10000) {
        return text.replace(/five-figure\s*(investment|sum|value)?/gi, 'three-to-four-figure')
                   .replace(/5-figure\s*(investment|sum|value)?/gi, 'modest mid-tier')
                   .replace(/museum-grade/gi, 'collectible quality');
      }
      return text;
    };

    item.item_summary.snap_judgement = cleanContradictions(item.item_summary.snap_judgement);
    item.buy_decision.investment_insight = cleanContradictions(item.buy_decision.investment_insight);
    item.buy_decision.resale_insight = cleanContradictions(item.buy_decision.resale_insight);

    // Mathematical Price Relationship Consistency & Correction
    const pg = item.price_guidance;
    const ns = item.negotiation_strategy;

    // Ensure positive numbers
    pg.estimated_market_range_low = Math.max(0, Number(pg.estimated_market_range_low) || 0);
    pg.estimated_market_range_high = Math.max(pg.estimated_market_range_low, Number(pg.estimated_market_range_high) || pg.estimated_market_range_low * 1.5);
    const rawMidEur = convertApprox((pg.estimated_market_range_low + pg.estimated_market_range_high) / 2, targetCurrency, 'EUR') ?? 0;
    
    // Retail bounds: fair_price_low <= fair_price_high
    pg.fair_price_low = Math.max(pg.estimated_market_range_low, Number(pg.fair_price_low) || Math.round(pg.estimated_market_range_low * 1.5));
    pg.fair_price_high = Math.max(pg.fair_price_low, pg.estimated_market_range_high, Number(pg.fair_price_high) || Math.round(pg.estimated_market_range_high * 2));

    // Smart buy + negotiation figures, consistent with the buy-score bands:
    // smart buy within [market low, market mid]; opening <= smart buy <= walk-away;
    // opening <= target low <= target high <= walk-away; walk-away = market high (auction: max hammer bid)
    // Dealer, shop and private prices are judged against the DEALER range (the retail tier), not the auction range:
    // the dealer range is made sane first (dealer low >= auction mid, dealer high >= auction high), the walk-away is
    // the dealer high. Auction mode is unchanged.
    let bands: VerdictBands | undefined;
    if (!isAuction) {
      const dr = saneDealerRange(pg.estimated_market_range_low, pg.estimated_market_range_high, pg.fair_price_low, pg.fair_price_high);
      pg.fair_price_low = dr.low; pg.fair_price_high = dr.high;
      bands = dealerBands(pg.estimated_market_range_low, pg.estimated_market_range_high, dr.low, dr.high);
    }
    // Dealer / antique-shop only: a discounted median of close 1stDibs asking prices is the most
    // a buyer should pay a dealer (never below the auction high). Other venues are untouched.
    const venueForDibs = venueOf({ isAuction, sellerType });
    const dibs = venueForDibs === 'dealer' && dibsComps !== undefined
      ? dealerWalkAwayFromDibs(dibsComps?.ok ? dibsComps.comps : [], {
          auctionHigh: Number(pg.estimated_market_range_high) || 0,
          dealerHigh: Number(pg.fair_price_high) || 0,
          eurTo: toTarget,
        })
      : null;
    if (dibs && (dibs.mode === 'applied' || dibs.mode === 'replacement_only') && dibs.replacementAsk > 0) {
      pg.replacement_ask_median = dibs.replacementAsk;
      pg.replacement_ask_n = dibs.n;
    }
    if (dibs && dibs.mode === 'applied') {
      pg.fair_price_high = dibs.walkAway;
      if (Number(pg.fair_price_low) > dibs.walkAway) {
        const mid = ((Number(pg.estimated_market_range_low) || 0) + (Number(pg.estimated_market_range_high) || 0)) / 2;
        pg.fair_price_low = Math.round(Math.min(dibs.walkAway, Math.max(mid, Number(pg.estimated_market_range_high) || 0)));
      }
      bands = dealerBands(pg.estimated_market_range_low, pg.estimated_market_range_high, pg.fair_price_low, pg.fair_price_high);
    }
    const nf = bands ? reconcileDealerNegotiation(bands, pg.fair_price_low) : reconcileNegotiation(
      { good_buy_below: pg.good_buy_below, ...(ns || {}) },
      pg.estimated_market_range_low, pg.estimated_market_range_high, premiumPct, isAuction
    );
    pg.good_buy_below = nf.good_buy_below;
    // "Overpaying" starts exactly at the walk-away price (same units: hammer at auction), so every price maps to
    // one band: <= smart buy (good) / <= walk-away (fair) / above walk-away (overpriced) / above retail (walk away)
    pg.overpaying_above = nf.walk_away_price;
    if (ns) {
      ns.opening_offer = nf.opening_offer;
      ns.target_price_low = nf.target_price_low;
      ns.target_price_high = nf.target_price_high;
      ns.walk_away_price = nf.walk_away_price;
    }
    const dt = item.dealer_take;
    if (dt) {
      dt.target_buy_price_low = Math.max(0, Math.round(Number(dt.target_buy_price_low) || 0));
      dt.target_buy_price_high = Math.max(dt.target_buy_price_low, Math.round(Number(dt.target_buy_price_high) || 0));
    }

    // Ensure currency consistency
    item.price_guidance.currency = targetCurrency;

    // Model prose never carries prices: every sentence quoting a figure is dropped from the model's notes (summary,
    // market signal, insights, dealer view, tips...). Every figure the buyer reads is inserted by code below.
    stripModelPrices(item);
    const venueK = venueOf({ isAuction, sellerType });
    const frT = String(language || '').toLowerCase().startsWith('fr');
    const mkt = venueK === 'market' ? marketFigures(Number(pg.estimated_market_range_low) || 0, Number(pg.estimated_market_range_high) || 0) : null;
    if (!String(item.teaser_insight || '').trim()) {
      if (item.price_guidance?.good_buy_below) {
        const money = (n: number) => { try { return new Intl.NumberFormat(frT ? 'fr-FR' : (language || 'en'), { style: 'currency', currency: targetCurrency, maximumFractionDigits: 0 }).format(Math.round(n)); } catch { return `${currencySymbol}${Math.round(n)}`; } };
        item.teaser_insight = mkt && mkt.walk_away_price > 0
          ? (frT ? `Sur un marché, en dessous de ${money(mkt.good_buy_below)} c'est une bonne affaire ; au-delà de ${money(mkt.walk_away_price)} (le haut de la fourchette aux enchères), vous payez trop cher.`
                 : `At a market, below ${money(mkt.good_buy_below)} is a good buy; above ${money(mkt.walk_away_price)} (the top of the auction range), you are overpaying.`)
          : bands
          ? (frT ? `En dessous de ${money(item.price_guidance.good_buy_below)} c'est une bonne affaire ; jusqu'à ${money(nf.walk_away_price)} (le haut de la fourchette marchand), un prix correct en boutique ; au-delà, vous payez trop cher.`
                 : `Below ${money(item.price_guidance.good_buy_below)} is a good buy; up to ${money(nf.walk_away_price)} (the top of the dealer range) is a fair shop price; above that, you are overpaying.`)
          : (frT ? `Un marchand achèterait en dessous de ${money(item.price_guidance.good_buy_below)}${isAuction ? ' (marteau)' : ''}. Au-delà de ${money(nf.walk_away_price)}, vous payez trop cher.`
                 : `Dealers would typically buy below ${money(item.price_guidance.good_buy_below)}${isAuction ? ' (hammer)' : ''}. Above ${money(nf.walk_away_price)}, you are overpaying.`);
      } else {
        item.teaser_insight = frT ? `Les marchands négocient en général 30 à 50 % sous le prix de détail dans cette catégorie.` : `Dealers typically negotiate 30–50% below retail on this category.`;
      }
    }

    const calculatedScore = 
      (s.authenticity || 0) +
      (s.condition || 0) +
      (s.rarity_desirability || 0) +
      (s.market_demand || 0) +
      (s.price_vs_market || 0) +
      (s.liquidity || 0) +
      (s.risk_penalty || 0);

    // Buy score is driven by the price compared like with like (hammer vs the hammer range at auction; all-in shown separately),
    // not by the model's self-scored inputs (which tended to sum to 100 -> a constant 90 in the UI).
    const decision = decideBuy({
      askingPrice: Number(askingPrice),
      isAuction,
      premiumPct,
      hasPhotos,
      marketLow: pg.estimated_market_range_low,
      marketHigh: pg.estimated_market_range_high,
      retailHigh: pg.fair_price_high,
      smartBuy: nf.good_buy_below,
      walkAway: nf.walk_away_price,
      riskPenalty: Number(s.risk_penalty) || 0,
      itemScore: calculatedScore,
      valueTier: item.item_summary.value_tier,
      // Sold comparables looked up (no maker anchor): always a decisive verdict; thin evidence is a confidence note
      needsEvidence: evidence.required && !sold,
      bands,
    });
    const allIn = decision.effectivePrice;
    const finalScore = decision.score;
    const scoreBand: ScoreBand = decision.band;
    const basis: PriceBasis = decision.basis;
    const cappedScore = Math.max(1, Math.min(100, Math.round(finalScore)));

    // Dealer mode: the model's notes must not contradict the verdict (it often calls a fair shop price "full retail" /
    // "too expensive", judging it as a dealer buying for resale). Contradicting sentences are dropped, and the pricing
    // notes open with the verdict explained from the bands. Auction mode is untouched.
    let proseRemoved = 0;
    if (bands && Number(askingPrice) > 0 && ['strong_buy', 'good_buy', 'fair', 'overpriced', 'walk_away'].includes(basis)) {
      const fr = String(language || '').toLowerCase().startsWith('fr');
      const m = (n: number) => { try { return new Intl.NumberFormat(fr ? 'fr-FR' : (language || 'en'), { style: 'currency', currency: targetCurrency, maximumFractionDigits: 0 }).format(Math.round(n)); } catch { return `${currencySymbol}${Math.round(n)}`; } };
      const ask = m(Number(askingPrice)), dl = m(pg.fair_price_low), dh = m(pg.fair_price_high), al = m(pg.estimated_market_range_low), ah = m(pg.estimated_market_range_high);
      const band: Record<string, [string, string]> = {
        strong_buy: [`${ask} is at or below the middle of the auction range: a strong buy for a shop price.`, `${ask} est au niveau ou en dessous du milieu de la fourchette aux enchères : un excellent prix en boutique.`],
        good_buy: [`${ask} is below the dealer range (${dl}–${dh}): a good shop price.`, `${ask} est sous la fourchette marchand (${dl}–${dh}) : un bon prix en boutique.`],
        fair: [`${ask} is within the dealer range (${dl}–${dh}): a fair shop price.`, `${ask} est dans la fourchette marchand (${dl}–${dh}) : un prix correct en boutique.`],
        overpriced: [`${ask} is above the dealer range (${dl}–${dh}): overpriced, even for a shop.`, `${ask} dépasse la fourchette marchand (${dl}–${dh}) : trop cher, même en boutique.`],
        walk_away: [`${ask} is well above the dealer range (${dl}–${dh}): walk away.`, `${ask} est bien au-dessus de la fourchette marchand (${dl}–${dh}) : passez votre chemin.`],
      };
      // Market / fair / private seller: judged on the market scale (walk-away = top of the auction range), the same
      // bands the result card uses (venueGuidance.ts), so the notes never quote a dealer range there
      const mb = mkt ? bandScore(Number(askingPrice), marketBands(Number(pg.estimated_market_range_low) || 0, Number(pg.estimated_market_range_high) || 0)) : null;
      const mw = mkt ? m(mkt.walk_away_price) : '', mg = mkt ? m(mkt.good_buy_below) : '';
      const mband: Record<string, [string, string]> = {
        strong_buy: [`${ask} is at or below the bottom of the auction range: a strong buy at a market.`, `${ask} est au niveau ou sous le bas de la fourchette aux enchères : une excellente affaire sur un marché.`],
        good_buy: [`${ask} is below ${mg}: a good buy at a market.`, `${ask} est sous ${mg} : une bonne affaire sur un marché.`],
        fair: [`${ask} is within the walk-away (${mw}, the top of the auction range): a fair market price.`, `${ask} reste sous le prix plafond (${mw}, le haut de la fourchette aux enchères) : un prix correct sur un marché.`],
        overpriced: [`${ask} is above the walk-away (${mw}, the top of the auction range): overpriced for a market.`, `${ask} dépasse le prix plafond (${mw}, le haut de la fourchette aux enchères) : trop cher pour un marché.`],
        walk_away: [`${ask} is well above the walk-away (${mw}, the top of the auction range): walk away.`, `${ask} est bien au-dessus du prix plafond (${mw}, le haut de la fourchette aux enchères) : passez votre chemin.`],
      };
      const vBasis = (mb && mband[mb.basis] ? mb.basis : basis) as keyof typeof band;
      const verdictLine = (mb && mband[mb.basis] ? mband : band)[vBasis][fr ? 1 : 0];
      const auctionLine = fr ? `Aux enchères, la pièce ferait environ ${al}–${ah} (marteau).` : `At auction it would make about ${al}–${ah} (hammer).`;
      const fix = (t: any) => { if (typeof t !== 'string') return t; const r = dropContradictions(t, vBasis as PriceBasis); proseRemoved += r.removed; return r.text || verdictLine; };
      const fixList = (a: any) => { if (!Array.isArray(a)) return a; const out = a.map((x: any) => { const r = dropContradictions(String(x || ''), vBasis as PriceBasis); proseRemoved += r.removed; return r.text; }).filter((x: string) => x); return out.length ? out : [verdictLine]; };
      const is = item.item_summary || {}, bd = item.buy_decision || {}, dtk = item.dealer_take || {};
      is.snap_judgement = fix(is.snap_judgement);
      bd.decision_summary = fixList(bd.decision_summary);
      bd.investment_insight = fix(bd.investment_insight); bd.must_have_insight = fix(bd.must_have_insight); bd.resale_insight = fix(bd.resale_insight);
      dtk.dealer_view = fixList(dtk.dealer_view); dtk.resale_strategy = fix(dtk.resale_strategy);
      item.teaser_insight = fix(item.teaser_insight);
      const pr = dropContradictions(String(pg.pricing_reasoning || ''), vBasis as PriceBasis); proseRemoved += pr.removed;
      pg.pricing_reasoning = `${verdictLine} ${auctionLine} ${pr.text}`.trim();
    }

    // Text clean-up: no JSON field names in prose, and restated market/retail ranges must equal the cards
    const fmtMoney = (n: number) => {
      try {
        return new Intl.NumberFormat(language || 'en', { style: 'currency', currency: targetCurrency, maximumFractionDigits: 0, minimumFractionDigits: 0 }).format(Math.round(n));
      } catch {
        return `${currencySymbol}${Math.round(n).toLocaleString()}`;
      }
    };
    const ranges = {
      market: [pg.estimated_market_range_low, pg.estimated_market_range_high] as [number, number],
      retail: [pg.fair_price_low, pg.fair_price_high] as [number, number],
    };
    const align = (v: any): any => typeof v === 'string' ? alignProseRanges(v, ranges, fmtMoney)
      : Array.isArray(v) ? v.map(align)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, align(x)]))
      : v;
    const cleaned: any = align(sanitizeDeep(item));
    item = cleaned;
    // One authoritative walk-away figure (the reconciled one); the free-text walk_away_if keeps only qualitative
    // reasons, so the model's own figures can never contradict it.
    item.walk_away_threshold = {
      hammer: nf.walk_away_price,
      all_in: isAuction ? Math.round(nf.walk_away_price * (1 + premiumPct / 100)) : null,
      is_auction: isAuction,
      premium_pct: premiumPct,
    };
    item.walk_away_if = sanitizeWalkAwayIf(item.walk_away_if);
    if (evidence.required && !sold) item.price_guidance = { ...item.price_guidance, provisional: true };
    const soldNote = sold ? soldCompsProse(sold, { language, isAuction, model: soldModel, stamped: stampedEarly, evidenceThin: evidence.required, fmt: (n: number) => { try { return new Intl.NumberFormat(language || 'en', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(Math.round(n)); } catch { return `€${Math.round(n)}`; } } }) : null;
    if (soldNote) item.price_guidance = { ...item.price_guidance, pricing_reasoning: `${soldNote.lead} ${item.price_guidance.pricing_reasoning || ''}`.trim() };
    const moneyFmt = (n: number) => { try { return new Intl.NumberFormat(language || 'en', { style: 'currency', currency: targetCurrency, maximumFractionDigits: 0 }).format(Math.round(n)); } catch { return `${currencySymbol}${Math.round(n)}`; } };
    const dibsNote = dibs ? dibsCompsProse(dibs, { language, fmt: moneyFmt }) : null;
    if (dibsNote?.lead) item.price_guidance = { ...item.price_guidance, pricing_reasoning: `${dibsNote.lead} ${item.price_guidance.pricing_reasoning || ''}`.trim(), replacement_ask_note: dibsNote.replacement };
    if (anchor.applied) {
      const money0 = (n: number) => { try { return new Intl.NumberFormat(language || 'en', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(Math.round(n)); } catch { return `€${Math.round(n)}`; } };
      item.price_guidance = { ...item.price_guidance, pricing_reasoning: `Anchored on ${anchor.used.length} verified auction results for ${anchor.group === 'stamped' ? 'stamped' : 'attributed'} ${maker?.name} pieces (median ${money0(anchor.perPieceMedianEur)} per piece ${isAuction ? 'hammer' : 'incl. fees'}, × ${anchor.pieces}). ${item.price_guidance.pricing_reasoning || ''}`.trim() };
    }
    const checklistItems = buildChecklist({
      pieceKind, pieces, period: item.item_summary.likely_period, maker: makerAsClaimed ? { name: makerAsClaimed.name, status: makerAsClaimed.status } : null,
      basis, text: `${query} ${titleText} ${item.item_summary.likely_style || ''} ${(item.walk_away_if || []).join(' ')}`, category,
    });

    const nsF = item.negotiation_strategy || {};
    const negotiationPlan = buildNegotiationPlan({
      sellerType, isAuction, askingPrice: Number(askingPrice) || undefined, currency: targetCurrency,
      walkAway: Number(nsF.walk_away_price) || Number(item.price_guidance?.estimated_market_range_high) || 0,
      openingOffer: Number(nsF.opening_offer) || undefined, targetHigh: Number(nsF.target_price_high) || undefined, premiumPct,
      dealerLow: bands ? Number(item.price_guidance?.fair_price_low) || undefined : undefined,
      checklist: checklistItems, answers: checkAnswers, maker: makerAsClaimed && !['mentioned', 'dealer_label'].includes(makerAsClaimed.status) ? makerAsClaimed.name : null,
      period: item.item_summary.likely_period, text: `${query} ${titleText}`, pieces, pieceKind,
    });

    return {
      ...item,
      negotiation_plan: negotiationPlan,
      thin_text_nudge: isThinTextInput({ text: query, hasPhotos, extraText: lotFacts?.ok ? `${lotFacts.title || ''} ${lotFacts.description || ''}` : '' }),
      evidence_check: evidence,
      maker_attribution: maker ? { name: maker.name, status: maker.status, source: maker.source, stamp_answer: stampAnswer || null, model_evidence: item.item_summary?.maker?.evidence || null } : null,
      sold_comps: sold ? {
        mode: soldComps === null || soldComps?.ok === false ? 'error' : (sold.tightened ? 'tightened' : sold.mode), n: sold.tightened ? (sold.tightenVals?.length ?? sold.n) : sold.n, basis: sold.basis, median_hammer_eur: sold.medianHammerEur || null,
        model_low: soldModel.low, model_high: soldModel.high, note: soldNote?.note || null, pool: soldComps?.pool || 0,
        list: sold.used.map(c => ({ url: c.u, title: c.t, hammer_eur: c.h, fee_pct: c.f ?? null, date: c.d, house: c.house || null, city: c.city || null, source: c.src, pieces: c.pieces, matched: c.matched })),
      } : null,
      dibs_comps: dibs ? {
        mode: dibsComps === null || dibsComps?.ok === false ? 'error' : dibs.mode, n: dibs.n, discount: dibs.discount,
        median_ask_eur: dibs.medianAskEur || null, walk_away: dibs.mode === 'applied' ? dibs.walkAway : null,
        replacement_ask: dibs.mode === 'applied' ? dibs.replacementAsk : null, note: dibs.note, pool: dibsComps?.pool || 0,
        list: dibs.used.map(c => ({ url: c.u, title: c.title || c.t, ask_eur: c.ask, date: c.d, origin: c.origin, typology: c.typology || null, matched: c.matched })),
      } : null,
      comparables: {
        status: comps === undefined ? (maker ? 'not_searched' : 'no_maker') : comps === null || comps.ok === false ? 'error' : compList.length === 0 ? 'none_verified' : anchor.applied ? 'anchored' : 'shown',
        reason: anchor.reason, group: anchor.group, pieces: anchor.pieces, per_piece_median_eur: anchor.perPieceMedianEur || null, basis: anchor.basis,
        list: compList, used_urls: anchor.used.map(x => x.url), unreachable: comps?.unreachable || [],
      },
      checklist: { items: checklistItems, answers: checkAnswers || {}, base: checklistBase, effect: { confidence_delta: fx.confidenceDelta, range_factor: fx.rangeFactor, yes: fx.yes, no: fx.no } },
      appraisal_inputs: {
        lot_page_read: !!lotFacts?.ok, estimate_read: fetchedEstimate, band_factor: 1, raw_mid_eur: Math.round(rawMidEur),
      },
      seller_context: {
        sellerType: sellerType || 'Market/Fair',
        isAuction,
        lotUrl: lotUrl || null,
        buyerPremiumRate: premiumPct,
        allInPrice: allIn || null,
        askingPrice: Number(askingPrice) || null,
        motivation: parseMotivation(ctx.motivation) || null,
        budget: parseBudget(ctx.budget) || null,
      },
      item_summary: {
        ...item.item_summary,
        confidence: shownConfLabel,
        confidence_score: shownConfScore
      },
      buy_decision: {
        ...item.buy_decision,
        score: cappedScore,
        score_band: scoreBand,
        price_basis: basis,
        price_cap: decision.cap || null,
        smart_buy_all_in: decision.smartBuyAllIn || null,
        walk_away_all_in: decision.walkAwayAllIn || null,
        effective_price: allIn || null,
        compare_price: decision.comparePrice || null,
        // which range the price was judged against: 'dealer' (shop / dealer / private) or 'auction'
        price_scale: bands ? 'dealer' : 'auction',
        prose_sentences_removed: bands ? proseRemoved : undefined,
        dealer_bands: bands ? { strong_buy_to: Math.round(bands.strongTop), good_buy_to: Math.round(bands.goodTop), fair_to: Math.round(bands.fairTop), overpriced_to: Math.round(bands.overTop) } : null,
        label: getBuyLabel(basis),
        confidence: shownConfLabel
      }
    };
  });

  return items;
};
