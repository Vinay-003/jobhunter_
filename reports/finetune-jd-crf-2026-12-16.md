# JobBERT-CRF fine-tune experiment + sidecar bug fixes + ranking wiring · 2026-12-16

**Verdict — do not deploy any fine-tuned checkpoint.** A full fine-tune on the
only labelled data available (train: work1 deep-10, 20 scoped sequences) scored
required-skill recall 66.9% (seed 42) and 44.6% (seed 43) on the employer-disjoint
held-out work2 deep-10, vs 52.2% frozen — a ±11pt seed swing on 157 gold skills.
A weight-averaged soup scored 59.9% but was constructed after seeing both seeds,
so it is test-informed selection on 10 jobs, not validation. All four checkpoints
are saved as artifacts (below) and **none is wired into production**. The frozen
pipeline shipped in PR #14 remains the extraction model; this change fixes its
span-offset and preferred/alternative bugs (held-out skills at parity, alternative
structure preserved 2/17 → 4/17) and wires it into ranking behind the existing
off-by-default flag with a content-addressed cache and bounded top-20 second pass.
Enabling ranking use still requires a ≥4GB sidecar host (Render free is 512MB);
no hosting was provisioned, and the flag stays off.

Artifacts: `C:\Users\jadam\AppData\Local\Temp\opencode\jobhunter-dgcrf-finetune\`
(`checkpoints\` 4×430,930,344B safetensors — sha256[:16] `crf_full 1bddc6ecf75efee8`,
`crf_full_s43 a412b47f998920e1`, `crf_full_soup 136e9db786cebbef`,
`crf_head bb06aa5d7132b06b`; `results\eval_*.json`, `train_meta_*.json`;
scripts `localize.py`, `train_crf.py`, `eval_crf.py`, `soup.py`).
Venv: existing isolated `jobhunter-dgcrf-venv` (torch 2.15.0+cpu). No project
environment touched; no production DB writes; live resume search was **not** used
as model validation (it exercises the frozen production fallback path).

## Data and splits

- Train: `jobhunter-dgcrf-work\gold_data.json` deep-11 **excluding NTT idx50**
  (the same posting also appears as work2 idx59 — excluded from both sides).
  10 jobs, 240 labelled phrases (required/preferred skills, education,
  experience, alternative constituents; duties unlabelled — no DUTY tag exists).
- Held-out test (never trained on, never localized for training): work2 deep-10
  idx {3,5,14,19,24,29,37,40,50,58} — 157 required, 61 preferred, 63 duties,
  17 alternative groups / 42 constituents. Employer overlap with train: none
  (verified by normalized company + (source, external_id)).
- Gold is single-annotator concept lists, not verbatim spans. Localization to
  training spans: exact substring, else contiguous-window F1 ≥ 0.65 with gold
  coverage ≥ 0.7. Train coverage: 198 exact + 44 fuzzy, 28 honest drops (21 excl.
  NTT); drops stay `O` (documented label noise). Window quality spot-checked.
- Training inputs: gold RESPONSIBILITIES+CANDIDATE_REQUIREMENTS substrings
  packed by the service `_pack_units` (budget 480) → 20 sequences
  (O 3001, B/I-SKILL 322 words, B/I-EXPERIENCE 126, B/I-EDUCATION 13).
  JOB_TITLE never labelled. Dataglif frozen throughout.

## Arms (hyperparameters predeclared in `train_crf.py`; seed 42, replication 43)

Masked CRF NLL matching decode constraints. Head arm: BERT frozen, head lr 1e-3,
8 epochs. Full arm: BERT lr 2e-5 + head lr 5e-4 AdamW, 4 epochs, batch 2.
Evaluation: shipped `jd_extract_service.extract` pipeline with only CRF weights
swapped; metrics replicate `metrics2.py` (token-overlap ≥ 0.5 matching).

Held-out work2 deep-10 (n: 157 req / 61 pref / 63 duties / 17 alt groups):

| System | Req recall | Pref surfaced | Pref flagged | Precision proxy | Alt constit. | Alt preserved | Years |
|---|---|---|---|---|---|---|---|
| Frozen (shipped pipeline) | 52.2% 82/157 | 49.2% | 44.3% 27/61 | 61.1% 118/193 | 50.0% | 2/17 | 7/7 |
| Fine-tune head-only s42 | 22.3% 35/157 | 21.3% | 21.3% | 78.3% 47/60 | 39.6% | 0/17 | 5/7 |
| Fine-tune full s42 | 66.9% 105/157 | 63.9% | 44.3% | 76.8% 159/207 | 77.1% | 2/17 | 5/7 |
| Fine-tune full s43 | 44.6% 70/157 | 47.5% | 36.1% | 75.8% 94/124 | 68.8% | 1/17 | 7/7 |
| Soup (s42+s43 avg) | 59.9% 94/157 | 59.0% | 41.0% | 75.7% 131/173 | 75.0% | 2/17 | 6/7 |
| Frozen + bug fixes (this PR) | 51.6% 81/157 | 49.2% | 44.3% 27/61 | 61.1% 118/193 | 50.0% | **4/17** | 7/7 |

Reading: head-only training destroys recall (precision up, recall halved).
Full fine-tuning mean (+3.6pts over frozen) is inside seed noise; the s42 result
alone would have been cherry-picking. Soup stabilizes precision/recall tradeoff
but alt-structure stays 2/17 — grouping, not the CRF, is that bottleneck (the
bug-fix grouping below reaches 4/17 frozen). Train-fit numbers are in the result
JSONs (overfit-gap sanity only). n=10 jobs / single annotator: treat all deltas
< ±8pts as noise.

Intermediate pipeline iterations measured on held-out and rejected (disclosed to
avoid silent test-tuning): indefinite section-state preferred detection scored
38.2% (prose openers poisoned whole documents; "Ideally you'd have:" is scaleai's
requirements heading, not a preferred marker), a variant scored 45.9%. The shipped
bounded design (clause-local nearest-marker binding + 12-line non-bullet heading
lookback) is what this PR carries.

## Prototype bug fixes (`backend/python/jd_extract_service.py`, `jdModelExtractor.ts`)

Span offsets:
- All emitted offsets are now UTF-16 code-unit indices with trimmed bounds, so
  `slice(start,end) === text` holds in JS (astral characters previously shifted
  every later span; verified 0 slice failures on 5 real gold jobs, frozen model).
- Duty bullets/sentences: trimmed offsets; sentence split only after [.!?] +
  capital (no more `Node.js` truncation); duty-verb word boundaries.
- `dash_split`: first-piece `end` corrected, en/em dashes, `yrs` forms.
- CRF pack overflow splits instead of silently truncating tail words to `O`.
- TS sanitizer now normalizes trimmed bounds and requires evidence == slice
  with a bounded slice (whole-JD spans can no longer fabricate groups).

Preferred/alternative:
- Clause-local (`.`/`;`) markers bound to the nearest skill on the line —
  sibling skills no longer poison each other ("Docker is required; Kubernetes
  is a plus" flags only Kubernetes). Bare predicates covered: `is preferred`,
  `is desirable`, `(preferred)`, `Bonus:`/`Plus:`/`Desired:` labels,
  `Pick`/`would be nice`, `is not required`, "Preferred Skills: A and B" lines.
- Headings: markdown/bold/numbering/emoji stripped; lookback bounded to 12
  lines over non-bullet headings only (inline bullet labels apply to their own
  line via label checks and cannot leak to following bullets — Accenture case).
  Long lists (>6 lines) stay correct; required headings stop inheritance.
- Alternatives: gap regex accepts `, or`, `and/or`, `or similar/equivalent <…>`;
  grouping spans wrapped lines but breaks at sentence terminators/blank lines;
  unspaced `/` (CI/CD) is not an alternative; a unit containing any or-gap
  ("A, B, or C") is one anyOf group; group required = any constituent required.
- Same skill in required+preferred (duplicate mentions): required wins in the
  skill lists and preferred shadow groups are dropped (Python producer and TS
  merge). TS merge key now separates allOf/anyOf (previously conflated:
  `allOf[Java,Python]` deduped against `anyOf[Java,Python]`); allOf composites
  explode to singletons on merge so denominators don't double-count.
  Model evidence wins over heuristic whole-line spans; responsibilities dedup
  is case-insensitive; group `required` must be a literal boolean.
- Years: `3 to 5 years` takes the low end (3), digit guards reject `100 years`
  → 10, 1..60 cap mirrored TS-side. Residual, documented: preferred-context
  years are not excluded from the minimum (TS merge prefers heuristic years).
- Provenance: spans now carry `section` (Dataglif label). RESPONSIBILITIES
  skills stay in the pools — measured: excluding them costs 4.4pts held-out
  recall (52.2% → 47.8%); they are duty tools gold counts as required.
- TS occurrence checks are boundary-aware (`Java` ⊄ `JavaScript`).

Tests: `backend/python/tests/test_jd_extract_service.py` (26 unittest cases, no
model load), `jdModelExtractor.test.ts` extended to 16 (boundaries, astral
offsets, group separation, subsumption, years bounds), full backend suite
245 pass / 3 skip / 0 fail, `tsc` build clean.

## Ranking wiring (dark, flag off)

- `ranking.ts`: opt-in `parsedJdByIndex` seam; absent ⇒ byte-identical heuristic.
- `jdParseCache.ts` + migration `016_jd_parse_cache.sql`: sha256(text)+extractor
  version cache mirroring the embedding cache; model results only, fail-open
  before migration. Heuristic re-parse is ~1ms so misses never poison.
- `recommendations.ts`: after the enriched rescore, a bounded second pass over
  top-20 candidates (fit ≥ 20): concurrency 2, 6s/job, 60s phase deadline,
  circuit-break after 3 consecutive misses, rescore only model-parsed subset,
  `timings.jdModelMs/jdModelParsed` diagnostics. `rankerVersion` gains a
  `:jdmodel-<version>` suffix **only when enabled** (disabled runs keep the
  exact previous version string — zero invalidation).
- Deploy blocker unchanged: sidecar needs ≥4GB RAM host + seeded checkpoints +
  auth (endpoint currently unauthenticated — do not expose publicly). Render
  free (512MB) cannot host it; `JD_MODEL_EXTRACTION_ENABLED=false` remains the
  default in `render.yaml`. Enabling requires provisioning that host first.

## Reproduce

```powershell
# tests
Set-Location backend
bun test src/tests/jdParseCache.test.ts src/tests/jdModelExtractor.test.ts
& ..\..\..\..\AppData\Local\Temp\opencode\jobhunter-dgcrf-venv\Scripts\python.exe -m unittest discover -s python/tests
# fine-tune artifacts (isolated venv, CPU; ~2 min/train arm, ~2 min/eval arm)
& $env:TEMP\opencode\jobhunter-dgcrf-venv\Scripts\python.exe $env:TEMP\opencode\jobhunter-dgcrf-finetune\train_crf.py full 42
& $env:TEMP\opencode\jobhunter-dgcrf-venv\Scripts\python.exe $env:TEMP\opencode\jobhunter-dgcrf-finetune\eval_crf.py frozen -
```
