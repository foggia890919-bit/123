"""Durable workflow execution using a dedicated PostgreSQL database."""
import hashlib
import json
import math
import os
import uuid
from pathlib import Path

from agent_control import catalog

try:
    import psycopg
    from psycopg.rows import dict_row
    from psycopg.types.json import Jsonb
except ImportError:
    psycopg = None


SCHEMA = Path(__file__).with_name("schema.sql")
WORKER_REVISION = hashlib.sha256(b"".join(Path(__file__).with_name(name).read_bytes()
    for name in ("agents.py","catalog.py","providers.py","studio_context.py","runtime.py"))).hexdigest()
DEFAULTS = dict(enabled=True, scheduleMinutes=0, scheduleInput={}, maxAttempts=1,
                maxInputTokens=32000, maxOutputTokens=8000, maxCostMicros=0, maxDailyCostMicros=0)
LIMITS = dict(scheduleMinutes=(0, 525600), maxAttempts=(1, 10),
              maxInputTokens=(0, 10000000), maxOutputTokens=(0, 10000000),
              maxCostMicros=(0, 1000000000),maxDailyCostMicros=(0, 100000000000))
METRICS = ("resultCount", "resultBytes", "inputTokens", "outputTokens", "costMicros",
           "unknownInputTokens", "unknownOutputTokens", "unknownCostMicros")
EDITABLE = set(DEFAULTS) | {"name", "role", "prompt", "provider", "model", "tools", "permissions",
                            "knowledge", "inputSchema", "outputSchema", "criteria", "dependencies"}


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     allow_nan=False, separators=(",", ":")).encode()).hexdigest()


def ordered(graph, target):
    visited, path, result = set(), set(), []

    def visit(agent):
        if agent in path or agent not in graph:
            raise ValueError("의존 관계의 순환 또는 알 수 없는 에이전트입니다.")
        if agent in visited:
            return
        path.add(agent)
        for parent in graph[agent]["dependencies"]:
            visit(parent)
        path.remove(agent)
        visited.add(agent)
        result.append(agent)

    visit(target)
    return result


class PaidDispatchBlocked(catalog.CatalogError):
    pass


def endpoints_for(graph, target, inputs):
    if not isinstance(inputs, dict):
        raise ValueError("실행 입력은 JSON 객체여야 합니다.")
    if target != "director":
        return [target]
    endpoints = inputs.get("targets", list(graph))
    if "targets" in inputs and (not isinstance(endpoints, list) or not endpoints
            or any(not isinstance(k, str) or k not in graph or k == "director" for k in endpoints)
            or len(set(endpoints)) != len(endpoints)):
        raise ValueError("targets에는 서로 다른 전문 에이전트 ID를 하나 이상 지정하세요.")
    return endpoints


def run_view(row):
    result = row["result"] or {}
    return dict(id=str(row["id"]), workflowId=str(row["workflow"]), agentId=row["agent"],
                version=row["version"], input=row["inputs"], output=result.get("output"),
                attempt=row["attempt"], history=row["history"], status=row["status"],
                reason=row["reason"], dependencies=list(map(str, row["parents"])),
                createdAt=row["created_at"].isoformat(),
                startedAt=row["started_at"].isoformat() if row["started_at"] else None,
                finishedAt=row["finished_at"].isoformat() if row["finished_at"] else None,
                cacheSource=str(row["cache_source"]) if row["cache_source"] else None,
                **{k: result.get(k) for k in ("inputTokens", "outputTokens", "costMicros", "quality",
                                               "qualityChecks","priorityIndex","executionMode","usageSource")})


class ControlCenter:
    def __init__(self, dsn=None, context_loader=None):
        self.dsn = dsn
        self.context_loader = context_loader or (lambda config, inputs: {})
        self.initialized = False

    def _db(self):
        if not self.dsn or psycopg is None:
            raise RuntimeError("전용 PostgreSQL 연결 설정 또는 psycopg 설치가 필요합니다.")
        db = psycopg.connect(self.dsn, row_factory=dict_row, connect_timeout=3,
                             options="-c search_path=studio_agent_control,pg_catalog")
        try:
            if not self.initialized:
                with db.transaction():
                    db.execute("SELECT pg_advisory_xact_lock(432181788421)")
                    db.execute(SCHEMA.read_text(encoding="utf8"))
                    for item in catalog.definitions():
                        cfg = {**DEFAULTS, **item}
                        db.execute("INSERT INTO config(agent,version,settings,actor) VALUES(%s,1,%s,'system') ON CONFLICT DO NOTHING",
                                   (cfg["id"], Jsonb(cfg)))
                self.initialized = True
            return db
        except Exception:
            db.close()
            raise

    @staticmethod
    def _graph(db):
        return {r["agent"]: {**DEFAULTS, **r["settings"], "version": r["version"]} for r in
                db.execute("SELECT DISTINCT ON (agent) * FROM config ORDER BY agent,version DESC")}

    def snapshot(self):
        try:
            with self._db() as db:
                graph = self._graph(db)
                counts = {}
                for item in db.execute("SELECT agent,status,count(*) AS total FROM run GROUP BY agent,status"):
                    cfg = graph[item["agent"]]
                    cfg["runCount"] = cfg.get("runCount", 0) + item["total"]
                    counts[item["status"]] = counts.get(item["status"], 0) + item["total"]
                for cfg in graph.values():
                    cfg.setdefault("runCount", 0)
                    cfg.update(dict.fromkeys(METRICS, 0))
                    cfg["lastModelSuccessAt"] = None
                for item in db.execute("""SELECT agent,version,max(finished_at) AS last_success FROM run
                        WHERE status='succeeded' AND result->>'executionMode' IN ('remote-model','local-model')
                        GROUP BY agent,version"""):
                    cfg=graph[item["agent"]]
                    if cfg["version"]==item["version"]:
                        cfg["lastModelSuccessAt"]=item["last_success"].isoformat()
                totals = dict.fromkeys(METRICS, 0)
                for item in db.execute("""
                    SELECT agent, count(*) FILTER (WHERE status='succeeded') AS "resultCount",
                           sum(octet_length(convert_to((result->'output')::text,'UTF8')))
                                FILTER (WHERE status='succeeded') AS "resultBytes",
                           sum((result->>'inputTokens')::bigint) AS "inputTokens",
                           sum((result->>'outputTokens')::bigint) AS "outputTokens",
                           sum((result->>'costMicros')::bigint) AS "costMicros",
                           count(*) FILTER (WHERE result->>'inputTokens' IS NULL) AS "unknownInputTokens",
                           count(*) FILTER (WHERE result->>'outputTokens' IS NULL) AS "unknownOutputTokens",
                           count(*) FILTER (WHERE result->>'costMicros' IS NULL) AS "unknownCostMicros"
                    FROM run WHERE status IN ('succeeded','failed','cached') OR
                        (status='cancelled' AND result IS NOT NULL) GROUP BY agent
                """):
                    cfg = graph[item["agent"]]
                    for metric in METRICS:
                        cfg[metric] = int(item[metric] or 0)
                        totals[metric] += cfg[metric]
                runs = [run_view(row) for row in db.execute("SELECT * FROM run ORDER BY created_at DESC,id DESC LIMIT 200")]
                pairs = db.execute("""
                    WITH samples AS (
                        SELECT DISTINCT ON (agent,version,sample_key) *
                        FROM run WHERE status='succeeded' AND sample_key IS NOT NULL
                        ORDER BY agent,version,sample_key,finished_at DESC,id
                    ), matches AS (
                        SELECT a.agent,a.version AS av,b.version AS bv,
                            a.id AS newer,b.id AS older,a.finished_at,
                            a.result AS ar,b.result AS br,
                            extract(epoch FROM a.finished_at-a.started_at)*1000 AS ad,
                            extract(epoch FROM b.finished_at-b.started_at)*1000 AS bd
                        FROM samples a JOIN samples b ON a.agent=b.agent AND a.sample_key=b.sample_key AND a.version>b.version
                    )
                    SELECT DISTINCT ON (agent) agent,newer,older,count(*) OVER w AS n,
                        avg((ar->>'quality')::numeric) OVER w AS aq,avg((br->>'quality')::numeric) OVER w AS bq,
                        avg((ar->>'inputTokens')::numeric) OVER w AS ai,avg((br->>'inputTokens')::numeric) OVER w AS bi,
                        avg((ar->>'outputTokens')::numeric) OVER w AS ao,avg((br->>'outputTokens')::numeric) OVER w AS bo,
                        avg((ar->>'costMicros')::numeric) OVER w AS ac,avg((br->>'costMicros')::numeric) OVER w AS bc,
                        avg(ad) OVER w AS adms,avg(bd) OVER w AS bdms
                    FROM matches WINDOW w AS (PARTITION BY agent,av,bv)
                    ORDER BY agent,av DESC,bv DESC,finished_at DESC,newer
                """).fetchall()
                comparisons = []
                for pair in pairs:
                    pairrows = db.execute("SELECT * FROM run WHERE id IN (%s,%s)", (pair["newer"], pair["older"]))
                    views = {r["id"]: run_view(r) for r in pairrows}
                    for view in views.values():
                        settings = db.execute("SELECT settings FROM config WHERE agent=%s AND version=%s",
                                              (pair["agent"], view["version"])).fetchone()["settings"]
                        view.update({key:settings.get(key) for key in ("provider","model","prompt")})
                    for side, run_id in (("a",pair["newer"]),("b",pair["older"])):
                        for suffix, field in (("q","avgQuality"),("i","avgInputTokens"),("o","avgOutputTokens"),
                                              ("c","avgCostMicros"),("dms","avgDurationMs")):
                            value = pair[side+suffix]
                            views[run_id][field] = float(value) if value is not None else None
                    comparisons.append(dict(agentId=pair["agent"], sampleCount=pair["n"], before=views[pair["older"]], after=views[pair["newer"]]))
                versions = db.execute("SELECT agent,version,actor,settings,created_at FROM config ORDER BY created_at DESC LIMIT 200").fetchall()
        except (RuntimeError, OSError, *((psycopg.Error,) if psycopg else ())):
            return dict(available=False, reason="전용 PostgreSQL 연결을 확인하세요.", agents=[
                {**DEFAULTS, **r, "version": None, "connected": False, "reason": "전용 DB 연결 필요"}
                for r in catalog.definitions()], runs=[], edges=[], comparisons=[], versions=[],counts={},totals={})
        return dict(available=True, reason="", agents=[{**catalog.display_config(r), **catalog.connection_status(r)} for r in graph.values()],
                    runs=runs, counts=counts, totals=totals, edges=[{"from": d, "to": r["id"]} for r in graph.values() for d in r["dependencies"]],
                    comparisons=comparisons, versions=[{"agentId": r["agent"], "version": r["version"],
                    "actor": r["actor"], "settings": r["settings"], "createdAt": r["created_at"].isoformat()} for r in versions])

    def _enqueue(self, db, graph, target, inputs, actor, retry_workflow=None):
        workflow, ids = uuid.uuid4(), {}
        endpoints = endpoints_for(graph,target,inputs)
        agents = list(dict.fromkeys(a for node in endpoints for a in ordered(graph, node)))
        for agent in agents:
            cfg = graph[agent]
            ids[agent] = uuid.uuid4()
            parents = [ids[p] for p in cfg["dependencies"]]
            db.execute("""INSERT INTO run(id,workflow,agent,version,inputs,parents,actor,retry_workflow)
                       VALUES(%s,%s,%s,%s,%s,%s,%s,%s)""",
                       (ids[agent], workflow, agent, cfg["version"], Jsonb(inputs), parents, actor,retry_workflow))
        return {"runId": str(ids[target]), "workflowId": str(workflow)}

    def action(self, action, payload, actor):
        with self._db() as db:
            if not isinstance(payload,dict):
                raise ValueError("작업 요청은 JSON 객체여야 합니다.")
            key=payload.get("_requestId")
            if key is None or action=="history":
                return self._dispatch(db,action,payload,actor)
            if not isinstance(key,str) or not 1<=len(key)<=128:
                raise ValueError("요청 식별자를 확인하세요.")
            payload={k:v for k,v in payload.items() if k!="_requestId"}
            fingerprint=digest([action,payload])
            db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,4))",(digest([actor,key]),))
            prior=db.execute("SELECT fingerprint,response FROM request_receipt WHERE actor=%s AND request_id=%s",
                             (actor,key)).fetchone()
            if prior:
                if prior["fingerprint"]!=fingerprint:
                    raise ValueError("같은 요청 식별자에 다른 요청 내용이 전달되었습니다.")
                return prior["response"]
            result=self._dispatch(db,action,payload,actor)
            db.execute("INSERT INTO request_receipt(actor,request_id,fingerprint,response) VALUES(%s,%s,%s,%s)",
                       (actor,key,fingerprint,Jsonb(result)))
            return result

    def _dispatch(self,db,action,payload,actor):
        with db.transaction():
            if action=="history":
                size=payload.get("limit",50)
                if type(size) is not int or not 1<=size<=100:
                    raise ValueError("한 번에 조회할 실행 수는 1~100입니다.")
                clause,params=[],[]
                if payload.get("agentId"):
                    clause.append("agent=%s")
                    params.append(payload["agentId"])
                if payload.get("cursor"):
                    cursor=db.execute("SELECT created_at,id FROM run WHERE id=%s", (uuid.UUID(str(payload["cursor"])),)).fetchone()
                    if not cursor:
                        raise ValueError("실행 기록 커서가 유효하지 않습니다.")
                    clause.append("(created_at,id)<(%s,%s)")
                    params.extend([cursor["created_at"],cursor["id"]])
                where=" WHERE "+" AND ".join(clause) if clause else ""
                rows=db.execute("SELECT * FROM run"+where+" ORDER BY created_at DESC,id DESC LIMIT %s",[*params,size+1]).fetchall()
                return {"runs":[run_view(r) for r in rows[:size]],"nextCursor":str(rows[size-1]["id"]) if len(rows)>size else None}
            if action == "save":
                db.execute("SELECT pg_advisory_xact_lock(432181788422)")
            graph = self._graph(db)
            agent = payload.get("agentId")
            if action in ("run", "save") and agent not in graph:
                raise ValueError("에이전트를 찾을 수 없습니다.")
            if action == "run":
                return self._enqueue(db, graph, agent, payload.get("input", {}), actor)
            if action == "save":
                prev = graph[agent]
                if payload.get("version", prev["version"]) != prev["version"]:
                    raise ValueError("다른 사용자가 수정했습니다. 새로고침하세요.")
                cfg = {**prev, **{k: payload[k] for k in EDITABLE if k in payload}}
                for k, (low, high) in LIMITS.items():
                    if type(cfg[k]) is not int or not low <= cfg[k] <= high:
                        raise ValueError(f"{k} 값이 허용 범위를 벗어났습니다.")
                if type(cfg["enabled"]) is not bool or not isinstance(cfg["scheduleInput"], dict):
                    raise ValueError("일정 설정이 잘못되었습니다.")
                endpoints_for(graph,agent,cfg["scheduleInput"])
                for key in EDITABLE - set(DEFAULTS):
                    if key in prev and not isinstance(cfg[key], type(prev[key])):
                        raise ValueError(f"{key} 설정 형식이 잘못되었습니다.")
                if len(set(cfg["dependencies"])) != len(cfg["dependencies"]):
                    raise ValueError("중복 의존 관계가 있습니다.")
                graph[agent] = cfg
                ordered(graph, agent)
                if hasattr(catalog, "validate_config"):
                    catalog.validate_config(cfg)
                version = cfg.pop("version") + 1
                db.execute("INSERT INTO config(agent,version,settings,actor) VALUES(%s,%s,%s,%s)",
                           (agent, version, Jsonb(cfg), actor))
                db.execute("DELETE FROM schedule WHERE agent=%s", (agent,))
                if cfg["enabled"] and cfg["scheduleMinutes"]:
                    db.execute("INSERT INTO schedule VALUES(%s,now()+%s*interval '1 minute')", (agent,cfg["scheduleMinutes"]))
                return {"agentId": agent, "version": version}
            if action not in ("retry", "cancel"):
                raise ValueError("지원하지 않는 작업입니다.")
            row = db.execute("SELECT * FROM run WHERE id=%s FOR UPDATE", (uuid.UUID(str(payload.get("runId"))),)).fetchone()
            if not row:
                raise ValueError("실행 기록을 찾을 수 없습니다.")
            if action == "retry":
                if row["status"] not in ("failed", "blocked", "cancelled"):
                    raise ValueError("종료된 실패·차단·취소 작업만 재시도할 수 있습니다.")
                return self._enqueue(db, graph, row["agent"], row["inputs"], actor,row["workflow"])
            if row["status"] not in ("queued", "running") and row["agent"] != "director":
                raise ValueError("대기 또는 실행 중인 작업만 취소할 수 있습니다.")
            db.execute("UPDATE run SET status='cancelled',reason='사용자 취소',finished_at=now() WHERE workflow=%s AND status IN ('queued','running')", (row["workflow"],))
            return {"runId": str(row["id"]), "workflowId":str(row["workflow"])}

    def _schedule(self, db):
        graph = self._graph(db)
        for due in db.execute("SELECT agent FROM schedule WHERE next_at<=now() ORDER BY next_at LIMIT 8 FOR UPDATE SKIP LOCKED").fetchall():
            cfg = graph[due["agent"]]
            if cfg["enabled"] and cfg["scheduleMinutes"]:
                try:
                    with db.transaction():
                        self._enqueue(db, graph, cfg["id"], cfg["scheduleInput"], "scheduler")
                except ValueError as exc:
                    db.execute("""INSERT INTO run(id,workflow,agent,version,inputs,parents,actor,status,reason,finished_at)
                                  VALUES(%s,%s,%s,%s,%s,'{}','scheduler','failed',%s,now())""",
                               (uuid.uuid4(),uuid.uuid4(),cfg["id"],cfg["version"],Jsonb(cfg["scheduleInput"]),str(exc)[:500]))
                db.execute("UPDATE schedule SET next_at=now()+%s*interval '1 minute' WHERE agent=%s",
                           (cfg["scheduleMinutes"], cfg["id"]))
            else:
                db.execute("DELETE FROM schedule WHERE agent=%s", (cfg["id"],))

    @staticmethod
    def _finish(db, row, status, reason="", result=None, source=None):
        updated = db.execute("""UPDATE run SET status=%s,reason=%s,result=%s,cache_source=%s,finished_at=clock_timestamp()
                      WHERE id=%s AND status='running'""",
                   (status, reason, Jsonb(result) if result is not None else None, source, row["id"]))
        if not updated.rowcount and result is not None:
            billing = {k:result.get(k) for k in ("inputTokens","outputTokens","costMicros","usageSource")}
            db.execute("UPDATE run SET result=%s WHERE id=%s AND status='cancelled'", (Jsonb(billing),row["id"]))

    def _reserve_paid(self, cache, row, cfg):
        # Commit intent before the external request so a worker crash cannot cause
        # another worker to silently replay a potentially billable request.
        with self._db() as ledger:
            ledger.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,3))", (row["agent"],))
            state=ledger.execute("SELECT status FROM run WHERE id=%s FOR UPDATE",(row["id"],)).fetchone()
            if state["status"] != "running":
                return "실행이 취소되었습니다."
            used = ledger.execute("""SELECT COALESCE(sum(reserved),0) AS used FROM paid_budget
                                     WHERE agent=%s AND day=(now() AT TIME ZONE 'UTC')::date""", (row["agent"],)).fetchone()["used"]
            if cfg["maxCostMicros"] <= 0 or used + cfg["maxCostMicros"] > cfg["maxDailyCostMicros"]:
                return "에이전트의 실행 또는 일별 비용 한도가 부족합니다."
            prior = ledger.execute("""SELECT r.workflow FROM paid_intent i JOIN run r ON r.id=i.owner_id
                                      WHERE i.cache_key=%s FOR UPDATE OF i""",
                                   (cache,)).fetchone()
            if prior:
                if prior["workflow"] != row["retry_workflow"]:
                    return "이전 유료 요청의 처리 여부 확인 후 해당 작업에서 수동 재시도하세요."
                ledger.execute("UPDATE paid_intent SET owner_id=%s,created_at=now() WHERE cache_key=%s", (row["id"],cache))
            else:
                ledger.execute("INSERT INTO paid_intent(cache_key,owner_id) VALUES(%s,%s)", (cache,row["id"]))
            ledger.execute("""INSERT INTO paid_budget VALUES(%s,%s,(now() AT TIME ZONE 'UTC')::date,%s)""",
                           (row["id"],row["agent"],cfg["maxCostMicros"]))
        return ""

    def _process(self, db, row, cfg):
        paid_key = None
        try:
            state = catalog.connection_status(cfg)
            if not cfg["enabled"] or not state.get("ready", state["connected"]):
                self._finish(db, row, "blocked", state.get("reason") or "에이전트 사용 중지")
                return
            parents = db.execute("SELECT agent,result FROM run WHERE id=ANY(%s) ORDER BY agent", (row["parents"],)).fetchall()
            upstream = {p["agent"]: p["result"]["output"] for p in parents}
            ctx = self.context_loader(cfg, row["inputs"])
            if row["agent"] == "director":
                members = db.execute("SELECT id,agent,parents FROM run WHERE workflow=%s", (row["workflow"],)).fetchall()
                names = {item["id"]:item["agent"] for item in members}
                dag = {item["agent"]: {"dependencies":[names[p] for p in item["parents"]]} for item in members}
                sequence = list(dict.fromkeys(a for node in sorted(dag) for a in ordered(dag, node)))
                ctx = {**ctx, "agentIds":sequence, "plan":[{"agentId":a, **dag[a]} for a in sequence]}
            sample = digest([row["inputs"], upstream, ctx])
            rates = os.environ.get("STUDIO_AGENT_GEMINI_PRICING") if cfg.get("provider") == "gemini" else None
            cache = digest([WORKER_REVISION, cfg, sample, rates])
            # Keep lock through result commit. A concurrent worker that loses the race
            # returns the claim to the queue before invoking any provider.
            locked = db.execute("SELECT pg_try_advisory_xact_lock(hashtextextended(%s,1)) AS ok", (cache,)).fetchone()["ok"]
            if not locked:
                db.execute("""UPDATE run SET status='queued',attempt=attempt-1,ready_at=now()+interval '1 second'
                              WHERE id=%s AND status='running'""", (row["id"],))
                return
            previous = db.execute("SELECT id,result FROM run WHERE cache_key=%s AND status='succeeded'", (cache,)).fetchone()
            if previous:
                reused = {**previous["result"], "inputTokens":0, "outputTokens":0, "costMicros":0, "usageSource":"cache"}
                db.execute("UPDATE run SET cache_key=%s,sample_key=%s WHERE id=%s", (cache, sample, row["id"]))
                self._finish(db, row, "cached", result=reused, source=previous["id"])
                return
            limits = {k: cfg[k] for k in ("maxInputTokens", "maxOutputTokens", "maxCostMicros")}
            if cfg.get("provider") == "gemini":
                def reserve():
                    nonlocal paid_key
                    reason = self._reserve_paid(cache, row, cfg)
                    if reason:
                        raise PaidDispatchBlocked(reason)
                    paid_key = cache
                limits["beforePaidDispatch"] = reserve
            result = catalog.execute(cfg, row["inputs"], upstream, {**ctx, "limits":limits})
            if not isinstance(result, dict) or not isinstance(result.get("output"), dict):
                raise ValueError("구조화된 결과가 없습니다.")
            for metric, cap in (("inputTokens","maxInputTokens"), ("outputTokens","maxOutputTokens"), ("costMicros","maxCostMicros")):
                value = result.get(metric)
                if value is not None and (type(value) is not int or value < 0 or value > limits[cap]):
                    raise ValueError("실행 사용량이 설정 한도를 초과했습니다.")
            quality = result.get("quality")
            if quality is not None and (type(quality) not in (int,float) or not math.isfinite(quality)):
                raise ValueError("품질 평가 값이 잘못되었습니다.")
            db.execute("UPDATE run SET cache_key=%s,sample_key=%s WHERE id=%s", (cache, sample, row["id"]))
            self._finish(db, row, "succeeded", result=result)
            if paid_key:
                if result.get("costMicros") is not None:
                    db.execute("UPDATE paid_budget SET reserved=%s WHERE run_id=%s", (result["costMicros"],row["id"]))
                # A cancelled paid result is excluded from cache. Retain its marker.
                db.execute("""DELETE FROM paid_intent WHERE owner_id=%s AND EXISTS
                              (SELECT 1 FROM run WHERE id=%s AND status='succeeded')""", (row["id"],row["id"]))
        except PaidDispatchBlocked as exc:
            self._finish(db, row, "blocked", str(exc))
        except Exception as exc:
            reason = str(exc)[:500] if isinstance(exc, ValueError) else "실행 중 오류가 발생했습니다."
            billing = getattr(exc, "billing", None)
            if paid_key and billing and billing.get("costMicros") is not None:
                db.execute("UPDATE paid_budget SET reserved=%s WHERE run_id=%s", (billing["costMicros"],row["id"]))
            retry = not paid_key and not billing and getattr(exc, "retryable", False) and row["attempt"] < cfg["maxAttempts"]
            if retry:
                db.execute("""UPDATE run SET status='queued', reason=%s,
                              history=history || %s,ready_at=now()+%s*interval '1 second'
                              WHERE id=%s AND status='running'""",
                           (reason, Jsonb([{"attempt":row["attempt"],"reason":reason}]), min(60, 2**row["attempt"]), row["id"]))
            else:
                self._finish(db, row, "failed", reason, result=billing)

    def tick(self):
        with self._db() as db:
            with db.transaction():
                self._schedule(db)
                stale = db.execute("""SELECT id FROM run WHERE status='running' AND started_at<now()-interval '5 minutes'
                                      ORDER BY started_at LIMIT 32""").fetchall()
                for old in stale:
                    if db.execute("SELECT pg_try_advisory_xact_lock(hashtextextended(%s,2)) AS ok", (str(old["id"]),)).fetchone()["ok"]:
                        db.execute("""UPDATE run SET status='failed',reason='워커 연결 종료 · 수동 재시도 필요',
                                      finished_at=now() WHERE id=%s AND status='running'""", (old["id"],))
                db.execute("""UPDATE run r SET status='blocked', reason='선행 작업이 실패·차단·취소되었습니다.',finished_at=now()
                              WHERE r.status='queued' AND EXISTS (SELECT 1 FROM run p WHERE p.id=ANY(r.parents)
                              AND p.status IN ('failed','blocked','cancelled'))""")
                row = db.execute("""WITH candidate AS (
                    SELECT r.id FROM run r WHERE r.status='queued' AND r.ready_at<=now()
                    AND NOT EXISTS (SELECT 1 FROM run p WHERE p.id=ANY(r.parents) AND p.status NOT IN ('succeeded','cached'))
                    ORDER BY r.created_at,r.id LIMIT 1 FOR UPDATE SKIP LOCKED)
                    UPDATE run SET status='running',attempt=attempt+1,started_at=now(),reason=''
                    FROM candidate WHERE run.id=candidate.id RETURNING run.*""").fetchone()
                if not row:
                    return False
                # Session lock survives commit of the visible claim and disappears on disconnect.
                db.execute("SELECT pg_advisory_lock(hashtextextended(%s,2))", (str(row["id"]),))
                settings = db.execute("SELECT settings FROM config WHERE agent=%s AND version=%s", (row["agent"],row["version"])).fetchone()
            self._process(db, row, {**DEFAULTS, **settings["settings"], "version":row["version"]})
            return True
