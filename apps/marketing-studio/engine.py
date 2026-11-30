"""Evidence-bound editorial jobs shared by the API and queue workers."""
import base64
import hashlib
import io
import re
import subprocess
from datetime import datetime, timezone
from urllib.parse import urlencode
from urllib.parse import urlsplit
from provider import get_provider
from security import fetch_public
from taxonomy import KINDS,CATALOG,APPROACHES,GUIDES,HOOKS,METHODS

ROLES = {
 "director":("총괄 디렉터","근거가 있는 브리프만 선별하고 누락된 요건을 기록한다."),
 "product":("상품 분석가","등록자가 제공한 가격·속성·이미지의 출처를 유지한다."),
 "market":("시장 조사원","시장 자료와 아직 확인할 질문을 구분한다."),
 "competitor":("경쟁사 광고 분석가","경쟁사 및 광고 자료의 표현 원리를 추출한다."),
 "customer":("고객 분석가","고객 원문과 출처를 보존하며 구매 판단 단서를 분류한다."),
 "psychologist":("소비자 심리 전문가","관찰된 구매 맥락에 맞는 설득 기제를 고른다."),
 "strategist":("마케팅 전략가","근거와 대상에 맞는 접근을 정하고 조합 중복을 피한다."),
 "creative":("크리에이티브 디렉터","서로 다른 장면과 디자인으로 아이디어를 구체화한다."),
 "copy":("카피라이터","등록된 상품 정보만 사용하고 효능·후기·인증을 추측하지 않는다."),
 "image":("이미지 디렉터","승인된 이미지와 광고 문구를 기준으로 장면을 구성한다."),
 "video":("영상 디렉터","확인된 설명으로 장면·자막·내레이션을 구성한다."),
 "producer":("소재 제작자","승인된 리소스와 제작 규격으로 미디어를 렌더링한다."),
 "quality":("품질 검수자","근거·표현·권리·중복을 점검하고 직원 승인으로 연결한다."),
 "operator":("광고 운영자","예산과 승인된 소재 버전을 확인한다."),
 "analyst":("데이터 분석가","표본 크기와 광고비 차감 후 공헌이익을 집계한다."),
 "learning":("학습 관리자","관찰된 조합의 성과와 탐색 비율을 다음 기획에 전달한다.")}
FIELDS = ("topic","core","hook","headline","subhead","body","cta","imageText","script","narration","captions","landing")
def schema(value):
    if isinstance(value,dict):
        return {"type":"object","properties":{k:schema(v) for k,v in value.items()},"required":list(value)}
    if isinstance(value,list):
        return {"type":"array","items":schema(value[0]) if value else {}}
    return {"type":{str:"string",int:"integer",float:"number",bool:"boolean",type(None):"null"}.get(type(value),"string")}

def now():
    return datetime.now(timezone.utc).isoformat()
def clean(value,limit=12000):
    return re.sub(r"[\x00-\x08\x0b-\x1f]"," ",str(value or "")).strip()[:limit]
def key(value):
    return hashlib.sha256(value.encode()).hexdigest()
def required(value,label):
    if not clean(value):
        raise ValueError(label+" 항목이 필요합니다.")
    return clean(value)
def find(ctx,collection,identifier):
    for row in ctx.list(collection):
        if str(row["id"])==str(identifier):
            return row
    raise ValueError(collection+" 항목을 찾을 수 없습니다.")
def related(ctx,coll,pid):
    return [r for r in ctx.list(coll) if str(r.get("productId"))==str(pid)]
def result(items):
    return {"items":items,"item":items[0] if items else None}
def collection(kind):
    if kind not in KINDS:
        raise ValueError("지원하지 않는 지식 분류입니다.")
    return "knowledge_"+kind
def seed(ctx):
    for k,labels in CATALOG.items():
        existing={r.get("title") for r in ctx.list(collection(k))}
        for label in labels:
            if label not in existing:
                approach=next((a for a in APPROACHES if label in METHODS[a] or label in HOOKS[a] or label==a),"")
                ctx.add(collection(k),dict(type=k,title=label,text=GUIDES.get(approach,KINDS[k]+" · "+label),approach=approach,status="approved",origin="editorial"))
    exists={r.get("key") for r in ctx.list("agents")}
    for k,(name,prompt) in ROLES.items():
        if k not in exists:
            ctx.add("agents",dict(key=k,title=name,name=name,prompt=prompt,model="editorial-v1",version="1.0",inputSchema={"type":"object"},outputSchema={"type":"object"}))
def get_knowledge(ctx):
    return [r for k in KINDS for r in ctx.list(collection(k))]
def record(ctx,role,action,inputs,output,model="editorial-v1",provider="offline-rules",error="",attempt=1):
    ctx.add("agent_runs",dict(role=role,roleName=ROLES[role][0],prompt=ROLES[role][1],version="1.0",model=model,provider=provider,cost=0,action=action,input=inputs,output=output,inputSchema=schema(inputs),outputSchema=schema(output),error=error,attempt=attempt,at=now()))
def choose(ctx,role,action,choices,context=None):
    provider=get_provider(ctx.settings)
    inputs={"candidates":choices,"context":context or {}}
    if not choices:
        return 0
    try:
        index=provider.choose(ROLES[role][1],choices,context)
    except Exception as exc:
        record(ctx,role,action,inputs,{"fallback":"offline-rules"},provider.model,provider.name,str(exc)[:400])
        record(ctx,role,action,inputs,{"index":0},attempt=2)
        return 0
    record(ctx,role,action,inputs,{"index":index},provider.model,provider.name)
    return index

RULES={
 "가격 인식":"가격 비용 비싸 저렴 예산 할인 price cost budget expensive",
 "구매 장애물":"걱정 망설 부담 어렵 복잡 제한 worry difficult barrier",
 "불만":"불만 불편 느리 고장 아쉽 싫 disappointing broken slow",
 "사용 상황":"언제 출근 업무 집에서 여행 사용 이용 during office when",
 "상품 선택 기준":"비교 기준 선택 중요 조건 compare criteria choose",
 "구매 동기":"때문 위해 필요 구매 이유 need because reason",
 "고객의 욕구":"원해 원하 싶 바란 바라 want wish prefer",
 "해결하고 싶은 문제":"해결 문제 번거 수고 trouble problem solve",
 "구매 결정 근거":"근거 인증 증빙 확인 설명서 proof evidence verified",
 "잠재 광고 주제":"궁금 문의 질문 알고싶 question how why"}
def sentences(text):
    return [x.strip()[:450] for x in re.split(r"(?<=[.!?。])\s+|[\n]+",text) if x.strip()]
def source_type(text):
    ranks=[(sum(t in text.lower() for t in tokens.split()),label) for label,tokens in RULES.items()]
    score,label=max(ranks,key=lambda r:r[0])
    return label if score else "참고 정보"
def import_research_seeds(ctx,pid,seeds):
    if not isinstance(seeds,list) or len(seeds)>5:
        raise ValueError("조사당 공개 자료는 최대 5개입니다.")
    for seed in seeds:
        if not isinstance(seed,dict) or seed.get("rightsConfirmed") is not True or seed.get("type") not in {"competitor","review","market","keyword"}:
            raise ValueError("각 조사 자료의 목적과 이용 권한을 확인하세요.")
    for index,seed in enumerate(seeds):
        ctx.progress(10+index*12)
        url=required(seed.get("url"),"자료 URL")
        document=fetch_public(url)
        body=document["text"]
        digest=key(body)
        sources=related(ctx,"sources",pid)
        old=next((row for row in sources if row.get("url")==url),None)
        fields=dict(productId=pid,url=url,title=clean(seed.get("title"),200) or url,type=seed["type"],origin="research-seed",
                    rightsConfirmed=True,text=body,fingerprint=digest,metadata=document.get("metadata",{}),checkedAt=now())
        if old:
            if old.get("fingerprint")!=digest:
                fields.update(previousFingerprint=old.get("fingerprint"),changedAt=now())
            ctx.update("sources",old["id"],fields)
        else: ctx.add("sources",fields)
def research(p,ctx):
    prod=find(ctx,"products",p.get("productId")); pid=prod["id"]
    import_research_seeds(ctx,pid,p.get("seeds",[]))
    info="\n".join(str(prod[k]) for k in ("description","usp","price","target") if prod.get(k))
    srcs=related(ctx,"sources",pid)
    product_source=next((r for r in srcs if r.get("origin")=="product-record"),None)
    if info:
        change=dict(text=info,fingerprint=key(info),type="product",title=label_of(prod)+" 등록 정보",productId=pid,origin="product-record",rightsConfirmed=True)
        if not product_source:
            ctx.add("sources",change)
        elif product_source.get("text")!=info:
            ctx.update("sources",product_source["id"],{**change,"previousFingerprint":product_source.get("fingerprint"),"changedAt":now()})
    srcs=related(ctx,"sources",pid)
    query=label_of(prod)
    summary={"productId":pid,"name":query,"category":prod.get("category"),"price":prod.get("price"),"usp":prod.get("usp"),
             "images":[prod[k] for k in ("imageId","imageUrl") if prod.get(k)],"sourceIds":[r["id"] for r in srcs],
             "researchLinks":{"meta":"https://www.facebook.com/ads/library/?"+urlencode({"q":query,"ad_type":"all","country":"ALL"}),
                              "google":"https://adstransparency.google.com/?"+urlencode({"region":"anywhere","query":query})},
             "externalSearch":"manual","reviewedAt":now()}
    summary["findings"]=[]
    for role,types in (("market",{"market","keyword","시장","검색어"}),("competitor",{"competitor","ad","경쟁사","광고"}),("customer",{"review","inquiry","리뷰","문의"})):
        rows=[r for r in srcs if r.get("type") in types and r.get("rightsConfirmed") is True]
        if rows:
            observations=[]
            for row in rows:
                quotes=sentences(clean(row.get("text")))
                quotes.sort(key=lambda line:source_type(line)=="참고 정보")
                for quote in quotes[:3]:
                    observations.append(dict(role=role,sourceId=row["id"],url=row.get("url",""),theme=source_type(quote),quote=quote))
            summary["findings"].extend(observations)
            record(ctx,role,"research",{"sourceIds":[r["id"] for r in rows]},{"observations":observations})
    saved=ctx.update("products",pid,{"research":summary})
    record(ctx,"product","research",{"productId":pid},summary)
    return result([saved])
def label_of(prod):
    return clean(prod.get("name") or prod.get("title"),200)
def extract(p,ctx):
    prod=find(ctx,"products",p.get("productId")); pid=prod["id"]
    srcs=related(ctx,"sources",pid)
    grouped={}
    for r in srcs:
        if r.get("rightsConfirmed") is not True:
            continue
        for line in sentences(clean(r.get("text")))[:25]:
            normalized=re.sub(r"[\W_]","",line.casefold())
            if not normalized: continue
            # Collapse identical evidence across duplicate URLs and manual reimports.
            item=grouped.setdefault(normalized,{"text":line,"sources":{},"origins":set()})
            item["sources"][r["id"]]=line
            item["origins"].add(r.get("url") or key(clean(r.get("text")).casefold()))
    existing={r.get("fingerprint"):r for r in related(ctx,"insights",pid)}
    rows=[]
    for norm,v in list(grouped.items())[:100]:
        count=len(v["origins"])
        fields=dict(productId=pid,title=v["text"][:65],type=source_type(v["text"]),text=v["text"],sourceIds=list(v["sources"]),evidenceCount=count,
                    confidence=round(min(.89,.46+.13*(count-1)),2),extractedAt=now(),fingerprint=key(norm),
                    evidence=[{"sourceId":i,"quote":q} for i,q in v["sources"].items()],status="active")
        old=existing.get(fields["fingerprint"])
        if old and old.get("editedAt"):
            fields.update(text=old["text"],title=old["title"])
        rows.append(ctx.update("insights",old["id"],fields) if old else ctx.add("insights",fields))
    retained={r["id"] for r in rows}
    for old in existing.values():
        if old["id"] not in retained and old.get("status")!="stale":
            ctx.update("insights",old["id"],{"status":"stale"})
    record(ctx,"customer","extract-insights",{"sourceIds":[r["id"] for r in srcs]},{"resultIds":[r["id"] for r in rows]})
    return result(rows)
def reference_visual(ctx,media):
    if not media: return None
    filename=media.get("filename","")
    if not re.fullmatch(r"[0-9a-f]{32}\.(?:png|jpg|jpeg|mp4)",filename):
        raise ValueError("등록된 이미지 또는 영상 파일을 확인하세요.")
    path=ctx.files/filename
    if not path.is_file() or path.is_symlink():
        raise ValueError("레퍼런스 파일을 읽을 수 없습니다.")
    if filename.endswith(".mp4"):
        from production import ffmpeg
        frame=subprocess.run([ffmpeg(),"-v","error","-nostdin","-i",str(path),"-frames:v","1",
            "-vf","scale=640:640:force_original_aspect_ratio=decrease","-f","image2pipe","-vcodec","mjpeg","-"],
            check=True,timeout=15,capture_output=True).stdout
        return base64.b64encode(frame).decode("ascii")
    from PIL import Image
    with Image.open(path) as im:
        im.thumbnail((640,640))
        out=io.BytesIO()
        im.convert("RGB").save(out,"JPEG",quality=82)
    return base64.b64encode(out.getvalue()).decode("ascii")

def reference(p,ctx):
    title=required(p.get("title"),"제목"); desc=required(p.get("text"),"표현 방식 설명")
    if p.get("rightsConfirmed") is not True: raise ValueError("레퍼런스 이용 권한을 확인하세요.")
    media_type=p.get("mediaType") or "link"
    if media_type not in {"link","image","video"}: raise ValueError("레퍼런스 형식을 확인하세요.")
    url=clean(p.get("url"))
    if url:
        parsed=urlsplit(url)
        if parsed.scheme not in {"http","https"} or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("HTTP 또는 HTTPS 레퍼런스 주소를 입력하세요.")
    pid=p.get("productId")
    if pid: find(ctx,"products",pid)
    asset_id=p.get("assetId")
    media=None
    if asset_id:
        asset=find(ctx,"assets",asset_id)
        if asset["productId"]!=pid: raise ValueError("같은 상품에서 만든 소재를 선택하세요.")
        media=asset
        media_type="video" if asset.get("type")=="video" else "image"
    media_id=p.get("mediaId")
    if media_id:
        upload=find(ctx,"uploads",media_id)
        if upload.get("rightsConfirmed") is not True: raise ValueError("파일 이용 권한을 확인하세요.")
        if pid and upload.get("productId")!=pid: raise ValueError("같은 상품의 첨부 자료를 선택하세요.")
        if not media: media=upload
    fingerprint=key(repr((pid,title.casefold(),desc.casefold(),url,asset_id,media_id)))
    prev=next((r for r in ctx.list("references") if r.get("fingerprint")==fingerprint),None)
    if prev:
        linked=next((r for r in ctx.list(collection("methods")) if r.get("referenceId")==prev["id"]),None)
        return {**result([prev]),"candidate":linked}
    ref=ctx.add("references",dict(title=title,text=desc,url=url,mediaId=media_id,mediaType=media_type,assetId=asset_id,productId=pid,rightsConfirmed=True,fingerprint=fingerprint))
    groups=[("비교","비교 가격 대조 comparison"),("교육","순서 단계 방법 tutorial"),("스토리","이야기 장면 여정 story"),("증명","근거 증거 확인 proof"),("참여","질문 투표 참여 poll"),("시각 설명","그림 도해 사진 확대 visual")]
    matches=sorted(groups,key=lambda x:-sum(t in desc.lower() for t in x[1].split()))
    a=matches[0][0]
    method=next((m for m in METHODS[a] if any(w in desc for w in m.split())),METHODS[a][0])
    ctx.add(collection("references"),dict(title=title,text=desc,type="references",referenceId=ref["id"],status="approved",origin="reference"))
    mechanisms=[("질문","도입 질문"),("가격","비용 조건"),("단계","단계별 점검"),("사진","사진 근거"),("인터뷰","발화 맥락"),
                ("전후","전후 조건"),("투표","선택지 응답"),("확대","부분 관찰"),("자막","자막 요약"),("예외","예외 조건")]
    cues=[label for token,label in mechanisms if token in desc][:2]
    pattern=" → ".join([*cues,method]) if cues else method
    analysis=dict(approach=a,title=pattern+" 적용안",steps=[*cues,method,"근거와 다음 행동 연결"],
                  conditions=[GUIDES[a],"원본과 같은 맥락을 확인할 자료가 있을 때 사용한다."],
                  evidenceQuote=desc[:450],visualObservation="")
    adapter=get_provider(ctx.settings)
    model_name,provider_name="editorial-v1","offline-rules"
    inputs=dict(referenceId=ref["id"],description=desc[:600],mediaId=media.get("id") if media else None)
    attempt=1
    if hasattr(adapter,"analyze_reference"):
        try:
            analysis=adapter.analyze_reference(ROLES["competitor"][1],desc,APPROACHES,reference_visual(ctx,media))
            model_name,provider_name=adapter.model,adapter.name
        except Exception as exc:
            record(ctx,"competitor","add-reference",inputs,{"fallback":"offline-rules"},adapter.model,adapter.name,str(exc)[:400])
            attempt=2
    candidate=ctx.add(collection("methods"),dict(type="methods",**analysis,
                     text=" → ".join(analysis["steps"])+" / "+" ".join(analysis["conditions"]),
                     sourceDescription=desc[:600],status="candidate",origin="reference",referenceId=ref["id"],model=model_name,provider=provider_name))
    record(ctx,"competitor","add-reference",inputs,{"candidateId":candidate["id"],**analysis},model_name,provider_name,attempt=attempt)
    return {"item":ref,"items":[ref],"candidate":candidate}
def knowledge(p,ctx,review=False):
    if review:
        k=next((r for r in get_knowledge(ctx) if str(r["id"])==str(p.get("id")) and r.get("status")=="candidate"),None)
        if not k or p.get("status") not in {"approved","rejected"}: raise ValueError("검토 후보와 처리 상태를 확인하세요.")
        updates={field:required(p[field],field) for field in ("title","text") if field in p}
        return result([ctx.update(collection(k["type"]),k["id"],{**updates,"status":p["status"],"reviewedAt":now(),"reviewer":ctx.user.get("id")})])
    kind=p.get("type"); table=collection(kind); title=required(p.get("title"),"이름")
    if any(r.get("title")==title for r in ctx.list(table)): raise ValueError("이미 등록된 분류입니다.")
    return result([ctx.add(table,dict(type=kind,title=title,text=required(p.get("text"),"설명"),status="candidate",origin="staff"))])
def semantic_signature(d):
    return "|".join(str(d.get(k,"")).casefold() for k in ("target","insight","method","hook","structure","expression","design"))
def similar(a,b):
    # Compare meaning-bearing dimensions with synonyms represented by catalog concepts.
    weights={"target":.05,"insight":.14,"approach":.11,"method":.22,"psychology":.1,"hook":.12,"structure":.06,"expression":.12,"design":.08}
    return sum(w for k,w in weights.items() if a.get(k)==b.get(k))>=.84

def generate_plans(p,ctx):
    prod=find(ctx,"products",p.get("productId")); pid=prod["id"]
    n=int(p.get("count",10))
    if not 1<=n<=40: raise ValueError("기획 수는 1~40개여야 합니다.")
    research(p,ctx)
    insights=extract(p,ctx)["items"]
    if not insights: raise ValueError("사용 권한을 확인한 리서치 원문을 먼저 등록하세요.")
    customer_sources={r["id"] for r in related(ctx,"sources",pid) if r.get("type") not in {"product","상품"}}
    insights.sort(key=lambda r:(bool(customer_sources.intersection(r["sourceIds"])),r["confidence"]),reverse=True)
    existing=related(ctx,"plans",pid); seen=[r.get("dimensions",{}) for r in existing]
    latest=sorted(reversed(related(ctx,"learning",pid)),key=lambda r:r.get("analyzedAt",""),reverse=True)
    winners=(latest[0].get("winnerDimensions",[]) if latest else [])
    ratio=float(ctx.settings.get("exploitationRatio",100-float(ctx.settings.get("explorePercent",30))))
    ratio=min(1,max(0,ratio/100))
    offset=int(key(str(pid))[:8],16)+len(existing)
    priorities={"가격 인식":"가치 산정","구매 장애물":"반론 검토","불만":"문제 해결","사용 상황":"맥락 체험","상품 선택 기준":"비교","고객의 욕구":"공감","구매 결정 근거":"증명"}
    preferred=list(dict.fromkeys(priorities[r["type"]] for r in insights if r["type"] in priorities))
    first=preferred[0] if preferred else "정보"
    record(ctx,"director","generate-plans",{"productId":pid,"requested":n},{"eligibleInsightIds":[r["id"] for r in insights]})
    starts=list(dict.fromkeys([first,*preferred,*APPROACHES]))
    idx=choose(ctx,"strategist","generate-plans",starts,{"product":label_of(prod),"usp":clean(prod.get("usp"),240),"evidence":[r["text"][:200] for r in insights[:5]]})
    starts=starts[idx:]+starts[:idx]
    custom=[r for r in ctx.list(collection("methods")) if r.get("origin")!="editorial" and r.get("status")=="approved"]
    output=[]
    for turn in range(n*50):
        i=len(output)
        if i>=n: break
        s=insights[(i+turn//n)%len(insights)]
        basis=winners[i%len(winners)] if winners and i<round(n*ratio) else {}
        a=basis.get("approach",starts[(turn+len(existing))%len(starts)])
        if a not in METHODS: a=first
        seq=offset+turn*7+turn//len(starts)
        def pick(kind,step=1):
            return CATALOG[kind][(seq*step+i)%len(CATALOG[kind])]
        # Diagrams, text and document-based briefs are feasible without physical product imagery.
        has_images=bool(prod.get("imageId") or prod.get("imageUrl") or prod.get("images"))
        expression_kind="images" if turn%2==0 else "videos"
        expressions=CATALOG[expression_kind]
        if not has_images:
            expressions=expressions[20:] if expression_kind=="images" else expressions[21:]
        methods=METHODS[a]+[r["title"] for r in custom if r.get("approach",a)==a]
        target=clean(prod.get("target"),160) or (label_of(prod)+" 선택을 검토하는 고객")
        motives={"가격 인식":"예산 관리","구매 장애물":"위험 감소","불만":"불편 해소","사용 상황":"과정 이해","상품 선택 기준":"대안 비교","고객의 욕구":"선호 표현","구매 결정 근거":"정보 확인","해결하고 싶은 문제":"불편 해소"}
        dimensions=dict(target=target,insight=s["text"],motive=motives.get(s["type"],"정보 확인"),usp=clean(prod.get("usp") or prod.get("description") or label_of(prod),230),approach=a,
            method=basis.get("method") or methods[seq%len(methods)],psychology=basis.get("psychology") or pick("psychology"),hook=HOOKS[a][seq%len(HOOKS[a])],structure=pick("structures",3),
            expression=expressions[(seq+i)%len(expressions)],design=pick("designs",5),cta=pick("ctas"),awareness=pick("awareness"),situation=pick("situations"))
        if any(similar(dimensions,other) for other in seen): continue
        title=f"{label_of(prod)} · {dimensions['method']}"
        product_evidence=[r["id"] for r in related(ctx,"sources",pid) if r.get("origin")=="product-record"]
        fields=dict(title=title,productId=pid,insightId=s["id"],sourceIds=list(dict.fromkeys(s["sourceIds"]+product_evidence)),dimensions=dimensions,guide=GUIDES[a],
                    facts=[line for k in ("usp","description") for line in sentences(clean(prod.get(k),900))],
                    hypothesis=f"{target}의 검토 주제 «{s['text'][:100]}»에 대해 {dimensions['method']} 방식을 적용한다. {GUIDES[a]}",
                    strategyMode="exploit" if basis else "explore",fingerprint=key(semantic_signature(dimensions)),version=1,status="draft")
        output.append(ctx.add("plans",fields)); seen.append(dimensions)
    if len(output)!=n: raise ValueError("서로 다른 기획을 충분히 만들 근거를 추가하세요.")
    for role in ("psychologist","creative"):
        record(ctx,role,"generate-plans",{"productId":pid},{"resultIds":[r["id"] for r in output]})
    return result(output)

def message(p,ctx,edit=False):
    old=find(ctx,"messages",p["messageId"]) if p.get("messageId") else None
    plan=find(ctx,"plans",old["planId"] if old else p.get("planId"))
    prod=find(ctx,"products",plan["productId"]); d=plan["dimensions"]; name=label_of(prod)
    version=int(old.get("version",0))+1 if old else 1
    provider_name,model=("staff-edit","manual") if edit else ("offline-rules","editorial-v1")
    if edit:
        incoming=p.get("fields")
        if not old or not isinstance(incoming,dict) or not incoming or set(incoming)-set(FIELDS):
            raise ValueError("메시지와 편집할 필드를 확인하세요.")
        fields={**old["fields"],**{k:required(v,k) for k,v in incoming.items()}}
    else:
        source_facts=plan.get("facts")
        if source_facts is None:
            source_facts=[line for k in ("usp","description") for line in sentences(clean(prod.get(k),900))]
        fact=source_facts[(version-1)%len(source_facts)] if source_facts else name
        # Never repeat a customer quote as a product attribute.
        meth=d["method"]; a=d["approach"]; hooks=HOOKS.get(a,[d["hook"]])
        hook=hooks[(hooks.index(d["hook"])+version-1)%len(hooks)] if d["hook"] in hooks else d["hook"]
        cta=CATALOG["ctas"][(CATALOG["ctas"].index(d["cta"])+version-1)%len(CATALOG["ctas"])]
        focus=[f"{name} 선택 전에 살펴볼 정보",f"{name}에 관해 더 확인하고 싶은 점",f"{name} 검토를 위한 메모"][(version-1)%3]
        frames=[f"{name} 안내에서 확인할 내용입니다.",f"{name} 설명을 함께 살펴보세요.",f"{name}의 등록 정보를 읽어 보세요."]
        intro=frames[(version-1)%len(frames)]
        fields=dict(topic=focus+" · "+meth,core=intro+" "+fact,hook=hook,headline=focus,subhead=hook+" "+intro,
                    body=hook+"\n"+intro+" "+fact+"\n"+cta,cta=cta,imageText=focus+"\n"+hook,
                    script="1. "+hook+"\n2. "+fact+"\n3. "+cta,narration=hook+" "+intro+" "+fact+" "+cta,
                    captions=hook+"\n"+fact+"\n"+cta,landing=focus+"\n"+intro+" "+fact+"\n"+cta)
        field=p.get("field")
        if field and (not old or field not in FIELDS):
            raise ValueError("기존 메시지와 재생성 필드를 확인하세요.")
        adapter=get_provider(ctx.settings)
        attempt=1
        if hasattr(adapter,"compose"):
            choices={k:[v] for k,v in fields.items() if not field or k==field}
            alternates=dict(topic=focus,core=fact,hook=hooks[version%len(hooks)],headline=name+" · "+meth,subhead=intro,
                body=fact+"\n"+hook+"\n"+cta,cta=d["cta"],imageText=name+"\n"+hook,script=hook+"\n"+intro+" "+fact+"\n"+cta,
                narration=intro+" "+fact+" "+hook,captions=focus+"\n"+fact+"\n"+cta,landing=hook+"\n"+fact+"\n"+cta)
            for k in choices: choices[k].append(alternates[k])
            try:
                fields.update(adapter.compose(ROLES["copy"][1],choices))
                provider_name,model=adapter.name,adapter.model
            except Exception as exc:
                record(ctx,"copy","generate-message",{"planId":plan["id"]},{"fallback":"offline-rules"},adapter.model,adapter.name,str(exc)[:400])
                attempt=2

        if field:
            if fields[field]==old["fields"].get(field):
                fields[field]=fields[field]+" "+hook
            fields={**old["fields"],field:fields[field]}
    data=dict(planId=plan["id"],productId=prod["id"],title=fields["headline"],fields=fields,sourceIds=plan["sourceIds"],version=version,provider=provider_name,model=model,
              versions=(old.get("versions",[])+[{"version":old["version"],"fields":old["fields"]}] if old else []),status="draft")
    row=ctx.update("messages",old["id"],data) if old else ctx.add("messages",data)
    record(ctx,"copy","edit-message" if edit else "generate-message",{"planId":plan["id"],"sourceIds":plan["sourceIds"]},{"resultIds":[row["id"]],"version":version},model=model,provider=provider_name,attempt=1 if edit else attempt)
    return result([row])

def learn(p,ctx):
    pid=find(ctx,"products",p.get("productId"))["id"]
    assets={r["id"]:r for r in related(ctx,"assets",pid)}
    campaigns={r["id"]:r for r in ctx.list("campaigns") if r.get("assetId") in assets}
    plans={r["id"]:r for r in related(ctx,"plans",pid)}
    totals={}
    for m in ctx.list("metrics"):
        camp=campaigns.get(m.get("campaignId"),{})
        asset=assets.get(m.get("assetId") or camp.get("assetId"),{})
        plan=asset.get("planId")
        if plan not in plans: continue
        vals=totals.setdefault(plan,dict(impressions=0,clicks=0,conversions=0,contribution=0))
        for k in vals: vals[k]+=float(m.get(k,0) or 0)
    threshold=int(ctx.settings.get("minImpressions",1000))
    eligible=[(pid,v) for pid,v in totals.items() if v["impressions"]>=threshold and v["clicks"]>=10 and v["conversions"]>=3]
    ranked=sorted(eligible,key=lambda item:item[1]["contribution"],reverse=True)
    winners=[(k,v) for k,v in ranked if v["contribution"]>0][:3]
    messages={m["id"]:m for m in related(ctx,"messages",pid)}
    rows=[]
    for plan_id,values in winners:
        used_assets={m.get("assetId") or campaigns.get(m.get("campaignId"),{}).get("assetId") for m in ctx.list("metrics")}
        creatives=[]
        for asset_id in sorted(used_assets & assets.keys()):
            asset=assets[asset_id]
            if asset.get("planId")!=plan_id: continue
            message=messages.get(asset.get("messageId"),{})
            versions=[message,*message.get("versions",[])]
            snapshot=next((m.get("fields",{}) for m in versions if m.get("version")==asset.get("messageVersion")),{})
            creatives.append({"assetId":asset_id,"messageVersion":asset.get("messageVersion"),"topic":snapshot.get("topic"),"headline":snapshot.get("headline")})
        rows.append({"planId":plan_id,**values,"dimensions":plans[plan_id]["dimensions"],"creatives":creatives})
    saved=ctx.add("learning",dict(productId=pid,title="성과 기반 전략 분석",status="learned" if winners else ("no-winner" if eligible else "insufficient"),
        winnerDimensions=[r["dimensions"] for r in rows],winners=rows,observations=totals,analyzedAt=now(),minImpressions=threshold,
        reason="광고비 차감 후 공헌이익 기준" if eligible else f"기획별 노출 {threshold}회·클릭 10회·전환 3회 필요"))
    for role in ("analyst","learning"): record(ctx,role,"learn",{"productId":pid},{"resultIds":[saved["id"]],"status":saved["status"]})
    return result([saved])
def run(action,p,ctx):
    action={"research.run":"research","insight.extract":"extract-insights","plan.generate":"generate-plans","message.generate":"generate-message","message.edit":"edit-message","reference.add":"add-reference","knowledge.review":"review-knowledge","learning.run":"learn"}.get(action,action)
    actions={"research":research,"extract-insights":extract,"generate-plans":generate_plans,"generate-message":message,"add-reference":reference,"learn":learn,"add-knowledge":knowledge}
    if action in actions: return actions[action](p,ctx)
    if action=="edit-message": return message(p,ctx,True)
    if action=="review-knowledge": return knowledge(p,ctx,True)
    if action in ("edit-insight","edit-plan","edit-source"):
        table={"edit-insight":"insights","edit-plan":"plans","edit-source":"sources"}[action]
        row=find(ctx,table,p.get("id")); allowed=["title"] if table=="plans" else ["text","title"]
        if table=="sources" and row.get("origin")=="product-record":
            raise ValueError("자동 생성한 상품 등록 정보입니다. 추가 근거는 별도 자료로 등록하세요.")
        changes={k:required(p[k],k) for k in allowed if k in p}
        if not changes: raise ValueError("변경할 내용을 입력하세요.")
        if table=="sources":
            changes.update(previousFingerprint=row.get("fingerprint"),fingerprint=key(changes.get("text",row.get("text",""))),changedAt=now())
        if table=="insights": changes["editedAt"]=now()
        return result([ctx.update(table,row["id"],changes)])
    raise ValueError("지원하지 않는 도메인 작업입니다.")
