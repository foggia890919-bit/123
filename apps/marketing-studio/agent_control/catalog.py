"""Versionable contracts and side-effect-free specialist execution."""
import copy
import json
import os
import time

from jsonschema import Draft202012Validator
from engine import FIELDS, ROLES
from . import agents, providers
from .providers import CatalogError


def obj(**fields):
    return {"type": "object", "properties": fields, "required": list(fields), "additionalProperties": False}


def arr(item):
    return {"type": "array", "items": item}


S = {"type": "string"}
N = {"type": "integer", "minimum": 0}
B = {"type": "boolean"}
QUOTE = obj(sourceId=S, quote=S)
VOICE = obj(quote=S, sourceIds=arr(S))
METRIC = obj(currency=S, sourceIds=arr(S), contribution={"type": "integer"}, ctr={"type": ["number", "null"]},
             **{k: N for k in ("impressions", "clicks", "revenue", "returns", "cogs", "spend")})
PLAN = obj(agentId=S, dependencies=arr(S))
INPUT = {"type": "object", "maxProperties": 128,
         "properties": {k: {"type": "string", "maxLength": 6000} for k in ("objective", "brief", "channel", "productId")}}

# Dependencies are also the complete upstream read allowlist for each role.
SPECS = {
    "director": ("build_plan", [], [], obj(plan=arr(PLAN), objective=S), "의존 작업이 먼저 배치됨"),
    "product": ("extract_facts", ["director"], ["products"], obj(facts=arr(obj(sourceId=S, field=S, value=S))), "출처가 있는 상품 속성"),
    "market": ("index_topics", ["director"], ["market"], obj(topics=arr(obj(term=S, documentCount=N)), evidence=arr(QUOTE)), "시장 자료에 등장한 주제"),
    "competitor": ("inspect_expression", ["director"], ["competitors"], obj(observations=arr(obj(sourceId=S, quote=S, form=S))), "경쟁 자료의 실제 표현"),
    "customer": ("group_voices", ["director"], ["reviews"], obj(voices=arr(VOICE)), "고객 원문과 출처"),
    "psychologist": ("infer_cues", ["customer"], [], obj(hypotheses=arr(obj(quote=S, sourceIds=arr(S), hypothesis=S))), "고객 관찰과 연결된 가설"),
    "strategist": ("prioritize_approaches", ["product", "psychologist", "market"], [],
                   obj(approaches=arr(obj(claim=S, sourceId=S, approach=S, audienceEvidence=arr(S), matchingTopics=arr(S)))), "검증된 상품 정보 기반 접근"),
    "creative": ("design_concepts", ["strategist", "competitor"], ["taxonomy"],
                 obj(concepts=arr(obj(layout=S, message=S, sourceId=S, direction=S, referenceForms=arr(S)))), "등록된 근거를 유지한 콘셉트"),
    "copy": ("draft_copy", ["creative"], [], obj(drafts=arr(obj(sourceId=S, fields=obj(**{k: S for k in FIELDS})))), "12개 필드와 상품 출처"),
    "media": ("compose_storyboard", ["copy"], ["assets"], obj(storyboard=arr(obj(scene=N, caption=S, sourceId=S)), approvedAssetIds=arr(S),
              imageBriefs=arr(obj(overlayText=S, sourceId=S, assetId={"type": ["string", "null"]}, composition=S))), "근거 자막과 장면 순서"),
    "producer": ("generate_vtt", ["media"], [], obj(mimeType=S, content=S, cueCount=N, sha256=S), "재생 가능한 자막 큐"),
    "quality": ("check_material", ["producer", "copy", "product"], [],
                obj(checks=obj(draftPresent=B, sourceMatch=B, captionCountMatch=B), unverifiedSourceIds=arr(S), decision=S), "문구 원문 및 자막 수 일치"),
    "operator": ("prepare_handoff", ["quality"], ["assets"], obj(channel=S, reviewDecision=S, assetIdsForReview=arr(S), state=S, nextAction=S), "검수 결과와 채널 인계 조건"),
    "analyst": ("aggregate_metrics", ["director"], ["metrics"], obj(summaries=arr(METRIC), skippedIds=arr(S)), "유효한 실측 성과"),
    "learning": ("derive_experiments", ["analyst"], ["learnings"],
                 obj(experiments=arr(obj(metricIds=arr(S), currency=S, contribution={"type": "integer"}, question=S)), priorEvidence=arr(QUOTE)), "측정값과 연결된 후속 가설"),
}
PROVIDERS = {"local-rules", "ollama-local", "llama-cpp-local", "gemini", "unconfigured"}
ROLE_SCOPES = {
    "director": "캠페인 목표와 요청 대상에 맞춰 전문 에이전트의 작업 순서와 의존 관계를 정하는 총괄 기획자",
    "product": "등록 상품의 설명·가격·차별점을 출처와 함께 정리하는 상품 분석가",
    "market": "제공된 시장·검색어 자료에서 반복 주제와 자료별 근거를 찾는 시장 조사원",
    "competitor": "경쟁 광고의 원문을 바탕으로 표현 형식과 참고할 제작 방식을 분석하는 경쟁사 분석가",
    "customer": "구매 후기와 문의에서 고객의 표현과 반복되는 질문을 추출하는 고객 분석가",
    "psychologist": "고객의 실제 표현을 바탕으로 설득 가설과 검증할 구매 동기를 제안하는 소비자 심리 전문가",
    "strategist": "상품 근거와 고객 가설을 연결하고 우선할 메시지 접근을 정하는 마케팅 전략가",
    "creative": "전략을 시각 콘셉트와 화면 구성으로 구체화하는 크리에이티브 디렉터",
    "copy": "검증된 상품 원문을 활용해 광고 제목·본문·행동 유도 문구를 작성하는 카피라이터",
    "media": "승인 리소스와 광고 문구로 이미지 제작 지시서와 영상 장면·자막을 설계하는 미디어 디렉터",
    "producer": "장면별 문구를 시간 순서에 맞춰 실제 WebVTT 자막 파일 내용으로 제작하는 소재 제작자",
    "quality": "소재 문구의 출처와 자막 완성도를 검사하고 직원 검수에 넘길지 판단하는 품질 검수자",
    "operator": "검수 결과와 채널·승인 소재를 대조해 캠페인 등록 초안을 준비하는 광고 운영자",
    "analyst": "실측 캠페인 데이터를 검증하고 통화별 클릭률과 공헌이익을 계산하는 데이터 분석가",
    "learning": "실측 성과와 기존 학습 자료를 연결해 다음 캠페인에서 검증할 실험을 설계하는 학습 관리자",
}
for _, _, _, contract, _ in SPECS.values():
    contract["properties"]["modelReview"] = {"type": ["string", "null"], "maxLength": 600}
    contract["required"].append("modelReview")

EDIT_PROMPTS = {
    "strategist": "선택한 claim·고객 자료에 기초한 실행 가능한 기획 접근을 edit.approach에 한 문장으로 작성한다.",
    "creative": "선택 후보에 적용할 화면 구성과 제작 지시를 edit.layout, edit.direction에 각각 한 문장으로 작성한다.",
    "psychologist": "관찰의 원문에서 검토할 설득 가설 한 가지를 edit.hypothesis에 작성한다.",
    "learning": "선택한 실측 결과를 검증할 다음 실험 질문을 edit.question에 작성한다.",
    "copy": ("edit에는 headlineQuote(선택한 fields.core의 온전한 문장 한 개 또는 전체), bodyQuotes(같은 원문의 온전한 문장 1~4개),"
             " lead(" + repr(agents.LEADS) + " 중 하나), cta(" + repr(agents.CTAS) + " 중 하나)를 넣어 근거 문구를 편집한다."),
}


def apply_edit(aid, candidate, edit):
    if aid == "copy":
        if not agents.edit_draft(candidate, edit):
            raise CatalogError("모델 문구가 허용된 상품 근거와 일치하지 않습니다.")
    else:
        keys = {"strategist": ["approach"], "creative": ["layout", "direction"], "psychologist": ["hypothesis"],
                "learning": ["question"]}[aid]
        if (not isinstance(edit, dict) or set(edit) != set(keys)
                or any(not isinstance(edit[k], str) or not 0 < len(edit[k].strip()) <= 400 for k in keys)):
            raise CatalogError("역할별 편집 결과가 올바르지 않습니다.")
        candidate.update({k: edit[k].strip() for k in keys})


def display_config(config):
    legacy = "orchestrator" if config["id"] == "director" else "specialist"
    if config.get("version") == 1 and config.get("role") == legacy:
        return {**config, "role": ROLE_SCOPES[config["id"]]}
    return config


def definitions():
    result = []
    for aid, (tool, deps, knowledge, schema, criterion) in SPECS.items():
        name, prompt = ROLES.get(aid, ("미디어 디렉터", "이미지 리소스와 영상 장면 및 자막을 기획한다."))
        if aid == "producer":
            prompt = "제공된 장면의 자막으로 실제 WebVTT 콘텐츠를 제작한다."
        result.append(dict(id=aid, name=name, role=ROLE_SCOPES[aid],
                           prompt=prompt, provider="local-rules", model="editorial-v1", tools=[tool],
                           permissions=["read:"+k for k in knowledge], knowledge=list(knowledge),
                           inputSchema=copy.deepcopy(INPUT), outputSchema=copy.deepcopy(schema),
                           criteria=[criterion], dependencies=list(deps)))
    return result


def plan_for(targets=None):
    targets = list(SPECS) if targets is None else targets
    if not isinstance(targets, (list, tuple)) or any(not isinstance(t, str) or t not in SPECS for t in targets):
        raise CatalogError("알 수 없는 실행 대상입니다.")
    selected = set()
    def add(aid):
        if aid not in selected:
            selected.add(aid)
            for dependency in SPECS[aid][1]:
                add(dependency)
    for target in targets:
        add(target)
    return [{"agentId": aid, "dependencies": list(spec[1])} for aid, spec in SPECS.items() if aid in selected]


def validate_schema(schema, value):
    try:
        Draft202012Validator.check_schema(schema)
        errors = list(Draft202012Validator(schema).iter_errors(value))
    except Exception as exc:
        raise CatalogError("유효하지 않은 JSON 스키마입니다.") from exc
    if errors:
        field = ".".join(map(str, errors[0].absolute_path)) or "root"
        raise CatalogError(f"JSON 스키마 검증 실패 ({field}, {errors[0].validator})")


def check_contract(schema, depth=0):
    """Limit editable schemas to local structural keywords; no resolvers or executable patterns."""
    allowed = {"type", "properties", "items", "required", "additionalProperties", "minimum", "maximum",
               "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties", "enum",
               "const", "description", "title"}
    if depth > 10 or not isinstance(schema, dict) or not set(schema) <= allowed:
        raise CatalogError("지원하지 않는 JSON 스키마 구문입니다.")
    properties = schema.get("properties", {})
    if not isinstance(properties, dict) or len(properties) > 128:
        raise CatalogError("JSON 스키마 속성을 확인하세요.")
    for child in properties.values():
        check_contract(child, depth+1)
    if "items" in schema:
        check_contract(schema["items"], depth+1)
    if "additionalProperties" in schema and type(schema["additionalProperties"]) is not bool:
        raise CatalogError("additionalProperties는 참 또는 거짓이어야 합니다.")


def validate_config(config):
    if not isinstance(config, dict) or config.get("id") not in SPECS:
        raise CatalogError("알 수 없는 에이전트입니다.")
    aid = config["id"]
    tool, deps, knowledge, schema, criterion = SPECS[aid]
    for field, allowed in (("tools", [tool]), ("knowledge", knowledge), ("permissions", ["read:"+k for k in knowledge])):
        values = config.get(field)
        if not isinstance(values, list) or any(not isinstance(v, str) or v not in allowed for v in values):
            raise CatalogError("역할에서 허용하지 않는 설정: "+field)
    configured = config.get("dependencies")
    if (not isinstance(configured, list) or any(not isinstance(d, str) or d not in SPECS or d == aid for d in configured)
            or not set(deps).issubset(configured)):
        raise CatalogError("필수 의존성 및 선행 에이전트를 확인하세요.")
    for key in ("inputSchema", "outputSchema"):
        contract = config.get(key)
        if not isinstance(contract, dict) or len(json.dumps(contract)) > 50000 or contract.get("type") != "object":
            raise CatalogError("입출력 계약은 크기 제한 내의 객체 스키마여야 합니다.")
        check_contract(contract)
        try:
            Draft202012Validator.check_schema(contract)
        except Exception as exc:
            raise CatalogError("입출력 스키마 정의가 유효하지 않습니다.") from exc
    if config.get("provider") not in PROVIDERS:
        raise CatalogError("지원하지 않는 공급자입니다.")
    for field, maximum in (("name", 120), ("role", 1200), ("prompt", 6000), ("model", 200)):
        v = config.get(field)
        if (not isinstance(v, str) or not v.strip() or len(v) > maximum
                or field in ("name", "role") and any(ord(c) < 32 and c not in "\n\t" or ord(c) == 127 for c in v)):
            raise CatalogError("설정 값이 올바르지 않습니다: "+field)
    if config["provider"] == "local-rules" and config["model"] != "editorial-v1":
        raise CatalogError("로컬 도구 모델은 editorial-v1입니다.")
    criteria = config.get("criteria")
    if (not isinstance(criteria, list) or criterion not in criteria or len(criteria) > 3
            or any(c not in (criterion, "목표 입력 확인", "상품 ID 입력 확인") for c in criteria)
            or len(set(criteria)) != len(criteria)):
        raise CatalogError("역할 기본 기준에 목표 입력 확인 또는 상품 ID 입력 확인을 추가할 수 있습니다.")


_cache = {}


def connection_status(config):
    provider, model = config.get("provider"), config.get("model")
    def status(connected, ready, reason):
        return dict(connected=connected, ready=ready, reason=reason, provider=provider, model=model)
    if provider == "local-rules":
        return status(False, True, "로컬 도구 실행 · AI 모델 미연결")
    if provider == "gemini":
        try:
            providers.gemini_rates(model)
            if not config.get("maxCostMicros", 0):
                return status(False, False, "Gemini 유료 실행 예산 필요")
        except CatalogError as exc:
            return status(False, False, str(exc))
        return status(False, True, "Gemini 설정됨 · 연결 확인 전")
    if provider not in ("ollama-local", "llama-cpp-local"):
        return status(False, False, "모델 공급자 미연결")
    key = (provider, model, os.environ.get("YK_OLLAMA_URL"), os.environ.get("YK_LLAMA_CPP_URL"))
    now = time.monotonic()
    if key in _cache and now-_cache[key][0] < 20:
        return dict(_cache[key][1])
    try:
        providers.probe(config)
        result = status(True, True, "로컬 서버에서 모델 확인")
    except (CatalogError, ValueError, TypeError):
        result = status(False, False, "로컬 서버 또는 모델 미연결")
    if len(_cache) >= 128:
        _cache.clear()
    _cache[key] = (now, result)
    return dict(result)


def execute(config, inputs, upstream, context):
    validate_config(config)
    validate_schema(INPUT, inputs)
    if config["inputSchema"] != INPUT:
        validate_schema(config["inputSchema"], inputs)
    aid = config["id"]
    tool, deps, knowledge, schema, criterion = SPECS[aid]
    if tool not in config["tools"]:
        raise CatalogError("필수 역할 도구가 비활성화되었습니다.")
    if config["provider"] == "unconfigured":
        raise CatalogError("모델 공급자 미연결")
    data = {}
    for key in knowledge:
        if key in config["knowledge"] and "read:"+key in config["permissions"]:
            rows = context.get("knowledge", {}).get(key, [])
            data[key] = [r for r in rows if isinstance(r, dict) and r.get("id")]
    prior = {k: upstream[k] for k in deps if k in upstream}
    if aid == "director":
        plan = context["plan"] if "plan" in context else plan_for(context.get("agentIds"))
        output = {"plan": plan, "objective": agents.text(inputs.get("objective") or inputs.get("brief"))}
    else:
        output = getattr(agents, aid)(data, prior, inputs)
    usage = [0, 0]
    billing = None
    # The AI selects a priority among actual generated results, preserving the underlying evidence.
    priority = None
    review = None
    if config["provider"] != "local-rules":
        primary = next(iter(output.values()))
        editable = isinstance(primary, list) and bool(primary) and aid in EDIT_PROMPTS
        candidates = primary if isinstance(primary, list) and primary else [output]
        notes = {k: v["modelReview"] for k, v in prior.items() if v.get("modelReview")}
        brief = {k: inputs[k] for k in ("objective", "brief", "channel") if k in inputs}
        priority, review, edit, usage, billing = providers.select(config, candidates, context.get("limits", {}), notes, brief,
                                                         EDIT_PROMPTS[aid] if editable else "")
        if editable:
            try:
                apply_edit(aid, candidates[priority], edit)
            except CatalogError as exc:
                exc.billing = billing
                raise
        if aid in ("product", "market", "competitor", "customer", "psychologist", "strategist", "creative", "copy") and priority:
            candidates.insert(0, candidates.pop(priority))
    output["modelReview"] = review
    try:
        validate_schema(schema, output)
        if config["outputSchema"] != schema:
            validate_schema(config["outputSchema"], output)
    except CatalogError as exc:
        exc.billing = billing
        raise
    first = next(iter(output.values()))
    meets = bool(first)
    if aid == "producer":
        meets = bool(output["cueCount"])
    elif aid == "quality":
        meets = all(output["checks"].values())
    elif aid == "operator":
        meets = bool(output["channel"] and output["assetIdsForReview"] and output["reviewDecision"] == "직원 검수 대기")
    checks = {criterion: meets, "목표 입력 확인": bool(agents.text(inputs.get("objective") or inputs.get("brief"))),
              "상품 ID 입력 확인": bool(agents.text(inputs.get("productId")))}
    assessed = [{"criterion": c, "passed": checks[c]} for c in config["criteria"]]
    if aid == "copy":
        for d in output["drafts"]:
            f = d["fields"]
            assessed.extend([{"criterion": "제목 45자 이내", "passed": 0 < len(f["headline"]) <= 45},
                             {"criterion": "후킹과 본문 구분", "passed": f["hook"] != f["body"]},
                             {"criterion": "메시지 필드 완성", "passed": all(f[k].strip() for k in FIELDS)}])
    elif aid == "quality":
        assessed.extend({"criterion": k, "passed": v} for k,v in output["checks"].items())
    elif aid == "analyst":
        assessed.append({"criterion": "모든 제공 측정값 검증", "passed": bool(output["summaries"]) and not output["skippedIds"]})
    return {"output": output, "inputTokens": usage[0], "outputTokens": usage[1], "costMicros": billing["costMicros"] if billing else 0,
            "usageSource": billing["usageSource"] if billing else "local-no-api-cost",
            "quality": round(100*sum(bool(c["passed"]) for c in assessed)/len(assessed), 2), "qualityChecks": assessed,
            "priorityIndex": priority, "modelReview": review,
            "executionMode": "remote-model" if billing else "local-tools" if config["provider"] == "local-rules" else "local-model"}
