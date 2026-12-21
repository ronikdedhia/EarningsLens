# Evaluation harness
Measures the RAG pipeline on a fixed golden set of questions, and (2026-12-21) the red-flag scanner and the promise tracker on labelled sets.
```
npm run eval                 # all questions
npm run eval -- --limit 10   # first 10
npm run eval:redflags        # red-flag scanner, eval/redflags.jsonl
npm run eval:promises        # promise extraction + resolution (-- --part extract|resolve)
npm run eval:label -- --task redflags|promises --n 30   # sample real stored output to label
```
They only read from Qdrant and Turso and never write to them. They use the keys in `.env.local`. Output goes to `eval/results/` (gitignored).
## Metrics
- **Retrieval accuracy (top 5)**: the share of questions where the chunk holding the answer is in the top 5 vector-search results for that ticker. MRR is reported too.
- **Answer faithfulness**: an LLM judge splits each answer from the full pipeline (`runRAGQuery`, production settings) into claims, then checks each claim against the chunks the answer was generated from. Reported as the mean per-answer share of supported claims. Answers with no factual claims are left out.
- **Cost per query**: Groq tokens × price, plus Voyage embedding and Cohere rerank, averaged over the set and converted to ₹ (`EVAL_USD_TO_INR`, default 88). Judge calls are excluded. Prices are in the `LLM_PRICES` table in `common.ts`.
## golden.jsonl format
One JSON object per line:
```json
{"id":"q001","question":"<question>","ticker":"<TICKER>","quarter":"Q2FY26","expected_answer":"<answer>","evidence":"<verbatim quote from the chunk>"}
```
- `quarter` is the quarter of the transcript that contains the answer.
- `evidence` is a short verbatim quote (under ~200 characters) copied from the stored chunk. A retrieved chunk counts as correct when it has the same ticker and quarter and contains this quote, ignoring case and whitespace. Chunk IDs aren't used because they change on every re-ingest. Chunks are around 512 characters, so keep the quote short enough to sit inside one chunk.
## Spot-checking the judge
Each run writes `results/spot-check.md` with 20 judge verdicts, half of them unsupported claims where there are enough. Mark Y/N for each one and report the agreement rate alongside the faithfulness number.

## Red flags (`redflags.ts`)
Runs the production `scanRedFlags` (same prompt, model and settings, same windowing) on each item's excerpt. Writes `results/redflags-latest.json`.
Flags: `--limit N`, `--no-synthetic` (real labelled items only), `--file <path>` (another set in the same format).

### redflags.jsonl format
```json
{"id":"rf-001","ticker":"<TICKER>","quarter":"Q2FY27","excerpt":"<transcript text>","expected":[{"flagType":"deflected_questions","severity":"Medium","evidence":"<verbatim quote from the excerpt>"}]}
```
- Give the text either as `excerpt`, or as a pointer `"chunks":{"from":12,"to":18}` (inclusive `chunkIndex` range of that ticker and quarter, read from Qdrant). `excerpt` wins when both are present. Chunks ingested before `chunkIndex` existed can't be pointed to.
- `expected: []` means the excerpt has no red flags. Keep these in the set: they measure false positives.
- `flagType` is one of the 9 keys in `RED_FLAG_TYPES` (`src/backend/schemas/index.ts`). At most one expected flag per type per item, because production keeps one per type per transcript (`mergeRedFlags`). Label the most severe occurrence.
- `evidence` must be verbatim from the excerpt (checked on load for inline excerpts, warned for pointers).
- `synthetic: true` marks invented examples; `notes` and `source` are ignored by the runner.

### Matching rule
A predicted flag matches the expected flag with the **same flagType in the same item**. Evidence overlap is **not** required. With one flag per type on both sides the pairing is one-to-one, so there is nothing to disambiguate. Flags such as `deflected_questions` or `analyst_adversarial` can be supported by several sentences of the same exchange. Requiring the model to quote the labeller's sentence would score a correct detection as one false positive plus one false negative. Made-up evidence is measured separately by the grounding check.

### Metrics
- **Precision / recall / F1 per category**, and micro-averaged over all categories. `n/a` means undefined (no predictions for precision, nothing expected for recall), not zero.
- **Clean items flagged**: share of items with `expected: []` where the scanner returned any flag.
- **Severity agreement** over matched flags: exact, and within one level (Low/Medium/High; only Low vs High fails).
- **Evidence grounded**: share of returned evidence quotes that appear in the excerpt, ignoring case, whitespace, curly quotes, wrapping quote marks and ellipses.
- **Cost per item** in ₹, as above.

## Promises (`promises.ts`)
Two parts, each with its own file. `--part extract|resolve|both` (default both), `--limit N`, `--no-synthetic`, `--extract-file` and `--resolve-file` to use other sets. Writes `results/promises-latest.json`.

### Extraction: promises-extract.jsonl
```json
{"id":"pe-001","ticker":"<TICKER>","quarter":"Q1FY27","excerpt":"<management remarks>","expected":[{"quote":"<verbatim>","category":"Margin","timeframe":"FY27"}]}
```
Runs the production `extractGuidancePromises`. `excerpt` or `chunks` as for red flags; with `chunks`, only CEO/CFO/Other speakers are kept, as in production. `category` is one of `PROMISE_CATEGORIES`. `expected: []` = no measurable commitments. Label only measurable or verifiable commitments, since the prompt asks the model to skip generic strategy talk.
- **Quote match**: word-token Jaccard ≥ 0.6 (`QUOTE_MATCH_THRESHOLD` in `scoring.ts`). Numbers stay whole tokens (`3.4%`, `15,000`). Matching is one-to-one, best-scoring pairs first. The model trims and paraphrases the edges of quotes, so exact match is too strict. 0.6 still separates two different promises made in the same sentence pattern.
- **Precision / recall / F1** over matched quotes, **category accuracy** over matched pairs (after production's `normalizeCategory`), and **quotes grounded** in the excerpt. Timeframes are free text: they are listed next to each match in the results but not scored.

### Resolution: promises-resolve.jsonl
```json
{"id":"pr-001","ticker":"<TICKER>","promise":{"quote":"<promise>","category":"Margin","timeframe":"FY27","quarter_promised":"Q1FY27"},"later_quarter":"Q4FY27","later_excerpt":"<what the resolver sees>","expected_status":"delivered"}
```
Runs the production `resolvePromise` on the promise and `later_excerpt`. `expected_status` is `delivered`, `partial`, `missed` or `pending` (timeframe not over yet and not settled).
- **Accuracy** and a **confusion matrix** (rows = truth, columns = predicted).
- **"missed" when not missed**: of the items whose truth is not `missed`, the share predicted `missed`. This is the costly error: it is published as a broken promise and lowers the management score.

## Labelling real data
The seed sets are synthetic (`"synthetic": true`, invented tickers such as SYNBANK) so the harness runs end to end and the format is clear. Their numbers say nothing about production accuracy. To measure that:
1. `npm run eval:label -- --task redflags --n 30` (or `--task promises`). It writes to `eval/results/`:
   - `to-label-redflags.jsonl`: about two thirds are excerpts around stored red flags (±3 chunks around the quote), one third are 7-chunk excerpts at random positions in random ingested quarters. The random ones catch flags the scanner misses and false alarms on ordinary text.
   - `to-label-promises-extract.jsonl`: the same split, management speakers only, at most one stored promise per ticker and quarter.
   - `to-label-promises-resolve.jsonl`: up to `n` stored promises, half already resolved and half still pending. Each is paired with a later quarter (`resolved_in_quarter`, else the latest ingested quarter) and the evidence production gives the resolver there: reported figures plus the top 10 chunks for the quote. This step calls the embedding API, as production does.
   - A `.md` copy of each file, easier to read.
2. Fill in the empty fields: `expected` (a list, `[]` if nothing) or `expected_status`. Label from the text, not from what the app shows. The stored type, severity and status are left out on purpose, and `source` holds only the row id. Evidence and quotes must be copied verbatim from the excerpt.
3. Append the labelled lines to `eval/redflags.jsonl`, `eval/promises-extract.jsonl` or `eval/promises-resolve.jsonl`. Items still holding `null` are rejected on load, so a half-labelled file can't be counted as "no flags". Keep `excerpt` so the item survives a re-ingest, or delete it to keep only the `chunks` pointer.
4. Report numbers with `--no-synthetic`. With about 30 items per set, per-category figures rest on a few examples each, so quote the counts (tp/fp/fn) with the percentages.
