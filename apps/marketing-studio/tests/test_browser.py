"""Local browser acceptance test with an isolated database and real HTTP worker."""
import os
import io
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import unittest

from playwright.sync_api import expect, sync_playwright
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from server import make_server


class StudioBrowserTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data = tempfile.TemporaryDirectory()
        cls.http = make_server("127.0.0.1", 0, cls.data.name)
        cls.thread = threading.Thread(target=cls.http.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.http.server_port}"
        cls.playwright = sync_playwright().start()
        executable = os.environ.get("STUDIO_CHROMIUM")
        if not executable and os.name == "nt":
            choices = [Path(os.environ.get("ProgramFiles", "")) / "Google/Chrome/Application/chrome.exe",
                       Path(os.environ.get("ProgramFiles(x86)", "")) / "Microsoft/Edge/Application/msedge.exe"]
            executable = next((str(p) for p in choices if p.is_file()), None)
        cls.browser = cls.playwright.chromium.launch(executable_path=executable, headless=True)

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()
        cls.http.shutdown()
        cls.thread.join()
        cls.http.studio.close()
        cls.http.server_close()
        cls.data.cleanup()

    def test_owner_fragment_is_removed_before_registration(self):
        context=self.browser.new_context()
        self.addCleanup(context.close)
        page=context.new_page()
        ticket=secrets.token_urlsafe(32)
        requests=[]
        page.on("request",lambda request:requests.append(request.url))
        page.route("**/api/session",lambda route:route.fulfill(json={"user":None,"csrfToken":None,"needsSetup":False}))
        page.route("**/api/claim-admin",lambda route:route.fulfill(status=403,json={"error":"시험 종료"}))
        page.goto(self.url+"/#claim="+ticket)
        expect(page.get_by_role("heading",name="스튜디오 시작하기")).to_be_visible()
        self.assertEqual(page.evaluate("location.hash"),"")
        page.get_by_label("사용자 이름").fill("소유자")
        page.get_by_label("비밀번호").fill(secrets.token_urlsafe(18))
        with page.expect_request("**/api/claim-admin") as submitted:
            page.get_by_role("button",name="관리자 계정 만들기").click()
        self.assertEqual(submitted.value.post_data_json["token"],ticket)
        self.assertTrue(all(ticket not in url for url in requests))
        self.assertNotIn(ticket,page.evaluate("JSON.stringify([localStorage,sessionStorage])"))

    def test_editorial_workflow(self):
        context = self.browser.new_context(viewport={"width": 1440, "height": 900})
        self.addCleanup(context.close)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.goto(self.url)
        password = secrets.token_urlsafe(18)
        page.get_by_label("사용자 이름").fill("브라우저 관리자")
        page.get_by_label("비밀번호").fill(password)
        page.get_by_role("button", name="관리자 계정 만들기").click()
        expect(page.get_by_role("heading", name="통합 대시보드")).to_be_visible()
        nav = page.get_by_role("navigation", name="주 메뉴")
        links = nav.locator("a").all()
        self.assertEqual(len(links), 18)
        for link in links:
            name = link.evaluate("e => e.lastChild.textContent")
            link.click()
            expect(page.get_by_role("heading", name=name, exact=True)).to_be_visible()
        menu_names=[link.evaluate("e => e.lastChild.textContent") for link in links]

        def visit(name):
            nav.get_by_role("link", name=name).click()

        def click_action(action):
            page.locator(f'main [data-do="{action}"]').first.click()

        def submit(action, values=None, checks=()):
            click_action(action)
            dialog = page.get_by_role("dialog")
            for key, value in (values or {}).items():
                control = dialog.locator(f'[name="{key}"]')
                if control.evaluate("e => e.tagName") == "SELECT":
                    control.select_option(value)
                else:
                    control.fill(value)
            for key in checks:
                dialog.locator(f'[name="{key}"]').check()
            dialog.locator("form button").click()
            expect(dialog).not_to_be_visible(timeout=15000)
            self.wait_jobs(page)

        def upload_image(label,color):
            click_action("upload")
            dialog=page.get_by_role("dialog")
            data=io.BytesIO()
            if label=="상품 사진":
                Image.new("RGB",(1050,1050),color).save(data,format="PNG",compress_level=0)
            else:
                Image.new("RGB",(96,48),color).save(data,format="PNG")
            dialog.locator("input[type=file]").set_input_files({"name":label+".png","mimeType":"image/png","buffer":data.getvalue()})
            dialog.locator("input[type=checkbox]").check()
            dialog.locator("form button").click()
            expect(dialog).not_to_be_visible()
            return page.evaluate("name=>scoped('uploads').find(u=>u.title===name).id",label+".png")

        cases=[("브라우저 테스트 노트","문구","회의 내용을 기록하는 줄 노트입니다.","회의를 준비하는 실무자","날짜별 기록 공간","결정 사항을 한 곳에 정리하고 싶어요. 노트를 고를 때 휴대 크기를 확인합니다.","Meta 광고 운영"),
               ("팀 일정 서비스","B2B 서비스","직원이 교대 일정을 작성하는 서비스입니다.","매장 관리자","주간 일정표","근무 시간이 바뀔 때 교대 일정을 어디서 확인하는지 궁금해요.","Google 광고 운영")]
        for product_name,category,description,target,usp,review_text,channel in cases:
            visit("상품 관리")
            submit("product", {"title":product_name,"category":category,"description":description,
                               "target":target,"usp":usp})
            expect(page.get_by_role("heading", name=product_name)).to_be_visible()
            visit("리서치 센터")
            submit("research")
            expect(page.get_by_role("heading", name="자료 분석 결과")).to_be_visible()
            submit("source", {"title":"고객 인터뷰","type":"review","text":review_text}, ["rightsConfirmed"])
            expect(page.get_by_role("heading", name="고객 인터뷰")).to_be_visible()
            image_id,logo_id=[upload_image(label,color) for label,color in (("상품 사진","red"),("브랜드 로고","blue"))]
            visit("고객 인사이트")
            click_action("extract-insights")
            expect(page.locator('[data-do="insight-edit"]').first).to_be_visible(timeout=30000)
            visit("광고 전략 및 기획")
            submit("plans", {"count":"10"})
            expect(page.locator('[data-do="plan-edit"]')).to_have_count(10, timeout=30000)
            submit("message")
            visit("메시지 생성")
            expect(page.locator('[data-do="message-edit"]').first).to_be_visible(timeout=30000)
            submit("message-edit", {"headline":product_name})
            visit("이미지 스튜디오")
            submit("render",{"format":"all","style":"banner","imageId":image_id,"logoId":logo_id})
            expect(page.get_by_alt_text("광고 소재 미리보기").first).to_be_visible(timeout=90000)
            expect(page.locator("img.preview").first).not_to_have_js_property("naturalWidth",0)
            expect(page.locator("img.preview")).to_have_count(3)
            if channel=="Meta 광고 운영":
                self.screenshot(page,"desktop-images.png")
            visit("영상 스튜디오")
            submit("render", {"style":"demo","format":"portrait"}, ["bgm"])
            expect(page.locator("video")).to_be_visible()
            expect(page.locator("video")).to_have_js_property("videoWidth",576)
            with page.expect_download() as download:
                page.get_by_role("link",name="다운로드").first.click()
            self.assertGreater(Path(download.value.path()).stat().st_size, 1000)
            visit("레퍼런스 라이브러리")
            video_id=page.evaluate("scoped('assets').find(a=>a.type==='video').id")
            submit("reference",{"title":"시연 흐름 검토","text":"첫 장면에서 고객의 질문을 보여주고 마지막 장면에 선택 기준을 안내합니다.","assetId":video_id,"mediaType":"video"},["rightsConfirmed"])
            expect(page.locator("video")).to_be_visible()
            visit("품질 검수 및 승인")
            submit("review", {"note":"원본과 사용 권한을 검토했습니다."}, ["rightsConfirmed","policyConfirmed"])
            visit(channel)
            submit("campaign", {"title":"자료 기반 모의 캠페인","budget":"1000"})
            expect(page.get_by_role("heading",name="자료 기반 모의 캠페인")).to_be_visible()
            click_action("campaign-detail")
            expect(page.locator("dialog pre")).to_contain_text("creative")
            page.get_by_role("button",name="닫기").click()
            visit("광고 성과 분석")
            submit("metric", {"period":"2026-05-05","impressions":"1500","clicks":"75","conversions":"8","spend":"500","revenue":"10000","returns":"0","cogs":"3000"})
            visit("성공 전략 학습")
            click_action("learn")
            expect(page.locator("main article").first).to_be_visible(timeout=30000)
            self.wait_jobs(page)
            submit("plans",{"count":"2"})
            visit("광고 전략 및 기획")
            expect(page.locator('[data-do="plan-edit"]')).to_have_count(12)
            followup=page.evaluate("scoped('plans').slice(-1)[0].id")
            submit("message",{"planId":followup})
            followup_message=page.evaluate("id=>scoped('messages').find(m=>m.planId===id).id",followup)
            visit("이미지 스튜디오")
            submit("render",{"messageId":followup_message,"style":"comparison"})
            expect(page.locator("img.preview")).to_have_count(4)
        visit("마케팅 지식센터")
        search = page.get_by_role("textbox", name="지식 검색")
        search.fill("해당 항목이 없습니다 abcxyz")
        expect(page.get_by_text("조건에 맞는 지식이 없습니다.")).to_be_visible()
        visit("시스템 및 직원 권한 관리")
        submit("settings",{"provider":"ollama-local"})
        expect(page.locator("main").get_by_text("로컬 Ollama",exact=True)).to_be_visible()
        submit("settings",{"provider":"offline"})
        viewer_pass = secrets.token_urlsafe(18)
        submit("staff", {"name":"열람 직원","password":viewer_pass,"role":"viewer"})
        click_action("backup")
        expect(page.get_by_role("link",name="백업 다운로드")).to_be_visible()
        page.get_by_role("button",name="닫기").click()
        page.set_viewport_size({"width":390,"height":844})
        for name in menu_names:
            page.get_by_role("button",name="☰ 메뉴").click()
            visit(name)
            expect(page.get_by_role("heading",name=name,exact=True)).to_be_visible()
            self.assertTrue(page.evaluate("document.documentElement.scrollWidth <= innerWidth"),name)
            if name=="통합 대시보드":
                self.screenshot(page,"mobile-dashboard.png")
        page.get_by_role("button",name="☰ 메뉴").click()
        visit("상품 관리")
        self.assertTrue(page.evaluate("document.documentElement.scrollWidth <= innerWidth"))
        page.reload()
        expect(page.get_by_role("heading",name="브라우저 테스트 노트")).to_be_visible()
        page.get_by_role("button",name="☰ 메뉴").click()
        page.get_by_role("button",name="로그아웃").click()
        page.get_by_label("사용자 이름").fill("열람 직원")
        page.get_by_label("비밀번호").fill(viewer_pass)
        page.get_by_role("button",name="로그인").click()
        expect(page.get_by_role("heading",name="브라우저 테스트 노트")).to_be_visible()
        expect(page.get_by_role("button",name="상품 등록")).to_have_count(0)
        self.assertEqual(errors, [])
        cls=type(self)
        port=cls.http.server_port
        cls.http.shutdown()
        cls.thread.join()
        cls.http.studio.close()
        cls.http.server_close()
        cls.http=make_server("127.0.0.1",port,cls.data.name)
        cls.thread=threading.Thread(target=cls.http.serve_forever,daemon=True)
        cls.thread.start()
        page.reload()
        expect(page.get_by_role("heading",name="팀 일정 서비스")).to_be_visible()
        restored=page.evaluate("async()=>await (await fetch('/api/state')).json()")
        self.assertEqual(len(restored["plans"]),24)
        self.assertEqual(len(restored["assets"]),10)
        self.assertEqual(len(restored["campaigns"]),2)
        for asset in restored["assets"]:
            response=context.request.get(self.url+asset["fileUrl"])
            self.assertTrue(response.ok)
            self.assertGreater(len(response.body()),1000)

    def screenshot(self,page,name):
        directory=os.environ.get("YK_TEST_SCREENSHOTS")
        if directory:
            folder=Path(directory)
            folder.mkdir(parents=True,exist_ok=True)
            page.screenshot(path=folder/name)

    def wait_jobs(self,page):
        import time
        deadline=time.monotonic()+120
        while page.evaluate("async () => (await (await fetch('/api/state')).json()).jobs.some(j=>['queued','running'].includes(j.status))"):
            self.assertLess(time.monotonic(),deadline,"작업 시간 초과")
            page.wait_for_timeout(100)
        failed=page.evaluate("async () => (await (await fetch('/api/state')).json()).jobs.filter(j=>j.status==='failed').map(j=>[j.action,j.error])")
        self.assertEqual(failed,[])
        page.evaluate("reload()")


if __name__ == "__main__":
    unittest.main()
