# 실행 및 배포 준비

## AI Agent Control Center 운영 구성

기존 `yk-marketing-studio` 프로젝트가 제어 센터를 제공한다. 스튜디오 관리자 계정으로 로그인해 연다. [운영 제어 센터](https://yk-marketing-studio.vercel.app/#agent-control)

1. Vercel Marketplace의 기존 Neon 통합에 제어 센터 전용 PostgreSQL을 연결했다. 플랜은 Free, 리전은 싱가포르(`sin1`)이며 연결 범위는 Production이다. Sandbox의 Python 워커는 `STUDIO_AGENT_DATABASE_URL_UNPOOLED` 직접 연결을 우선 사용한다. 첫 연결에서 `studio_agent_control` 스키마와 기본 역할 설정을 초기화하므로 서비스 계정에 해당 DB 접속 및 스키마·테이블·인덱스 생성, 읽기·쓰기 권한이 필요하다.
2. 스튜디오 백업은 기존 SQLite 및 제작 파일을 보관한다. 제어 센터의 설정 버전·실행·비용 기록·예약은 PostgreSQL 백업 대상이다. 정기 백업에 전용 DB의 `pg_dump -Fc`를 추가하고, 별도 빈 DB에 `pg_restore`한 뒤 설정 버전·실행 건수와 비용 기록을 대조한다. 실제 복원 때는 워커를 중지한 후 두 저장소가 같은 상품 ID를 가리키는지 확인한다.
3. `STUDIO_AGENT_CRON_ENABLED=1`이면 Vercel Cron이 5분마다 `GET /api/agent-control-wake`를 호출한다. 게이트웨이는 `CRON_SECRET`을 Bearer 토큰으로 검증한다. 확인할 작업이 있을 때는 풀링 연결인 `STUDIO_AGENT_DATABASE_URL`로 예약·대기 상태를 조회하고, 실행 시점이 된 작업이 있으면 Sandbox를 깨운다. 작업이 없는 상태를 확인하면 최대 30분간 캐시에 기록해 반복 조회를 건너뛴다. 실행이나 예약을 바꾸는 요청은 이 유휴 표시를 해제한다. 주기 0은 수동 실행이다.
4. 모델을 사용할 때는 제어 센터에서 공급자와 설치된 모델 ID를 지정한다. 로컬 Ollama와 llama.cpp는 Python 서버에서 접근 가능한 루프백 서비스가 필요하다. 주소 설정은 각각 `YK_OLLAMA_URL`, `YK_LLAMA_CPP_URL`이다. 기본 로컬 규칙은 모델 연결 없이 동작한다.
5. 유료 Gemini 실행은 별도로 승인받은 후 `STUDIO_AGENT_ALLOW_PAID=1`, `STUDIO_AGENT_GEMINI_KEY`, `STUDIO_AGENT_GEMINI_PRICING`을 서버에 등록한다. 요율 JSON은 모델 ID별로 `inputMicrosPerMillion`과 `outputMicrosPerMillion`을 지정한다. 단위는 토큰 100만 개당 마이크로달러이며 100만 마이크로달러는 1 USD다. 에이전트의 1회·일별(UTC) 비용 한도도 양수로 설정한다. 공식 REST 요청과 사용량 처리 경로는 모의 응답으로 확인했다. 실제 계정의 모델 접근 권한·응답·청구 금액은 승인된 소액 호출로 확인할 항목이다. [Gemini generateContent REST](https://ai.google.dev/api/generate-content)

## Vercel 직원용 공유 스튜디오

직원용 주소는 `https://yk-marketing-studio.vercel.app`이다. 전용 Vercel 프로젝트의 게이트웨이가 로그인, API, 비공개 파일 요청을 Vercel Sandbox의 스튜디오 서버로 전달한다. 운영 작업 공간은 새 데이터로 시작한다. 로컬 개발 DB, 기존 사용자 비밀번호와 제작 자료는 업로드하지 않는다.

### 첫 관리자와 직원 등록

1. 소유자는 본인 Windows 계정의 `%LOCALAPPDATA%\YKCreativeStudio\owner-access\YK Studio Admin.url`을 연다. 링크의 `#claim=` 뒤에는 일회용 등록 토큰이 있다. 팀 메신저, 화면 녹화, 이슈, 터미널 로그에 링크를 남기지 않는다.
2. **스튜디오 시작하기** 화면에서 관리자 이름과 10자 이상 비밀번호를 입력한다. 브라우저는 토큰을 주소에서 즉시 제거한다. 입력 전에 새로고침했다면 개인용 링크를 다시 연다. 등록이 성공하면 관리자 계정으로 로그인된다.
3. 관리자가 **시스템 및 직원 권한 관리 → 직원 추가**에서 직원별 이름·초기 비밀번호와 역할을 지정한다. 직원에게 일반 스튜디오 주소와 본인 계정 정보를 개인적으로 전달한다. 역할은 관리자, 검수자, 편집자, 열람자로 나뉜다.
4. 직원은 일반 주소에서 로그인한다. 세션은 최대 12시간이다. 계정 접근을 중지할 때 관리자는 직원 상태를 비활성으로 바꾼다.

### 게이트웨이와 원본 인증

운영 환경은 `STUDIO_ORIGIN`에 공개 HTTPS 주소를 지정한다. 게이트웨이와 Sandbox 사이에서는 `STUDIO_PROXY_SECRET`을 서버에서만 전달한다. 최초 등록에는 일회용 토큰의 SHA-256 소문자 16진수 해시인 `STUDIO_ADMIN_CLAIM_SHA256`을 지정한다. 기존 직원이 하나라도 있으면 소유자 등록 링크를 다시 사용할 수 없다.

정상 배포 후 일반 주소에서 로그인 화면이 뜨는지 확인한다. 로그아웃 상태의 `GET /api/session`은 `user: null`, `needsSetup: false`를 반환한다. 최초 관리자 등록, 직원 추가와 별도 브라우저 로그인, 상품과 파일의 공유, 로그아웃 후 비공개 파일 접근 차단을 확인한다. 서버가 다시 시작된 뒤에도 직원 계정 및 최종 저장된 작업이 유지되는지 점검한다.

UI는 전송 크기가 큰 이미지를 여러 요청으로 나누며 파일 최대 크기는 5 MiB다. 미완료 업로드의 유효 시간은 10분이다. 업로드 도중 Sandbox가 재시작되거나 유효 시간이 지나면 파일을 다시 선택해 전송한다.

### Vercel 재배포

운영 프로젝트는 팀 `foggia890919-bits-projects`의 `yk-marketing-studio`다. Windows 운영자의 CLI 연결 정보는 `%LOCALAPPDATA%\YKCreativeStudio\vercel-release\.vercel\project.json`에 있다.

새 릴리스는 앱 코드와 의존성 명세만 담은 깨끗한 스테이징 디렉터리에서 빌드한다. 스테이징의 `.vercel/project.json`이 운영 프로젝트를 가리키는지 확인한다. 운영 DB, 미디어, 소유자 바로가기와 환경 파일은 빌드 입력에서 제외한다. 다음 명령은 스테이징의 앱 루트에서 실행한다.

```powershell
npm ci --ignore-scripts --no-audit --no-fund
node vercel/output.mjs
vercel deploy --prebuilt --prod --scope foggia890919-bits-projects --yes --archive=tgz
```

빌더는 Build Output API v3 형식의 `.vercel/output`을 생성한다. 배포 후 일반 주소의 로그인 화면과 `/api/session`을 확인하고, Python 서버까지 연결되는 로그인 요청도 별도로 검사한다. 기본 페이지와 익명 세션은 게이트웨이만으로 응답할 수 있다.

## 선택형 로컬 및 Docker 실행

Python 3.12에서 앱 디렉터리를 작업 경로로 사용한다.

```sh
python -m venv .venv
# Windows PowerShell에서는 .venv/Scripts/Activate.ps1
. .venv/bin/activate
python -m pip install -r requirements.txt
python server.py --data /private/studio --port 8765
```

브라우저에서 http://127.0.0.1:8765 로 접속해 최초 관리자를 만든다. Windows에서는 requirements 설치 시 imageio-ffmpeg 0.6.0의 FFmpeg 바이너리를 함께 설치한다. Docker 이미지는 시스템 FFmpeg와 Noto 한글 글꼴을 사용한다. 기타 Linux 로컬 설치에서는 H.264 인코딩이 가능한 FFmpeg와 한국어 글꼴을 설치한다. YK_KOREAN_FONT에 글꼴 경로를 지정할 수 있다. 이미지·영상과 SQLite는 빠른 로컬 디스크에 보관한다.

```sh
docker build -t yk-studio .
docker volume create yk-studio-data
docker run --rm -it -v yk-studio-data:/data yk-studio python server.py --setup-admin studio-admin
docker run -d --name yk-studio --restart unless-stopped -p 127.0.0.1:8765:8765 -e STUDIO_ORIGIN=https://studio.example.org -v yk-studio-data:/data yk-studio
```

실제 도메인으로 STUDIO_ORIGIN을 지정한다. HTTPS 리버스 프록시에서 Host를 보존하고 요청 크기와 속도를 제한한다. 데이터 디렉터리를 서비스 전용 계정(uid 10001)이 읽고 쓸 수 있어야 한다. 별도 환경에서 먼저 관리자 로그인, 작업 완료, 백업·복원과 다운로드를 확인한다.

광고 등록 준비는 기본 모의 모드다. 실제 매체의 캠페인 설정 검증과 일별 광고 조회를 허용할 때만 서버 환경에 STUDIO_META_ENABLED 또는 STUDIO_GOOGLE_ENABLED를 1로 지정한다. 해당 접두사 STUDIO_META_ 또는 STUDIO_GOOGLE_ 아래 ACCOUNT(숫자), VERSION(예: Meta v25.0, Google v25), TOKEN을 설정한다. Google은 DEVELOPER_TOKEN이 추가로 필요하며 관리자 계정 접근 시 LOGIN_CUSTOMER도 지정한다. 비밀 관리 시스템에서 전달하고 만료된 액세스 토큰을 교체한다. 지원 버전은 계정의 현재 API 버전을 사용한다.

검수자와 관리자가 매체 검증을 요청하면 validate-only 캠페인 요청을 보낸다. 지표 조회는 원화 계정의 기존 광고 ID와 측정일을 요구하며 노출·클릭·광고비를 반환한다. 전환·매출·반품·원가는 실제 업무 자료로 입력한다. 기존 광고 ID를 최초 조회한 뒤 해당 소재와 연결한다. 이 서버에는 광고 게시나 재개 엔드포인트가 없다.

## 등록 패키지와 외부 검증 범위

### 선택형 로컬 이미지 생성

기본 배경은 로컬 템플릿이다. 기존에 설치한 Stable Diffusion WebUI에서 API를 켜고, 서버 환경 STUDIO_SD_URL을 같은 네트워크 네임스페이스의 루프백 IP와 HTTP 포트(예: http://127.0.0.1:7860)로 지정한다. WebUI 출력 형식은 PNG를 사용한다. 컨테이너에서는 127.0.0.1이 컨테이너 자신을 가리키므로 같은 네트워크 네임스페이스에 모델 서비스가 있어야 한다. 설정 후 서버를 재시작하고 이미지·영상 제작에서 모델 배경을 선택한다.

요청은 규격당 1장, 최대 640×640, 16단계다. 텍스트로 배경을 생성한 뒤 원본 상품과 로고는 제작기가 로컬에서 합성한다. 프로세스는 수신한 PNG의 형식·수량·해상도를 검증하며 연결 오류를 작업 로그에 표시한다. 구현 검증에는 루프백 HTTP 모의 서버를 사용했다. 실제 모델 품질은 운영자가 설치한 모델에서 별도로 검증한다. [Stable Diffusion WebUI API](https://github.com/AUTOMATIC1111/stable-diffusion-webui/wiki/API)

### 광고 매체

캠페인 준비 시 인증된 로컬 미리보기 주소와 승인본 메시지·파일 해시가 연결된다. 매체 계정 ID, HTTPS 랜딩 URL, 미리 업로드한 매체 리소스 ID를 입력하면 등록용 요청을 만들 수 있다. 미입력 필드는 패키지의 missing 목록에 표시하며 등록 자료 보완으로 갱신할 수 있다.

Meta 준비 자료는 Page ID와 image_hash로 object_story_spec을 만든다. 동영상은 video_id와 썸네일 이미지 해시가 필요하다. 기존 creative_id를 지정하면 소재 생성을 건너뛴다. 다음 단계는 광고 세트와 creative_id를 연결한 PAUSED 광고 요청이다. 이 두 요청은 운영자가 별도 승인을 받은 뒤 이용할 수 있는 오프라인 자료다. 실제 서버 검증 범위는 캠페인 설정이다.

Google 준비 자료는 사전 업로드한 가로·정사각 이미지와 Display 광고 그룹을 사용하며 동영상은 YouTube Asset ID도 지정한다. 원화 고객 계정과 리소스 식별자를 연결한 PAUSED responsiveDisplayAd 요청의 validateOnly는 항상 true다. 패키지가 완성되면 캠페인 검증에 이어 광고 그룹 소재 요청도 검증한다. 반환된 remoteValidatedScope에서 확인된 범위를 확인할 수 있다. 매체 계정 ID, 실제 업로드한 소재와 로컬 승인본의 일치는 직원이 확인한다.

매체 필드 정의는 [Meta Insights](https://developers.facebook.com/docs/marketing-api/insights/), [Meta Ad Creative](https://developers.facebook.com/docs/marketing-api/reference/ad-creative/), [Google Ads responsive display ads](https://developers.google.com/google-ads/api/docs/responsive-display-ads/get-responsive-display-ads), [Google Ads ad_group_ad](https://developers.google.com/google-ads/api/fields/v25/ad_group_ad)에 있다.
