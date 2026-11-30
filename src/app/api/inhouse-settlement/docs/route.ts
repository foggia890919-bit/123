import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAdmin, isNextResponse } from "@/lib/auth-guard";
import {
  isValidPath, jsonByteSize, escapeLike, MAX_DOC_BYTES,
} from "@/lib/inhouse-settlement";

// 원내 수금·정산 문서 저장소 API — 전부 관리자 전용.
// 원본 vanilla 앱의 claude.use("db") 문서/컬렉션 연산을 대체한다.
//   GET  ?path=<p>            단일 문서 조회      -> { exists, data }
//   GET  ?prefix=<p>          컬렉션(직계 자식)   -> { docs: [{ id, data }] }
//   PUT  { path, data }       문서 저장(덮어쓰기 = set)
//   PATCH{ path, data }       문서 병합(얕은 merge = update)
//   DELETE ?path=<p>          문서 삭제

// GET
export async function GET(req: NextRequest) {
  const user = await requireAdmin();
  if (isNextResponse(user)) return user;

  const sp = req.nextUrl.searchParams;
  const path = sp.get("path");
  const prefix = sp.get("prefix");

  if (path != null) {
    if (!isValidPath(path)) {
      return NextResponse.json({ error: "INVALID_PATH" }, { status: 400 });
    }
    const doc = await prisma.inhouseSettlementDoc.findUnique({
      where: { path },
      select: { data: true },
    });
    if (!doc) return NextResponse.json({ exists: false });
    return NextResponse.json({ exists: true, data: doc.data });
  }

  if (prefix != null) {
    if (!isValidPath(prefix)) {
      return NextResponse.json({ error: "INVALID_PREFIX" }, { status: 400 });
    }
    // 직계 자식만: "prefix/<id>" 매칭, "prefix/<id>/..." (손자) 제외.
    const esc = escapeLike(prefix);
    const childLike = `${esc}/%`;
    const deeperLike = `${esc}/%/%`;
    const rows = await prisma.$queryRaw<Array<{ path: string; data: unknown }>>(
      Prisma.sql`
        SELECT "path", "data"
        FROM "InhouseSettlementDoc"
        WHERE "path" LIKE ${childLike} AND "path" NOT LIKE ${deeperLike}
        ORDER BY "path" ASC
      `,
    );
    const base = prefix.length + 1;
    const docs = rows.map((r) => ({ id: r.path.slice(base), data: r.data }));
    return NextResponse.json({ docs });
  }

  return NextResponse.json({ error: "path 또는 prefix 필요" }, { status: 400 });
}

// PUT — set (덮어쓰기)
export async function PUT(req: NextRequest) {
  const user = await requireAdmin();
  if (isNextResponse(user)) return user;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "INVALID_JSON" }, { status: 400 });
  }
  const { path, data } = (body ?? {}) as { path?: unknown; data?: unknown };

  if (!isValidPath(path)) {
    return NextResponse.json({ error: "INVALID_PATH" }, { status: 400 });
  }
  const size = jsonByteSize(data);
  if (size < 0) return NextResponse.json({ error: "INVALID_DATA" }, { status: 400 });
  if (size > MAX_DOC_BYTES) {
    return NextResponse.json({ error: "DOC_TOO_LARGE", size, max: MAX_DOC_BYTES }, { status: 413 });
  }

  const json = data as Prisma.InputJsonValue;
  await prisma.inhouseSettlementDoc.upsert({
    where: { path },
    create: { path, data: json, updatedById: user.id },
    update: { data: json, updatedById: user.id },
  });
  return NextResponse.json({ ok: true });
}

// PATCH — update (얕은 병합)
export async function PATCH(req: NextRequest) {
  const user = await requireAdmin();
  if (isNextResponse(user)) return user;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "INVALID_JSON" }, { status: 400 });
  }
  const { path, data } = (body ?? {}) as { path?: unknown; data?: unknown };

  if (!isValidPath(path)) {
    return NextResponse.json({ error: "INVALID_PATH" }, { status: 400 });
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return NextResponse.json({ error: "INVALID_DATA" }, { status: 400 });
  }

  const existing = await prisma.inhouseSettlementDoc.findUnique({
    where: { path },
    select: { data: true },
  });
  const base =
    existing && existing.data && typeof existing.data === "object" && !Array.isArray(existing.data)
      ? (existing.data as Record<string, unknown>)
      : {};
  const merged = { ...base, ...(data as Record<string, unknown>) };

  const size = jsonByteSize(merged);
  if (size < 0) return NextResponse.json({ error: "INVALID_DATA" }, { status: 400 });
  if (size > MAX_DOC_BYTES) {
    return NextResponse.json({ error: "DOC_TOO_LARGE", size, max: MAX_DOC_BYTES }, { status: 413 });
  }

  const json = merged as Prisma.InputJsonValue;
  await prisma.inhouseSettlementDoc.upsert({
    where: { path },
    create: { path, data: json, updatedById: user.id },
    update: { data: json, updatedById: user.id },
  });
  return NextResponse.json({ ok: true });
}

// DELETE
export async function DELETE(req: NextRequest) {
  const user = await requireAdmin();
  if (isNextResponse(user)) return user;

  const path = req.nextUrl.searchParams.get("path");
  if (!isValidPath(path)) {
    return NextResponse.json({ error: "INVALID_PATH" }, { status: 400 });
  }
  await prisma.inhouseSettlementDoc.deleteMany({ where: { path } });
  return NextResponse.json({ ok: true });
}
