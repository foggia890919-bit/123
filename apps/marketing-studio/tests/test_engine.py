import base64
import io
import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from PIL import Image

import engine
from platform_store import Context, Store
from provider import OllamaProvider
from taxonomy import CATALOG


class EngineTests(unittest.TestCase):
    def setUp(self):
        directory=tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store=Store(directory.name)
        self.ctx=Context(self.store,{"id":"editor"})
        self.addCleanup(self.ctx.close)
        engine.seed(self.ctx)

    def product(self,name="필터",description="등록 정보"):
        return self.ctx.add("products",{"name":name,"description":description})["id"]

    def action(self,action,**payload):
        return engine.run(action,payload,self.ctx)

    def test_seed_and_review(self):
        expected=dict(approaches=22,methods=110,psychology=52,hooks=110,images=51,videos=51,designs=51)
        for kind,labels in CATALOG.items():
            self.assertEqual(len(labels),len(set(labels)),kind)
            if kind in expected: self.assertEqual(len(labels),expected[kind])
        engine.seed(self.ctx)
        self.assertEqual(len(self.ctx.list("agents")),16)
        ref=dict(title="자료 비교",text="같은 조건을 기준으로 비교",rightsConfirmed=True)
        with self.assertRaises(ValueError): self.action("add-reference",**(ref|{"rightsConfirmed":False}))
        candidate=self.action("add-reference",**ref)["candidate"]
        self.assertEqual(candidate["id"],self.action("add-reference",**ref)["candidate"]["id"])
        reviewed=self.action("review-knowledge",id=candidate["id"],status="approved")["item"]
        self.assertEqual(reviewed["referenceId"],candidate["referenceId"])
        self.assertEqual(reviewed["reviewer"],"editor")

    def test_research_quotes_and_changes(self):
        pid=self.product()
        seed=dict(url="https://example.test/research",type="competitor",rightsConfirmed=True)
        with patch.object(engine,"fetch_public",side_effect=[{"text":"가격 비교가 필요합니다."},{"text":"예산을 확인합니다."}]) as fetch:
            with self.assertRaises(ValueError):
                self.action("research",productId=pid,seeds=[seed|{"rightsConfirmed":False}])
            self.assertEqual(fetch.call_count,0)
            first=self.action("research",productId=pid,seeds=[seed])["item"]["research"]["findings"][0]
            second=self.action("research",productId=pid,seeds=[seed])["item"]["research"]["findings"][0]
        self.assertEqual(first["sourceId"],second["sourceId"])
        self.assertEqual(second["quote"],"예산을 확인합니다.")
        src=engine.find(self.ctx,"sources",first["sourceId"])
        self.assertIn("previousFingerprint",src)
        items=self.action("extract-insights",productId=pid)["items"]
        current=next(r for r in items if src["id"] in r["sourceIds"])
        self.assertEqual(current["type"],"가격 인식")
        self.assertEqual(current["evidence"],[{"sourceId":src["id"],"quote":second["quote"]}])
        self.assertGreater(current["confidence"],0)

    def test_visual_reference_method_and_invalid_evidence(self):
        pid=self.product()
        filename="c"*32+".png"
        Image.new("RGB",(900,480),"red").save(self.store.files/filename)
        media=self.ctx.add("uploads",dict(productId=pid,filename=filename,rightsConfirmed=True))
        description="먼저 고객의 질문을 보여주고 마지막에 선택 조건을 정리한다."
        proposed=dict(title="질문 회수형 선택 카드",approach="교육",steps=["질문 제시","검토 조건 표시"],
                      conditions=["확인된 조건표가 있을 때"],evidenceQuote="고객의 질문",visualObservation="붉은 바탕")
        self.ctx.settings["provider"]="ollama-local"
        args=dict(text=description,mediaId=media["id"],rightsConfirmed=True,productId=pid)
        with patch.object(OllamaProvider,"request",return_value=proposed) as transport:
            candidate=self.action("add-reference",title="시각 근거",**args)["candidate"]
            compressed=base64.b64decode(transport.call_args.args[2][0])
            with Image.open(io.BytesIO(compressed)) as thumb: self.assertEqual(thumb.size,(640,341))
            self.assertEqual(candidate["provider"],"ollama-local")
            self.assertEqual(candidate["status"],"candidate")
            self.assertEqual(candidate["steps"],proposed["steps"])
        with patch.object(OllamaProvider,"request",return_value=proposed|{"evidenceQuote":"원문에 없는 주장"}):
            fallback=self.action("add-reference",title="근거 검증",**args)["candidate"]
            self.assertEqual(fallback["provider"],"offline-rules")
            self.assertEqual(self.ctx.list("agent_runs")[-1]["attempt"],2)

    def test_video_reference_representative_frame(self):
        from production import ffmpeg
        try: encoder=ffmpeg()
        except ValueError as exc: self.skipTest(str(exc))
        pid=self.product()
        filename="d"*32+".mp4"
        subprocess.run([encoder,"-v","error","-f","lavfi","-i","color=blue:s=64x96:d=0.2",
                        "-c:v","libx264","-y",str(self.store.files/filename)],check=True,capture_output=True,timeout=20)
        asset=self.ctx.add("assets",dict(productId=pid,filename=filename,type="video"))
        frame=base64.b64decode(engine.reference_visual(self.ctx,asset))
        with Image.open(io.BytesIO(frame)) as image:
            self.assertEqual(image.format,"JPEG")
            self.assertGreater(image.height,image.width)
            self.assertGreater(image.getpixel((0,0))[2],200)

    def test_two_products_messages_and_persistence(self):
        for name,fact in [("정리함","분리형 칸막이"),("문서 검토 서비스","문서 검토 일정 제공")]:
            pid=self.product(name,fact)
            self.ctx.add("sources",dict(productId=pid,type="review",text="비용이 비싸면 어떡하죠?",rightsConfirmed=True))
            plans=self.action("generate-plans",productId=pid,count=10)["items"]
            self.assertEqual(len({r["dimensions"]["method"] for r in plans}),10)
            for i,plan in enumerate(plans):
                self.assertGreaterEqual(len(plan["dimensions"]),10)
                self.assertFalse(any(engine.similar(plan["dimensions"],r["dimensions"]) for r in plans[:i]))
                self.assertIn(fact,plan["facts"])
            msg=self.action("generate-message",planId=plans[0]["id"])["item"]
            self.assertEqual(set(msg["fields"]),set(engine.FIELDS))
            self.assertIn(fact,msg["fields"]["body"])
            self.assertNotIn("비싸면",msg["fields"]["body"])
            for field in engine.FIELDS:
                new=self.action("generate-message",messageId=msg["id"],field=field)["item"]
                self.assertEqual([k for k in engine.FIELDS if new["fields"][k]!=msg["fields"][k]],[field])
                self.assertEqual(new["versions"][-1]["fields"],msg["fields"])
                msg=new
            new=self.action("edit-message",messageId=msg["id"],fields={"cta":"문의하기"})["item"]
            self.assertEqual(new["version"],14)
        with self.store.db(write=True) as db: self.ctx.commit(db)
        with self.store.db() as db:
            self.assertEqual(len(self.store.list(db,"plans")),20)
            self.assertEqual(len(self.store.list(db,"messages")),2)
            self.assertTrue(all("inputSchema" in row for row in self.store.list(db,"agent_runs")))

    def test_learning_threshold_and_feedback(self):
        pid=self.product()
        plan=self.action("generate-plans",productId=pid)["item"]
        asset=self.ctx.add("assets",dict(productId=pid,planId=plan["id"]))
        metric=self.ctx.add("metrics",dict(assetId=asset["id"],impressions=999,clicks=11,conversions=4,contribution=20))
        self.assertEqual(self.action("learn",productId=pid)["item"]["status"],"insufficient")
        self.ctx.update("metrics",metric["id"],dict(impressions=1100,contribution=-1))
        self.assertEqual(self.action("learn",productId=pid)["item"]["status"],"no-winner")
        self.ctx.update("metrics",metric["id"],dict(contribution=20))
        self.assertEqual(self.action("learn",productId=pid)["item"]["status"],"learned")
        for explore in [30,80]:
            self.ctx.settings["explorePercent"]=explore
            plans=self.action("generate-plans",productId=pid)["items"]
            self.assertEqual(sum(r["strategyMode"]=="explore" for r in plans),explore//10)

    def test_model_http_contract_and_invalid_output_fallback(self):
        replies=[{"index":1},{"hook":0},{"index":True}]
        class Handler(BaseHTTPRequestHandler):
            def do_POST(handler):
                request=json.loads(handler.rfile.read(int(handler.headers["Content-Length"])))
                self.assertEqual(request["format"],"json")
                self.assertEqual(handler.path,"/api/chat")
                handler.send_response(200)
                handler.end_headers()
                handler.wfile.write(json.dumps({"message":{"content":json.dumps(replies.pop(0))}}).encode())
            def log_message(handler,*args): pass
        with HTTPServer(("127.0.0.1",0),Handler) as server:
            thread=threading.Thread(target=server.serve_forever,daemon=True)
            thread.start()
            try:
                with patch.dict(os.environ,{"YK_OLLAMA_URL":f"http://127.0.0.1:{server.server_port}"}):
                    self.assertEqual(OllamaProvider().choose("선택",["가","나"]),1)
                    self.assertEqual(OllamaProvider().compose("구성",{"hook":["질문"]}),{"hook":"질문"})
                    self.ctx.settings["provider"]="ollama-local"
                    self.assertEqual(engine.choose(self.ctx,"strategist","test",["가","나"]),0)
                    runs=self.ctx.list("agent_runs")
                    self.assertEqual([r["provider"] for r in runs],["ollama-local","offline-rules"])
                    self.assertEqual(runs[-1]["attempt"],2)
            finally:
                server.shutdown()
                thread.join()
