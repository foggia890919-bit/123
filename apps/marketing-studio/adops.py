"""Staff approvals, validation-only ad requests, and measured campaign outcomes."""
import hashlib
import json
import math
import os
from decimal import Decimal
import re
import urllib.error
import urllib.parse
import urllib.request
from datetime import date

from engine import find, record
from platform_store import now, require


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def validation_http(request):
    """Only callers constructing fixed validation and read operations use this transport."""
    target=urllib.request.Request(request["url"],data=request["body"],headers=request["headers"],method=request.get("method","POST"))
    try:
        with urllib.request.build_opener(NoRedirect()).open(target,timeout=10) as response:
            return json.loads(response.read(128000))
    except urllib.error.HTTPError as exc:
        raise ValueError(f"광고 매체 요청 오류 (HTTP {exc.code})") from None
    except (OSError, ValueError):
        raise ValueError("광고 매체 응답을 읽을 수 없습니다.") from None


def mock_transport(request):
    return {"validated":True,"mode":"mock","operation":"campaign.create"}


def validation_request(channel,title,budget,account,version,token="",developer_token=""):
    """Build a paused campaign shell in a KRW account, excluding any publish operation."""
    require(re.fullmatch(r"[0-9]{1,20}",account),"광고 계정 ID를 확인하세요.")
    headers={"Authorization":"Bearer "+token}
    if channel=="meta":
        require(re.fullmatch(r"v[0-9]{1,2}\.[0-9]",version),"Meta API 버전을 확인하세요.")
        payload={"name":title,"objective":"OUTCOME_TRAFFIC","status":"PAUSED","special_ad_categories":"[]",
                 "execution_options":'["validate_only"]',"buying_type":"AUCTION"}
        url=f"https://graph.facebook.com/{version}/act_{account}/campaigns"
        headers["Content-Type"]="application/x-www-form-urlencoded"
        body=urllib.parse.urlencode(payload).encode()
    else:
        require(channel=="google" and re.fullmatch(r"v[0-9]{1,2}",version),"Google Ads API 버전을 확인하세요.")
        resource=f"customers/{account}/campaignBudgets/-1"
        payload={"validateOnly":True,"mutateOperations":[
            {"campaignBudgetOperation":{"create":{"resourceName":resource,"name":title+" 예산",
                "amountMicros":str(budget*1000000),"deliveryMethod":"STANDARD","explicitlyShared":False}}},
            {"campaignOperation":{"create":{"name":title,"status":"PAUSED","advertisingChannelType":"DISPLAY",
                "campaignBudget":resource,"manualCpc":{},"containsEuPoliticalAdvertising":"DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING"}}}]}
        url=f"https://googleads.googleapis.com/{version}/customers/{account}/googleAds:mutate"
        headers.update({"developer-token":developer_token,"Content-Type":"application/json"})
        body=json.dumps(payload).encode()
    return {"url":url,"headers":headers,"body":body,"payload":payload}


def validate_campaign(channel,title,budget,account,version,transport=mock_transport,token="",developer_token=""):
    request=validation_request(channel,title,budget,account,version,token,developer_token)
    response=transport(request)
    require(isinstance(response,dict) and not response.get("error"),"매체가 검증 요청을 거절했습니다.")
    return request["payload"],response


def remote_operation(action,p,ctx):
    campaign=find(ctx,"campaigns",p.get("campaignId"))
    channel=campaign["channel"]
    prefix="STUDIO_"+channel.upper()+"_"
    require(os.environ.get(prefix+"ENABLED")=="1","관리자가 매체 연결을 설정해야 합니다.")
    account=os.environ.get(prefix+"ACCOUNT","")
    token=os.environ.get(prefix+"TOKEN","")
    developer=os.environ.get(prefix+"DEVELOPER_TOKEN","")
    require(token and (channel=="meta" or developer),"매체 인증 설정을 확인하세요.")
    req=validation_request(channel,campaign["title"],campaign["budget"],account,
        os.environ.get(prefix+"VERSION",""),token,developer)
    if channel=="google" and os.environ.get(prefix+"LOGIN_CUSTOMER"):
        manager=os.environ[prefix+"LOGIN_CUSTOMER"]
        require(re.fullmatch(r"[0-9]{10}",manager),"관리 계정 ID를 확인하세요.")
        req["headers"]["login-customer-id"]=manager
    if action=="campaign.validate":
        asset=find(ctx,"assets",campaign["assetId"])
        _,digest=references(ctx,asset)
        review=find(ctx,"reviews",campaign["reviewId"])
        require(not ctx.settings.get("emergencyStop") and campaign.get("status")=="prepared" and
                asset.get("status")=="approved" and asset.get("reviewId")==review["id"] and
                review["evidenceHash"]==digest and campaign["assetVersion"]==asset.get("version",1) and
                sum(c["budget"] for c in ctx.list("campaigns") if c.get("status")!="stale")<=ctx.settings["budgetCap"],
                "승인 상태 또는 예산을 다시 확인하세요.")
        response=validation_http(req)
        require(isinstance(response,dict) and not response.get("error"),"매체 검증에 실패했습니다.")
        scope=["campaign"]
        package=campaign.get("registration",{})
        if channel=="google" and package.get("ready"):
            require(package["accountId"]==account,"등록 패키지와 연결한 계정이 다릅니다.")
            operation=package["requests"][0]
            require(operation["operation"]=="adGroupAd.validate" and operation["payload"].get("validateOnly") is True,
                    "검증 전용 소재 요청이 필요합니다.")
            ad_request=req|{"url":req["url"].replace("googleAds:mutate","adGroupAds:mutate"),
                            "body":json.dumps(operation["payload"]).encode(),"payload":operation["payload"]}
            response=validation_http(ad_request)
            require(isinstance(response,dict) and not response.get("error"),"매체 소재 검증에 실패했습니다.")
            scope.append("adGroupAd")
        return {"item":ctx.update("campaigns",campaign["id"],{"remoteValidatedAt":now(),"remoteValidatedScope":scope}),"validated":True,"scope":scope}
    ad=str(p.get("externalAdId") or "")
    require(re.fullmatch(r"[0-9]{1,20}",ad) and campaign.get("externalAdId",ad)==ad,"연결할 매체 광고 ID를 확인하세요.")
    period=date.fromisoformat(str(p.get("period") or "")).isoformat()
    if channel=="meta":
        params={"fields":"account_id,account_currency,ad_id,impressions,clicks,spend","level":"ad",
                "time_range":json.dumps({"since":period,"until":period})}
        req.update(method="GET",body=None,url=req["url"].split("/act_")[0]+"/"+ad+"/insights?"+urllib.parse.urlencode(params))
        rows=validation_http(req).get("data",[])
        require(len(rows)==1 and rows[0].get("account_id")==account and rows[0].get("ad_id")==ad and
                rows[0].get("account_currency")=="KRW","해당 날짜의 원화 계정 광고 실적을 확인하세요.")
        row=rows[0]
        spend=Decimal(str(row["spend"]))
    else:
        query=("SELECT customer.currency_code, ad_group_ad.ad.id, metrics.clicks, metrics.impressions, metrics.cost_micros "
               f"FROM ad_group_ad WHERE ad_group_ad.ad.id = {ad} AND segments.date = '{period}'")
        req.update(url=req["url"].replace("googleAds:mutate","googleAds:search"),body=json.dumps({"query":query}).encode())
        rows=validation_http(req).get("results",[])
        require(len(rows)==1 and rows[0].get("customer",{}).get("currencyCode")=="KRW","해당 날짜의 원화 광고 실적을 확인하세요.")
        row=rows[0]["metrics"]
        spend=Decimal(str(row.get("costMicros",0)))/1000000
    metrics={"impressions":int(row.get("impressions",0)),"clicks":int(row.get("clicks",0)),"spend":round(spend)}
    ctx.update("campaigns",campaign["id"],{"externalAdId":ad,"lastReadAt":now()})
    return {"metrics":metrics,"period":period,"campaignId":campaign["id"]}


def references(ctx,asset):
    msg=find(ctx,"messages",asset.get("messageId"))
    pid=asset.get("productId")
    find(ctx,"products",pid)
    require(pid==msg.get("productId") and msg.get("version",1)==asset.get("messageVersion"),"메시지가 변경되었습니다. 소재를 다시 제작하세요.")
    source_ids=msg.get("sourceIds") or []
    require(source_ids,"연결된 상품 근거가 없습니다.")
    sources=[find(ctx,"sources",i) for i in source_ids]
    require(all(s.get("productId")==pid and s.get("rightsConfirmed") is True and s.get("text") for s in sources),"근거와 사용 권한을 확인하세요.")
    filename=asset.get("filename") or ""
    require(re.fullmatch(r"[a-fA-F0-9]{32}\.(?:png|mp4)",filename),"등록된 소재 파일을 확인하세요.")
    path=ctx.files/filename
    require(path.is_file() and not path.is_symlink(),"제작 파일을 찾을 수 없습니다.")
    with path.open("rb") as media:
        media_hash=hashlib.file_digest(media,"sha256").hexdigest()
    fingerprint=hashlib.sha256(json.dumps([media_hash,[(s["id"],s["text"],s["rightsConfirmed"]) for s in sources]],ensure_ascii=False).encode()).hexdigest()
    return msg,fingerprint


def quality_checks(ctx,asset,msg):
    findings=[]
    def add(label,status,detail):
        findings.append(dict(label=label,status=status,detail=detail))
    product=find(ctx,"products",asset["productId"])
    sources=[s for s in ctx.list("sources") if s["id"] in msg.get("sourceIds",[]) and s.get("productId")==product["id"]]
    evidence=" ".join(s.get("text","") for s in sources if s.get("rightsConfirmed") and s.get("type") in ("product","상품","fact"))
    copy=" ".join(str(v) for v in msg.get("fields",{}).values())
    claims=set(re.findall(r"\d+(?:[.,]\d+)*\s*(?:%|퍼센트|원|개월|시간|분|개|배|위)|(?:특허|임상|인증|유기농|무첨가|보장|국내 최초)",copy))
    unsupported=sorted(c for c in claims if re.sub(r"\s","",c) not in re.sub(r"\s","",evidence))
    add("상품 주장 근거","block" if unsupported else "pass",", ".join(unsupported) or "수치·인증 표현과 상품 근거 대조")
    restricted=re.findall(r"완치|질병\s*예방|암\s*치료|혈당\s*치료|의약품\s*대체",copy)
    add("질병·효능 표현","block" if restricted else "pass",", ".join(sorted(set(restricted))) or "질병 치료·예방 표현 검사")
    sensitive=re.search(r"당신(?:의|은).{0,12}(?:질병|당뇨|비만|장애)|무조건\s*성공|100%\s*보장",copy)
    add("매체 정책","block" if sensitive else "review",sensitive.group() if sensitive else "개인 속성·절대 보장 검사 후 직원의 매체별 확인 필요")
    identifiers={i for i in (asset.get("imageId"),asset.get("logoId")) if i}
    assets={u["id"] for u in ctx.list("uploads") if u.get("productId")==product["id"] and u.get("rightsConfirmed")}
    rights=bool(sources) and len(sources)==len(set(msg.get("sourceIds",[]))) and all(s.get("rightsConfirmed") for s in sources) and identifiers<=assets
    add("저작물 권리","pass" if rights else "block","연결된 근거·업로드 권리 대조")
    headline=str(msg.get("fields",{}).get("headline",""))
    add("가독성","review" if len(headline)>45 else "pass",f"헤드라인 {len(headline)}자 · 최종 렌더링 육안 확인")
    dupe=any(a.get("id")!=asset.get("id") and a.get("messageId")==asset.get("messageId") and a.get("format")==asset.get("format") and a.get("style")==asset.get("style") for a in ctx.list("assets"))
    add("소재 중복","review" if dupe else "pass","동일 메시지·표현·규격의 소재가 있습니다." if dupe else "동일 메시지·표현·규격 대조")
    return {"findings":findings,"blocking":any(f["status"]=="block" for f in findings)}


def review(p,ctx):
    asset=find(ctx,"assets",p.get("assetId"))
    decision=p.get("decision")
    require(decision in ("approved","rejected"),"검수 결정을 선택하세요.")
    note=str(p.get("note") or "").strip()[:2000]
    digest=""
    if decision=="approved":
        msg,digest=references(ctx,asset)
        findings=quality_checks(ctx,asset,msg)
        require(not findings["blocking"],"검수 차단 항목: "+", ".join(i["label"] for i in findings["findings"] if i["status"]=="block"))
        require(asset.get("status")!="stale","수정된 소재를 다시 제작하세요.")
        require(p.get("rightsConfirmed") is True and p.get("policyConfirmed") is True,"권리·상품 근거·매체 정책을 확인하세요.")
        checks=asset.get("checks",{})
        require(not (isinstance(checks,dict) and checks.get("blocking")),"제작 검사에서 발견된 오류를 해결하세요.")
    else:
        require(note,"반려 사유를 입력하세요.")
    item=ctx.add("reviews",dict(assetId=asset["id"],productId=asset["productId"],assetVersion=asset.get("version",1),
        messageVersion=asset.get("messageVersion"),evidenceHash=digest,decision=decision,note=note,employeeId=ctx.user["id"],
        reviewer=ctx.user["name"],rightsConfirmed=p.get("rightsConfirmed") is True,policyConfirmed=p.get("policyConfirmed") is True))
    ctx.update("assets",asset["id"],{"status":decision,"reviewId":item["id"]})
    record(ctx,"quality","review.decide",{"assetId":asset["id"]},{"decision":decision,"reviewId":item["id"]})
    return {"item":item,"review":item}


def registration_package(channel,p,asset,msg,product,account,version):
    """Build an offline handoff. Only the Google ad operation supports our remote creative validation."""
    missing=[]
    steps=[]
    requests=[]
    def needed(key,value,pattern=None):
        value=str(value or "").strip()
        if not value:
            missing.append(key)
            return "{"+key+"}"
        require(not pattern or re.fullmatch(pattern,value),key+" 형식을 확인하세요.")
        return value
    def ident(key):
        return needed(key,p.get(key),r"[0-9]{1,20}")
    account=needed("accountId",account,r"[0-9]{1,20}")
    landing=needed("finalUrl",p.get("finalUrl") or product.get("url"))
    if not landing.startswith("{"):
        parsed=urllib.parse.urlsplit(landing)
        require(parsed.scheme=="https" and parsed.hostname and not parsed.username and not parsed.password and
                len(landing)<=2048 and not any(c.isspace() for c in landing),"HTTPS 랜딩 URL을 확인하세요.")
    fields=msg["fields"]
    headline=fields.get("headline") or ""
    body=fields.get("body") or fields.get("core") or headline
    if channel=="meta":
        prefix=f"/{version}/act_{account}"
        if p.get("creativeId"):
            creative_id=ident("creativeId")
            steps.append("기존 creativeId가 승인된 파일·카피·랜딩 URL과 일치하는지 확인")
        else:
            story={"page_id":ident("pageId")}
            image_hash=needed("imageHash",p.get("imageHash"),r"[a-fA-F0-9]{32}")
            if asset.get("type")=="video":
                story["video_data"]={"video_id":ident("videoId"),"image_hash":image_hash,"title":headline,"message":body,
                                     "call_to_action":{"type":"LEARN_MORE","value":{"link":landing}}}
            else:
                story["link_data"]={"image_hash":image_hash,"link":landing,"name":headline,"message":body,
                                    "call_to_action":{"type":"LEARN_MORE","value":{"link":landing}}}
            requests.append(dict(operation="adcreative.create",method="POST",path=prefix+"/adcreatives",
                                 payload={"name":p["title"],"object_story_spec":story}))
            creative_id="{adcreative.create.id}"
            steps.append("매체에서 승인 소재를 업로드한 후 반환된 이미지 해시·동영상 ID 확인")
            steps.append("별도 승인 후 creative 생성 응답의 id를 다음 요청의 creative_id에 대입")
        requests.append(dict(operation="ad.create",method="POST",path=prefix+"/ads",
                    payload={"name":p["title"],"status":"PAUSED","adset_id":ident("adSetId"),"creative":{"creative_id":creative_id}}))
    else:
        base=f"customers/{account}"
        def asset_ref(key):
            return {"asset":base+"/assets/"+ident(key)}
        business=needed("businessName",p.get("businessName"))
        display={"businessName":business,"headlines":[{"text":headline}],"longHeadline":{"text":headline},
                 "descriptions":[{"text":body}],"marketingImages":[asset_ref("landscapeAssetId")],
                 "squareMarketingImages":[asset_ref("imageAssetId")]}
        if p.get("logoAssetId"):
            display["logoImages"]=[asset_ref("logoAssetId")]
        if asset.get("type")=="video" or p.get("youtubeAssetId"):
            display["youtubeVideos"]=[asset_ref("youtubeAssetId")]
        import unicodedata
        def width(value):
            return sum(2 if unicodedata.east_asian_width(c) in ("W","F") else 1 for c in value)
        for key,value,limit in (("headline",headline,30),("description",body,90),("businessName",business,25)):
            if width(value)>limit or not value:
                missing.append(key+" (승인 문구 "+str(limit)+"자 이내)")
        create={"adGroup":base+"/adGroups/"+ident("adGroupId"),"status":"PAUSED",
                "ad":{"finalUrls":[landing],"responsiveDisplayAd":display}}
        requests.append(dict(operation="adGroupAd.validate",method="POST",path=f"/{version}/{base}/adGroupAds:mutate",
                             payload={"validateOnly":True,"operations":[{"create":create}]}))
        steps.append("승인된 정사각형·가로 소재를 매체에 사전 업로드하고 같은 원화 고객 계정의 Display 광고 그룹을 지정")
    return {"ready":not missing,"missing":list(dict.fromkeys(missing)),"requests":requests,"manualSteps":steps,
            "fileUrl":asset.get("fileUrl"),"messageVersion":asset.get("messageVersion"),"accountId":account}


def prepare(p,ctx):
    require(not ctx.settings.get("emergencyStop"),"비상 중지가 활성화되었습니다.")
    asset=find(ctx,"assets",p.get("assetId"))
    msg,digest=references(ctx,asset)
    require(asset.get("status")=="approved","직원 승인이 필요합니다.")
    approval=find(ctx,"reviews",asset.get("reviewId"))
    require(approval.get("decision")=="approved" and approval["assetId"]==asset["id"] and
            approval["assetVersion"]==asset.get("version",1) and approval["messageVersion"]==asset.get("messageVersion") and
            approval["evidenceHash"]==digest,"소재 또는 근거가 변경되었습니다. 다시 검수하세요.")
    channel=p.get("channel")
    require(channel in ("meta","google"),"광고 매체를 확인하세요.")
    budget=p.get("budget")
    require(type(budget) is int and 0<budget<=1000000000,"예산을 원 단위 정수로 입력하세요.")
    title=str(p.get("title") or "").strip()[:160]
    require(title,"캠페인 이름을 입력하세요.")
    campaigns=[c for c in ctx.list("campaigns") if c.get("status")!="stale"]
    require(not any(c.get("assetId")==asset["id"] and c.get("channel")==channel and c.get("assetVersion")==asset.get("version",1) for c in campaigns),"같은 매체에 이미 준비된 소재입니다.")
    require(sum(c["budget"] for c in campaigns)+budget<=ctx.settings["budgetCap"],"활성 모의 캠페인의 합계가 예산 상한을 초과합니다.")
    payload,validation=validate_campaign(channel,title,budget,"0000000000","v25.0" if channel=="meta" else "v26")
    prefix="STUDIO_"+channel.upper()+"_"
    product=find(ctx,"products",asset["productId"])
    version=os.environ.get(prefix+"VERSION") or ("v25.0" if channel=="meta" else "v25")
    require(re.fullmatch(r"v[0-9]{1,2}\.[0-9]" if channel=="meta" else r"v[0-9]{1,2}",version),"매체 API 버전을 확인하세요.")
    registration=registration_package(channel,p,asset,msg,product,p.get("accountId") or os.environ.get(prefix+"ACCOUNT"),version)
    identity=hashlib.sha256((channel+asset["id"]+str(asset.get("version",1))).encode()).hexdigest()[:20]
    item=ctx.add("campaigns",dict(title=title,productId=asset["productId"],assetId=asset["id"],channel=channel,
        assetVersion=asset.get("version",1),messageVersion=asset.get("messageVersion"),reviewId=approval["id"],
        budget=budget,currency="KRW",status="prepared",mode="mock",adId="mock-ad-"+identity,
        campaignId="mock-campaign-"+identity,payload=payload,validation=validation,registration=registration,
        creative={"assetId":asset["id"],"fileUrl":asset.get("fileUrl") or asset.get("url"),"mime":asset.get("mime"),
                  "width":asset.get("width"),"height":asset.get("height"),"messageId":asset["messageId"],
                  "headline":msg["fields"].get("headline"),"body":msg["fields"].get("body"),"cta":msg["fields"].get("cta"),
                  "landingUrl":p.get("finalUrl") or product.get("url"),"approvalFingerprint":digest}))
    record(ctx,"operator","campaign.prepare",{"assetId":asset["id"]},{"campaignId":item["id"],"mode":"mock"})
    return {"item":item,"campaign":item}


def measure(p,ctx):
    campaign=find(ctx,"campaigns",p.get("campaignId"))
    period=date.fromisoformat(str(p.get("period") or "")).isoformat()
    require(not any(r.get("campaignId")==campaign["id"] and r.get("period")==period for r in ctx.list("metrics")),"이미 기록한 캠페인 측정일입니다.")
    amounts={}
    for k in ("impressions","clicks","conversions","spend","revenue","returns","cogs"):
        v=p.get(k)
        require(type(v) is int and 0<=v<=10**14,"성과는 0 이상의 정수로 입력하세요.")
        amounts[k]=v
    i,c,v,s,r,t,g=amounts.values()
    require(v<=c<=i,"전환·클릭·노출 수를 확인하세요.")
    def ratio(a,b,mult=1):
        return round(a*mult/b,4) if b else None
    item=ctx.add("metrics",amounts|dict(period=period,title=period,campaignId=campaign["id"],
        assetId=campaign["assetId"],productId=campaign["productId"],currency="KRW",
        ctr=ratio(c,i,100),cpc=ratio(s,c),cvr=ratio(v,c,100),cpa=ratio(s,v),roas=ratio(r,s,100),contribution=r-t-g-s))
    record(ctx,"analyst","metric.add",{"campaignId":campaign["id"]},{"metricId":item["id"]})
    return {"item":item,"metric":item}


def run(action,p,ctx):
    if action=="campaign.configure":
        require(ctx.user.get("role") in ("admin","reviewer"),"검수자 권한이 필요합니다.")
        campaign=find(ctx,"campaigns",p.get("campaignId"))
        asset=find(ctx,"assets",campaign["assetId"])
        msg,digest=references(ctx,asset)
        require(campaign["status"]=="prepared" and asset.get("status")=="approved" and
                asset.get("reviewId")==campaign["reviewId"] and digest==find(ctx,"reviews",campaign["reviewId"])["evidenceHash"],"승인 상태를 확인하세요.")
        channel=campaign["channel"]
        prefix="STUDIO_"+channel.upper()+"_"
        version=os.environ.get(prefix+"VERSION") or ("v25.0" if channel=="meta" else "v25")
        package=registration_package(channel,p|{"title":campaign["title"]},asset,msg,find(ctx,"products",asset["productId"]),
                                     p.get("accountId") or os.environ.get(prefix+"ACCOUNT"),version)
        return {"item":ctx.update("campaigns",campaign["id"],{"registration":package,"remoteValidatedAt":None,"remoteValidatedScope":[]})}
    if action in ("campaign.validate","metric.fetch"):
        require(ctx.user.get("role") in ("admin","reviewer"),"검수자 권한이 필요합니다.")
        return remote_operation(action,p,ctx)
    if action in ("review.decide","campaign.prepare") and ctx.user.get("role") not in ("admin","reviewer"):
        raise PermissionError("검수자 권한이 필요합니다.")
    return {"review.decide":review,"campaign.prepare":prepare,"metric.add":measure}[action](p,ctx)
