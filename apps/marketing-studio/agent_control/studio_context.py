"""Read approved studio material for a single agent and product."""
import adops
from platform_store import Context
from taxonomy import KINDS
from .catalog import SPECS


SOURCE_TYPES = {"market": {"market", "keyword", "시장", "검색어"}, "competitors": {"competitor", "ad", "경쟁사", "광고"},
                "reviews": {"review", "inquiry", "리뷰", "문의"}}
FIELDS = {
    "products": ("id", "name", "title", "description", "usp", "price"),
    "metrics": ("id", "currency", "impressions", "clicks", "revenue", "returns", "cogs", "spend"),
    "learnings": ("id", "title", "text", "reason", "status"),
    "taxonomy": ("id", "kind", "title", "name", "text"),
    "assets": ("id", "status", "version"),
}


def approved_assets(ctx, pid):
    reviews = {r["id"]: r for r in ctx.list("reviews") if r.get("productId") == pid}
    for asset in ctx.list("assets"):
        if asset.get("productId") != pid or asset.get("status") != "approved":
            continue
        review = reviews.get(asset.get("reviewId"), {})
        if (review.get("decision") != "approved" or review.get("assetId") != asset["id"] or
                review.get("assetVersion") != asset.get("version", 1) or
                review.get("messageVersion") != asset.get("messageVersion")):
            continue
        try:
            _, digest = adops.references(ctx, asset)
        except (ValueError, OSError):
            continue
        if digest == review.get("evidenceHash"):
            yield {"id": asset["id"], "status": "approved", "version": asset.get("version", 1)}


def load_context(store, config, inputs):
    tool, _, knowledge, _, _ = SPECS[config["id"]]
    if tool not in config["tools"]:
        raise ValueError("역할 도구가 비활성화되었습니다.")
    keys = [k for k in knowledge if k in config["knowledge"] and "read:"+k in config["permissions"]]
    pid = inputs.get("productId")
    ctx = Context(store, {})
    result = {}
    if keys and not any(r["id"] == pid for r in ctx.list("products")):
        raise ValueError("기존 상품의 productId를 입력하세요.")
    for key in keys:
        if key == "products":
            result[key] = [r for r in ctx.list(key) if r["id"] == pid]
        elif key in SOURCE_TYPES:
            result[key] = [r for r in ctx.list("sources") if r.get("productId") == pid
                           and r.get("type") in SOURCE_TYPES[key] and r.get("rightsConfirmed") is True]
        elif key == "assets":
            result[key] = list(approved_assets(ctx, pid))
        elif key == "taxonomy":
            refs = {r["id"] for r in ctx.list("references") if r.get("productId") == pid}
            result[key] = [{**r,"kind":kind} for kind in KINDS for r in ctx.list("knowledge_"+kind)
                           if r.get("status") == "approved" and (r.get("productId") in (None, "", pid))
                           and (not r.get("referenceId") or r["referenceId"] in refs)]
        elif key in {"metrics", "learnings"}:
            table = "learning" if key == "learnings" else key
            result[key] = [r for r in ctx.list(table) if r.get("productId") == pid]
        fields = FIELDS.get(key, ("id", "type", "text", "title", "url"))
        result[key] = [{f: row[f] for f in fields if f in row} for row in result[key]]
    return {"knowledge": result}
