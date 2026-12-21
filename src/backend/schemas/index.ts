import { z } from 'zod';

export const RED_FLAG_TYPES = [
  'exceptional_charges',
  'deflected_questions',
  'regulatory_language_spike',
  'accounting_terminology_change',
  'leadership_change',
  'compensating_language',
  'analyst_adversarial',
  'guidance_range_widening',
  'capex_guidance_cut',
] as const;

export const PROMISE_CATEGORIES = [
  'Revenue', 'Margin', 'Volume', 'Capex', 'Hiring',
  'Product', 'Regulatory', 'Dividend', 'Guidance', 'Other',
] as const;

// ── Sentiment ─────────────────────────────────────────────────────────────────

export const SentimentSchema = z.object({
  label: z.enum(['positive', 'negative', 'neutral']),
  score: z.number().min(0).max(1),
});

export const SentimentBatchSchema = z.object({
  results: z.array(z.object({
    index: z.number().int().min(0),
    label: z.enum(['positive', 'negative', 'neutral']),
    score: z.number().min(0).max(1),
  })),
});

// ── Red Flags ─────────────────────────────────────────────────────────────────

export const RedFlagArraySchema = z.object({
  flags: z.array(z.object({
    flagType: z.enum(RED_FLAG_TYPES),
    severity: z.enum(['Low', 'Medium', 'High']),
    // No .max(): a 151-char quote used to fail validation and drop every flag in
    // the response. Length is trimmed in code instead.
    evidence: z.string(),
  })),
});

// ── Guidance Promises ─────────────────────────────────────────────────────────

export const ExtractedPromisesSchema = z.object({
  promises: z.array(z.object({
    speaker: z.string(),
    // Free text, mapped onto PROMISE_CATEGORIES in code: an enum here made Groq
    // reject the whole response whenever the model wrote e.g. "Margins".
    category: z.string(),
    // Trimmed and capped in code; a schema limit rejects the whole response.
    verbatimQuote: z.string(),
    timeframe: z.string(),
    confidenceScore: z.number().int().min(1).max(5),
    directLanguage: z.boolean(),
  })),
});

// 'pending' = not due yet and not addressed. Without it the model had to pick
// 'missed' for a promise whose deadline is still in the future.
export const PromiseResolutionSchema = z.object({
  status: z.enum(['delivered', 'partial', 'missed', 'pending']),
  resolutionNote: z.string(),
});

export const TranscriptDigestSchema = z.object({
  topics: z.array(z.object({
    topic:  z.string(),
    stance: z.string(),
  })),
});

// ── Management Quality ────────────────────────────────────────────────────────

export const ManagementQualitySchema = z.object({
  confidence:    z.number().int().min(0).max(100),
  transparency:  z.number().int().min(0).max(100),
  followThrough: z.number().int().min(0).max(100),
  summary:       z.string(),
  hedgeWords:    z.array(z.string()).max(5),
  prevPromises:  z.array(z.string()).max(3),
  deliveryNote:  z.string(),
});

// ── Sector Analysis ───────────────────────────────────────────────────────────

export const SectorAnalysisSchema = z.object({
  themes: z.array(z.object({
    theme:      z.string(),
    summary:    z.string(),
    companies:  z.array(z.string()),
    optimistic: z.array(z.string()),
    cautious:   z.array(z.string()),
  })).max(5),
  emerging: z.array(z.object({
    topic:     z.string(),
    companies: z.array(z.string()),
    context:   z.string(),
  })).max(3),
});

// ── Daily Filings ─────────────────────────────────────────────────────────────

// 2026-12-14: fund_raising … dividend_buyback added (announcement tags). Clear cases are also
// tagged by rule from the exchange title (src/backend/utils/filing-tags.ts), which wins over the model.
export const FILING_CATEGORIES = [
  'earnings', 'board', 'investor_meet', 'press_release',
  'management_change', 'acquisition', 'regulatory',
  'fund_raising', 'merger_demerger', 'credit_rating', 'order_win', 'auditor', 'dividend_buyback',
  'other',
] as const;

export const FilingImportanceSchema = z.object({
  isImportant:     z.boolean(),
  score:           z.number().int().min(1).max(5),
  reason:          z.string(),
  filingCategory:  z.enum(FILING_CATEGORIES),
});

export const FilingInsightsSchema = z.object({
  summary:    z.string(),
  keyPoints:  z.array(z.string()).max(5),
  sentiment:  z.enum(['positive', 'negative', 'neutral']),
  actionable: z.boolean(),
  watchFor:   z.string(),
});

// ── Company overview (2026-12-14) ─────────────────────────────────────────────
// Lengths and counts are capped in code (overview.service.ts): a schema limit makes Groq reject
// the whole response.

/** Map step: what one transcript window says about the business. */
export const OverviewNotesSchema = z.object({
  business:  z.array(z.string()),   // facts: products, segments, customers, how it earns money
  catalysts: z.array(z.object({
    title:    z.string(),
    detail:   z.string(),
    evidence: z.string(),           // verbatim quote
  })),
  risks:     z.array(z.string()),
});

/** Reduce step: the page. */
export const CompanyOverviewSchema = z.object({
  business:       z.string(),
  segments:       z.array(z.object({ name: z.string(), detail: z.string() })),
  revenueDrivers: z.array(z.string()),
  catalysts:      z.array(z.object({
    title:    z.string(),
    detail:   z.string(),
    evidence: z.string(),
    status:   z.string(),           // new | continuing | changed | dropped (vs the previous overview)
  })),
  risks:            z.array(z.string()),
  changedSinceLast: z.string(),
});

// ── Transcript Diff ───────────────────────────────────────────────────────────

export const TranscriptDiffSchema = z.object({
  droppedTopics: z.array(z.string()).max(6),
  newTopics:     z.array(z.string()).max(6),
  phraseChanges: z.array(z.object({
    before: z.string(),
    after:  z.string(),
  })).max(4),
  toneShift: z.string(),
  summary:   z.string(),
});

// ── Credit ratings (2026-12-20) ───────────────────────────────────────────────
// Fallback for rating letters the rules can't read (utils/credit-rating.ts). Free text, mapped in
// code: an enum makes Groq reject the whole response over a wording difference.
export const CreditRatingExtractSchema = z.object({
  ratings: z.array(z.object({
    agency:     z.string(),
    instrument: z.string(),
    action:     z.string(),
    ratingFrom: z.string().nullable(),
    ratingTo:   z.string().nullable(),
    outlook:    z.string().nullable(),
    evidence:   z.string(),
  })),
});

// ── Investor presentations (2026-12-20) ───────────────────────────────────────
// Lengths and counts are capped in code (utils/presentations.ts): a schema limit makes Groq reject
// the whole response.
const PresentationFigure = z.object({
  name:   z.string(),
  value:  z.string(),            // as written, e.g. "1,250"
  unit:   z.string(),            // e.g. "₹ Cr", "%", "MT"
  period: z.string(),            // e.g. "Q2FY27", "H1FY27"
  quote:  z.string(),            // the line, copied exactly
  page:   z.number().nullable(), // from the [Page n] markers
});
export const PresentationFactsSchema = z.object({
  guidance: z.array(z.object({
    metric:    z.string(),
    target:    z.string(),
    timeframe: z.string(),
    quote:     z.string(),
    page:      z.number().nullable(),
  })),
  segments: z.array(PresentationFigure),
  kpis:     z.array(PresentationFigure),
});
// ── Annual report notes (2026-12-20) ──────────────────────────────────────────
// Amounts as printed, in the unit the note states (converted to rupees in annual-report.service.ts).
// Types and relationships are strings normalised in code (utils/annual-report.ts): an enum the
// model misses makes Groq reject the whole response.
export const RelatedPartyNoteSchema = z.object({
  found: z.boolean(),               // the text has the related-party transactions table
  items: z.array(z.object({
    type:           z.string(),     // sales | purchases | loans_given | loans_taken | guarantees_given | investments | remuneration | other
    relationship:   z.string(),     // subsidiary | wholly_owned_subsidiary | associate | joint_venture | kmp | promoter_entity | other
    counterparty:   z.string(),
    amount:         z.number(),
    closingBalance: z.boolean(),    // year-end outstanding balance (true) or a transaction during the year (false)
    quote:          z.string(),     // verbatim row
  })),
});
export const ContingentNoteSchema = z.object({
  found:      z.boolean(),
  total:      z.number().nullable(),   // as printed; null when the note prints no total
  totalQuote: z.string(),
  items:      z.array(z.object({
    kind:        z.string(),        // tax | guarantee | other
    description: z.string(),
    amount:      z.number(),
    quote:       z.string(),
  })),
});
