# 실행 및 배포 준비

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
