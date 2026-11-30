"use client";

// 원내 수금·정산 페이지 (관리자 전용).
// 기존 biz 서브페이지 관례대로 BizLayout + 클라이언트 세션 가드를 사용하되,
// 이 메뉴는 ADMIN 전용이므로 비관리자는 /biz 로 리다이렉트한다.
// (실제 접근 통제는 API 의 requireAdmin() 이 담당.)

import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { BizLayout } from "../page";
import InhouseSettlementApp from "./InhouseSettlementApp";

export default function InhouseSettlementPage() {
  const { data: session, status } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (status === "loading") return;
    if (!session) { router.push("/login"); return; }
    if (session.user.role !== "ADMIN") router.push("/biz");
  }, [session, status, router]);

  if (status === "loading") return null;
  if (!session || session.user.role !== "ADMIN") return null;

  return (
    <BizLayout>
      <InhouseSettlementApp />
    </BizLayout>
  );
}
