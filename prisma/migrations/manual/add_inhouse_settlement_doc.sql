-- 원내 수금·정산 문서 저장소 (관리자 전용)
-- 원본 vanilla 앱(원내정산/index.html)의 claude.use("db") 문서/컬렉션을
-- path 기반 단일 테이블로 평탄화해 저장한다. (예: "master/current",
-- "card/2026-10", "card/2026-10/rows/0", "payments/2026-10")
-- 기존 LedgerEntry 등과는 독립. 멱등(IF NOT EXISTS).
-- Supabase SQL Editor에서 실행.

CREATE TABLE IF NOT EXISTS "InhouseSettlementDoc" (
  "id"          TEXT NOT NULL,
  "path"        TEXT NOT NULL,
  "data"        JSONB NOT NULL,
  "updatedById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "InhouseSettlementDoc_pkey" PRIMARY KEY ("id")
);

-- 경로는 문서의 고유 식별자.
CREATE UNIQUE INDEX IF NOT EXISTS "InhouseSettlementDoc_path_key"
  ON "InhouseSettlementDoc"("path");

-- path 접두 조회(LIKE 'prefix/%') 가속용 보조 인덱스.
-- 기본 콜레이션에서도 LIKE 접두 검색이 인덱스를 타도록 text_pattern_ops 사용.
CREATE INDEX IF NOT EXISTS "InhouseSettlementDoc_path_prefix_idx"
  ON "InhouseSettlementDoc"("path" text_pattern_ops);
