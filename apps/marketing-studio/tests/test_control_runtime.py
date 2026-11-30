import os
import threading
import time
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from agent_control import runtime


DSN = os.environ.get("STUDIO_AGENT_TEST_DATABASE_URL")


@unittest.skipUnless(DSN and runtime.psycopg, "dedicated PostgreSQL test DSN required")
class ControlRuntimeTests(unittest.TestCase):
    def setUp(self):
        from psycopg import conninfo, sql

        name = "studio_agent_test_" + uuid.uuid4().hex
        self.admin = runtime.psycopg.connect(DSN, autocommit=True)
        self.addCleanup(self.admin.close)
        self.admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
        self.addCleanup(self.admin.execute, sql.SQL("DROP DATABASE {}").format(sql.Identifier(name)))
        self.version = 1
        self.center = runtime.ControlCenter(conninfo.make_conninfo(DSN, dbname=name),
                                             lambda cfg, inputs: {"dataVersion": self.version})
        if self._testMethodName in ("test_full_catalog_workflow_after_restart","test_real_adapter_reserves_before_transport"):
            return
        nodes = [
            {"id": "director", "dependencies": [], "prompt":"v1","provider":"local-rules"},
            {"id": "product", "dependencies": ["director"], "prompt":"v1","provider":"local-rules"},
        ]
        self.enter_patch("definitions", return_value=nodes)
        self.enter_patch("validate_config", return_value=None)
        self.enter_patch("connection_status", return_value={"connected":True,"reason":""})
        self.execute = self.enter_patch("execute", side_effect=self.result)

    def enter_patch(self, attribute, **kwargs):
        change = patch.object(runtime.catalog, attribute, create=True, **kwargs)
        self.addCleanup(change.stop)
        return change.start()

    @staticmethod
    def result(cfg, inputs, upstream, ctx):
        return {"output": {"subject":inputs.get("productId"), "sources":upstream},
                "quality":1, "inputTokens":0, "outputTokens":0, "costMicros":0}

    def run_product(self, pid="one"):
        return self.center.action("run", {"agentId":"product", "input":{"productId":pid}}, "tester")

    def run_rows(self):
        return {r["id"]:r for r in self.center.snapshot()["runs"]}

    def test_full_catalog_workflow_after_restart(self):
        self.center.action("run", {"agentId":"director", "input":{"productId":"sample","brief":"예제 검증"}}, "tester")
        self.center.tick()
        self.center = runtime.ControlCenter(self.center.dsn)
        for _ in range(14):
            self.assertTrue(self.center.tick())
        self.assertFalse(self.center.tick())
        data = self.center.snapshot()
        self.assertEqual(data["counts"], {"succeeded":15}, [(r["agentId"], r["reason"]) for r in data["runs"]])
        director = next(r for r in data["runs"] if r["agentId"]=="director")
        self.assertEqual(len(director["output"]["plan"]), 15)
        for r in data["runs"]:
            self.assertEqual(r["costMicros"], 0)
            self.assertEqual(r["executionMode"], "local-tools")
        for targets in ([], ["unknown"], ["product","product"]):
            with self.assertRaises(ValueError):
                self.center.action("run", {"agentId":"director", "input":{"targets":targets}}, "tester")
        target = self.center.action("run", {"agentId":"director","input":{"productId":"sample","targets":["learning"]}}, "tester")
        for _ in range(3):
            self.assertTrue(self.center.tick())
        focused = [r for r in self.center.snapshot()["runs"] if r["workflowId"]==target["workflowId"]]
        self.assertEqual({r["agentId"] for r in focused}, {"director","analyst","learning"})
        self.assertTrue(all(r["status"]=="succeeded" for r in focused))

    def test_config_context_and_product_isolation(self):
        first = self.run_product()
        self.center.tick()
        self.center.tick()
        again = self.run_product()
        self.center.tick()
        self.center.tick()
        row = self.run_rows()[again["runId"]]
        self.assertEqual((row["status"], row["cacheSource"]), ("cached", first["runId"]))
        self.assertEqual(self.execute.call_count, 2)
        for i, pid in enumerate(["two", "one"]):
            self.version += i
            new = self.run_product(pid)
            self.center.tick()
            self.center.tick()
            row = self.run_rows()[new["runId"]]
            self.assertEqual(row["output"]["sources"]["director"]["subject"], pid)
            self.assertEqual(row["status"], "succeeded")
        self.center.action("save", {"agentId":"product", "version":1, "prompt":"v2"}, "tester")
        self.run_product()
        self.center.tick()
        self.center.tick()
        comparison = self.center.snapshot()["comparisons"][0]
        self.assertEqual((comparison["before"]["version"],comparison["after"]["version"]), (1,2))
        self.assertEqual(comparison["sampleCount"], 1)
        self.version = 1
        self.run_product("two")
        self.center.tick()
        self.center.tick()
        comparison = self.center.snapshot()["comparisons"][0]
        self.assertEqual(comparison["sampleCount"], 2)
        self.assertEqual(comparison["after"]["avgQuality"],1)
        self.assertIsNotNone(comparison["before"]["avgDurationMs"])
        with self.assertRaises(ValueError):
            self.center.action("save", {"agentId":"product", "version":1}, "tester")

    def test_lifetime_totals_exceed_recent_history(self):
        with self.center._db() as db:
            db.execute("""INSERT INTO run(id,workflow,agent,version,inputs,parents,actor,status,result)
                          SELECT gen_random_uuid(),gen_random_uuid(),'product',1,'{}','{}','tester','succeeded',
                          '{"output":{"ok":true},"inputTokens":3,"outputTokens":2,"costMicros":4}'::jsonb
                          FROM generate_series(1,210)""")
        snap = self.center.snapshot()
        self.assertEqual(len(snap["runs"]), 200)
        self.assertEqual(snap["counts"]["succeeded"], 210)
        totals = snap["totals"]
        self.assertEqual((totals["inputTokens"], totals["outputTokens"], totals["costMicros"]), (630,420,840))
        self.assertEqual(totals["resultCount"], 210)
        self.assertGreater(totals["resultBytes"], 210)
        cfg = next(r for r in snap["agents"] if r["id"]=="product")
        self.assertEqual(cfg["resultBytes"], totals["resultBytes"])
        cursor=None
        history=[]
        while True:
            page=self.center.action("history",{"cursor":cursor,"agentId":"product"},"tester")
            history.extend(r["id"] for r in page["runs"])
            cursor=page["nextCursor"]
            if not cursor:
                break
        self.assertEqual(len(set(history)),210)
        self.assertEqual(history[:200],[r["id"] for r in snap["runs"]])

    def test_paid_unknown_usage_reservation_and_explicit_retry(self):
        self.center.action("save", {"agentId":"product","provider":"gemini","maxCostMicros":10,"maxDailyCostMicros":20}, "tester")
        first = self.run_product()
        self.center.tick()
        err = ValueError("미확정 비용")
        err.billing = {"inputTokens":None,"outputTokens":None,"costMicros":None,"usageSource":"unknown-after-dispatch"}
        err.retryable = True
        def uncertain(cfg,inputs,parents,ctx):
            ctx["limits"]["beforePaidDispatch"]()
            raise err
        self.execute.side_effect = uncertain
        self.center.tick()
        self.assertIsNone(self.run_rows()[first["runId"]]["costMicros"])
        repeated = self.run_product()
        self.center.tick()
        self.center.tick()
        self.assertEqual(self.run_rows()[repeated["runId"]]["status"], "blocked")
        def success(cfg,inputs,parents,ctx):
            if cfg["provider"]=="gemini":
                ctx["limits"]["beforePaidDispatch"]()
            return {**self.result(cfg,inputs,parents,ctx), "costMicros":7 if cfg["provider"]=="gemini" else 0}
        self.execute.side_effect = success
        manual = self.center.action("retry", {"runId":first["runId"]}, "tester")
        self.center.tick()
        self.center.tick()
        self.assertEqual(self.run_rows()[manual["runId"]]["costMicros"], 7)
        next_product = self.run_product("two")
        self.center.tick()
        self.center.tick()
        self.assertIn("일별 비용", self.run_rows()[next_product["runId"]]["reason"])
        self.assertEqual(self.center.snapshot()["totals"]["unknownCostMicros"], 1)

    def test_paid_preflight_and_cancel_before_dispatch(self):
        self.center.action("save", {"agentId":"product","provider":"gemini","maxCostMicros":5,"maxDailyCostMicros":10}, "tester")
        self.run_product()
        self.center.tick()
        self.execute.side_effect=ValueError("미전송 입력 검증 오류")
        self.center.tick()
        task=self.run_product()
        self.center.tick()
        entered,release=threading.Event(),threading.Event()
        dispatched=[]
        def stalled(cfg,inputs,parents,ctx):
            entered.set()
            self.assertTrue(release.wait(10))
            ctx["limits"]["beforePaidDispatch"]()
            dispatched.append(True)
            return self.result(cfg,inputs,parents,ctx)
        self.execute.side_effect=stalled
        with ThreadPoolExecutor(max_workers=1) as pool:
            future=pool.submit(self.center.tick)
            try:
                self.assertTrue(entered.wait(5))
                self.center.action("cancel",{"runId":task["runId"]},"tester")
            finally:
                release.set()
            future.result(5)
        self.assertFalse(dispatched)
        with self.center._db() as db:
            self.assertEqual(db.execute("SELECT count(*) AS n FROM paid_budget").fetchone()["n"],0)
            self.assertEqual(db.execute("SELECT count(*) AS n FROM paid_intent").fetchone()["n"],0)

    def test_invalid_legacy_schedule_does_not_block_queue(self):
        with self.assertRaises(ValueError):
            self.center.action("save", {"agentId":"director","scheduleMinutes":1,"scheduleInput":{"targets":[]}}, "tester")
        self.run_product()
        with self.center._db() as db:
            db.execute("""UPDATE config SET settings=settings || '{"scheduleMinutes":1,"scheduleInput":{"targets":[]}}' WHERE agent='director'""")
            db.execute("INSERT INTO schedule VALUES ('director',now())")
        self.assertTrue(self.center.tick())
        self.assertTrue(self.center.tick())
        self.assertEqual(self.center.snapshot()["counts"],{"succeeded":2,"failed":1})

    def test_completion_uses_wall_clock(self):
        from datetime import datetime
        self.run_product()
        def slow(*args):
            time.sleep(0.12)
            return self.result(*args)
        self.execute.side_effect=slow
        self.center.tick()
        completed=next(r for r in self.run_rows().values() if r["status"]=="succeeded")
        elapsed=datetime.fromisoformat(completed["finishedAt"])-datetime.fromisoformat(completed["startedAt"])
        self.assertGreaterEqual(elapsed.total_seconds(),0.12)

    def test_concurrent_request_receipt_is_atomic(self):
        payload={"agentId":"product","input":{"productId":"one"},"_requestId":"fixture-123"}
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs=[pool.submit(self.center.action,"run",payload,"tester") for _ in range(2)]
            first,second=[job.result(10) for job in jobs]
        self.assertEqual(first,second)
        self.assertEqual(self.center.snapshot()["counts"],{"queued":2})
        with self.assertRaises(ValueError):
            self.center.action("run",{**payload,"input":{"productId":"two"}},"tester")
        third=self.center.action("run",payload,"another-actor")
        self.assertNotEqual(first["workflowId"],third["workflowId"])

    def test_real_adapter_reserves_before_transport(self):
        from agent_control import providers
        env={"STUDIO_AGENT_ALLOW_PAID":"1","STUDIO_AGENT_GEMINI_KEY":"fixture",
             "STUDIO_AGENT_GEMINI_PRICING":'{"gemini-fixture":{"inputMicrosPerMillion":1000,"outputMicrosPerMillion":1000}}'}
        def transport(*args):
            with self.center._db() as db:
                self.assertEqual(db.execute("SELECT reserved FROM paid_budget").fetchone()["reserved"],100)
            return {"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":10,"totalTokenCount":30},
                    "candidates":[{"finishReason":"STOP","content":{"parts":[{"text":'{"index":0,"review":"검토 완료"}'}]}}]}
        with patch.dict(os.environ,env), patch.object(providers,"gemini_transport",side_effect=transport) as send:
            self.center.action("save",{"agentId":"product","provider":"gemini","model":"gemini-fixture",
                                      "maxDailyCostMicros":100,"maxCostMicros":100},"tester")
            result=self.run_product()
            self.center.tick()
            self.center.tick()
            row=self.run_rows()[result["runId"]]
            self.assertEqual(row["status"],"succeeded",row["reason"])
            self.assertEqual(row["costMicros"],1)
            send.assert_called_once()
            with self.center._db() as db:
                self.assertEqual(db.execute("SELECT reserved FROM paid_budget").fetchone()["reserved"],1)

    def test_concurrent_workers_cache_and_cancel(self):
        entered, release = threading.Event(), threading.Event()
        first, second = self.run_product(), self.run_product()

        def slow(*args):
            entered.set()
            self.assertTrue(release.wait(10))
            return self.result(*args)

        self.execute.side_effect = slow
        with ThreadPoolExecutor(max_workers=2) as pool:
            worker = pool.submit(self.center.tick)
            try:
                self.assertTrue(entered.wait(5))
                self.assertTrue(self.center.tick())
                snapshot = self.center.snapshot()
                self.assertEqual(snapshot["counts"].get("running"), 1)
                self.assertEqual(self.execute.call_count, 1)
                self.center.action("cancel", {"runId":first["runId"]}, "tester")
            finally:
                release.set()
            worker.result(5)
        self.assertEqual(self.run_rows()[first["runId"]]["status"], "cancelled")
        with self.center._db() as db:
            db.execute("UPDATE run SET ready_at=now() WHERE status='queued'")
        self.center.tick()
        self.center.tick()
        self.assertEqual(self.run_rows()[second["runId"]]["status"], "succeeded")

    def test_failure_retry_and_due_schedule(self):
        self.center.action("save", {"agentId":"director", "maxAttempts":2}, "tester")
        root = self.run_product()
        err = ValueError("일시적 오류")
        err.retryable = True
        self.execute.side_effect = err
        self.center.tick()
        with self.center._db() as db:
            db.execute("UPDATE run SET ready_at=now() WHERE status='queued'")
        self.center.tick()
        self.center.tick()
        rows = self.run_rows()
        source = rows[rows[root["runId"]]["dependencies"][0]]
        self.assertEqual((source["attempt"],source["status"],len(source["history"])), (2,"failed",1))
        self.assertEqual(rows[root["runId"]]["status"], "blocked")
        self.assertIsNone(source["costMicros"])
        self.execute.side_effect = self.result
        retried = self.center.action("retry", {"runId":root["runId"]}, "tester")
        self.center.tick()
        self.center.tick()
        self.assertEqual(self.run_rows()[retried["runId"]]["status"], "succeeded")
        self.center.action("save", {"agentId":"director","scheduleMinutes":10,"scheduleInput":{"productId":"scheduled"}}, "tester")
        with self.center._db() as db:
            db.execute("UPDATE schedule SET next_at=now()")
        self.center.tick()
        self.center.tick()
        self.assertFalse(self.center.tick())
        latest = [r for r in self.run_rows().values() if r["input"].get("productId")=="scheduled"]
        self.assertEqual({r["agentId"] for r in latest}, {"director","product"})
