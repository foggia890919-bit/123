import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAdmin, isNextResponse } from "@/lib/auth-guard";
import {
  isValidPath, jsonByteSize, MAX_DOC_BYTES, MAX_BATCH_BYTES, MAX_BATCH_OPS,
} from "@/lib/inhouse-settlement";

// 여러 문서 일괄 저장 (set 덮어쓰기). 관리자 전용.
// 입출금 전체 파일 1회 업로드 = 월별 문서 ~80개 저장을 소수의 요청으로 줄인다.
// Body: { ops: [{ path, data }, ...] }
export async function POST(req: NextRequest) {
  const user = await requireAdmin();
  if (isNextResponse(user)) return user;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "INVALID_JSON" }, { status: 400 });
  }
  const ops = (body as { ops?: unknown })?.ops;
  if (!Array.isArray(ops) || ops.length === 0) {
    return NextResponse.json({ error: "ops 배열 필요" }, { status: 400 });
  }
  if (ops.length > MAX_BATCH_OPS) {
    return NextResponse.json({ error: "TOO_MANY_OPS", max: MAX_BATCH_OPS }, { status: 400 });
  }

  let total = 0;
  const clean: Array<{ path: string; data: Prisma.InputJsonValue }> = [];
  for (const op of ops) {
    const { path, data } = (op ?? {}) as { path?: unknown; data?: unknown };
    if (!isValidPath(path)) {
      return NextResponse.json({ error: "INVALID_PATH", path: String(path).slice(0, 64) }, { status: 400 });
    }
    const size = jsonByteSize(data);
    if (size < 0) {
      return NextResponse.json({ error: "INVALID_DATA", path }, { status: 400 });
    }
    if (size > MAX_DOC_BYTES) {
      return NextResponse.json({ error: "DOC_TOO_LARGE", path, size, max: MAX_DOC_BYTES }, { status: 413 });
    }
    total += size;
    if (total > MAX_BATCH_BYTES) {
      return NextResponse.json({ error: "BATCH_TOO_LARGE", max: MAX_BATCH_BYTES }, { status: 413 });
    }
    clean.push({ path, data: data as Prisma.InputJsonValue });
  }

  await prisma.$transaction(
    clean.map((c) =>
      prisma.inhouseSettlementDoc.upsert({
        where: { path: c.path },
        create: { path: c.path, data: c.data, updatedById: user.id },
        update: { data: c.data, updatedById: user.id },
      }),
    ),
  );

  return NextResponse.json({ ok: true, saved: clean.length });
}
