"""Isolated persistence, permissions, media, network adapters and evidence checks."""
import base64
import http.client
import io
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
import tempfile
import threading
import unittest
import uuid
from unittest.mock import patch
import zipfile

from PIL import Image
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import adops
from platform_store import Context
from security import fetch_public, image_upload
from server import Studio, make_server


class PlatformTest(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.studio=Studio(tmp.name,worker=False)
        self.addCleanup(self.studio.close)
        self.store=self.studio.store
        with self.store.db(True) as db:
            _,_,self.user=self.store.authenticate(db,"tester",secrets.token_hex(16),True)
        self.product=self.call("product.create",name="등록 상품")["item"]["id"]

    def call(self,action,**p):
        return self.studio.action(self.user,action,p)

    def test_queue_retry_and_duplicate_limit(self):
        self.call("save-settings",maxJobsPerDay=1)
        job=self.call("research",productId=self.product)["job"]
        self.assertEqual(job["id"],self.call("research",productId=self.product)["job"]["id"])
        self.call("cancel-job",id=job["id"])
        with self.assertRaises(ValueError):
            self.call("retry-job",id=job["id"])
        self.call("save-settings",maxJobsPerDay=2)
        new=self.call("retry-job",id=job["id"])["job"]
        self.assertEqual(job["id"],new["retryOf"])
        self.assertTrue(self.studio.run_one())
        with self.store.db() as db:
            self.assertEqual(self.store.list(db,"jobs")[-1]["status"],"completed")

    def test_rbac_and_idempotency(self):
        for role in ("viewer","editor"):
            with self.assertRaises(PermissionError):
                self.studio.action(self.user|{"role":role},"campaign.validate",{})
        obj={"title":"신규"}
        one=self.studio.action(self.user,"create-product",obj,"same")
        self.assertEqual(one,self.studio.action(self.user,"create-product",obj,"same"))
        with self.assertRaises(ValueError):
            self.studio.action(self.user,"create-product",{"title":"다른 값"},"same")

    def test_chunk_upload_binding_retries_and_finalization(self):
        stream=io.BytesIO()
        Image.frombytes("RGB",(1050,1050),os.urandom(1050*1050*3)).save(stream,"PNG")
        raw=stream.getvalue()
        meta=dict(uploadId=str(uuid.uuid4()),productId=self.product,filename="test.png",size=len(raw),rightsConfirmed=True)
        step=1536*1024
        parts=[meta|dict(index=i//step,data=base64.b64encode(raw[i:i+step]).decode()) for i in range(0,len(raw),step)]
        def send(payload,session="first",role="admin",path="/api/upload-part"):
            return self.studio.upload_part(self.user|{"role":role},session,path,payload)
        with self.assertRaises(ValueError):
            send(parts[1])
        with self.assertRaises(PermissionError):
            send(parts[0],role="viewer")
        with self.assertRaises(ValueError):
            send(parts[0]|{"rightsConfirmed":False})
        self.assertEqual(send(parts[0]),send(parts[0]))
        with self.assertRaises(PermissionError):
            send(parts[1],session="second")
        with self.assertRaises(ValueError):
            send(meta,path="/api/upload-finish")
        with self.assertRaises(ValueError):
            send(parts[1]|{"productId":"other"})
        for part in parts[1:]:
            send(part)
        result=send(meta,path="/api/upload-finish")
        self.assertEqual(result,send(meta,path="/api/upload-finish"))
        with self.store.db() as db:
            self.assertEqual(len(self.store.list(db,"uploads")),1)

    def test_files_rollback_upload_and_backup(self):
        ctx=Context(self.store,self.user)
        (ctx.output_dir/"test.png").write_bytes(b"fixture")
        with self.assertRaises(RuntimeError), self.store.db(True) as db:
            ctx.commit(db)
            raise RuntimeError("forced rollback")
        self.assertFalse((self.store.files/"test.png").exists())
        content=io.BytesIO()
        Image.new("RGB",(4,4)).save(content,"PNG")
        encoded=base64.b64encode(content.getvalue()).decode()
        uploaded=self.call("upload-file",productId=self.product,rightsConfirmed=True,data=encoded)["upload"]
        backup=self.call("backup")["url"]
        with zipfile.ZipFile(self.store.root/backup.lstrip("/")) as archive:
            self.assertIn("files/"+uploaded["filename"],archive.namelist())
            with tempfile.TemporaryDirectory() as tmp:
                path=archive.extract("studio.sqlite3",tmp)
                db=sqlite3.connect(path)
                try:
                    self.assertEqual(db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0],0)
                finally:
                    db.close()
        with self.assertRaises(ValueError):
            image_upload(base64.b64encode(b"invalid").decode())

    def test_network_and_metadata(self):
        with self.assertRaises(ValueError):
            fetch_public("https://127.0.0.1/")
        args=dict(url="https://example.org/p",productId=self.product,rightsConfirmed=True)
        with patch("server.fetch_public",return_value={"text":"상품 근거","metadata":{"price":"3000"}}):
            self.call("import-url",**args)
            self.studio.run_one()
        with self.store.db() as db:
            self.assertEqual(self.store.list(db,"products")[0]["price"],"3000")
            self.assertEqual(self.store.list(db,"sources")[0]["metadata"]["price"],"3000")
        with self.assertRaises(ValueError):
            self.call("source.add",productId=self.product,text="내용")

    def test_evidence_check(self):
        ctx=Context(self.store,self.user)
        src=ctx.add("sources",dict(productId=self.product,type="product",rightsConfirmed=True,text="가격 2000원"))
        asset={"productId":self.product}
        msg={"sourceIds":[src["id"]],"fields":{"headline":"2000원"}}
        self.assertFalse(adops.quality_checks(ctx,asset,msg)["blocking"])
        msg["fields"]["headline"]="100% 완치 보장"
        self.assertTrue(adops.quality_checks(ctx,asset,msg)["blocking"])

    def test_approval_preparation_gates(self):
        ctx=Context(self.store,self.user)
        src=ctx.add("sources",dict(productId=self.product,type="product",rightsConfirmed=True,text="등록된 사실"))
        msg=ctx.add("messages",dict(productId=self.product,version=1,sourceIds=[src["id"]],fields={"headline":"등록된 사실"}))
        filename="a"*32+".png"
        (self.store.files/filename).write_bytes(b"test media")
        asset=ctx.add("assets",dict(productId=self.product,messageVersion=1,messageId=msg["id"],version=1,
            sourceIds=[src["id"]],filename=filename,fileUrl="/files/"+filename))
        p={"assetId":asset["id"],"title":"캠페인","budget":100,"channel":"meta"}
        with self.assertRaises(ValueError):
            adops.prepare(p,ctx)
        adops.review(dict(assetId=asset["id"],decision="approved",rightsConfirmed=True,policyConfirmed=True),ctx)
        with self.assertRaises(ValueError):
            adops.prepare(p|{"budget":100001},ctx)
        ctx.settings["emergencyStop"]=True
        with self.assertRaises(ValueError):
            adops.prepare(p,ctx)
        ctx.settings["emergencyStop"]=False
        campaign=adops.prepare(p,ctx)["campaign"]
        self.assertEqual(campaign["creative"]["fileUrl"],asset["fileUrl"])
        self.assertFalse(campaign["registration"]["ready"])
        meta=adops.run("campaign.configure",dict(campaignId=campaign["id"],accountId="1234567890",imageHash="1"*32,
                      adSetId="123",pageId="23",finalUrl="https://example.org/p"),ctx)["item"]["registration"]
        self.assertTrue(meta["ready"])
        self.assertEqual(meta["requests"][0]["payload"]["object_story_spec"]["link_data"]["image_hash"],"1"*32)
        self.assertEqual(meta["requests"][1]["payload"]["status"],"PAUSED")
        self.assertEqual(meta["requests"][1]["payload"]["creative"]["creative_id"],"{adcreative.create.id}")
        with self.assertRaises(ValueError):
            adops.run("campaign.configure",dict(campaignId=campaign["id"],creativeId="invalid"),ctx)
        with self.assertRaises(ValueError):
            adops.prepare(p,ctx)
        env={"STUDIO_META_"+k:v for k,v in dict(ENABLED="1",ACCOUNT="1234567890",VERSION="v25.0",TOKEN="mock").items()}
        with patch.dict(os.environ,env),patch("adops.validation_http",return_value={"success":True}) as transport:
            self.assertTrue(adops.run("campaign.validate",{"campaignId":campaign["id"]},ctx)["validated"])
            self.assertIn("validate_only",transport.call_args.args[0]["payload"]["execution_options"])
        google=adops.prepare(p|dict(channel="google",accountId="1234567890",businessName="브랜드",adGroupId="11",
            landscapeAssetId="21",imageAssetId="22",finalUrl="https://example.org/p"),ctx)["campaign"]
        package=google["registration"]
        self.assertTrue(package["ready"])
        payload=package["requests"][0]["payload"]
        self.assertTrue(payload["validateOnly"])
        self.assertEqual(payload["operations"][0]["create"]["adGroup"],"customers/1234567890/adGroups/11")
        self.assertEqual(payload["operations"][0]["create"]["ad"]["responsiveDisplayAd"]["squareMarketingImages"],
                         [{"asset":"customers/1234567890/assets/22"}])
        genv={"STUDIO_GOOGLE_"+k:v for k,v in dict(ENABLED="1",ACCOUNT="1234567890",VERSION="v25",TOKEN="mock",DEVELOPER_TOKEN="mock").items()}
        with patch.dict(os.environ,genv),patch("adops.validation_http",side_effect=[{},{}]) as transport:
            res=adops.run("campaign.validate",{"campaignId":google["id"]},ctx)
            self.assertEqual(res["scope"],["campaign","adGroupAd"])
            self.assertEqual(json.loads(transport.call_args.args[0]["body"]),payload)
        with patch.dict(os.environ,genv),patch("adops.validation_http",side_effect=[{},{"error":{"code":400}}]):
            with self.assertRaises(ValueError):
                adops.run("campaign.validate",{"campaignId":google["id"]},ctx)
        (self.store.files/filename).write_bytes(b"changed")
        with self.assertRaises(ValueError):
            adops.prepare(p|{"channel":"google"},ctx)
        ctx.update("sources",src["id"],{"text":"수정한 사실"})
        self.assertEqual(ctx.list("campaigns")[0]["status"],"stale")

    def test_transport_contracts(self):
        for channel,version in (("meta","v25.0"),("google","v25")):
            with self.subTest(channel=channel):
                payload,_=adops.validate_campaign(channel,"이름",20,"1234567890",version)
                self.assertTrue(payload.get("validateOnly") or "validate_only" in payload["execution_options"])
                ctx=Context(self.store,self.user)
                campaign=ctx.add("campaigns",dict(channel=channel,title="제목",budget=20))
                env={"STUDIO_"+channel.upper()+"_"+k:v for k,v in dict(ENABLED="1",VERSION=version,TOKEN="synthetic",DEVELOPER_TOKEN="fixture",ACCOUNT="1234567890").items()}
                remote=({"data":[{"account_id":"1234567890","account_currency":"KRW","ad_id":"12","impressions":"100","clicks":"3","spend":"10"}]} if channel=="meta" else
                        {"results":[{"customer":{"currencyCode":"KRW"},"metrics":{"impressions":"100","clicks":"3","costMicros":"10000000"}}]})
                with patch.dict(os.environ,env),patch("adops.validation_http",return_value=remote) as transport:
                    response=adops.run("metric.fetch",{"campaignId":campaign["id"],"externalAdId":"12","period":"2026-11-01"},ctx)
                    self.assertEqual(response["metrics"],{"impressions":100,"clicks":3,"spend":10})
                    req=transport.call_args.args[0]
                    self.assertNotIn("synthetic",req["url"])
                    self.assertNotIn("synthetic",json.dumps(response))


class HttpAuthTest(unittest.TestCase):
    def test_first_admin_session_csrf_logout_and_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            server=make_server("127.0.0.1",0,folder,worker=False)
            thread=threading.Thread(target=server.serve_forever,daemon=True)
            thread.start()
            try:
                def request(path,body=None,headers=None):
                    client=http.client.HTTPConnection("127.0.0.1",server.server_port,timeout=10)
                    try:
                        client.request("GET" if body is None else "POST",path,None if body is None else json.dumps(body),
                                       {"Content-Type":"application/json",**(headers or {})})
                        response=client.getresponse()
                        return response.status,dict(response.getheaders()),json.loads(response.read())
                    finally:
                        client.close()
                self.assertEqual(request("/api/state")[0],403)
                self.assertTrue(request("/api/session")[2]["needsSetup"])
                credentials={"name":"test","password":secrets.token_hex(16)}
                status,headers,result=request("/api/setup",credentials)
                self.assertEqual(status,200)
                cookie={"Cookie":headers["Set-Cookie"].split(";")[0]}
                self.assertEqual(request("/api/actions/create-product",{"title":"상품"},cookie)[0],403)
                signed=cookie|{"X-CSRF-Token":result["csrfToken"]}
                self.assertEqual(request("/api/actions/create-product",{"title":"상품"},signed)[0],200)
                self.assertEqual(request("/api/logout",{},signed)[0],200)
                self.assertEqual(request("/api/state",headers=cookie)[0],403)
            finally:
                server.shutdown()
                thread.join()
                server.studio.close()
                server.server_close()
            restarted=Studio(folder,worker=False)
            try:
                with restarted.store.db() as db:
                    self.assertEqual(restarted.store.list(db,"products")[0]["title"],"상품")
            finally:
                restarted.close()
