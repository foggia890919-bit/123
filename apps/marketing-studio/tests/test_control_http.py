"""Agent center HTTP and browser acceptance with disposable studio and PostgreSQL DBs."""
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import unittest
import uuid
from http.cookiejar import CookieJar
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import build_opener, HTTPCookieProcessor, Request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from server import make_server


class ControlHttpTest(unittest.TestCase):
    def test_product_knowledge_scope(self):
        from agent_control.catalog import definitions
        from agent_control.studio_context import load_context
        from platform_store import Store
        store = Store(self.enterContext(tempfile.TemporaryDirectory()))
        configs = {item["id"]:item for item in definitions()}
        with store.db(True) as db:
            for pid in ("first","second"):
                store.save(db,"products",{"id":pid,"name":pid,"internal":"private"})
                store.save(db,"sources",{"id":pid,"productId":pid,"type":"리뷰","text":"직접 제공한 의견","rightsConfirmed":True})
            store.save(db,"sources",{"id":"no-right","productId":"first","type":"review","text":"미승인","rightsConfirmed":False})
            store.save(db,"sources",{"id":"other-type","productId":"first","type":"광고","text":"다른 자료","rightsConfirmed":True})
            store.save(db,"knowledge_designs",{"id":"approved","title":"텍스트 중심","status":"approved"})
            store.save(db,"knowledge_designs",{"id":"candidate","title":"미검토","status":"candidate"})
        def knowledge(agent,**changes):
            return load_context(store,{**configs[agent],**changes},{"productId":"first"})["knowledge"]
        self.assertEqual(knowledge("product")["products"],[{"id":"first","name":"first"}])
        self.assertEqual([r["id"] for r in knowledge("customer")["reviews"]],["first"])
        self.assertEqual([r["id"] for r in knowledge("competitor")["competitors"]],["other-type"])
        self.assertEqual(knowledge("customer",permissions=[]),{})
        self.assertEqual(knowledge("customer",knowledge=[]),{})
        with self.assertRaises(ValueError):
            knowledge("customer",tools=[])
        self.assertEqual(knowledge("creative")["taxonomy"],[{"id":"approved","title":"텍스트 중심","kind":"designs"}])

    def start_server(self, dsn="", worker=False):
        with patch.dict(os.environ, {"STUDIO_AGENT_DATABASE_URL": dsn}):
            self.http = make_server("127.0.0.1", 0, self.enterContext(tempfile.TemporaryDirectory()), worker)
        self.url = f"http://127.0.0.1:{self.http.server_port}"
        thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.http.server_close)
        self.addCleanup(self.http.studio.close)
        self.addCleanup(thread.join)
        self.addCleanup(self.http.shutdown)
        self.client = build_opener(HTTPCookieProcessor(CookieJar()))

    def request(self, path, payload=None, csrf=""):
        data = None if payload is None else json.dumps(payload).encode()
        req = Request(self.url+path, data=data, headers={"Origin":self.url,"Content-Type":"application/json","X-CSRF-Token":csrf})
        try:
            with self.client.open(req) as response:
                return response.status, json.load(response)
        except HTTPError as exc:
            return exc.code, json.load(exc)

    def test_access_and_unavailable_db(self):
        self.start_server()
        path = "/api/agent-control"
        self.assertEqual(self.request(path)[0],403)
        _, admin = self.request("/api/setup",{"name":"테스트 관리자","password":secrets.token_urlsafe(18)})
        token = admin["csrfToken"]
        code, snapshot = self.request(path)
        self.assertEqual((code, snapshot["available"], len(snapshot["agents"])),(200,False,15))
        self.assertEqual(self.request(path+"/run",{"agentId":"product"})[0],403)
        self.assertEqual(self.request(path+"/run",{"agentId":"product"},token)[0],503)
        self.assertEqual(self.request("/api/state")[0],200)
        passwd = secrets.token_urlsafe(18)
        self.assertEqual(self.request("/api/actions/create-staff",{"name":"열람 직원","role":"viewer","password":passwd},token)[0],200)
        self.request("/api/logout",{},token)
        _,viewer = self.request("/api/login",{"name":"열람 직원","password":passwd})
        self.assertEqual(self.request(path)[0],403)
        self.assertEqual(self.request(path+"/retry",{"runId":"test"},viewer["csrfToken"])[0],403)

    def test_legacy_without_control_dependencies(self):
        import builtins
        original = builtins.__import__
        def missing(name, *args, **kwargs):
            if name == "agent_control.runtime":
                raise ModuleNotFoundError("jsonschema unavailable",name="jsonschema")
            return original(name,*args,**kwargs)
        with patch("builtins.__import__",side_effect=missing):
            self.start_server()
        self.assertEqual(self.request("/api/session")[0],200)
        self.request("/api/setup",{"name":"테스트","password":secrets.token_urlsafe(18)})
        self.assertEqual(self.request("/api/state")[0],200)
        self.assertFalse(self.request("/api/agent-control")[1]["available"])

    @unittest.skipUnless(os.getenv("STUDIO_AGENT_TEST_DATABASE_URL"),"disposable PostgreSQL DSN required")
    def test_legacy_archive_restart_and_replay(self):
        import sqlite3
        from contextlib import closing
        import psycopg
        from psycopg import sql
        from psycopg.conninfo import make_conninfo
        from agent_control.legacy import archive_pending
        from agent_control.runtime import ControlCenter
        from platform_store import Store
        name = "agent_archive_"+uuid.uuid4().hex
        conn = self.enterContext(psycopg.connect(os.environ["STUDIO_AGENT_TEST_DATABASE_URL"],autocommit=True))
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
        self.addCleanup(conn.execute,sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))
        dsn = make_conninfo(os.environ["STUDIO_AGENT_TEST_DATABASE_URL"],dbname=name)
        self.assertTrue(ControlCenter(dsn).snapshot()["available"])
        directory = self.enterContext(tempfile.TemporaryDirectory())
        with closing(sqlite3.connect(Path(directory)/"studio.sqlite3")) as initial, initial:
            initial.execute("CREATE TABLE agent_runs(id TEXT PRIMARY KEY,data TEXT NOT NULL)")
            initial.execute("INSERT INTO agent_runs VALUES(?,?)",("old",json.dumps({"id":"old"})))
        store = Store(directory)
        with store.db(True) as db:
            store.save(db,"agent_runs",{"id":"new","role":"product","output":{"sample":"test"}})
        with self.assertRaisesRegex(ValueError,"rollback"):
            with store.db(True) as db:
                store.save(db,"agent_runs",{"id":"rollback"})
                raise ValueError("rollback")
        with patch("psycopg.connect",side_effect=psycopg.OperationalError("test")):
            with self.assertRaises(psycopg.OperationalError):
                archive_pending(store,dsn)
        store = Store(directory)
        db_method = store.db
        def ack_interrupted(write=False):
            if write:
                raise OSError("ack interrupted")
            return db_method()
        with patch.object(store,"db",side_effect=ack_interrupted), self.assertRaises(OSError):
            archive_pending(store,dsn)
        self.assertEqual(archive_pending(store,dsn),1)
        self.assertEqual(archive_pending(store,dsn),0)
        with store.db() as db:
            self.assertEqual([r["id"] for r in store.list(db,"agent_runs")],["old","new"])
        with psycopg.connect(dsn) as db:
            archived=db.execute("SELECT source_run_id,record FROM studio_agent_control.legacy_execution").fetchall()
            self.assertEqual([(r[0],r[1]["output"]) for r in archived],[("new",{"sample":"test"})])
            self.assertEqual(db.execute("SELECT count(*) FROM studio_agent_control.run").fetchone()[0],0)

    @unittest.skipUnless(os.getenv("STUDIO_AGENT_TEST_DATABASE_URL"),"disposable PostgreSQL DSN required")
    def test_browser_control(self):
        import psycopg
        from psycopg import sql
        from psycopg.conninfo import make_conninfo
        from playwright.sync_api import expect, sync_playwright

        name = "agent_browser_"+uuid.uuid4().hex
        conn = self.enterContext(psycopg.connect(os.environ["STUDIO_AGENT_TEST_DATABASE_URL"],autocommit=True))
        conn.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
        self.addCleanup(conn.execute,sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))
        self.start_server(make_conninfo(os.environ["STUDIO_AGENT_TEST_DATABASE_URL"],dbname=name),True)
        with self.http.studio.store.db(True) as db:
            self.http.studio.store.save(db,"products",{"id":"browser-product","name":"시험 기록장","usp":"무지 내지"})
            self.http.studio.store.save(db,"agent_runs",{"id":"browser-legacy","role":"product","output":{"archived":True}})
        pw = self.enterContext(sync_playwright())
        exe = os.getenv("STUDIO_CHROMIUM")
        if os.name == "nt" and not exe:
            candidates = [Path(os.environ.get("ProgramFiles",""))/"Google/Chrome/Application/chrome.exe",
                          Path(os.environ.get("ProgramFiles(x86)",""))/"Microsoft/Edge/Application/msedge.exe"]
            exe = next((str(p) for p in candidates if p.is_file()),None)
        browser = pw.chromium.launch(executable_path=exe,headless=True)
        self.addCleanup(browser.close)
        page = browser.new_page(viewport={"width":1380,"height":900})
        failures = []
        page.on("pageerror",lambda error:failures.append(str(error)))
        page.goto(self.url+"/#agent-control")
        page.get_by_label("사용자 이름").fill("브라우저 관리자")
        page.get_by_label("비밀번호").fill(secrets.token_urlsafe(18))
        page.get_by_role("button",name="관리자 계정 만들기").click()
        expect(page.locator(".agent-choice")).to_have_count(15)
        page.locator('.agent-choice[data-id="product"]').click()
        page.get_by_role("button",name="수동 실행").click()
        submitted_keys = []
        def lost_first_reply(route):
            submitted_keys.append(route.request.headers.get("idempotency-key"))
            if len(submitted_keys) == 1:
                accepted = route.fetch()
                self.assertEqual(accepted.status,200)
                route.abort("failed")
            else:
                route.continue_()
        page.route("**/api/agent-control/run",lost_first_reply)
        page.get_by_role("button",name="실행 요청").click()
        page.get_by_role("button",name="실행 기록",exact=True).click()
        finished = page.locator('.card').filter(has_text="성공").filter(has_text="상품")
        expect(finished.first).to_be_visible(timeout=40000)
        self.assertEqual(len(submitted_keys),2)
        self.assertTrue(submitted_keys[0])
        self.assertEqual(submitted_keys[0],submitted_keys[1])
        with psycopg.connect(self.http.studio.control.dsn) as checked:
            self.assertEqual(checked.execute("SELECT count(*) FROM studio_agent_control.run WHERE agent='product'").fetchone()[0],1)
            archived=checked.execute("SELECT record FROM studio_agent_control.legacy_execution WHERE source_run_id=%s",("browser-legacy",)).fetchone()
            self.assertEqual(archived[0]["output"],{"archived":True})
        page.unroute("**/api/agent-control/run",lost_first_reply)
        finished.first.get_by_role("button",name="입출력 및 상세 기록").click()
        expect(page.get_by_role("dialog")).to_contain_text("시험 기록장")
        page.get_by_role("button",name="닫기",exact=True).click()
        page.get_by_role("button",name="파이프라인",exact=True).click()
        expect(page.locator(".pipeline-node")).to_have_count(15)
        expected={(e["from"],e["to"]) for e in self.http.studio.control.snapshot()["edges"]}
        edges=page.locator(".pipeline-edge").evaluate_all("els => els.map(el => [el.dataset.from,el.dataset.to])")
        self.assertEqual(set(map(tuple,edges)),expected)
        self.assertEqual(len(edges),len(expected))
        self.assertGreater(page.locator(".pipeline-edge.highlighted").count(),0)
        shot_dir=os.environ.get("STUDIO_PIPELINE_SCREENSHOTS")
        if shot_dir:
            page.locator(".pipeline-scroll").screenshot(path=str(Path(shot_dir)/"pipeline-desktop.png"))
        page.set_viewport_size({"width":390,"height":820})
        page.get_by_role("button",name="파이프라인",exact=True).click()
        self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"),390)
        self.assertTrue(page.locator(".pipeline-scroll").evaluate("el=>el.scrollWidth>el.clientWidth"))
        if shot_dir:
            page.locator(".pipeline-scroll").screenshot(path=str(Path(shot_dir)/"pipeline-mobile.png"))
        page.locator('.pipeline-node[data-id="product"]').click()
        expect(page.locator(".agent-detail h2").first).to_have_text("상품 분석가")
        page.set_viewport_size({"width":1380,"height":900})
        page.get_by_role("button",name="설정 변경").click()
        page.get_by_label("프롬프트",exact=True).fill("시험 상품의 근거를 검토한다.")
        page.get_by_role("button",name="새 버전 저장").click()
        expect(page.get_by_role("dialog")).not_to_be_visible()
        expect(page.locator(".agent-detail")).to_contain_text("시험 상품의 근거")
        page.get_by_role("button",name="수동 실행").click()
        page.get_by_role("button",name="실행 요청").click()
        page.get_by_role("button",name="버전 비교").click()
        expect(page.locator(".card")).to_contain_text("변경 후",timeout=40000)
        # Insert historical terminal runs only in this disposable database.
        with psycopg.connect(self.http.studio.control.dsn) as fixture:
            fixture.execute("""INSERT INTO studio_agent_control.run
                (id,workflow,agent,version,inputs,parents,actor,status,created_at,result)
                SELECT gen_random_uuid(),gen_random_uuid(),'market',1,
                jsonb_build_object('archived',n),ARRAY[]::uuid[],'browser-fixture','succeeded',
                now()-n*interval '1 day',jsonb_build_object('output',jsonb_build_object('sample',n))
                FROM generate_series(1,205) n""")
        page.get_by_role("button",name="실행 기록",exact=True).click()
        page.get_by_label("기록의 에이전트").select_option("market")
        next_page = page.get_by_role("button",name="다음 페이지")
        expect(next_page).to_be_visible()
        for page_number in range(2,6):
            with page.expect_response("**/api/agent-control/history"):
                next_page.click()
            expect(page.get_by_text(f"페이지 {page_number}",exact=True)).to_be_visible()
        expect(next_page).to_have_count(0)
        page.locator('[data-do="agent:detail"]').last.click()
        expect(page.get_by_role("dialog")).to_contain_text('"archived": 205')
        expect(page.get_by_role("dialog")).to_contain_text('"sample": 205')
        page.get_by_role("button",name="닫기",exact=True).click()
        page.get_by_role("button",name="이전 페이지").click()
        expect(next_page).to_be_visible()
        for width in (1380,390):
            page.set_viewport_size({"width":width,"height":820})
            page.get_by_role("button",name="에이전트",exact=True).click()
            expect(page.locator(".agent-choice")).to_have_count(15)
            self.assertLessEqual(page.evaluate("document.documentElement.scrollWidth"),width)
        page.get_by_role("link",name="기존 작업 기록",exact=True).click()
        expect(page.get_by_role("heading",name="작업 대기열")).to_be_visible()
        self.assertEqual(failures,[])
