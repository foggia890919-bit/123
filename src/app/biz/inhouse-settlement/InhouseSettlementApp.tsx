"use client";

// 원내 수금·정산 — 원본 vanilla 앱(public/inhouse-settlement/{calc-core,app-glue}.js + app.css)을
// 컨테이너 div(.ihs)에 마운트한다.
//  - window.claude 는 claude-adapter 로 주입(원본의 claude.use("db"/"user"/"downloads") 대체)
//  - window.XLSX 는 CDN 대신 npm "xlsx" 를 주입
//  - 원본 CSS 는 .ihs 로 범위 한정된 app.css 로 로드
// 셸 HTML 은 외부 데이터가 아닌 고정 상수 (innerHTML 에 외부 데이터 삽입하지 않음).

import { useEffect, useRef } from "react";
import * as XLSX from "xlsx";
import { createClaudeAdapter } from "./claude-adapter";

// 원본 index.html 의 body 마크업 그대로 (고정 상수).
const SHELL_HTML = `
<div class="wrap">
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">원내 수금·정산 <small>딜러 수수료 정산</small></div>
      <nav class="tabs" id="tabs" role="tablist">
        <button class="tab" data-route="status" role="tab">수금·정산현황</button>
        <button class="tab" data-route="monthly" role="tab">월별 현황</button>
        <button class="tab" data-route="sales" role="tab">원내 실적</button>
        <button class="tab" data-route="turnover" role="tab">회전일조회</button>
        <button class="tab" data-route="deposit" role="tab">입출금내역</button>
        <button class="tab" data-route="logistics" role="tab">물류비</button>
        <button class="tab" data-route="upload" role="tab">자료 올리기</button>
      </nav>
    </div>
  </header>
  <div id="banner-area"></div>
  <main id="view"><div class="loading"><span class="spin"></span>불러오는 중…</div></main>
</div>
<div id="modal-root"></div>
`;

type WindowWithGlobals = Window & {
  claude?: unknown;
  XLSX?: unknown;
  KMDCalc?: unknown;
  addEventListener: Window["addEventListener"];
};

function loadScript(src: string, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.getElementById(id);
    if (existing) existing.remove();
    const s = document.createElement("script");
    s.src = src;
    s.id = id;
    s.async = false;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("스크립트 로드 실패: " + src));
    document.body.appendChild(s);
  });
}

export default function InhouseSettlementApp() {
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    const win = window as unknown as WindowWithGlobals;
    let cancelled = false;
    const captured: EventListenerOrEventListenerObject[] = [];
    const origAddEventListener = win.addEventListener.bind(window);
    const { claude, dispose } = createClaudeAdapter();

    let link: HTMLLinkElement | null = null;

    const run = async () => {
      // 1) 스코프드 CSS
      link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "/inhouse-settlement/app.css";
      link.id = "ihs-style";
      document.head.appendChild(link);

      // 2) 전역 주입 (앱이 참조하기 전에)
      win.XLSX = XLSX;
      win.claude = claude;

      // 3) 원본이 등록하는 hashchange 리스너를 캡처(언마운트 시 제거하기 위함)
      (win as unknown as { addEventListener: Window["addEventListener"] }).addEventListener = function (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type === "hashchange") captured.push(listener);
        return origAddEventListener(type as keyof WindowEventMap, listener as EventListener, options);
      } as Window["addEventListener"];

      try {
        await loadScript("/inhouse-settlement/calc-core.js", "ihs-calc");
        if (cancelled) return;
        await loadScript("/inhouse-settlement/app-glue.js", "ihs-glue");
      } finally {
        // addEventListener 원복
        (win as unknown as { addEventListener: Window["addEventListener"] }).addEventListener = origAddEventListener;
      }
    };

    void run();

    return () => {
      cancelled = true;
      startedRef.current = false;
      (win as unknown as { addEventListener: Window["addEventListener"] }).addEventListener = origAddEventListener;
      captured.forEach((fn) => {
        try { window.removeEventListener("hashchange", fn); } catch { /* noop */ }
      });
      try { dispose(); } catch { /* noop */ }
      ["ihs-calc", "ihs-glue"].forEach((id) => document.getElementById(id)?.remove());
      if (link) link.remove();
      try {
        delete win.claude;
        delete win.KMDCalc;
      } catch { /* noop */ }
      const w = win as unknown as Record<string, unknown>;
      ["__importDeposit", "__matrix", "__octBreakdown"].forEach((k) => {
        try { delete w[k]; } catch { /* noop */ }
      });
    };
  }, []);

  return <div className="ihs" dangerouslySetInnerHTML={{ __html: SHELL_HTML }} />;
}
