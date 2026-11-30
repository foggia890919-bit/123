"""Pure role tools. All source records are selected and permission-scoped by catalog."""
import hashlib
import re
from collections import Counter


def text(value):
    return value.strip() if isinstance(value, str) else ""


def excerpt(row):
    for key in ("text", "content", "description", "quote", "body", "title", "name"):
        if text(row.get(key)):
            return text(row[key])[:360]
    return ""


def quotes(rows):
    return [{"sourceId": str(row["id"]), "quote": excerpt(row)}
            for row in rows if row.get("id") and excerpt(row)]


def product(data, upstream, inputs):
    facts = []
    for row in data.get("products", []):
        for key in ("name", "title", "description", "usp", "price"):
            value = row.get(key)
            if isinstance(value, (str, int, float)) and not isinstance(value, bool) and str(value).strip():
                facts.append({"sourceId": str(row["id"]), "field": key, "value": str(value)[:1200]})
    return {"facts": facts}


def market(data, upstream, inputs):
    evidence = quotes(data.get("market", []))
    words = Counter()
    for item in evidence:
        words.update(set(re.findall(r"[가-힣A-Za-z0-9]{2,}", item["quote"].lower())))
    return {"topics": [{"term": t, "documentCount": n} for t, n in sorted(words.items(), key=lambda x: (-x[1], x[0]))[:12]],
            "evidence": evidence}


def competitor(data, upstream, inputs):
    observations = []
    for item in quotes(data.get("competitors", [])):
        quote = item["quote"]
        form = "질문" if "?" in quote else "수치 제시" if re.search(r"\d", quote) else "서술"
        observations.append({**item, "form": form})
    return {"observations": observations}


def customer(data, upstream, inputs):
    groups = {}
    for item in quotes(data.get("reviews", [])):
        normalized = " ".join(item["quote"].split()).casefold()
        group = groups.setdefault(normalized, {"quote": item["quote"], "sourceIds": []})
        group["sourceIds"].append(item["sourceId"])
    return {"voices": sorted(groups.values(), key=lambda g: -len(g["sourceIds"]))}


def psychologist(data, upstream, inputs):
    cues = []
    for voice in upstream.get("customer", {}).get("voices", []):
        question = any(s in voice["quote"].lower() for s in ("?", "궁금", "어떻게", "how", "why"))
        cues.append({**voice, "hypothesis": "질문에 직접 답하기" if question else "고객의 표현으로 사용 맥락 설명하기"})
    return {"hypotheses": cues}


def strategist(data, upstream, inputs):
    facts = upstream.get("product", {}).get("facts", [])
    hypotheses = upstream.get("psychologist", {}).get("hypotheses", [])
    topics = upstream.get("market", {}).get("topics", [])
    return {"approaches": [{"claim": f["value"], "sourceId": f["sourceId"],
            "approach": hypotheses[0]["hypothesis"] if hypotheses else "등록 정보 소개",
            "audienceEvidence": hypotheses[0]["sourceIds"] if hypotheses else [],
            "matchingTopics": [t["term"] for t in topics if t["term"] in f["value"].lower()]}
            for f in facts if f["field"] in ("usp", "description", "name", "title")]}


def creative(data, upstream, inputs):
    approaches = upstream.get("strategist", {}).get("approaches", [])
    observations = upstream.get("competitor", {}).get("observations", [])
    layouts = [text(row.get("name") or row.get("title")) for row in data.get("taxonomy", [])
               if row.get("kind") in ("designs", "structures") and text(row.get("name") or row.get("title"))]
    return {"concepts": [{"layout": layouts[i % len(layouts)] if layouts else "근거 카드", "message": a["claim"], "sourceId": a["sourceId"],
                          "direction": a["approach"], "referenceForms": sorted({o["form"] for o in observations})}
                         for i, a in enumerate(approaches)]}


def copy(data, upstream, inputs):
    concepts = upstream.get("creative", {}).get("concepts", [])
    drafts = []
    for concept in concepts:
        claim = concept["message"]
        fields = dict(topic=concept["direction"], core=claim, hook="어떤 상품인지 확인해 보세요.", headline=claim, subhead="등록 상품 정보",
                      body=claim, cta="상품 정보 확인", imageText=claim, script=claim,
                      narration=claim, captions=claim, landing="상품 정보 확인")
        drafts.append({"sourceId": concept["sourceId"], "fields": fields})
    return {"drafts": drafts}


def fragments(value):
    return [s.strip() for s in re.split(r"(?<=[.!?。])\s+|\n+", value) if s.strip()]


CTAS = ("상품 정보 확인", "자세히 알아보기", "등록 정보 보기")
LEADS = ("", "상품 정보", "어떤 특징이 있을까요?")


def edit_draft(draft, edit):
    source = draft["fields"]["core"]
    allowed = set(fragments(source)) | {source}
    if (not isinstance(edit, dict) or set(edit) != {"headlineQuote", "bodyQuotes", "lead", "cta"}
            or not isinstance(edit["headlineQuote"], str) or edit["headlineQuote"] not in allowed
            or not isinstance(edit["bodyQuotes"], list) or not 1 <= len(edit["bodyQuotes"]) <= 4
            or any(not isinstance(q, str) or q not in allowed for q in edit["bodyQuotes"])
            or edit["lead"] not in LEADS or edit["cta"] not in CTAS):
        return False
    headline = " ".join(filter(None, [edit["lead"], edit["headlineQuote"]]))
    body = " ".join(edit["bodyQuotes"])
    draft["fields"].update(headline=headline, hook=edit["lead"] or edit["headlineQuote"], body=body,
                           imageText=headline, script=body, narration=body, captions=body, landing=headline, cta=edit["cta"])
    return True


def media(data, upstream, inputs):
    drafts = upstream.get("copy", {}).get("drafts", [])
    approved = [str(r["id"]) for r in data.get("assets", []) if r.get("status") == "approved"]
    image_briefs = [{"overlayText": draft["fields"]["imageText"], "sourceId": draft["sourceId"],
                     "assetId": approved[i % len(approved)] if approved else None,
                     "composition": "상품 이미지 하단의 별도 문구 영역" if approved else "문구 중심 정보 카드"}
                    for i, draft in enumerate(drafts)]
    return {"storyboard": [{"scene": i, "caption": d["fields"]["captions"], "sourceId": d["sourceId"]}
                           for i, d in enumerate(drafts, 1)], "approvedAssetIds": approved, "imageBriefs": image_briefs}


def producer(data, upstream, inputs):
    media_plan = upstream.get("media", {})
    # A deliverable subtitle track can be produced locally without implying a rendered video.
    def stamp(seconds):
        return f"{seconds//3600:02d}:{seconds//60%60:02d}:{seconds%60:02d}.000"
    cues = []
    for index, scene in enumerate(media_plan.get("storyboard", [])):
        caption = " ".join(scene["caption"].split()).replace("-->", "→").replace("&", "&amp;").replace("<", "&lt;")
        cues.append(f"{index+1}\n{stamp(index*3)} --> {stamp((index+1)*3)}\n{caption}")
    content = "WEBVTT\n\n" + "\n\n".join(cues) + "\n" if cues else ""
    return {"mimeType": "text/vtt", "content": content, "cueCount": len(cues),
            "sha256": hashlib.sha256(content.encode()).hexdigest() if content else ""}


def quality(data, upstream, inputs):
    drafts = upstream.get("copy", {}).get("drafts", [])
    facts = {(f["sourceId"], f["value"]) for f in upstream.get("product", {}).get("facts", [])}
    def grounded(d):
        f = d["fields"]
        source = f["core"]
        if (d["sourceId"], source) not in facts:
            return False
        allowed = set(fragments(source)) | {source}
        return (any(f["headline"] == " ".join(filter(None, [lead, q])) for lead in LEADS for q in allowed)
                and (f["body"] == source or all(q in allowed for q in fragments(f["body"]))))
    missing = [d["sourceId"] for d in drafts if not grounded(d)]
    material = upstream.get("producer", {})
    checks = {"draftPresent": bool(drafts), "sourceMatch": bool(drafts) and not missing,
              "captionCountMatch": bool(drafts) and material.get("cueCount") == len(drafts)}
    return {"checks": checks, "unverifiedSourceIds": missing, "decision": "직원 검수 대기" if all(checks.values()) else "보완 필요"}


def operator(data, upstream, inputs):
    check = upstream.get("quality", {}).get("decision", "보완 필요")
    return {"channel": text(inputs.get("channel")), "reviewDecision": check,
            "assetIdsForReview": [str(r["id"]) for r in data.get("assets", []) if r.get("status") == "approved"],
            "state": "draft", "nextAction": "직원 검수 및 채널별 등록 확인" if check == "직원 검수 대기" else "소재 근거 보완"}


def analyst(data, upstream, inputs):
    groups = {}
    skipped = []
    for r in data.get("metrics", []):
        keys = ("impressions", "clicks", "revenue", "returns", "cogs", "spend")
        if (not text(r.get("currency")) or any(type(r.get(k)) is not int or r[k] < 0 for k in keys)
                or r["clicks"] > r["impressions"]):
            skipped.append(str(r["id"]))
            continue
        group = groups.setdefault(r["currency"], {k: 0 for k in keys} | {"sourceIds": []})
        group["sourceIds"].append(str(r["id"]))
        for k in keys:
            group[k] += r[k]
    summaries = []
    for currency, g in sorted(groups.items()):
        summaries.append({"currency": currency, **g, "contribution": g["revenue"]-g["returns"]-g["cogs"]-g["spend"],
                          "ctr": round(g["clicks"]/g["impressions"], 6) if g["impressions"] else None})
    return {"summaries": summaries, "skippedIds": skipped}


def learning(data, upstream, inputs):
    observations = [{"metricIds": s["sourceIds"], "currency": s["currency"], "contribution": s["contribution"],
                     "question": "다음 기간에도 양의 공헌이익이 유지되는가?" if s["contribution"] > 0 else "비용 구조가 달라지면 공헌이익이 개선되는가?"}
                    for s in upstream.get("analyst", {}).get("summaries", [])]
    return {"experiments": observations, "priorEvidence": quotes(data.get("learnings", []))}
