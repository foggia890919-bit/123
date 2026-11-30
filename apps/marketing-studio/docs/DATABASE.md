# 데이터와 복구

단일 프로세스가 전용 로컬 볼륨의 SQLite WAL 데이터베이스를 관리한다. 앱 시작 시 필요한 테이블과 분류 시드를 준비한다. 각 도메인 테이블은 id와 JSON 레코드를 보관한다. 지식 분류별 knowledge_ 테이블을 따로 운용한다.

products → sources → insights → plans → messages → assets → reviews → campaigns → metrics 순서로 식별자를 연결한다. messages는 편집 이력과 버전, assets는 메시지 버전과 파일명, reviews는 근거 해시와 검수자, campaigns는 매체·예산·소재 버전을 보관한다. uploads와 assets의 파일은 같은 볼륨의 files 디렉터리에 있다.

staff에는 scrypt 해시, sessions에는 토큰 해시·CSRF 값·만료시각을 저장한다. requests의 직원·요청 키 복합 기본키로 재전송을 처리한다. jobs에 실행 상태와 재시도 원본을 기록하며 agent_runs와 audit에서 처리 내역을 확인한다. 시각은 UTC이다.

파일 생성은 임시 디렉터리에서 진행하고 DB 변경을 커밋하는 동안 파일을 이동한다. 롤백 시 이동한 파일도 해제한다. 프로세스 중단 후 시작할 때 미등록 생성 파일과 중단된 작업을 정리한다. 동일 데이터 볼륨에서는 서버 하나만 실행한다.

관리자 백업 ZIP에는 세션을 비운 SQLite 스냅샷과 등록된 미디어가 들어간다. 직원 암호 해시와 원본 자료가 포함되므로 접근 권한을 제한한다. 복구할 때 서버를 중지하고 관리자가 생성한 신뢰할 수 있는 백업을 빈 전용 볼륨에 풀어 studio.sqlite3 및 files의 소유권을 복구한다. 재시작 후 관리자 로그인과 소재 다운로드를 확인한다.
