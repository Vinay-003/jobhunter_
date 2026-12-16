"""Dataglif section segmenter + JobBERT CRF extraction service (optional sidecar).

Pipeline (validated on employer-disjoint held-out cached jobs, 2026-12-15):
  Dataglif sections -> tiny-section smoothing (80 chars) -> CRF scoped to
  RESPONSIBILITIES + CANDIDATE_REQUIREMENTS -> full-text CRF fallback when
  scoped extraction yields no SKILL spans -> deterministic preferred-marker
  flagging, or/slash alternative grouping, duty-bullet extraction, and
  dash-glued experience/education span splitting. All spans carry original
  character offsets into the submitted text.

Models are frozen upstream checkpoints. A fine-tune experiment on the
22-job deep gold (train work1 deep-10, held-out employer-disjoint work2
deep-10) was run 2026-12-16: full fine-tune seeds scored 66.9% / 44.6%
required recall vs 52.2% frozen (soup 59.9%) — too unstable on 20
sequences to deploy; checkpoints/results kept as artifacts, this service
still loads only the frozen checkpoints. Models load lazily from the
local Hugging Face cache (or HF_HOME / JD_EXTRACT_MODEL_DIR); when they
are unavailable the service returns 503 and the TypeScript caller falls
back to its heuristic parser. This service is NOT on the ranking hot path.

All emitted offsets are UTF-16 code-unit indices (JS slicing), with text
bounds trimmed so slice(start, end) == reported text.

Run:  python jd_extract_service.py   (PORT env, default 5055)
"""

import bisect
import os
import re
from collections import defaultdict

# Heavy imports (torch/transformers) happen lazily in _load_models() so that
# /health and the 503 path work on hosts without the checkpoints installed.
app_import_error = None
try:
    from flask import Flask, jsonify, request
except Exception as exc:  # pragma: no cover
    app_import_error = exc

MAX_TEXT_CHARS = 50_000
SMOOTH_MIN_CHARS = 80

_models = {}
_load_error = None


def _snapshot_dir(repo):
    base = os.environ.get("JD_EXTRACT_MODEL_DIR") or os.path.join(
        os.path.expanduser("~"), ".cache", "huggingface", "hub")
    path = os.path.join(base, repo, "snapshots")
    if not os.path.isdir(path):
        return None
    entries = sorted(os.listdir(path))
    return os.path.join(path, entries[0]) if entries else None


def _load_models():
    global _load_error
    if _models:
        return _models
    if _load_error:
        raise _load_error
    try:
        import numpy as np
        import torch
        from transformers import (
            AutoConfig,
            AutoModel,
            AutoModelForTokenClassification,
            AutoTokenizer,
        )
        from safetensors.torch import load_file
        import torch.nn as nn

        dg_dir = _snapshot_dir("models--dataglif--job-posting-section-segmenter-large")
        crf_dir = _snapshot_dir("models--WwzFwz--jobbert-crf-cv-jd-ner")
        if not dg_dir or not crf_dir:
            raise RuntimeError("model checkpoints not found in local HF cache")

        dtk = AutoTokenizer.from_pretrained(dg_dir, local_files_only=True)
        dmodel = AutoModelForTokenClassification.from_pretrained(dg_dir, local_files_only=True).eval()
        id2label = {int(k): v for k, v in dmodel.config.id2label.items()}

        ent = ["SKILL", "JOB_TITLE", "EDUCATION", "EXPERIENCE"]
        tags = ["O"] + [f"{p}-{label}" for label in ent for p in "BI"]
        nt = len(tags)

        class BertCRF(nn.Module):
            def __init__(self, config):
                super().__init__()
                self.bert = AutoModel.from_config(config, add_pooling_layer=False)
                self.drop, self.emit = nn.Dropout(0.1), nn.Linear(config.hidden_size, nt)
                self.trans = nn.Parameter(torch.zeros(nt, nt))
                self.start, self.end = torch.nn.Parameter(torch.zeros(nt)), torch.nn.Parameter(torch.zeros(nt))

            def emissions(self, ids, att):
                return self.emit(self.drop(self.bert(input_ids=ids, attention_mask=att).last_hidden_state))

        cfg = AutoConfig.from_pretrained(crf_dir, local_files_only=True)
        cmodel = BertCRF(cfg).eval()
        cmodel.load_state_dict(load_file(os.path.join(crf_dir, "model.safetensors")))
        ctk = AutoTokenizer.from_pretrained(crf_dir, local_files_only=True)
        allow = np.ones((nt, nt), bool)
        for j, t in enumerate(tags):
            if t.startswith("I-"):
                allow[:, j] = [s != "O" and s[2:] == t[2:] for s in tags]
        start_ok = np.array([not t.startswith("I-") for t in tags])
        tr, st, en = (x.detach().float().cpu().numpy().copy() for x in (cmodel.trans, cmodel.start, cmodel.end))
        tr, st = np.where(allow, tr, -1e9), np.where(start_ok, st, -1e9)
        _models.update(dict(torch=torch, np=np, ENT=ent, TAGS=tags, NT=nt, MAX_LEN=512, BUDGET=480,
                            dtk=dtk, dmodel=dmodel, id2label=id2label,
                            cmodel=cmodel, ctk=ctk, tr=tr, st=st, en=en))
        return _models
    except Exception as exc:
        _load_error = exc
        raise


# ---------------------------------------------------------------- Dataglif
DG_WIN, DG_OVERLAP, DG_BS = 1536, 256, 4


def dataglif_predict(text, tk, model, id2label, torch):
    enc = tk(text, return_offsets_mapping=True, add_special_tokens=True)
    ids, offs = enc["input_ids"], enc["offset_mapping"]
    n = len(ids)
    step = DG_WIN - DG_OVERLAP
    starts = list(range(0, max(n, 1), step)) if n else [0]
    if starts and starts[-1] + DG_WIN < n:
        starts.append(n - DG_WIN)
    starts = sorted(set(min(s, max(n - DG_WIN, 0)) for s in starts)) if n > DG_WIN else [0]
    votes = defaultdict(lambda: defaultdict(float))
    batches = [starts[i:i + DG_BS] for i in range(0, len(starts), DG_BS)]
    with torch.no_grad():
        for batch in batches:
            seqs = [ids[s:s + DG_WIN] for s in batch]
            L = max(len(x) for x in seqs)
            pad = tk.pad_token_id
            inp = torch.full((len(seqs), L), pad, dtype=torch.long)
            att = torch.zeros((len(seqs), L), dtype=torch.long)
            for r, x in enumerate(seqs):
                inp[r, :len(x)] = torch.tensor(x)
                att[r, :len(x)] = 1
            pred = model(input_ids=inp, attention_mask=att).logits.argmax(-1).tolist()
            for r, s in enumerate(batch):
                centre = len(seqs[r]) / 2.0
                for j, lab_id in enumerate(pred[r][:len(seqs[r])]):
                    a, b = offs[s + j]
                    if a == b:
                        continue
                    base = id2label[lab_id].split("-", 1)[-1]
                    w = 1.0 + 0.5 * (1.0 - abs(j - centre) / max(centre, 1.0))
                    votes[s + j][base] += w
    char_lab = [None] * len(text)
    for idx, v in votes.items():
        lab = max(v.items(), key=lambda kv: kv[1])[0]
        a, b = offs[idx]
        for c in range(a, min(b, len(text))):
            char_lab[c] = lab
    last = "O"
    for c in range(len(text)):
        if char_lab[c] is None:
            char_lab[c] = last
        else:
            last = char_lab[c]
    sections = []
    if text:
        s0, cur = 0, char_lab[0]
        for c in range(1, len(text)):
            if char_lab[c] != cur:
                sections.append({"start": s0, "end": c, "label": cur, "text": text[s0:c]})
                s0, cur = c, char_lab[c]
        sections.append({"start": s0, "end": len(text), "label": cur, "text": text[s0:]})
    return sections


def smooth_sections(sections, min_len=SMOOTH_MIN_CHARS):
    secs = [dict(s) for s in sections]
    changed = True
    while changed and len(secs) > 1:
        changed = False
        for k in range(len(secs)):
            if secs[k]["end"] - secs[k]["start"] < min_len:
                secs[k]["label"] = secs[k - 1]["label"] if k > 0 else secs[k + 1]["label"]
                changed = True
        merged = []
        for s in secs:
            if merged and merged[-1]["label"] == s["label"] and merged[-1]["end"] == s["start"]:
                merged[-1]["end"] = s["end"]
                merged[-1]["text"] = merged[-1]["text"] + s["text"]
            else:
                merged.append(dict(s))
        secs = merged
    return secs


# ------------------------------------------------------------------ CRF
TOK = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\w+(?:[.+#'-]\w+)*[+#]*|[^\w\s]")


def _viterbi(em, trans, start, end):
    score, back = start + em[0], []
    for t in range(1, len(em)):
        cand = score[:, None] + trans
        back.append(cand.argmax(0))
        score = cand.max(0) + em[t]
    best = [int((score + end).argmax())]
    for b in reversed(back):
        best.append(int(b[best[-1]]))
    return best[::-1]


def _pack_units(text, tk, budget):
    words = [(m.group(0), m.start(), m.end()) for m in TOK.finditer(text)]
    if not words:
        return words, []
    enc = tk([w[0] for w in words], add_special_tokens=False)["input_ids"]
    counts = [len(x) for x in enc]
    units, cur = [], [0]
    for i in range(1, len(words)):
        prev_end = words[i - 1][2]
        gap = text[prev_end:words[i][1]]
        end_unit = ("\n" in gap) or (words[i - 1][0] in ".!?:" and gap.strip() == "")
        if end_unit:
            units.append((cur[0], i))
            cur = [i]
        else:
            cur.append(i)
    units.append((cur[0], len(words)))
    split_units = []
    for a, b in units:
        if sum(counts[a:b]) <= budget:
            split_units.append((a, b))
            continue
        s, t = a, 0
        for i in range(a, b):
            if t + counts[i] > budget and i > s:
                split_units.append((s, i))
                s, t = i, 0
            t += counts[i]
        split_units.append((s, b))
    packs, cur_a, cur_tot = [], None, 0
    for a, b in split_units:
        ut = sum(counts[a:b])
        if cur_a is None:
            cur_a, cur_tot = a, ut
        elif cur_tot + ut <= budget:
            cur_tot += ut
        else:
            packs.append((cur_a, a))
            cur_a, cur_tot = a, ut
    if cur_a is not None:
        packs.append((cur_a, len(words)))
    return words, packs


def crf_predict_range(text, base_offset, m, torch):
    tk, model, tags = m["ctk"], m["cmodel"], m["TAGS"]
    words, packs = _pack_units(text, tk, m["BUDGET"])
    if not words:
        return []
    jobs = []
    queue = list(packs)
    while queue:
        a, b = queue.pop(0)
        toks = [w[0] for w in words[a:b]]
        enc = tk(toks, is_split_into_words=True)
        if len(enc["input_ids"]) <= m["MAX_LEN"] or b - a <= 1:
            jobs.append((a, enc["input_ids"], enc.word_ids()))
        else:
            # Pathological long-token pack would silently truncate to O-tail
            # under truncation=True; split instead so every word is scored.
            mid = a + (b - a) // 2
            queue.insert(0, (mid, b))
            queue.insert(0, (a, mid))
    out_tags = ["O"] * len(words)
    order = sorted(range(len(jobs)), key=lambda k: len(jobs[k][1]))
    with torch.no_grad():
        for i in range(0, len(order), 16):
            batch = order[i:i + 16]
            L = max(len(jobs[k][1]) for k in batch)
            ids = torch.full((len(batch), L), tk.pad_token_id)
            att = torch.zeros((len(batch), L), dtype=torch.long)
            for r, k in enumerate(batch):
                n = len(jobs[k][1])
                ids[r, :n] = torch.tensor(jobs[k][1])
                att[r, :n] = 1
            em = model.emissions(ids, att).float().cpu().numpy()
            for r, k in enumerate(batch):
                a, _, wid = jobs[k]
                pos, prev = [], None
                for p, w in enumerate(wid):
                    if w is not None and w != prev:
                        pos.append(p)
                    prev = w
                for j, t in enumerate(_viterbi(em[r][pos], m["tr"], m["st"], m["en"])):
                    out_tags[a + j] = tags[t]
    spans, cur = [], None
    for i, t in enumerate(list(out_tags) + ["O"]):
        if cur and not (t.startswith("I-") and t[2:] == cur[0]):
            lab, s_i, e_i = cur
            spans.append({"label": lab, "start": base_offset + words[s_i][1],
                          "end": base_offset + words[e_i - 1][2],
                          "text": text[words[s_i][1]:words[e_i - 1][2]]})
            cur = None
        if t.startswith("B-") or (t.startswith("I-") and cur is None):
            cur = (t[2:], i, i + 1)
        elif t.startswith("I-") and cur is not None:
            cur = (cur[0], cur[1], i + 1)
    return spans


# ------------------------------------------------------- deterministic post
OPTIONAL = re.compile(
    r"(?:nice.to.have|good.to.have|is\s+an?\s+(?:plus|bonus)|\(bonus\)|von\s+vorteil|extra\s+credit|would\s+be\s+nice|considered\s+a\s+plus|are\s+a\s+plus|preferred\s*[:\-]|bonus\s*[:\-]|desired\s*[:\-])",
    re.I,
)
# After-skill preferred predicates ("X is a plus", "X (preferred)").
PREF_AFTER = re.compile(
    r"\b(?:is|are|would\s+be)\s+(?:a\s+|an\s+|very\s+)?(?:plus|bonus|advantage|asset|preferred|desired|desirable|preferable)\b"
    r"|\(\s*(?:preferred|bonus|plus|desired)\s*\)"
    r"|\bis\s+not\s+required\b"
    r"|\bnice\s+to\s+have\b",
    re.I,
)
STOP_HEAD = re.compile(
    r"^(?:essential|must(?:\s+to)?[\s-]?have|minimum|required|requirements?|qualifications?|what\s+(?:we|you)\b|ideally|skills?\s+(?:required|needed))",
    re.I,
)
# Neutral section headings (incl. prefixed forms STOP_HEAD misses, e.g.
# "Experience:", "Core Qualifications:") also bound preferred inheritance:
# skills under them must not inherit an earlier Preferred heading above.
NEUTRAL_HEAD = re.compile(
    r"^(?:(?:core|key|primary|main|technical|job|role)\s+)?(?:experience|qualifications?|requirements?|skills?|competencies|education|responsibilities|duties|benefits|compensation|overview|employment|location|about)\b",
    re.I,
)
# Preferred headings (markdown/numbering/bullets stripped before matching).
PREF_HEAD = re.compile(
    r"^(?:preferred|nice[-\s]to[-\s]haves?|good[-\s]to[-\s]haves?|bonus|desired|additional\s+(?:skills?|qualifications?|experience|requirements?)|plus(?=\s+(?:skills?|qualifications?|points?)\b|$)|helpful|would\s+be\s+nice|extra\s*credit)\b",
    re.I,
)
BULLET_LINE = re.compile(r"(?m)^\s*(?:[-*•·▪◦●○■□▶►⁃–—✓✔➤➔]\s*|\d+[.)]\s*)(.+)$")
DUTY_VERB = re.compile(
    r"(?:you\s+(?:will|can|'ll|'d)|in\s+this\s+role|responsible\s+for|design|develop|build|implement|collaborate|maintain|support|lead|provide|engage|mentor|drive|work|help|create|write|test|debug|integrate|deploy|optimize|analy[sz]e|manage|handle|coordinate|review|document|configure)(?=\s|,|$)",
    re.I,
)
YEAR_RE = re.compile(r"(?<![\d.])(\d{1,2}(?:\.\d+)?)(?!\d)\s*(?:\+|[-–—]|to)?\s*(?:\d{1,2}(?:\.\d+)?\s*)?\+?\s*(?:years?|yrs?)\b", re.I)
ALT_GAP = re.compile(
    r"\s*,?\s*(?:or|/|and/or)(?:\s+(?:comparable|similar|equivalent|related|superior|higher)(?:\s+[A-Za-z]+){0,3})?\s*,?\s*",
    re.I,
)


def dash_split(spans):
    out = []
    for sp in spans:
        t = sp["text"]
        low = t.lower()
        m = (
            re.search(r"(?:years?'?|yrs?'?)[^\n]{0,30}?[-–—]\s*(undergraduate|graduate|degree|bachelor|master)\b", t, re.I)
            if ("year" in low or "yr" in low)
            else None
        )
        if m and sp["label"] == "EXPERIENCE":
            cut = m.start(1)
            first = t[:cut].rstrip(" -–—")
            out.append({**sp, "text": first, "end": sp["start"] + len(first)})
            out.append({**sp, "label": "EDUCATION", "text": t[cut:], "start": sp["start"] + cut})
        else:
            out.append(sp)
    return out


def _clean_heading(raw):
    s = re.sub(r"^\s*(?:#+\s*|[-*•·▪◦●○■□▶►⁃–—✓✔➤➔]\s*|\d+[.)]\s*)", "", raw)
    s = re.sub(r"\*\*(.+?)\*\*", r"\1", s).strip()
    # Strip leading symbols/emoji ("🔮 Must-Have Competencies:") so heading
    # patterns anchor on the first word.
    s = re.sub(r"^[^\w]+", "", s, flags=re.U).strip()
    return s.rstrip(":").strip("*_ ").strip()


def _is_bullet_line(ln):
    return bool(re.match(r"^\s*[-*•·▪◦●○■□▶►⁃–—✓✔➤➔]\s+", ln))


def _line_label(line, rel, pattern):
    """True when a short label before the skill on this line matches.

    Handles inline labels ("- Good To Have Skills: React.js",
    "Essential: SQL, ...") for the skills on that line only.
    """
    seg = line[:rel]
    if ":" not in seg:
        return False
    head = seg.rsplit(":", 1)[0]
    cleaned = _clean_heading(head)
    if len(cleaned) > 40:
        return False
    return bool(pattern.search(cleaned))


def preferred_flags(text, skills):
    """Bounded preferred detection.

    Order: same-line required label > same-line preferred label >
    clause-local markers bound to the nearest skill > bounded heading
    lookback (12 lines, non-bullet headings only, markdown-cleaned).
    Indefinite section state was tried and measured worse on held-out
    gold (prose openers like "Plus, our partners..." poisoned whole
    documents); the bounded lookback keeps the shipped calibration
    while fixing markdown headings, long lists, and clause leakage.
    """
    lines = text.split("\n")
    offs, acc = [], 0
    for ln in lines:
        offs.append(acc)
        acc += len(ln) + 1
    cleaned_lines = [_clean_heading(ln) for ln in lines]
    line_skills = defaultdict(list)
    for sp in skills:
        li = bisect.bisect_right(offs, sp["start"]) - 1
        if 0 <= li < len(lines):
            line_skills[li].append((sp["start"] - offs[li], min(sp["end"] - offs[li], len(lines[li]))))

    def nearest_is(mates, ms, me, rel, rel_end):
        def dist(s, e):
            if me <= s:
                return s - me
            if ms >= e:
                return ms - e
            return 0
        d_self = dist(rel, rel_end)
        return all(dist(s, e) >= d_self for (s, e) in mates)

    flags = []
    for sp in skills:
        li = bisect.bisect_right(offs, sp["start"]) - 1
        if not (0 <= li < len(lines)):
            flags.append(False)
            continue
        line = lines[li]
        rel = sp["start"] - offs[li]
        rel_end = min(sp["end"] - offs[li], len(line))
        if _line_label(line, rel, STOP_HEAD):
            flags.append(False)
            continue
        cs = max(line.rfind(";", 0, rel), line.rfind(".", 0, rel)) + 1
        ends = [p for p in (line.find(";", rel_end), line.find(".", rel_end)) if p != -1]
        ce = min(ends) if ends else len(line)
        mates = [(s, e) for (s, e) in line_skills.get(li, []) if s >= cs and e <= ce] or [(rel, rel_end)]
        pref = _line_label(line, rel, PREF_HEAD)
        if not pref:
            for m in OPTIONAL.finditer(line[cs:rel]):
                if nearest_is(mates, cs + m.start(), cs + m.end(), rel, rel_end):
                    pref = True
                    break
        if not pref:
            for m in PREF_AFTER.finditer(line[rel_end:ce]):
                if nearest_is(mates, rel_end + m.start(), rel_end + m.end(), rel, rel_end):
                    pref = True
                    break
        if not pref:
            for k in range(li - 1, max(-1, li - 13), -1):
                if _is_bullet_line(lines[k]):
                    continue
                if PREF_HEAD.search(cleaned_lines[k]):
                    pref = True
                    break
                if STOP_HEAD.search(cleaned_lines[k]) or NEUTRAL_HEAD.search(cleaned_lines[k]):
                    break
        flags.append(pref)
    return flags


def _alt_gap_kind(gap):
    """'alt' for or/slash/and-or gaps, 'sep' for comma/and only, else None."""
    if re.search(r"[.!?](?:\s|$)", gap) or "\n\n" in gap or gap.count("\n") > 1:
        return None
    if gap == "/":
        return None  # unspaced slash: intra-skill (CI/CD), not an alternative
    if ALT_GAP.fullmatch(gap):
        return "alt"
    if re.fullmatch(r"[\s,]*(?:and|,)[\s,]*", gap, re.I):
        return "sep"
    return None


def _trimmed_bounds(text, start, end):
    while start < end and text[start].isspace():
        start += 1
    while end > start and text[end - 1].isspace():
        end -= 1
    return start, end


def _requirement_groups(text, skills):
    """Group skills into anyOf alternatives and required singletons.

    Skills joined by separator-only gaps (comma/and, or/slash, including a
    single wrapped newline) form a unit; sentence terminators and blank
    lines break units. A unit containing any or/slash gap ("A, B, or C",
    "X or Y") becomes one anyOf group; otherwise each skill is its own
    required singleton. Two mixes never collapse into one anyOf: a
    separator gap AFTER an alternative cluster starts a new unit
    ("A, B, or C, and D" -> anyOf[A,B,C] + singleton D), and an anyOf
    cluster whose skills mix required/preferred flags stays singletons
    (a preferred-only candidate must not satisfy a required alternative).
    Skills must carry `required` (bool).
    Group required = any constituent required.
    """
    srt = sorted(skills, key=lambda s: s["start"])
    groups = []

    def flush_anyof(cluster):
        s0, e0 = _trimmed_bounds(text, cluster[0]["start"], cluster[-1]["end"])
        groups.append({
            "allOf": [], "anyOf": [s["text"] for s in cluster],
            "required": any(s.get("required", True) for s in cluster), "confidence": 0.85,
            "evidence": text[s0:e0], "start": s0, "end": e0,
        })

    def flush_singleton(sp):
        groups.append({
            "allOf": [sp["text"]], "anyOf": [],
            "required": sp["required"] if "required" in sp else not sp.get("preferred", False),
            "confidence": 0.8, "evidence": sp["text"], "start": sp["start"], "end": sp["end"],
        })

    units, cur, cur_has_alt = [], [], False
    for a, b in zip(srt, srt[1:] + [None]):
        cur.append(a)
        kind = _alt_gap_kind(text[a["end"]:b["start"]]) if b is not None else None
        if b is None or kind is None:
            units.append((cur, cur_has_alt))
            cur, cur_has_alt = [], False
        elif kind == "sep" and cur_has_alt and len(cur) > 1:
            units.append((cur, True))
            cur, cur_has_alt = [], False
        elif kind == "alt":
            cur_has_alt = True
    for unit, has_alt in units:
        flags = {bool(s["required"]) if "required" in s else not s.get("preferred", False) for s in unit}
        if has_alt and len(unit) > 1 and len(flags) == 1:
            flush_anyof(unit)
        else:
            for sp in unit:
                flush_singleton(sp)
    return groups


def _sentence_segments(chunk, base_offset):
    """Sentence-split with trimmed absolute offsets. Splits only after
    [.!?] followed by whitespace+capital/digit/quote, so dotted tokens
    (Node.js) and decimals stay intact."""
    segs = []

    def push(raw, abs_start):
        t = raw.strip()
        if not t:
            return
        lead = len(raw) - len(raw.lstrip())
        segs.append({"text": t, "start": abs_start + lead, "end": abs_start + lead + len(t)})

    offset = 0
    for line in chunk.split("\n"):
        start = 0
        for m in re.finditer(r"(?<=[.!?])\s+(?=[A-Z0-9\"'(])", line):
            push(line[start:m.start()], base_offset + offset + start)
            start = m.end()
        push(line[start:], base_offset + offset + start)
        offset += len(line) + 1
    return segs


def _extract_duties(text, sections):
    duties = []
    for sec in sections:
        if sec["label"] != "RESPONSIBILITIES":
            continue
        chunk = text[sec["start"]:sec["end"]]
        found = False
        for mm in BULLET_LINE.finditer(chunk):
            raw = mm.group(1)
            t = raw.strip()
            if len(t) > 15:
                found = True
                lead = len(raw) - len(raw.lstrip())
                s = sec["start"] + mm.start(1) + lead
                duties.append({"text": t, "start": s, "end": s + len(t), "confidence": 0.9})
        if not found:
            for seg in _sentence_segments(chunk, sec["start"]):
                if len(seg["text"]) > 40 and DUTY_VERB.match(seg["text"]):
                    duties.append({"text": seg["text"], "start": seg["start"], "end": seg["end"], "confidence": 0.7})
    return duties


def _years_minimum(text, exp_spans):
    """Low end of the smallest years mention (1..60), or None.

    Ranges accept -, en/em dash, or 'to'; the first number is the minimum
    (fixes "3 to 5 years" re-anchoring to 5). Decimals are ceiled ("2.5+
    years" -> 3, never 5 re-anchored from the fractional digit). Digit
    guards reject "100 years" truncating to 10. Preferred-context spans
    are NOT excluded:
    bounded preferred detection proved too fragile for eligibility
    gating, and the TS merge already prefers heuristic years when found.
    """
    best = None
    for sp in exp_spans:
        m = YEAR_RE.search(sp["text"])
        if not m:
            continue
        value = float(m.group(1))
        y = int(value) if value.is_integer() else int(value) + 1
        if 1 <= y <= 60 and (best is None or y < best):
            best = y
    return best


def _utf16_index(text):
    """index[i] = UTF-16 code-unit offset of code-point offset i."""
    idx = [0] * (len(text) + 1)
    u = 0
    for i, ch in enumerate(text):
        idx[i] = u
        u += 2 if ord(ch) > 0xFFFF else 1
    idx[len(text)] = u
    return idx


def _section_at(sections, start):
    for s in sections:
        if s["start"] <= start < s["end"]:
            return s["label"]
    return "OTHER"


def extract(text):
    m = _load_models()
    torch = m["torch"]
    raw_sections = dataglif_predict(text, m["dtk"], m["dmodel"], m["id2label"], torch)
    sections = smooth_sections(raw_sections)
    scoped = []
    for sec in sections:
        if sec["label"] in ("RESPONSIBILITIES", "CANDIDATE_REQUIREMENTS") and sec["end"] > sec["start"]:
            scoped += crf_predict_range(text[sec["start"]:sec["end"]], sec["start"], m, torch)
    mode = "scoped"
    spans = scoped
    if not [s for s in scoped if s["label"] == "SKILL"]:
        spans = crf_predict_range(text, 0, m, torch)
        mode = "full_fallback"
    spans = dash_split(spans)
    skills = [s for s in spans if s["label"] == "SKILL"]
    flags = preferred_flags(text, skills)
    for sp, f in zip(skills, flags):
        sp["preferred"] = f
        sp["required"] = not f
        # Provenance: which Dataglif section produced this span. Skills from
        # RESPONSIBILITIES are duty tools; measured on held-out gold they
        # contribute +4.4pts required recall, so they stay in the pools but
        # remain identifiable for downstream filtering/audit.
        sp["section"] = _section_at(sections, sp["start"])

    # Duties: bullets inside RESPONSIBILITIES sections (trimmed offsets).
    duties = _extract_duties(text, sections)

    # Requirement groups: or/slash-connected skills (incl. wrapped lines)
    # become anyOf alternatives; everything else is a required singleton.
    groups = _requirement_groups(text, skills)

    exp_spans = [s for s in spans if s["label"] == "EXPERIENCE"]
    years_min = _years_minimum(text, exp_spans)

    def uniq(items):
        seen, out = set(), []
        for x in items:
            k = x.strip().lower()
            if k and k not in seen:
                seen.add(k)
                out.append(x.strip())
        return out

    required_skills = uniq([s["text"] for s in skills if not s.get("preferred")])
    req_keys = {s.lower() for s in required_skills}
    # A skill stated as both essential and preferred (duplicate mentions)
    # is required; drop it from the preferred list and from preferred
    # groups fully subsumed by required skills (no double counting).
    preferred_skills = [s for s in uniq([s["text"] for s in skills if s.get("preferred")]) if s.lower() not in req_keys]
    groups = [
        g for g in groups
        if g["required"] or not all(s.lower() in req_keys for s in (g["allOf"] + g["anyOf"]))
    ]

    # Emit UTF-16 code-unit offsets (JS string indexing): Python counts
    # astral characters (emoji) as 1, JS as 2, so code-point offsets would
    # slice wrongly in the TS consumer for any span after such a character.
    uidx = _utf16_index(text)

    def cv(item):
        out = dict(item)
        if "start" in out:
            out["start"] = uidx[out["start"]]
        if "end" in out:
            out["end"] = uidx[out["end"]]
        return out

    return {
        "mode": mode,
        "sections": [cv({"label": s["label"], "start": s["start"], "end": s["end"]}) for s in sections],
        "spans": [cv(s) for s in spans],
        "requiredSkills": required_skills,
        "preferredSkills": preferred_skills,
        "responsibilities": uniq([d["text"] for d in duties]),
        "responsibilityEvidence": [cv(d) for d in duties],
        "requirementGroups": [cv(g) for g in groups],
        "yearsExperience": years_min,
        "modelInfo": {"dataglif": "dataglif/job-posting-section-segmenter-large",
                      "crf": "WwzFwz/jobbert-crf-cv-jd-ner"},
    }


if app_import_error is None:
    app = Flask(__name__)

    @app.get("/health")
    def health():
        return jsonify({"ok": True, "modelsLoaded": bool(_models), "loadError": str(_load_error) if _load_error else None})

    @app.post("/api/jd/extract")
    def extract_endpoint():
        body = request.get_json(silent=True) or {}
        text = body.get("text")
        if not isinstance(text, str) or not text.strip():
            return jsonify({"error": "text_required"}), 400
        if len(text) > MAX_TEXT_CHARS:
            return jsonify({"error": "text_too_large"}), 413
        try:
            result = extract(text)
        except Exception as exc:
            return jsonify({"error": "model_unavailable", "detail": f"{type(exc).__name__}: {exc}"}), 503
        return jsonify(result)


if __name__ == "__main__":
    if app_import_error is not None:
        raise SystemExit(f"Flask unavailable: {app_import_error}")
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "5055")))
