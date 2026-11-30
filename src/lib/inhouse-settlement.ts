// 원내 수금·정산 문서 저장소 공통 헬퍼 (API 라우트 공용).
// 경로 검증·크기 제한·LIKE 이스케이프 등 순수 유틸.

// 한 문서 data 의 직렬화 크기 상한 (bytes). 원본 앱은 행을 400개 단위 청크로
// 나눠 저장하므로 개별 문서는 이보다 훨씬 작다.
export const MAX_DOC_BYTES = 2_000_000;
// 일괄 저장 1회 요청의 총 data 크기 상한. Vercel 본문 한도(~4.5MB) 아래로 유지.
export const MAX_BATCH_BYTES = 3_500_000;
// 일괄 저장 1회 요청의 최대 문서 수.
export const MAX_BATCH_OPS = 200;
// 경로 최대 길이.
export const MAX_PATH_LEN = 256;

// 허용 경로: 영문/숫자/밑줄/하이픈/점과 구분자 '/'. 선행·후행·연속 '/' 및 '..' 금지.
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function isValidPath(path: unknown): path is string {
  if (typeof path !== "string") return false;
  if (path.length === 0 || path.length > MAX_PATH_LEN) return false;
  if (path.includes("..")) return false;
  const segs = path.split("/");
  if (segs.length === 0) return false;
  for (const s of segs) {
    if (!SEGMENT_RE.test(s)) return false;
  }
  return true;
}

// JSON 직렬화 가능한 평범한 값인지 + 크기 확인. 반환: 직렬화 바이트 수 (실패 시 -1).
export function jsonByteSize(data: unknown): number {
  if (data === undefined) return -1;
  let str: string;
  try {
    str = JSON.stringify(data);
  } catch {
    return -1;
  }
  if (str === undefined) return -1;
  // UTF-8 바이트 길이
  return Buffer.byteLength(str, "utf8");
}

// Postgres LIKE 패턴용 이스케이프 (기본 이스케이프 문자 = 백슬래시).
export function escapeLike(s: string): string {
  return s.replace(/([\\%_])/g, "\\$1");
}
