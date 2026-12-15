"""Dataglif section segmenter + JobBERT CRF extraction service (optional sidecar).

Pipeline (validated on employer-disjoint held-out cached jobs, 2026-12-15):
  Dataglif sections -> tiny-section smoothing (80 chars) -> CRF scoped to
  RESPONSIBILITIES + CANDIDATE_REQUIREMENTS -> full-text CRF fallback when
  scoped extraction yields no SKILL spans -> deterministic preferred-marker
  flagging, or/slash alternative grouping, duty-bullet extraction, and
  dash-glued experience/education span splitting. All spans carry original
  character offsets into the submitted text.

Models are frozen upstream checkpoints (no fine-tuning: labelled data at
hand is a single-annotator 22-job deep set, far too small to fine-tune a
new DUTY/PREFERRED/ALT label schema responsibly). Models load lazily from
the local Hugging Face cache (or HF_HOME / JD_EXTRACT_MODEL_DIR); when they
are unavailable the service returns 503 and the TypeScript caller falls
back to its heuristic parser. This service is NOT on the ranking hot path.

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
    for a, b in packs:
        toks = [w[0] for w in words[a:b]]
        enc = tk(toks, is_split_into_words=True, truncation=True, max_length=m["MAX_LEN"])
        jobs.append((a, enc["input_ids"], enc.word_ids()))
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
OPTIONAL = re.compile(r"(nice.to.have|good.to.have|is a plus|\(bonus\)|von vorteil|extra credit|would be nice)", re.I)
PREF_HEAD = re.compile(r"^\s*(preferred|nice.to.have|good.to.have|bonus)\b", re.I)
STOP_HEAD = re.compile(r"^\s*(essential|must|required|minimum|what we|ideally)", re.I)
BULLET_LINE = re.compile(r"(?m)^\s*(?:[-*•·▪◦●○■□▶►⁃–—✓✔➤➔]\s*|\d+[.)]\s*)(.+)$")
DUTY_VERB = re.compile(r"(?:you (?:will|can|')|responsible for|design|develop|build|implement|collaborate|maintain|support|lead|provide|engage|mentor|drive|work|help|create|write|test|debug|integrate|deploy|optimize|analy[sz]e|manage|handle|coordinate|review|document|configure)", re.I)
YEAR_RE = re.compile(r"(\d{1,2})\s*\+?\s*(?:[-–—]\s*\d{1,2}\s*)?\+?\s*(years?|yrs?)", re.I)


def dash_split(spans):
    out = []
    for sp in spans:
        t = sp["text"]
        m = re.search(r"(years?'?[^\n]{0,30}?)-\s*(undergraduate|graduate|degree|bachelor|master)\b", t, re.I) if "year" in t.lower() else None
        if m and sp["label"] == "EXPERIENCE":
            cut = m.start(2)
            out.append({**sp, "text": t[:cut].rstrip(" -"), "end": sp["start"] + cut})
            out.append({**sp, "label": "EDUCATION", "text": t[cut:], "start": sp["start"] + cut})
        else:
            out.append(sp)
    return out


def preferred_flags(text, skills):
    lines = text.split("\n")
    offs, acc = [], 0
    for ln in lines:
        offs.append(acc)
        acc += len(ln) + 1
    flags = []
    for sp in skills:
        li = bisect.bisect_right(offs, sp["start"]) - 1
        if not (0 <= li < len(lines)):
            flags.append(False)
            continue
        line = lines[li]
        rel = sp["start"] - offs[li]
        before = line[:rel]
        pref = bool(OPTIONAL.search(before)) or bool(re.search(r"preferred\s*[:\-]", before, re.I))
        if not pref:
            rel_end = (sp["end"] - offs[li]) if sp["end"] - offs[li] <= len(line) else len(line)
            after = line[rel_end:rel_end + 48]
            if re.search(r"\bis (?:a|an) (?:plus|bonus)\b|\bnice to have\b", after, re.I):
                pref = True
        if not pref:
            for k in range(li - 1, max(-1, li - 7), -1):
                if PREF_HEAD.search(lines[k]):
                    pref = True
                    break
                if STOP_HEAD.search(lines[k]):
                    break
        flags.append(pref)
    return flags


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

    # Duties: bullets inside RESPONSIBILITIES sections (offsets preserved).
    duties = []
    for sec in sections:
        if sec["label"] != "RESPONSIBILITIES":
            continue
        chunk = text[sec["start"]:sec["end"]]
        found = False
        for mm in BULLET_LINE.finditer(chunk):
            t = mm.group(1).strip()
            if len(t) > 15:
                found = True
                duties.append({"text": t, "start": sec["start"] + mm.start(1), "end": sec["start"] + mm.end(1), "confidence": 0.9})
        if not found:
            for mm in re.finditer(r"[^.!?\n]+(?:[.!?]+|$)", chunk):
                t = mm.group(0).strip()
                if len(t) > 40 and DUTY_VERB.match(t):
                    duties.append({"text": t, "start": sec["start"] + mm.start(), "end": sec["start"] + mm.end(), "confidence": 0.7})

    # Requirement groups: group skill spans by source line; `or`/`/` gaps -> anyOf.
    def line_key(pos):
        return text.count("\n", 0, pos)

    by_line = defaultdict(list)
    for sp in skills:
        by_line[line_key(sp["start"])].append(sp)
    groups = []
    for line_no in sorted(by_line):
        line_skills = sorted(by_line[line_no], key=lambda s: s["start"])
        # split line's skills into alternatives chunks on or/slash gaps
        chunks, cur = [], [line_skills[0]]
        for a, b in zip(line_skills, line_skills[1:]):
            gap = text[a["end"]:b["start"]]
            if re.fullmatch(r"\s*(?:or|and|,|/|or\s+comparable|or\s+similar)\s*", gap, re.I) and re.search(r"\bor\b|/", gap, re.I):
                cur.append(b)
            else:
                chunks.append(cur)
                cur = [b]
        chunks.append(cur)
        for chunk in chunks:
            if len(chunk) > 1 and any("/" in text[chunk[i]["end"]:chunk[i + 1]["start"]] or re.search(r"\bor\b", text[chunk[i]["end"]:chunk[i + 1]["start"]], re.I) for i in range(len(chunk) - 1)):
                groups.append({"allOf": [], "anyOf": [s["text"] for s in chunk],
                               "required": not chunk[0].get("preferred", False), "confidence": 0.85,
                               "evidence": text[chunk[0]["start"]:chunk[-1]["end"]].strip(),
                               "start": chunk[0]["start"], "end": chunk[-1]["end"]})
            else:
                for sp in chunk:
                    groups.append({"allOf": [sp["text"]], "anyOf": [], "required": not sp.get("preferred", False),
                                   "confidence": 0.8, "evidence": sp["text"], "start": sp["start"], "end": sp["end"]})

    exp_spans = [s["text"] for s in spans if s["label"] == "EXPERIENCE"]
    years_min = None
    for t in exp_spans:
        mm = YEAR_RE.search(t)
        if mm:
            years_min = int(mm.group(1)) if years_min is None else min(years_min, int(mm.group(1)))

    def uniq(items):
        seen, out = set(), []
        for x in items:
            k = x.strip().lower()
            if k and k not in seen:
                seen.add(k)
                out.append(x.strip())
        return out

    return {
        "mode": mode,
        "sections": [{"label": s["label"], "start": s["start"], "end": s["end"]} for s in sections],
        "spans": spans,
        "requiredSkills": uniq([s["text"] for s in skills if not s.get("preferred")]),
        "preferredSkills": uniq([s["text"] for s in skills if s.get("preferred")]),
        "responsibilities": uniq([d["text"] for d in duties]),
        "responsibilityEvidence": duties,
        "requirementGroups": groups,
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
