"""Run with python server.py --data /private/studio --port 8765."""
import argparse
import base64
import collections
import hashlib
import getpass
import hmac
import ipaddress
import json
import logging
import mimetypes
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import zipfile
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import engine
import production
import media_provider
from platform_store import COLLECTIONS, Context, Store, encode, now, password_hash, require, uid
from security import fetch_public, image_upload

ROOT=Path(__file__).resolve().parent
ASYNC={"import-url","research","extract-insights","generate-plans","generate-message","learn","asset.render"}
ENGINE={"create-product","add-source","add-reference","review-knowledge","edit-message","edit-source","edit-insight","edit-plan","add-knowledge"} | (ASYNC-{"asset.render","import-url"})
REVIEW={"review.decide","campaign.prepare","review-knowledge"}
ADMIN={"save-settings","create-staff","update-staff","backup"}
PRODUCTION={"asset.render","review.decide","campaign.prepare","metric.add","metric.fetch","campaign.validate"}
PRODUCTION.add("campaign.configure")
REVIEW.update({"metric.fetch","campaign.validate","campaign.configure"})
ACTIONS=ENGINE|PRODUCTION|ADMIN|{"import-url","upload-file","cancel-job","retry-job"}
ROLES={"viewer","editor","reviewer","admin"}
UPLOAD_PART_BYTES=1536*1024


def allowed(user,action):
    role=user["role"]
    if action not in ACTIONS:
        raise ValueError("알 수 없는 작업입니다.")
    if not (role=="admin" or (role=="reviewer" and action in REVIEW|{"metric.add"}) or
            (role=="editor" and action not in REVIEW|ADMIN)):
        raise PermissionError("이 작업에 필요한 직원 권한이 없습니다.")


def public_job(job):
    return {k:v for k,v in job.items() if k not in ("payload","actor")}


class Studio:
    def __init__(self,directory,worker=True):
        self.store=Store(directory)
        try:
            from agent_control.runtime import ControlCenter
            from agent_control.studio_context import load_context
        except ModuleNotFoundError as exc:
            if exc.name!="jsonschema":
                raise
            self.control=None
        else:
            self.control=ControlCenter(os.environ.get("STUDIO_AGENT_DATABASE_URL"),lambda cfg,inputs:load_context(self.store,cfg,inputs))
        self.control_thread=None
        self.lock=threading.RLock()
        self.pending_uploads={}
        self.wake=threading.Event()
        self.stopping=threading.Event()
        self.thread=None
        ctx=Context(self.store,{"id":"system","name":"system","role":"admin"})
        engine.seed(ctx)
        with self.store.db(True) as db:
            ctx.commit(db)
            registered={r.get("filename") for t in ("uploads","assets") for r in self.store.list(db,t)}
            for path in self.store.files.iterdir():
                if re.fullmatch(r"[a-f0-9]{32}\.(?:png|jpeg|mp4)",path.name) and path.name not in registered and path.is_file():
                    path.unlink()
            for path in self.store.root.glob("stage-*"):
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
            for job in self.store.list(db,"jobs"):
                if job["status"]=="running":
                    job.update(status="failed",error="서버가 재시작되었습니다. 다시 시도하세요.")
                    self.store.save(db,"jobs",job)
        if worker:
            self.thread=threading.Thread(target=self.work,daemon=True)
            self.thread.start()
            if self.control and self.control.dsn:
                self.control_thread=threading.Thread(target=self.control_work,name="studio-agent-control",daemon=True)
                self.control_thread.start()

    def control_work(self):
        from agent_control.legacy import archive_pending
        while not self.stopping.is_set():
            try:
                worked=self.control.tick()
                archived=archive_pending(self.store,self.control.dsn)
                delay=0.1 if worked or archived else 2
            except Exception as exc:
                logging.warning("Agent control worker unavailable (%s)",type(exc).__name__)
                delay=10
            self.stopping.wait(delay)

    def close(self):
        self.stopping.set()
        self.wake.set()
        if self.control_thread:
            self.control_thread.join()
        if self.thread:
            self.thread.join(10)
        with self.lock:
            for key in list(self.pending_uploads):
                self.discard_upload(key)

    def discard_upload(self,key):
        with self.lock:
            upload=self.pending_uploads.pop(key,None)
            if upload:
                upload["timer"].cancel()
                upload["file"].close()

    def upload_part(self,user,session,path,p):
        allowed(user,"upload-file")
        key=p.get("uploadId")
        require(isinstance(key,str) and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}",key),"업로드 식별자를 확인하세요.")
        owner=(user["id"],hashlib.sha256(session.encode()).digest())
        with self.lock:
            upload=self.pending_uploads.get(key)
            if upload and upload["owner"]!=owner:
                raise PermissionError("이 업로드에 접근할 수 없습니다.")
            if upload and time.monotonic()>=upload["expires"]:
                self.discard_upload(key)
                upload=None
            if path=="/api/upload-finish":
                require(upload,"업로드를 다시 시작하세요.")
                if "result" in upload:
                    return upload["result"]
                f=upload["file"]
                require(f.seek(0,os.SEEK_END)==upload["size"],"업로드할 조각이 남았습니다.")
                f.seek(0)
                payload=upload["metadata"]|{"data":base64.b64encode(f.read()).decode("ascii")}
                upload["result"]=self.action(user,"upload-file",payload,"upload:"+key)
                f.close()
                return upload["result"]
            size,index=p.get("size"),p.get("index")
            require(type(size) is int and 0<size<=5*1024*1024 and type(index) is int and 0<=index*UPLOAD_PART_BYTES<size,"파일 크기 또는 순서를 확인하세요.")
            metadata={k:p.get(k) for k in ("filename","productId","rightsConfirmed")}
            require(metadata["rightsConfirmed"] is True and isinstance(metadata["filename"],str) and 0<len(metadata["filename"])<=255,"파일 이름과 사용 권한을 확인하세요.")
            require(isinstance(p.get("data"),str),"파일 조각이 필요합니다.")
            data=base64.b64decode(p["data"],validate=True)
            offset=index*UPLOAD_PART_BYTES
            require(len(data)==min(UPLOAD_PART_BYTES,size-offset),"파일 조각 크기를 확인하세요.")
            if not upload:
                require(index==0,"첫 파일 조각부터 전송하세요.")
                require(len(self.pending_uploads)<64 and sum(u["owner"]==owner and "result" not in u for u in self.pending_uploads.values())<4,"진행 중인 업로드가 많습니다.")
                with self.store.db() as db:
                    require(any(r["id"]==metadata["productId"] for r in self.store.list(db,"products")),"상품을 선택하세요.")
                timer=threading.Timer(600,self.discard_upload,args=(key,))
                timer.daemon=True
                upload=dict(owner=owner,size=size,metadata=metadata,file=tempfile.TemporaryFile(),timer=timer,expires=time.monotonic()+600)
                self.pending_uploads[key]=upload
                timer.start()
            require(upload["size"]==size and upload["metadata"]==metadata and "result" not in upload,"업로드 정보가 변경되었습니다.")
            f=upload["file"]
            end=f.seek(0,os.SEEK_END)
            require(offset<=end,"파일 조각을 순서대로 전송하세요.")
            if offset==end:
                f.write(data)
            else:
                f.seek(offset)
                require(f.read(len(data))==data,"이미 전송한 파일 조각이 다릅니다.")
            return {"ok":True}

    def state(self,user):
        with self.store.db() as db:
            result={name:self.store.list(db,name) for name in COLLECTIONS if not name.startswith("knowledge_")}
            result["jobs"]=[public_job(j) for j in result["jobs"]]
            result.update(user=user,settings=self.store.settings(db),staff=[],audit=[])
            result["settings"]["backgroundProvider"]=media_provider.provider_name()
            if user["role"]=="admin":
                result["staff"]=[dict(r)|{"active":bool(r["active"])} for r in db.execute("SELECT id,name,role,active FROM staff ORDER BY name")]
                result["audit"]=[dict(r) for r in db.execute("SELECT *,at AS createdAt,actor AS userName FROM audit ORDER BY id DESC LIMIT 500")]
        result["knowledge"]=engine.get_knowledge(Context(self.store,user))
        return result

    def dispatch(self, action,p,ctx):
        if action=="create-product":
            title=str(p.get("title") or p.get("name") or "").strip()[:200]
            require(title,"상품명을 입력하세요.")
            fields={k:str(p.get(k) or "").strip()[:12000] for k in
                    ("category","description","price","usp","url","target")}
            item=ctx.add("products",fields|{"title":title,"name":title,"registeredBy":ctx.user["id"]})
            return {"item":item,"product":item}
        if action=="import-url":
            require(p.get("rightsConfirmed") is True,"수집 권한을 확인하세요.")
            imported=fetch_public(p.get("url"))
            p=p|imported
            action="add-source"
        else:
            imported=None
        if action=="add-source":
            pid=p.get("productId")
            require(any(r["id"]==pid for r in ctx.list("products")),"상품을 선택하세요.")
            require(p.get("rightsConfirmed") is True,"자료 수집 및 사용 권한을 확인하세요.")
            body=str(p.get("text") or "").strip()[:24000]
            require(body,"근거 내용을 입력하세요.")
            digest=hashlib.sha256(body.encode()).hexdigest()
            url=str(p.get("url") or "").strip()[:2048]
            src={"title":str(p.get("title") or url or body[:60])[:200],"text":body,
                 "type":str(p.get("type") or "product")[:80],"url":url,"rightsConfirmed":True,
                 "productId":pid,"fingerprint":digest}
            if imported:
                src["metadata"]=imported["metadata"]
                if imported["metadata"] and src["type"]=="product":
                    product=next(r for r in ctx.list("products") if r["id"]==pid)
                    extracted={k:v for k,v in imported["metadata"].items()
                               if k in ("price","currency","description","imageUrl","attributes","usp") and v and not product.get(k)}
                    if extracted:
                        ctx.update("products",pid,extracted|{"metadataSourceUrl":url})
            old=next((r for r in ctx.list("sources") if r.get("productId")==pid and
                      (r.get("fingerprint")==digest or (url and url==r.get("url")))),None)
            if old and old.get("fingerprint")==digest:
                item=old
            elif old:
                item=ctx.update("sources",old["id"],src|{"previousFingerprint":old.get("fingerprint"),"changedAt":now()})
            else:
                item=ctx.add("sources",src)
            return {"item":item,"source":item}
        if action in ENGINE:
            return engine.run(action,p,ctx)
        if action in PRODUCTION:
            return production.run(action,p,ctx)
        if action=="upload-file":
            require(p.get("rightsConfirmed") is True, "파일 사용 권한을 확인하세요.")
            require(any(v["id"]==p.get("productId") for v in ctx.list("products")),"상품을 선택하세요.")
            data,kind=image_upload(p.get("data"))
            name=uid()+"."+kind
            (ctx.output_dir/name).write_bytes(data)
            return {"upload":ctx.add("uploads",dict(title=str(p.get("filename","image"))[:160],
                productId=p["productId"],filename=name,url="/files/"+name,mime="image/"+kind,
                size=len(data),rightsConfirmed=True))}
        raise ValueError("지원하지 않는 작업입니다.")

    def backup(self):
        directory=self.store.root/"backups"
        directory.mkdir(exist_ok=True)
        name=uid()+".zip"
        with tempfile.TemporaryDirectory(dir=directory) as tmp:
            snapshot=Path(tmp)/"studio.sqlite3"
            target=sqlite3.connect(snapshot)
            try:
                with self.store.db() as source:
                    source.backup(target)
                target.execute("DELETE FROM sessions")
                target.commit()
                target.execute("VACUUM")
            finally:
                target.close()
            with zipfile.ZipFile(Path(tmp)/name,"w",zipfile.ZIP_DEFLATED) as archive:
                archive.write(snapshot,"studio.sqlite3")
                with self.store.db() as db:
                    names={r.get("filename") for t in ("uploads","assets") for r in self.store.list(db,t)}
                for filename in sorted(filter(None,names)):
                    require(Path(filename).name==filename,"백업 파일명을 확인하세요.")
                    f=self.store.files/filename
                    require(f.is_file() and not f.is_symlink(),"등록된 미디어 파일이 누락되었습니다.")
                    archive.write(f,"files/"+filename)
            (Path(tmp)/name).replace(directory/name)
        return {"url":"/backups/"+name}

    def manage(self,db,action,p,user):
        if action=="save-settings":
            settings=self.store.settings(db)
            for key,low,high in (("budgetCap",0,1000000000),("explorePercent",0,100),("maxJobsPerDay",1,1000)):
                if key in p:
                    require(type(p[key]) is int and low<=p[key]<=high,"설정값 범위를 확인하세요.")
                    settings[key]=p[key]
            if "emergencyStop" in p:
                require(type(p["emergencyStop"]) is bool,"비상 중지 설정을 확인하세요.")
                settings["emergencyStop"]=p["emergencyStop"]
            if "provider" in p:
                require(p["provider"] in ("offline","ollama-local"),"지원하지 않는 모델 제공자입니다.")
                settings["provider"]=p["provider"]
            settings["exploitationRatio"]=100-settings["explorePercent"]
            db.execute("INSERT OR REPLACE INTO settings VALUES(1,?)",(encode(settings),))
            return {"settings":settings}
        if action=="create-staff":
            role,name=p.get("role"),p.get("name")
            require(role in ROLES and isinstance(name,str) and 1<=len(name.strip())<=80,"이름과 권한을 확인하세요.")
            require(not db.execute("SELECT 1 FROM staff WHERE name=?",(name.strip(),)).fetchone(),"이미 등록된 이름입니다.")
            db.execute("INSERT INTO staff VALUES(?,?,?,?,1)",(uid(),name.strip(),password_hash(p.get("password")),role))
        elif action=="update-staff":
            staff=db.execute("SELECT * FROM staff WHERE id=?",(p.get("id"),)).fetchone()
            require(staff is not None,"직원을 찾을 수 없습니다.")
            role=p.get("role",staff["role"])
            active=p.get("active",bool(staff["active"]))
            require(role in ROLES and type(active) is bool,"권한 설정을 확인하세요.")
            require(staff["id"]!=user["id"] or (role=="admin" and active),"본인의 관리자 권한을 유지하세요.")
            db.execute("UPDATE staff SET role=?,active=? WHERE id=?",(role,active,staff["id"]))
            db.execute("DELETE FROM sessions WHERE staffId=?",(staff["id"],))
        return {}

    def enqueue(self,db,user,action,p,previous=None):
        jobs=self.store.list(db,"jobs")
        signature=hashlib.sha256(json.dumps([action,p],sort_keys=True,ensure_ascii=False).encode()).hexdigest()
        same=next((j for j in jobs if j.get("signature")==signature and j["status"] in ("running","queued") and j["actor"]["id"]==user["id"]),None)
        if same:
            return {"job":public_job(same)}
        require(sum(j["createdAt"][:10]==now()[:10] for j in jobs)<self.store.settings(db)["maxJobsPerDay"],"일일 작업 한도에 도달했습니다.")
        require(sum(j["status"] in ("running","queued") for j in jobs)<30,"대기열이 가득 찼습니다.")
        job=dict(id=uid(),action=action,title=action,productId=p.get("productId",""),actor=user,
                 payload=p,signature=signature,status="queued",progress=0,createdAt=now(),retryOf=previous)
        self.store.save(db,"jobs",job)
        self.wake.set()
        return {"job":public_job(job)}

    def action(self,user,action,p,request_id=""):
        action={"product.create":"create-product","source.add":"add-source"}.get(action,action)
        allowed(user,action)
        request_id=request_id or p.get("requestId","")
        require(isinstance(request_id,str) and len(request_id)<=160,"요청 식별자를 확인하세요.")
        fingerprint=hashlib.sha256(json.dumps([action,p],sort_keys=True).encode()).hexdigest()
        with self.lock:
            with self.store.db() as db:
                if request_id:
                    old=db.execute("SELECT * FROM requests WHERE actor=? AND token=?",(user["id"],request_id)).fetchone()
                    if old:
                        require(old["fingerprint"]==fingerprint,"동일 요청 키로 다른 작업이 전송되었습니다.")
                        return json.loads(old["response"])
            ctx=Context(self.store,user)
            result={}
            if action=="backup":
                result=self.backup()
            elif action not in ASYNC|ADMIN|{"cancel-job","retry-job"}:
                result=self.dispatch(action,p,ctx) or {}
            with self.store.db(True) as db:
                if action in ASYNC:
                    result=self.enqueue(db,user,action,p)
                elif action in {"cancel-job","retry-job"}:
                    job=next((j for j in self.store.list(db,"jobs") if j["id"]==p.get("id")),None)
                    require(job is not None,"작업을 찾을 수 없습니다.")
                    if user["role"]!="admin" and job["actor"]["id"]!=user["id"]:
                        raise PermissionError("다른 직원의 작업을 변경할 수 없습니다.")
                    if action=="retry-job":
                        allowed(user,job["action"])
                        require(job["status"] in ("failed","cancelled"),"종료된 작업만 재시도할 수 있습니다.")
                        result=self.enqueue(db,user,job["action"],job["payload"],job["id"])
                    else:
                        require(job["status"] in ("running","queued"),"이미 종료된 작업입니다.")
                        job.update(status="cancelled",finishedAt=now())
                        self.store.save(db,"jobs",job)
                        result={"job":public_job(job)}
                elif action in ADMIN-{"backup"}:
                    result=self.manage(db,action,p,user)
                ctx.commit(db)
                response={"ok":True,**result}
                self.store.audit(db,user["name"],action,p.get("id",p.get("productId","")))
                if request_id:
                    db.execute("INSERT INTO requests VALUES(?,?,?,?)",(user["id"],request_id,fingerprint,encode(response)))
            return response

    def run_one(self):
        with self.store.db(True) as db:
            job=next((j for j in self.store.list(db,"jobs") if j["status"]=="queued"),None)
            if job is None:
                return False
            job.update(status="running",startedAt=now(),progress=1)
            self.store.save(db,"jobs",job)
        def current(db):
            return json.loads(db.execute("SELECT data FROM jobs WHERE id=?",(job["id"],)).fetchone()[0])
        def progress(percent,*_):
            with self.store.db(True) as db:
                row=current(db)
                require(row["status"]=="running","작업이 중단되었습니다.")
                row["progress"]=max(row["progress"],min(int(percent),99))
                self.store.save(db,"jobs",row)
        ctx=None
        try:
            with self.store.db() as db:
                actor=db.execute("SELECT id,name,role FROM staff WHERE id=? AND active=1",(job["actor"]["id"],)).fetchone()
            require(actor is not None,"직원 계정이 비활성화되었습니다.")
            allowed(dict(actor),job["action"])
            ctx=Context(self.store,dict(actor),progress)
            result=self.dispatch(job["action"],job["payload"],ctx)
            with self.lock,self.store.db(True) as db:
                row=current(db)
                require(row["status"]=="running","작업이 중단되었습니다.")
                actor=db.execute("SELECT role FROM staff WHERE id=? AND active=1",(job["actor"]["id"],)).fetchone()
                require(actor is not None,"직원 계정이 비활성화되었습니다.")
                allowed(dict(actor),job["action"])
                ctx.commit(db)
                row.update(status="completed",progress=100,finishedAt=now(),result=result)
                self.store.save(db,"jobs",row)
                self.store.audit(db,job["actor"]["name"],"completed:"+job["action"],job["id"])
        except Exception as exc:
            with self.store.db(True) as db:
                row=current(db)
                if row["status"]!="cancelled":
                    logging.warning("Job %s failed (%s)", job["id"], type(exc).__name__)
                    row.update(status="failed",error=str(exc)[:400] if isinstance(exc,(ValueError,PermissionError)) else "처리 중 오류가 발생했습니다.",finishedAt=now())
                    self.store.save(db,"jobs",row)
                    self.store.audit(db,job["actor"]["name"],"failed:"+job["action"],job["id"])
        finally:
            if ctx is not None:
                ctx.close()
        return True

    def work(self):
        while not self.stopping.is_set():
            if not self.run_one():
                self.wake.wait(1)
                self.wake.clear()


class Handler(BaseHTTPRequestHandler):
    server_version="YKStudio"

    @property
    def studio(self):
        return self.server.studio

    def log_message(self,fmt,*args):
        logging.info("HTTP %s %s",self.command,self.path.split("?")[0][:150].replace("\n",""))

    def reply(self,status,body,mime="application/json; charset=utf-8",headers=None):
        if isinstance(body,dict):
            body=encode(body).encode()
        self.send_response(status)
        self.send_header("Content-Type",mime)
        self.send_header("Content-Length",str(len(body)))
        self.send_header("Cache-Control","no-store")
        self.send_header("X-Content-Type-Options","nosniff")
        self.send_header("Referrer-Policy","no-referrer")
        self.send_header("X-Frame-Options","DENY")
        policy=("sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:" if
                self.path.startswith(("/files/","/backups/")) else
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        self.send_header("Content-Security-Policy",policy)
        for key,value in (headers or {}).items():
            self.send_header(key,value)
        self.end_headers()
        if hasattr(body,"read"):
            shutil.copyfileobj(body,self.wfile)
        else:
            self.wfile.write(body)

    def token(self):
        cookie=SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie",""))
        except ValueError:
            return ""
        return cookie["studio"].value if "studio" in cookie else ""

    def user(self,required=True):
        with self.studio.store.db() as db:
            user=self.studio.store.session(db,self.token())
        if required and not user:
            raise PermissionError("로그인이 필요합니다.")
        return user

    def check_origin(self):
        host=self.headers.get("Host","")
        origin=os.environ.get("STUDIO_ORIGIN","").rstrip("/")
        backend=os.environ.get("STUDIO_BACKEND_ORIGIN","")
        secret=os.environ.get("STUDIO_PROXY_SECRET","")
        proxied=bool(backend or secret or os.environ.get("STUDIO_ADMIN_CLAIM_SHA256"))
        if proxied:
            supplied=self.headers.get_all("X-Studio-Proxy-Secret",[])
            if (not re.fullmatch(r"[A-Za-z0-9_-]{32,256}",secret) or
                not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?",origin) or
                (backend and (not backend.startswith("https://") or origin==backend or host.lower()!=urlsplit(backend).netloc.lower())) or
                len(supplied)!=1 or not hmac.compare_digest(supplied[0].encode(),secret.encode())):
                raise PermissionError("인증된 프록시 연결이 필요합니다.")
            if urlsplit(self.path).path=="/api/setup":
                raise PermissionError("서버에서 최초 관리자를 등록하세요.")
        elif origin:
            require(host.lower()==urlsplit(origin).netloc.lower(),"허용되지 않은 호스트입니다.")
        else:
            hostname=urlsplit("//"+host).hostname
            require(hostname in ("localhost","127.0.0.1","::1"),"서비스 도메인은 STUDIO_ORIGIN으로 지정하세요.")
            origin="http://"+host
        if self.command=="POST":
            if (self.headers.get_all("Origin",[] if proxied else [origin])!=[origin] or
                self.headers.get("Sec-Fetch-Site")=="cross-site"):
                raise PermissionError("허용되지 않은 요청 출처입니다.")
        return origin

    def serve_file(self,path,mime,headers=None):
        if not path.is_file() or path.is_symlink():
            return self.reply(404,{"error":"파일이 없습니다."})
        class FileReader:
            def __init__(self,file):
                self.file=file
            def __len__(self):
                return os.fstat(self.file.fileno()).st_size
            def read(self,size):
                return self.file.read(size)
        with path.open("rb") as f:
            self.reply(200,FileReader(f),mime,headers)

    def get(self):
        origin=self.check_origin()
        path=urlsplit(self.path).path
        if path=="/api/session":
            user=self.user(False)
            csrf=user.pop("csrf") if user else None
            with self.studio.store.db() as db:
                needs=(not os.environ.get("STUDIO_PROXY_SECRET") and
                       urlsplit(origin).hostname in {"localhost","127.0.0.1","::1"} and
                       not db.execute("SELECT 1 FROM staff LIMIT 1").fetchone())
            return self.reply(200,dict(user=user,csrfToken=csrf,needsSetup=needs))
        if path=="/api/agent-control":
            if self.user()["role"]!="admin":
                raise PermissionError("관리자 권한이 필요합니다.")
            if self.studio.control is None:
                return self.reply(200,dict(available=False,reason="제어 센터 의존성 jsonschema를 설치하세요.",agents=[],runs=[],edges=[],comparisons=[]))
            return self.reply(200,self.studio.control.snapshot())
        if path=="/api/state":
            user=self.user()
            user.pop("csrf")
            return self.reply(200,self.studio.state(user))
        if path.startswith(("/files/","/backups/")):
            user=self.user()
            _,folder,name=path.split("/",2)
            if folder=="backups" and user["role"]!="admin":
                raise PermissionError("관리자 권한이 필요합니다.")
            require(re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,150}",name) and ".." not in name,"파일명이 잘못되었습니다.")
            if folder=="files":
                with self.studio.store.db() as db:
                    registered=any(row.get("filename")==name for table in ("uploads","assets") for row in self.studio.store.list(db,table))
                if not registered:
                    return self.reply(404,{"error":"파일이 없습니다."})
            mime=mimetypes.guess_type(name)[0] or "application/octet-stream"
            display=mime.startswith(("image/","video/","audio/"))
            return self.serve_file(self.studio.store.root/folder/name,mime,
                       {"Content-Disposition":("inline" if display else "attachment")+f'; filename="{name}"'})
        if path=="/" or re.fullmatch(r"/static/[A-Za-z0-9_.-]+",path):
            name="index.html" if path=="/" else path.split("/")[-1]
            return self.serve_file(ROOT/"static"/name,mimetypes.guess_type(name)[0] or "text/plain")
        self.reply(404,{"error":"경로를 찾을 수 없습니다."})

    def post(self):
        origin=self.check_origin()
        path=urlsplit(self.path).path
        require(self.headers.get_content_type()=="application/json","JSON 요청이 필요합니다.")
        size=int(self.headers.get("Content-Length","0"))
        limit={"/api/actions/upload-file":7100000,"/api/upload-part":2100000}.get(path,256000)
        require(1<=size<=limit,"요청 크기를 확인하세요.")
        p=json.loads(self.rfile.read(size))
        require(isinstance(p,dict),"객체 형식이 필요합니다.")
        store=self.studio.store
        cookie_flags="; HttpOnly; SameSite=Strict; Path=/"+("; Secure" if origin.startswith("https://") else "")
        if path in ("/api/setup","/api/claim-admin","/api/login"):
            if path=="/api/claim-admin":
                digest=os.environ.get("STUDIO_ADMIN_CLAIM_SHA256","")
                ticket=p.get("token")
                if (not os.environ.get("STUDIO_PROXY_SECRET") or not re.fullmatch(r"[0-9a-f]{64}",digest) or
                    not isinstance(ticket,str) or not re.fullmatch(r"[A-Za-z0-9_-]{43,128}",ticket) or
                    not hmac.compare_digest(hashlib.sha256(ticket.encode()).hexdigest(),digest)):
                    raise PermissionError("관리자 등록 링크를 확인하세요.")
            if path=="/api/setup":
                require(ipaddress.ip_address(self.client_address[0]).is_loopback and
                        urlsplit(origin).hostname in {"localhost","127.0.0.1","::1"} and
                        not any(k in self.headers for k in ("Forwarded","X-Forwarded-For","X-Real-IP")),"최초 관리자 등록은 로컬 연결에서 실행하세요.")
            address=self.client_address[0]
            if os.environ.get("STUDIO_PROXY_SECRET"):
                # All staff share the gateway address. Limit guesses per account.
                address=hashlib.sha256(str(p.get("name","")).strip().encode()).digest()
            with self.server.auth_lock:
                attempts=self.server.attempts
                while attempts and attempts[0][1]<time.monotonic()-300:
                    attempts.popleft()
                if sum(a==address for a,t in attempts)>=15:
                    return self.reply(429,{"error":"로그인 시도가 많습니다. 잠시 뒤 다시 시도하세요."})
                attempt=(address,time.monotonic())
                attempts.append(attempt)
            with store.db(True) as db:
                if path=="/api/claim-admin" and db.execute("SELECT 1 FROM staff LIMIT 1").fetchone():
                    raise PermissionError("최초 관리자 등록이 완료되었습니다.")
                token,csrf,user=store.authenticate(db,p.get("name"),p.get("password"),path!="/api/login")
            with self.server.auth_lock:
                if attempt in self.server.attempts:
                    self.server.attempts.remove(attempt)
            return self.reply(200,{"ok":True,"user":user,"needsSetup":False,"csrfToken":csrf},
                              headers={"Set-Cookie":"studio="+token+cookie_flags+"; Max-Age=43200"})
        user=self.user()
        if not hmac.compare_digest(user.pop("csrf"),self.headers.get("X-CSRF-Token","")):
            raise PermissionError("보안 토큰을 확인하세요.")
        if path.startswith("/api/agent-control/"):
            if user["role"]!="admin":
                raise PermissionError("관리자 권한이 필요합니다.")
            action=path.removeprefix("/api/agent-control/")
            if action not in {"save","run","cancel","retry","history"}:
                return self.reply(404,{"error":"알 수 없는 제어 작업입니다."})
            if self.studio.control is None:
                return self.reply(503,{"error":"제어 센터 의존성 jsonschema를 설치하세요."})
            p.pop("_requestId",None)
            if action!="history" and "Idempotency-Key" in self.headers:
                keys=self.headers.get_all("Idempotency-Key",[])
                require(len(keys)==1 and re.fullmatch(r"[A-Za-z0-9_-]{1,128}",keys[0]),"요청 식별자를 확인하세요.")
                p["_requestId"]=keys[0]
            try:
                result=self.studio.control.action(action,p,user["id"])
            except (ValueError,PermissionError):
                raise
            except Exception as exc:
                logging.warning("Agent control action unavailable (%s)",type(exc).__name__)
                return self.reply(503,{"error":"제어 센터의 전용 PostgreSQL 연결과 실행 상태를 확인하세요."})
            return self.reply(200,result)
        if path=="/api/logout":
            with store.db(True) as db:
                db.execute("DELETE FROM sessions WHERE token=?",(hashlib.sha256(self.token().encode()).hexdigest(),))
                store.audit(db,user["name"],"logout")
            return self.reply(200,{"ok":True},headers={"Set-Cookie":"studio="+cookie_flags+"; Max-Age=0"})
        if path.startswith("/api/actions/"):
            return self.reply(200,self.studio.action(user,path.split("/")[-1],p,self.headers.get("Idempotency-Key","")))
        if path in ("/api/upload-part","/api/upload-finish"):
            return self.reply(200,self.studio.upload_part(user,self.token(),path,p))
        self.reply(404,{"error":"경로를 찾을 수 없습니다."})

    def handle_request(self,func):
        self.connection.settimeout(20)
        try:
            func()
        except (BrokenPipeError,ConnectionResetError):
            pass
        except PermissionError as exc:
            self.reply(403,{"error":str(exc)})
        except (ValueError,KeyError,TypeError) as exc:
            self.reply(400,{"error":str(exc)[:300] or "요청을 확인하세요."})
        except Exception as exc:
            logging.error("Request failed (%s)",type(exc).__name__)
            self.reply(500,{"error":"서버 처리 중 오류가 발생했습니다."})

    def do_GET(self):
        self.handle_request(self.get)

    def do_POST(self):
        self.handle_request(self.post)


def make_server(host,port,directory,worker=True):
    httpd=ThreadingHTTPServer((host,port),Handler)
    httpd.auth_lock=threading.Lock()
    httpd.attempts=collections.deque(maxlen=10000)
    httpd.studio=Studio(directory,worker)
    return httpd


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--host",default=os.environ.get("STUDIO_HOST","127.0.0.1"))
    parser.add_argument("--port",type=int,default=int(os.environ.get("STUDIO_PORT","8765")))
    parser.add_argument("--data",default=os.environ.get("STUDIO_DATA",str(Path.home()/".yk-marketing-studio")))
    parser.add_argument("--setup-admin",metavar="NAME",help="Initialize the first administrator using an interactive password prompt")
    args=parser.parse_args()
    if args.setup_admin:
        store=Store(args.data)
        password=getpass.getpass("관리자 비밀번호: ")
        with store.db(True) as db:
            store.authenticate(db,args.setup_admin,password,True)
            db.execute("DELETE FROM sessions")
        return
    logging.basicConfig(level=logging.INFO)
    httpd=make_server(args.host,args.port,args.data)
    logging.info("Studio ready at http://%s:%d",args.host,httpd.server_port)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.studio.close()
        httpd.server_close()


if __name__=="__main__":
    main()
