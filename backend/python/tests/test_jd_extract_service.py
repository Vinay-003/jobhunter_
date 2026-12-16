"""Unit tests for the pure helpers in jd_extract_service (no model load).

Run: python -m unittest discover -s backend/python/tests -v
Covers the span-offset and preferred/alternative bugs found in review:
section-state preferred detection, clause-local qualifiers, alt-gap
grouping (Oxford comma, wrapped lines, CI/CD slash), duty sentence
splitting (Node.js truncation), years ranges, dash-split offsets,
trimmed duty offsets, and UTF-16 offset mapping.
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import jd_extract_service as svc  # noqa: E402


def skills_at(text, names):
    out = []
    for n in names:
        i = text.index(n)
        out.append({"text": n, "start": i, "end": i + len(n)})
    return out


class PreferredFlagsTest(unittest.TestCase):
    def flags(self, text, names):
        return svc.preferred_flags(text, skills_at(text, names))

    def test_long_preferred_list_beyond_six_lines(self):
        text = (
            "Preferred Qualifications:\n- Docker\n- Kubernetes\n- Redis\n"
            "- Kafka\n- Spark\n- Flink\n- Airflow\n- Terraform"
        )
        got = self.flags(text, ["Docker", "Kubernetes", "Redis", "Kafka", "Spark", "Flink", "Airflow", "Terraform"])
        self.assertEqual(got, [True] * 8)

    def test_neutral_heading_stops_preferred_inheritance(self):
        # "Experience:" / "Core Qualifications:" are neutral section headings:
        # skills under them must not inherit an earlier Preferred heading.
        for head in ["Experience:", "Core Qualifications:"]:
            text = f"Preferred Skills:\n- Kubernetes\n{head}\n- Java\n- Python"
            self.assertEqual(
                self.flags(text, ["Kubernetes", "Java", "Python"]),
                [True, False, False],
                head,
            )

    def test_required_heading_stops_preferred_inheritance(self):
        text = "Preferred: Kubernetes\nRequirements\n- PostgreSQL\n- Redis"
        self.assertEqual(self.flags(text, ["Kubernetes", "PostgreSQL", "Redis"]), [True, False, False])

    def test_markdown_and_numbered_headings(self):
        for head in ["**Preferred Skills**", "3. Preferred Skills", "## Nice-to-Haves:"]:
            text = f"{head}\n- Kubernetes"
            self.assertEqual(self.flags(text, ["Kubernetes"]), [True], head)

    def test_ideally_heading_heads_main_requirements(self):
        # Measured gold (scaleai): "Ideally you'd have:" introduces the
        # required list; the separate "Nice to haves:" holds preferred.
        text = "Ideally you'd have:\n- Docker\nNice to haves:\n- Kubernetes"
        self.assertEqual(self.flags(text, ["Docker", "Kubernetes"]), [False, True])

    def test_prose_plus_and_emoji_headings(self):
        # "Plus, our partners" is prose, not a preferred heading (Sanctuary).
        text = "Plus, our partner organizations\n- Lightphone\n🚀 Must-Have Skills:\n- Liquid"
        self.assertEqual(self.flags(text, ["Liquid"]), [False])

    def test_long_essential_label_line_heads_required_section(self):
        text = (
            "Preferred Skills:\n- React.js\n"
            "Essential: SQL, relational database concepts, transactions, indexing, and experience with MySQL."
        )
        self.assertEqual(
            self.flags(text, ["React.js", "relational database concepts"]),
            [True, False],
        )

    def test_inline_bullet_label_does_not_leak_to_next_bullets(self):
        text = (
            "Professional & Technical Skills:\n"
            "- Must To Have Skills: Java, Spring Boot.\n"
            "- Good To Have Skills: React.js.\n"
            "- Strong understanding of front-end integration."
        )
        self.assertEqual(
            self.flags(text, ["Java", "Spring Boot", "React.js", "front-end integration"]),
            [False, False, True, False],
        )

    def test_same_line_preferred_skills_list(self):
        text = "Preferred Skills: Kubernetes and Docker"
        self.assertEqual(self.flags(text, ["Kubernetes", "Docker"]), [True, True])

    def test_clause_local_qualifiers_do_not_leak(self):
        text = "- Docker is required; Kubernetes is a plus and Python is required, GraphQL is a plus"
        self.assertEqual(
            self.flags(text, ["Docker", "Kubernetes", "Python", "GraphQL"]),
            [False, True, False, True],
        )

    def test_bare_preferred_predicates(self):
        cases = [
            ("- Kubernetes is preferred", True),
            ("- Kubernetes (preferred)", True),
            ("- Docker is desirable", True),
            ("- Kubernetes is an advantage", True),
            ("- Bonus: Docker", True),
            ("- Plus: Docker", True),
            ("- Desired: Docker", True),
            ("- Kubernetes would be nice to have in the team", True),
            ("- Java is required", False),
            ("- Java is not required", True),
        ]
        for text, want in cases:
            name = "Kubernetes" if "Kubernetes" in text else ("Docker" if "Docker" in text else "Java")
            self.assertEqual(self.flags(text, [name]), [want], text)


class AltGapTest(unittest.TestCase):
    def test_gap_kinds(self):
        self.assertEqual(svc._alt_gap_kind(" or "), "alt")
        self.assertEqual(svc._alt_gap_kind(", or "), "alt")
        self.assertEqual(svc._alt_gap_kind(" and/or "), "alt")
        self.assertEqual(svc._alt_gap_kind(" or similar experience"), "alt")
        self.assertEqual(svc._alt_gap_kind(" or equivalent"), "alt")
        self.assertEqual(svc._alt_gap_kind(" / "), "alt")
        self.assertIsNone(svc._alt_gap_kind("/"))  # CI/CD intra-skill
        self.assertEqual(svc._alt_gap_kind(", "), "sep")
        self.assertEqual(svc._alt_gap_kind(" and "), "sep")
        self.assertIsNone(svc._alt_gap_kind(". "))
        self.assertIsNone(svc._alt_gap_kind(" or\n\n"))


class RequirementGroupsTest(unittest.TestCase):
    def groups(self, text, names, preferred=()):
        sk = skills_at(text, names)
        for s in sk:
            s["preferred"] = s["text"] in preferred
            s["required"] = s["text"] not in preferred
        return svc._requirement_groups(text, sk)

    def test_oxford_comma_alternatives_one_group(self):
        text = "- PostgreSQL, Redis, or MongoDB are required."
        gs = self.groups(text, ["PostgreSQL", "Redis", "MongoDB"])
        self.assertEqual(len(gs), 1)
        self.assertEqual(gs[0]["anyOf"], ["PostgreSQL", "Redis", "MongoDB"])
        self.assertTrue(gs[0]["required"])
        self.assertEqual(text[gs[0]["start"]:gs[0]["end"]], gs[0]["evidence"])

    def test_and_list_stays_singletons(self):
        text = "- PostgreSQL, Redis and GraphQL are required."
        gs = self.groups(text, ["PostgreSQL", "Redis", "GraphQL"])
        self.assertEqual([g["allOf"] for g in gs], [["PostgreSQL"], ["Redis"], ["GraphQL"]])

    def test_wrapped_alternatives_group_across_lines(self):
        text = "- Experience with Java or\n  Python required."
        gs = self.groups(text, ["Java", "Python"])
        self.assertEqual(len(gs), 1)
        self.assertEqual(sorted(gs[0]["anyOf"]), ["Java", "Python"])

    def test_sentence_boundary_breaks_grouping(self):
        text = "- Java is required. Python is required."
        gs = self.groups(text, ["Java", "Python"])
        self.assertEqual(len(gs), 2)
        self.assertTrue(all(g["allOf"] for g in gs))

    def test_unspaced_slash_not_alternative(self):
        text = "- CI/CD tooling is required, plus Java."
        gs = self.groups(text, ["CI", "CD", "Java"])
        # CI and CD must not become anyOf alternatives of each other.
        self.assertFalse(any("CI" in g["anyOf"] and "CD" in g["anyOf"] for g in gs))

    def test_mixed_and_or_splits_after_alternative(self):
        # "A, B, or C, and D": D is an additional requirement, not a fourth
        # alternative. A candidate with one database must not satisfy D.
        text = "- PostgreSQL, Redis, or MongoDB, and GraphQL are required."
        gs = self.groups(text, ["PostgreSQL", "Redis", "MongoDB", "GraphQL"])
        anyofs = [g for g in gs if g["anyOf"]]
        self.assertEqual(len(anyofs), 1)
        self.assertEqual(anyofs[0]["anyOf"], ["PostgreSQL", "Redis", "MongoDB"])
        singletons = [g["allOf"] for g in gs if g["allOf"]]
        self.assertIn(["GraphQL"], singletons)

    def test_mixed_required_flag_alternatives_stay_singletons(self):
        # Python-only (preferred) must not satisfy a required "Java or Python"
        # alternative group.
        text = "- Java or Python is a plus"
        gs = self.groups(text, ["Java", "Python"], preferred={"Python"})
        self.assertFalse(any(set(g["anyOf"]) == {"Java", "Python"} for g in gs))
        by_skill = {g["allOf"][0]: g["required"] for g in gs if g["allOf"]}
        self.assertEqual(by_skill, {"Java": True, "Python": False})

    def test_preferred_singleton_not_required(self):
        text = "- Kubernetes is a plus"
        gs = self.groups(text, ["Kubernetes"], preferred={"Kubernetes"})
        self.assertEqual(gs[0]["required"], False)


class DutyTest(unittest.TestCase):
    def test_sentence_split_keeps_node_js_intact(self):
        chunk = "You will build REST APIs with Node.js and deploy them to production systems daily. You will mentor junior engineers."
        segs = svc._sentence_segments(chunk, 0)
        texts = [s["text"] for s in segs]
        self.assertTrue(any("Node.js" in t and "deploy" in t for t in texts), texts)
        for s in segs:
            self.assertTrue(svc.DUTY_VERB.match(s["text"]), s["text"])

    def test_bullet_duty_offsets_slice_back(self):
        body = "Responsibilities\n- Build REST APIs with Node.js.   \n- Ship it"
        secs = [{"label": "RESPONSIBILITIES", "start": 0, "end": len(body)}]
        duties = svc._extract_duties(body, secs)
        self.assertTrue(duties)
        for d in duties:
            self.assertEqual(body[d["start"]:d["end"]], d["text"], d)


class YearsTest(unittest.TestCase):
    def span(self, text, phrase):
        i = text.index(phrase)
        return {"text": phrase, "start": i, "end": i + len(phrase)}

    def test_to_range_takes_low_end(self):
        text = "We need 3 to 5 years of experience with Java."
        self.assertEqual(svc._years_minimum(text, [self.span(text, "3 to 5 years")]), 3)

    def test_dash_range_takes_low_end(self):
        text = "We need 3-5 years of experience with Java."
        self.assertEqual(svc._years_minimum(text, [self.span(text, "3-5 years")]), 3)

    def test_years_take_minimum_over_spans(self):
        # Documented residual: preferred mentions are not excluded (bounded
        # preferred detection is too fragile to gate eligibility on); the
        # TS merge prefers heuristic years when present.
        text = "Preferred: 2+ years Kubernetes.\nRequired: 5+ years Java."
        spans = [self.span(text, "2+ years"), self.span(text, "5+ years")]
        self.assertEqual(svc._years_minimum(text, spans), 2)

    def test_implausible_years_rejected(self):
        text = "100 years of stuff"
        self.assertIsNone(svc._years_minimum(text, [self.span(text, "100 years")]))

    def test_decimal_years_ceiled_not_reanchored(self):
        # "2.5+ years" is 3 (ceiled), never 5 from the fractional digit.
        text = "We need 2.5+ years of experience."
        self.assertEqual(svc._years_minimum(text, [self.span(text, "2.5+ years")]), 3)
        text = "We need 3.5 years of experience."
        self.assertEqual(svc._years_minimum(text, [self.span(text, "3.5 years")]), 4)
        text = "We need 2.0 years of experience."
        self.assertEqual(svc._years_minimum(text, [self.span(text, "2.0 years")]), 2)


class DashSplitTest(unittest.TestCase):
    def test_first_piece_slices_back(self):
        sp = {"label": "EXPERIENCE", "text": "8-10 years' experience-undergraduate degree", "start": 100, "end": 143}
        out = svc.dash_split([sp])
        self.assertEqual(len(out), 2)
        self.assertEqual(out[0]["text"], "8-10 years' experience")
        self.assertEqual(sp["text"][out[0]["start"] - 100:out[0]["end"] - 100], out[0]["text"])
        self.assertEqual(out[1]["label"], "EDUCATION")
        self.assertEqual(sp["text"][out[1]["start"] - 100:out[1]["end"] - 100], out[1]["text"])

    def test_en_dash_splits(self):
        sp = {"label": "EXPERIENCE", "text": "5+ years experience – Bachelor degree", "start": 0, "end": 38}
        out = svc.dash_split([sp])
        self.assertEqual([s["label"] for s in out], ["EXPERIENCE", "EDUCATION"])


class Utf16Test(unittest.TestCase):
    def test_astral_offsets(self):
        text = "🚀 Responsibilities: Build APIs"
        idx = svc._utf16_index(text)
        self.assertEqual(idx[len(text)], len(text.encode("utf-16-le")) // 2)
        start = text.index("Build")
        # JS: 🚀 is 2 code units, so "Build" starts one later than Python.
        self.assertEqual(idx[start], start + 1)


if __name__ == "__main__":
    unittest.main()
