# YK Creative Studio · Codex 인수인계

작성일 2026-11-30 KST. 후속 작업은 기존 스튜디오 계정과 자료를 유지한 상태에서 진행한다.

**다음 Codex 담당자는 먼저 [프로젝트 대화록](CONVERSATION.md)을 읽는다.** 최초 기획서, 사용자의 요구 변경, 승인 범위, 개발·배포 중 결정이 시간순으로 들어 있다. 각 시점의 답변과 현재 상태가 다를 때는 아래 운영 확인 기록을 기준으로 삼는다.

## 첫 확인

| 항목 | 현재 기준 |
|---|---|
| 운영 Control Center | https://yk-marketing-studio.vercel.app/#agent-control |
| GitHub | https://github.com/foggia890919-bit/123/tree/ai-marketing-studio/apps/marketing-studio |
| 소스 브랜치·디렉터리 | `ai-marketing-studio` · `apps/marketing-studio` |
| 기능 구현 커밋 | `2e948ef3b53c4c48543d0027bc2e2b672202338f` |
| 운영 유휴 처리 개선 | `ae1187e9322b556a87bc55584ae25bc17451a720` |
| 운영 배포 소스 | `e2629e5b6a44ae094cf1bb35b4bc26c6dabfed9c` |
| Vercel 프로덕션 배포 | `dpl_9LSNnsnum5mKALtRjAmwWfdmPeLk` |
| Vercel 프로젝트 | `yk-marketing-studio` · 서울 리전의 게이트웨이와 Sandbox |
| 운영 저장소 | SQLite와 미디어는 Vercel Drive `studio-data`의 `/data`. 제어 센터는 싱가포르의 전용 Neon PostgreSQL Free DB `yk-marketing-agent-control` |
| 개발 미리보기 | 개발 PC에서 http://127.0.0.1:8877/#agent-control · 운영과 다른 계정·DB |

브랜치를 확인한 뒤 앱의 `AGENTS.md`, `docs/HANDOFF.md`, `docs/DEPLOYMENT.md`, `docs/TEST_REPORT.md`를 읽는다. 이 저장소에는 별도의 KMD 운영 애플리케이션도 있다. 스튜디오 변경은 위 디렉터리만 지정해 스테이징한다.

## 구현과 데이터

전문 에이전트 14개와 총괄 디렉터 1개가 있다. 이미지와 영상 연출은 미디어 디렉터가 담당한다. 웹에서는 로그인 후 **AI Agent Control Center**에서 설정, 파이프라인, 실행 기록, 버전 비교를 연다. `director`에 목표 작업 ID를 지정하면 해당 결과에 필요한 선행 작업을 큐에 넣는다.

| 작업 내용 | 시작할 파일 |
|---|---|
| 역할 범위·프롬프트·입출력 스키마·도구·권한·품질 기준 | `agent_control/catalog.py`, `agent_control/agents.py` |
| 모델·실측 토큰·비용 처리 | `agent_control/providers.py` |
| 큐·의존성·예약·캐시·재시도·취소·비용 예약·성능 비교 | `agent_control/runtime.py`, `agent_control/schema.sql` |
| 기존 상품·출처·검수된 자료 읽기와 기존 화면의 신규 결과 보관 | `agent_control/studio_context.py`, `agent_control/legacy.py`, `platform_store.py` |
| 직원 인증·관리자 전용 HTTP 및 웹 | `server.py`, `static/control-center.js`, `static/studio.js`, `static/studio.css` |
| Vercel 게이트웨이·예약 깨우기·비공개 배포 묶음 | `api/gateway.js`, `cloud/sandbox.mjs`, `vercel.mjs`, `vercel/output.mjs` |

작업 입력·출력, 설정 버전, 시도 이력, 캐시와 비용은 전용 PostgreSQL의 `studio_agent_control` 스키마에 저장한다. 기존 화면의 신규 실행 기록은 SQLite와 같은 트랜잭션으로 전송 대기 ID를 남긴 뒤 PostgreSQL에 중복 없이 보관한다. 복구 시 SQLite/미디어와 PostgreSQL을 각각 백업하고 같은 상품 ID로 일치하는지 확인한다.

## 운영과 검증

일반 접속을 통해 확인할 때는 관리자 계정으로 로그인하고 `GET /api/agent-control`의 `available`과 에이전트 수, 파이프라인 연결 수를 확인한다. 실행 이력은 관리자 세션과 CSRF 토큰을 사용한 `POST /api/agent-control/history`로 조회한다. 계정을 다시 만들거나 기존 세션을 일괄 삭제할 필요가 없다.

2026-11-30 운영 별칭에서 기존 관리자 로그인과 제어 센터가 모두 HTTP 200을 반환했다. `available=true`, 역할 15개, 의존 관계 19개를 확인했다. 실제 Chromium에서도 그래프와 실행 이력 조회가 성공했고 검증 세션만 로그아웃했다. 운영 검증은 고객 상품·작업을 생성하지 않고 수행했다.

운영 변수는 프로젝트 비밀 설정에서 관리한다. Python 워커는 `STUDIO_AGENT_DATABASE_URL_UNPOOLED`의 직접 연결값을 자기 프로세스의 `STUDIO_AGENT_DATABASE_URL`로 받는다. 세션 잠금과 `search_path`를 사용하므로 이 구분이 중요하다. Node 게이트웨이는 짧은 예약 조회에 통합의 풀 연결 `STUDIO_AGENT_DATABASE_URL`을 사용한다.

`STUDIO_AGENT_CRON_ENABLED`와 `CRON_SECRET`은 5분 예약 깨우기를 제어한다. Vercel의 예약 요청은 배포 전용 호스트로 들어올 수 있다. 인증된 예약 경로만 그 호스트를 허용하며 직원 웹은 운영 별칭을 사용한다. 대기 작업과 일정이 모두 비어 있으면 최대 30분 유휴 캐시를 사용한다. 운영 화면에서 작업이나 일정을 저장하면 캐시를 갱신한다. 예약 주기가 5분보다 짧으면 Sandbox가 잠든 동안에는 다음 깨우기 시각의 영향을 받는다.

2026-11-30 15:40:12 KST에 최종 배포에서 Vercel의 실제 자동 예약 호출이 HTTP 204를 반환했다. Vercel 배포 메타데이터의 소스 SHA도 위 운영 배포 소스와 일치했다.

로컬 규칙, Ollama, llama.cpp, Gemini 어댑터를 지원한다. 실제 모델을 설정하지 않은 역할은 미연결 상태를 표시한다. Gemini에는 별도 유료 승인, 키, 모델별 서버 단가, 1회·일일 한도가 필요하다. 실제 유료 호출과 광고 집행은 이 배포의 검증 범위 밖이다.

## 후속 Codex의 재현 절차

1. 앱 디렉터리에서 Python 가상환경을 만들고 `requirements.txt`를 설치한다. 브라우저 시험에는 Playwright와 Chromium이 필요하다.
2. 전용 개발 PostgreSQL을 준비한다. 전체 테스트에서는 격리 DB 생성 권한이 있는 개발 연결을 `STUDIO_AGENT_TEST_DATABASE_URL`로 지정한다. 운영 연결 정보와 모델 키는 테스트 환경에서 제외한다.
3. `python -B -m unittest discover -s tests -v`와 `npm ci` 후 `node --test vercel/deployment.test.mjs tests/sandbox.test.mjs`를 실행한다. 기능 구현 시 Python 48개와 Node 7개가 통과했다. Chromium에서 모바일·데스크톱, 15개 노드와 19개 연결선을 확인했다.
4. Vercel은 Git 푸시와 별도 절차로 배포한다. 후속 운영 배포 승인 시 `docs/DEPLOYMENT.md`에 따라 전용 프로젝트에 연결한 깨끗한 스테이징 폴더에서 Build Output v3를 생성한다. `node vercel/output.mjs` 후 `vercel deploy --prebuilt --prod --archive=tgz`를 사용하고 운영 별칭의 인증·DB 상태를 다시 확인한다.
5. 새 담당자에게 소스 커밋, 새 배포 ID, 테스트 결과를 남긴다. 비공개 Notion에는 대화 원문 사본이 있고 GitHub에는 인증 정보·로그인 ID와 개인 PC 경로를 가린 대화록이 있다. 공개 저장소에 올리기 전에는 비밀값과 개인정보 포함 여부를 다시 점검한다.
