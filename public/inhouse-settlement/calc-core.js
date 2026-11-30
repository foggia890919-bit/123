/* 원내 수금·정산 — 순수 계산/파서 (원본 index.html <script id="calc-core"> 본문 그대로). */
/* DOM·XLSX·db 비의존. UMD: 브라우저=window.KMDCalc, node=module.exports (스크래치패드 테스트 호환). */

/* =======================================================================
 * 순수 계산/파싱 로직 — DOM·XLSX·db 비의존. node 로 테스트 가능 (UMD export).
 * 파서는 이미 2차원 배열(rows: 셀의 배열의 배열)을 입력으로 받는다.
 * (브라우저에서 XLSX.utils.sheet_to_json(ws,{header:1}) 결과를 그대로 전달)
 * ===================================================================== */
(function (root) {
  "use strict";

  /* ---- 공통 유틸 ---- */
  // 공백·괄호 차이를 지운 매칭 키 (거래처명/헤더 공용)
  function normKey(s) {
    if (s === null || s === undefined) return "";
    return String(s).normalize("NFKC")
      .replace(/[\s　()\[\]{}（）【】「」『』<>]/g, "")
      .toLowerCase();
  }
  function num(v) {
    if (v === null || v === undefined || v === "") return 0;
    if (typeof v === "number") return isFinite(v) ? v : 0;
    var t = String(v).replace(/[,\s₩원%]/g, "");
    if (t === "" || t === "-") return 0;
    var n = parseFloat(t);
    return isFinite(n) ? n : 0;
  }
  function isBlank(v) { return v === null || v === undefined || String(v).trim() === ""; }
  // 사업자등록번호 → 숫자 10자리만 (아니면 "")
  function digits10(v) { var s = String(v == null ? "" : v).replace(/\D/g, ""); return s.length === 10 ? s : ""; }
  // 물류 거래처명 앞 "(와이케이)" 접두 제거
  function stripWyk(name) { return String(name == null ? "" : name).replace(/^[\s　]*\(와이케이\)[\s　]*/, "").trim(); }
  // 문자열에서 YYYY-MM / YYYY.MM 추출 → "YYYY-MM"
  function extractYm(s) { var m = String(s == null ? "" : s).match(/(20\d{2})[\-.\/년\s]+(\d{1,2})/); if (!m) return null; var mm = parseInt(m[2], 10); return (mm >= 1 && mm <= 12) ? m[1] + "-" + String(mm).padStart(2, "0") : null; }
  // 문자열에서 YYYY-MM-DD 추출
  function extractDate(s) { var m = String(s == null ? "" : s).match(/(20\d{2})[\-.\/년\s]+(\d{1,2})[\-.\/월\s]+(\d{1,2})/); if (!m) return null; return m[1] + "-" + String(parseInt(m[2], 10)).padStart(2, "0") + "-" + String(parseInt(m[3], 10)).padStart(2, "0"); }
  // 상위 N행에서 키워드가 든 셀을 찾아 ym/date 추출
  function scanPeriod(rows, kws, mode) {
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      for (var c = 0; c < r.length; c++) {
        var L = normKey(r[c]); if (isBlank(r[c])) continue;
        if (kws.some(function (k) { return L.indexOf(normKey(k)) >= 0; })) {
          var v = mode === "date" ? extractDate(r[c]) : extractYm(r[c]);
          if (v) return v;
        }
      }
    }
    return null;
  }
  // 과거 내역서 탭 이름 → "YYYY-MM" ("26.08"→2026-08, "시트1"→2026-09)
  function tabToYm(name) {
    var m = String(name).match(/^(\d{2})\.(\d{1,2})$/);
    if (m) { var mm = parseInt(m[2], 10); if (mm >= 1 && mm <= 12) return "20" + m[1] + "-" + String(mm).padStart(2, "0"); }
    if (name === "시트1") return "2026-09";
    return null;
  }

  /* ---- 연·월 산술 ("YYYY-MM") ---- */
  function ymNum(ym) { var p = String(ym).split("-"); return parseInt(p[0], 10) * 12 + (parseInt(p[1], 10) - 1); }
  function numYm(n) { var y = Math.floor(n / 12); var m = n - y * 12 + 1; return y + "-" + String(m).padStart(2, "0"); }
  function ymAdd(ym, d) { return numYm(ymNum(ym) + d); }
  function ymCmp(a, b) { return ymNum(a) - ymNum(b); }
  function dateToYm(d) { return String(d).slice(0, 7); } // "2026-11-25" -> "2026-11"

  /* ---- 기준 상수 (설정에서 노출) ---- */
  var CONST = {
    PAID_THROUGH: "2026-09",   // 이 실적월 이하는 수금 무관, 이미 전부 지급 완료(지급월=실적월+2)
    OCT_NO_COLLECT: "2026-10", // 2026-10 실적은 수금 무관하게 2026-12 지급 대상
    FULLPAY_FROM: "2026-11",   // 이 실적월부터 완납 조건 적용
    // 수금 판정에 쓰는 월말 잔고 오프셋: 실적월 N 을 (N + 오프셋)월 말 잔고로 판정.
    //  -1 = 전월말잔액(N−1월 말) / 0 = N월 말 / +1 = (N+1)월 말. 기본 -1, 관리자 설정에서 변경(master/settings).
    JUDGE_SNAPSHOT_OFFSET: -1,
    PAY_DAY: 25, DOC_DAY: 20, BILL_DAY: 24 // 일정: 20일경 내역서 → 24일 계산서 → 25일 일괄지급
  };

  /* =====================================================================
   * 헤더 탐지: 상위 maxScan 행에서 키워드(정규화) 매칭.
   * 2행 헤더 지원 — 헤더행 바로 아래가 소제목 행이면 두 행을 합쳐 라벨 생성.
   * colDefs: { key: {any:[kw..], all:[kw..], none:[kw..], required:bool, label} }
   * 반환: { ok, headerRow, dataStart, cols:{key:idx}, missing:[label], labels:[] }
   * ==================================================================== */
  function detectHeader(rows, colDefs, opt) {
    opt = opt || {};
    var maxScan = Math.min(opt.maxScan || 15, rows.length);
    var anchorKw = opt.anchor || [];
    function matchLabel(label, def) {
      var L = normKey(label);
      if (def.all && !def.all.every(function (k) { return L.indexOf(normKey(k)) >= 0; })) return false;
      if (def.any && !def.any.some(function (k) { return L.indexOf(normKey(k)) >= 0; })) return false;
      if (def.none && def.none.some(function (k) { return L.indexOf(normKey(k)) >= 0; })) return false;
      return true;
    }
    function rowHasAnchor(r) {
      if (!r) return false;
      for (var c = 0; c < r.length; c++) {
        var L = normKey(r[c]);
        if (anchorKw.some(function (k) { return L.indexOf(normKey(k)) >= 0; })) return true;
      }
      return false;
    }
    var best = null;
    for (var i = 0; i < maxScan; i++) {
      if (anchorKw.length && !rowHasAnchor(rows[i])) continue;
      // 두 행 헤더 여부: 바로 아래 행의 anchor-열이 비어있고, 글자(숫자 아님) 포함이면 소제목으로 간주
      var r0 = rows[i] || [], r1 = rows[i + 1] || [];
      var useTwo = false;
      if (!anchorKw.length || i + 1 < rows.length) {
        // r1 이 데이터가 아니라 소제목인지: anchor 열(또는 0열)이 비었고 라벨스러운 문자열 존재
        var labelish = 0, dataish = 0;
        for (var c = 0; c < Math.max(r0.length, r1.length); c++) {
          var v = r1[c];
          if (isBlank(v)) continue;
          if (typeof v === "number") dataish++;
          else labelish++;
        }
        if (labelish >= 2 && dataish === 0) useTwo = true;
      }
      var width = Math.max(r0.length, (useTwo ? r1.length : 0));
      var labels = [];
      for (var c2 = 0; c2 < width; c2++) {
        var a = isBlank(r0[c2]) ? "" : String(r0[c2]);
        var b = useTwo && !isBlank(r1[c2]) ? String(r1[c2]) : "";
        labels[c2] = (a + " " + b).trim();
      }
      var cols = {}, got = 0, total = 0;
      Object.keys(colDefs).forEach(function (key) {
        total++;
        for (var c = 0; c < labels.length; c++) {
          if (cols[key] === undefined && matchLabel(labels[c], colDefs[key])) { cols[key] = c; got++; break; }
        }
      });
      var score = 0;
      Object.keys(colDefs).forEach(function (key) { if (cols[key] !== undefined) score += (colDefs[key].required ? 2 : 1); });
      var cand = { headerRow: i, dataStart: i + (useTwo ? 2 : 1), cols: cols, labels: labels, score: score };
      if (!best || cand.score > best.score) best = cand;
    }
    if (!best) return { ok: false, missing: Object.keys(colDefs).map(function (k) { return colDefs[k].label || k; }), cols: {}, labels: [] };
    var missing = [];
    Object.keys(colDefs).forEach(function (key) {
      if (colDefs[key].required && best.cols[key] === undefined) missing.push(colDefs[key].label || key);
    });
    best.ok = missing.length === 0;
    best.missing = missing;
    return best;
  }

  /* ---- 1) 이익율조회 (월별 실적) ---- */
  var SALES_DEFS = {
    client:  { any: ["매출처", "거래처"], required: true, label: "매출처(거래처)" },
    dealer:  { any: ["담당자"], required: false, label: "담당자" },
    product: { any: ["상품"], required: false, label: "상품" },
    sales:   { all: ["매출"], any: ["실금액", "실매출금액"], none: ["매입", "장부", "단가"], required: true, label: "실금액(매출)" },
    purchase:{ all: ["매입"], any: ["실금액", "실매입금액"], none: ["장부", "단가"], required: false, label: "실금액(매입)" },
    profit:  { any: ["이익금액"], none: ["율", "률"], required: true, label: "이익금액" },
    rate:    { any: ["이익율", "이익률"], required: false, label: "이익률" }
  };
  function parseSales(rows) {
    var h = detectHeader(rows, SALES_DEFS, { anchor: ["매출처", "거래처"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, items: [], byClient: {},
      detectedMonth: scanPeriod(rows, ["조회기간", "조회조건", "기준일"], "ym"),
      totals: { rows: 0, clients: 0, sales: 0, purchase: 0, profit: 0 } };
    if (!h.ok) return res;
    var C = h.cols;
    if (C.dealer === undefined) res.warnings.push("담당자 열이 없어 거래처 기준(마스터)에서 담당자를 연결합니다.");
    var seen = {};
    for (var i = h.dataStart; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      var client = r[C.client];
      if (isBlank(client)) continue;
      var nc = normKey(client);
      if (nc.indexOf("소계") >= 0 || nc.indexOf("합계") >= 0 || nc.indexOf("총계") >= 0) continue;
      if (nc.indexOf("조회기간") >= 0 || nc.indexOf("조회조건") >= 0 || nc.indexOf("기준일") >= 0) continue; // 꼬리 안내행
      var sales = num(r[C.sales]), profit = num(r[C.profit]);
      var purchase = C.purchase !== undefined ? num(r[C.purchase]) : 0;
      var item = {
        client: String(client).trim(),
        dealer: C.dealer !== undefined && !isBlank(r[C.dealer]) ? String(r[C.dealer]).trim() : null,
        product: C.product !== undefined ? (isBlank(r[C.product]) ? "" : String(r[C.product]).trim()) : "",
        sales: sales, purchase: purchase, profit: profit,
        rate: C.rate !== undefined ? num(r[C.rate]) : null,
        raw: r
      };
      res.items.push(item);
      res.totals.rows++; res.totals.sales += sales; res.totals.purchase += purchase; res.totals.profit += profit;
      var b = res.byClient[nc] || (res.byClient[nc] = { key: nc, name: item.client, dealer: item.dealer, sales: 0, purchase: 0, profit: 0, count: 0 });
      b.sales += sales; b.purchase += purchase; b.profit += profit; b.count++;
      if (!b.dealer && item.dealer) b.dealer = item.dealer;
      seen[nc] = true;
    }
    res.totals.clients = Object.keys(seen).length;
    return res;
  }

  /* ---- 2) 회전일조회 (= 수금일조회, 기준일) ---- */
  var TURN_DEFS = {
    dealer:      { any: ["영업담당", "담당자", "담당"], none: ["부서"], required: false, label: "담당자" },
    client:      { any: ["거래처", "매출처"], none: ["코드"], required: true, label: "거래처명" },
    prevBalance: { all: ["전월"], any: ["잔액", "잔"], required: false, label: "전월말잔액" },
    monthSales:  { any: ["당월판매", "당월매출"], required: false, label: "당월판매액" },
    monthDeposit:{ any: ["당월입금", "당월수금"], required: false, label: "당월입금액" },
    balance:     { any: ["미수잔액", "현재잔액", "잔액"], none: ["전월", "개월", "샘플", "어음", "이전"], required: true, label: "잔액(미수)" },
    turnoverDays:{ any: ["실회전일", "회전일"], none: ["약정"], required: false, label: "실회전일" }
  };
  function parseTurnover(rows) {
    var h = detectHeader(rows, TURN_DEFS, { anchor: ["거래처", "매출처"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, items: [], byClient: {},
      detectedDate: scanPeriod(rows, ["기준일자", "기준일", "조회기준"], "date"),
      bucketCols: [], totals: { rows: 0, clients: 0, balance: 0, prevBalance: 0, monthSales: 0, monthDeposit: 0 } };
    if (!h.ok) return res;
    var C = h.cols;
    // n개월내 잔액 버킷 열 수집
    for (var c = 0; c < h.labels.length; c++) {
      var L = normKey(h.labels[c]);
      // n개월내 구간 + '그 외' + '이전잔액' (경과일 참고용). 판정엔 미사용.
      if (/\d+개월/.test(L) || L.indexOf("그외") >= 0 || L.indexOf("이전잔") >= 0) res.bucketCols.push({ idx: c, label: String(h.labels[c]).trim() });
    }
    if (C.prevBalance === undefined) res.warnings.push("전월말잔액 열을 못 찾아 회전수수료가 미반영될 수 있습니다.");
    var lastDealer = "";
    var seen = {};
    for (var i = h.dataStart; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      var client = r[C.client];
      var dealerCell = C.dealer !== undefined ? r[C.dealer] : null;
      // 소계/합계 행 제외 (거래처명 또는 담당자 칸에 소계/합계/총계 포함)
      var combo = normKey(client) + "|" + normKey(dealerCell);
      if (combo.indexOf("소계") >= 0 || combo.indexOf("합계") >= 0 || combo.indexOf("총계") >= 0) { continue; }
      if (isBlank(client)) continue;
      // 담당자 빈칸 채움 (위 값)
      var dealer = !isBlank(dealerCell) ? String(dealerCell).trim() : lastDealer;
      if (!isBlank(dealerCell)) lastDealer = String(dealerCell).trim();
      var item = {
        dealer: dealer || null,
        client: String(client).trim(),
        prevBalance: C.prevBalance !== undefined ? num(r[C.prevBalance]) : null,
        monthSales: C.monthSales !== undefined ? num(r[C.monthSales]) : null,
        monthDeposit: C.monthDeposit !== undefined ? num(r[C.monthDeposit]) : null,
        balance: num(r[C.balance]),
        turnoverDays: C.turnoverDays !== undefined ? num(r[C.turnoverDays]) : null,
        buckets: res.bucketCols.map(function (bc) { return num(r[bc.idx]); }),
        raw: r
      };
      res.items.push(item);
      res.totals.rows++; res.totals.balance += item.balance;
      if (item.prevBalance != null) res.totals.prevBalance += item.prevBalance;
      if (item.monthSales != null) res.totals.monthSales += item.monthSales;
      if (item.monthDeposit != null) res.totals.monthDeposit += item.monthDeposit;
      var nc = normKey(client);
      res.byClient[nc] = { key: nc, name: item.client, dealer: item.dealer,
        prevBalance: item.prevBalance, monthSales: item.monthSales, monthDeposit: item.monthDeposit,
        balance: item.balance, turnoverDays: item.turnoverDays, buckets: item.buckets };
      seen[nc] = true;
    }
    res.totals.clients = Object.keys(seen).length;
    return res;
  }

  /* ---- 3) 카드 입금내역 (카드만 집계) ---- */
  var CARD_DEFS = {
    client:  { any: ["거래처", "매출처", "거래처명"], none: ["코드"], required: true, label: "거래처" },
    amount:  { any: ["금액", "입금액", "입금"], required: true, label: "금액" },
    payType: { any: ["결제구분", "결제", "구분", "수단"], required: false, label: "결제구분" }
  };
  function parseCard(rows) {
    var h = detectHeader(rows, CARD_DEFS, { anchor: ["거래처", "매출처"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, byClient: {}, totals: { rows: 0, clients: 0, card: 0 } };
    if (!h.ok) return res;
    var C = h.cols;
    var cardOnly = C.payType !== undefined;
    if (!cardOnly) res.warnings.push("결제구분 열이 없어 전체 금액을 카드수금으로 합산합니다.");
    var seen = {};
    for (var i = h.dataStart; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      var client = r[C.client]; if (isBlank(client)) continue;
      var nc = normKey(client);
      if (nc.indexOf("소계") >= 0 || nc.indexOf("합계") >= 0 || nc.indexOf("총계") >= 0) continue;
      if (cardOnly && normKey(r[C.payType]).indexOf("카드") < 0) continue;
      var amt = num(r[C.amount]);
      var b = res.byClient[nc] || (res.byClient[nc] = { key: nc, name: String(client).trim(), card: 0, count: 0 });
      b.card += amt; b.count++;
      res.totals.rows++; res.totals.card += amt; seen[nc] = true;
    }
    res.totals.clients = Object.keys(seen).length;
    return res;
  }

  /* ---- 4) 물류비 (퀵·택배·콜드체인 합산) ---- */
  var LOG_DEFS = {
    client: { any: ["거래처", "매출처"], none: ["코드"], required: true, label: "거래처" },
    amount: { any: ["금액", "물류비", "택배", "운임"], required: true, label: "금액" }
  };
  function parseLogistics(rows) {
    var h = detectHeader(rows, LOG_DEFS, { anchor: ["거래처", "매출처"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, byClient: {}, totals: { rows: 0, clients: 0, logistics: 0 } };
    if (!h.ok) return res;
    var C = h.cols, seen = {};
    // 금액 후보 열 전부 합산 (퀵/택배/콜드체인 등 복수 금액열 대비)
    var amtCols = [];
    for (var c = 0; c < h.labels.length; c++) {
      var L = normKey(h.labels[c]);
      if (c === C.client) continue;
      if (L.indexOf("금액") >= 0 || L.indexOf("물류") >= 0 || L.indexOf("택배") >= 0 || L.indexOf("퀵") >= 0 || L.indexOf("콜드") >= 0 || L.indexOf("운임") >= 0) amtCols.push(c);
    }
    if (amtCols.length === 0 && C.amount !== undefined) amtCols = [C.amount];
    for (var i = h.dataStart; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      var client = r[C.client]; if (isBlank(client)) continue;
      var nc = normKey(client);
      if (nc.indexOf("소계") >= 0 || nc.indexOf("합계") >= 0 || nc.indexOf("총계") >= 0) continue;
      var amt = 0; amtCols.forEach(function (ci) { amt += num(r[ci]); });
      var b = res.byClient[nc] || (res.byClient[nc] = { key: nc, name: String(client).trim(), logistics: 0 });
      b.logistics += amt;
      res.totals.rows++; res.totals.logistics += amt; seen[nc] = true;
    }
    res.totals.clients = Object.keys(seen).length;
    return res;
  }

  /* ---- 5) 거래처 기준 (마스터) ---- */
  var MASTER_DEFS = {
    client: { any: ["거래처", "매출처"], none: ["코드"], required: true, label: "거래처" },
    dealer: { any: ["담당자"], required: false, label: "담당자" },
    // 대행(플랫폼)수수료율: "수수료"(구글시트 기준표) 또는 "대행/플랫폼". 결제·카드·회전 열은 제외.
    platformRate: { any: ["플랫폼", "대행", "수수료"], none: ["결제", "카드", "회전"], required: false, label: "대행수수료율" },
    // 카드(결제)수수료율: "결제수수료" 또는 "카드"
    cardRate: { any: ["결제수수료", "카드"], required: false, label: "카드수수료율" },
    turnRate: { any: ["회전"], required: false, label: "회전수수료율" },
    method: { any: ["수금방식", "수금", "방식"], required: false, label: "수금방식" },
    bizno: { any: ["사업자"], required: false, label: "사업자번호" }
  };
  // "카드 3%", "회전 2%" 처럼 헤더에 비율이 박힌 경우 숫자 추출
  function rateFromLabel(label, def) {
    var m = String(label).match(/(\d+(?:\.\d+)?)\s*%/);
    if (m) return parseFloat(m[1]) / 100;
    return def;
  }
  // 값이 0.03 / 3 / "3%" 어떤 형태든 비율(0~1)로 정규화.
  // 숫자가 전혀 없는 값("-", "?", "#N/A", 빈칸 등)은 null(→기본값 사용).
  function toRate(v) {
    if (isBlank(v)) return null;
    var s = String(v).trim();
    if (!/[0-9]/.test(s)) return null;
    var pct = /%/.test(s);
    var m = s.replace(/[,\s₩원]/g, "").match(/-?\d+(?:\.\d+)?/);
    if (!m) return null;
    var n = parseFloat(m[0]); if (!isFinite(n)) return null;
    if (pct) return n / 100;
    return n > 1 ? n / 100 : n;
  }
  function cleanDealer(v) { if (isBlank(v)) return null; var s = String(v).trim(); return (s === "?" || s === "-" || s === "") ? null : s; }
  function isWaived(method) { if (!method) return false; return method.indexOf("보령") >= 0 || method.indexOf("턴키") >= 0; }
  function parseMaster(rows) {
    var h = detectHeader(rows, MASTER_DEFS, { anchor: ["거래처", "매출처"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, byClient: {}, byBiz: {},
      defaults: { platformRate: 0.04, cardRate: 0.03, turnRate: 0.02 }, totals: { rows: 0, clients: 0, waived: 0, withBiz: 0 } };
    if (!h.ok) return res;
    var C = h.cols;
    // 헤더에 박힌 전역 비율 (예: "카드 3%")
    if (C.platformRate !== undefined) res.defaults.platformRate = rateFromLabel(h.labels[C.platformRate], res.defaults.platformRate);
    if (C.cardRate !== undefined) res.defaults.cardRate = rateFromLabel(h.labels[C.cardRate], res.defaults.cardRate);
    if (C.turnRate !== undefined) res.defaults.turnRate = rateFromLabel(h.labels[C.turnRate], res.defaults.turnRate);
    if (C.platformRate === undefined && C.cardRate === undefined)
      res.warnings.push("수수료율 열을 못 찾아 기본값(대행 4% / 카드 3%)을 적용합니다.");
    if (C.dealer === undefined) res.warnings.push("담당자 열을 못 찾았습니다.");
    for (var i = h.dataStart; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      var client = r[C.client]; if (isBlank(client)) continue;
      var nc = normKey(client);
      if (nc.indexOf("소계") >= 0 || nc.indexOf("합계") >= 0 || nc.indexOf("총계") >= 0) continue;
      if (res.byClient[nc]) continue; // 같은 이름 중복은 첫 행 사용
      var method = C.method !== undefined && !isBlank(r[C.method]) ? String(r[C.method]).trim() : null;
      var bizno = C.bizno !== undefined ? digits10(r[C.bizno]) : "";
      var waived = isWaived(method);
      res.byClient[nc] = {
        key: nc, name: String(client).trim(), bizno: bizno,
        dealer: C.dealer !== undefined ? cleanDealer(r[C.dealer]) : null,
        platformRate: C.platformRate !== undefined ? toRate(r[C.platformRate]) : null,
        cardRate: C.cardRate !== undefined ? toRate(r[C.cardRate]) : null,
        turnRate: C.turnRate !== undefined ? toRate(r[C.turnRate]) : null,
        method: method, cardFeeWaived: waived
      };
      if (bizno && !res.byBiz[bizno]) { res.byBiz[bizno] = nc; res.totals.withBiz++; }
      res.totals.rows++; if (waived) res.totals.waived++;
    }
    res.totals.clients = res.totals.rows;
    return res;
  }

  /* =====================================================================
   * 신규 파서들 — 실제 파일 양식 기반
   * ==================================================================== */

  /* ---- 입출금내역 (이팜스): 입금(수금) + 카드수금/보통예금 세부 ---- */
  var DEPOSIT_DEFS = {
    gubun:   { any: ["구분"], required: true, label: "구분" },
    payDate: { any: ["결제일"], required: false, label: "결제일" },
    payNo:   { any: ["결제번호"], required: false, label: "결제번호" },
    payType: { any: ["결제유형"], required: true, label: "결제유형" },
    payMethod:{ any: ["결제수단"], required: false, label: "결제수단" },
    dealer:  { any: ["영업담당"], required: false, label: "영업담당" },
    client:  { any: ["결제거래처", "거래처", "매출처"], none: ["코드"], required: true, label: "결제거래처" },
    bizno:   { any: ["사업자등록번호", "사업자번호", "사업자"], required: false, label: "사업자등록번호" },
    amount:  { all: ["결제금액"], required: true, label: "결제금액" },
    feeRate: { any: ["수수료율"], required: false, label: "수수료율(%)" },
    fee:     { all: ["수수료"], none: ["율"], required: false, label: "수수료" },
    netAmount:{ any: ["실수령액"], required: false, label: "실수령액" }
  };
  // 입출금내역 데이터행 → 거래처별 집계. deposit=모든 입금 결제유형 합(월별 수금),
  // card=카드수금, cash=보통예금 (카드수수료 산정/표시용). 출금 행은 제외.
  function aggregateDeposit(dataRows, C) {
    var res = { byClient: {}, records: [], totals: { rows: 0, cardClients: 0, cashClients: 0, depositClients: 0, card: 0, cash: 0, deposit: 0 } };
    var cardSet = {}, cashSet = {}, depSet = {};
    (dataRows || []).forEach(function (r) {
      if (!r) return;
      var gubun = String(isBlank(r[C.gubun]) ? "" : r[C.gubun]).trim();
      if (gubun !== "입금") return; // 수금 = 입금만 (출금·합계·꼬리행 제외)
      var client = r[C.client]; if (isBlank(client)) return;
      var ptype = String(isBlank(r[C.payType]) ? "" : r[C.payType]).trim();
      var isCard = (ptype === "카드수금"), isCashIn = (ptype === "보통예금");
      var nc = normKey(client), amt = num(r[C.amount]);
      var b = res.byClient[nc] || (res.byClient[nc] = { key: nc, name: String(client).trim(), bizno: "", card: 0, cash: 0, deposit: 0, dealer: null });
      if (C.bizno !== undefined && !b.bizno) b.bizno = digits10(r[C.bizno]);
      if (C.dealer !== undefined && !isBlank(r[C.dealer]) && !b.dealer) b.dealer = String(r[C.dealer]).trim();
      b.deposit += amt; res.totals.deposit += amt; depSet[nc] = 1;
      if (isCard) { b.card += amt; res.totals.card += amt; cardSet[nc] = 1; }
      if (isCashIn) { b.cash += amt; res.totals.cash += amt; cashSet[nc] = 1; }
      res.totals.rows++;
    });
    res.totals.cardClients = Object.keys(cardSet).length;
    res.totals.cashClients = Object.keys(cashSet).length;
    res.totals.depositClients = Object.keys(depSet).length;
    res.records = Object.keys(res.byClient).map(function (k) {
      var b = res.byClient[k]; return { name: b.name, bizno: b.bizno, card: b.card, cash: b.cash, deposit: b.deposit, dealer: b.dealer };
    });
    return res;
  }
  // 입출금 행의 결제일 → "YYYY-MM" (월별 분리용). 없으면 null.
  function depositRowMonth(r, C) {
    if (C.payDate === undefined) return null;
    var d = extractDate(r[C.payDate]) || extractYm(r[C.payDate]);
    return d ? dateToYm(d) : null;
  }
  // 입출금 행의 결제번호 (중복 업로드 방지 키). 없으면 null.
  function depositRowPayNo(r, C) {
    if (C.payNo === undefined || isBlank(r[C.payNo])) return null;
    return String(r[C.payNo]).trim();
  }
  function parseDeposit(rows) {
    var h = detectHeader(rows, DEPOSIT_DEFS, { anchor: ["결제거래처", "결제유형"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, byClient: {}, records: [],
      totals: { rows: 0, cardClients: 0, cashClients: 0, depositClients: 0, card: 0, cash: 0, deposit: 0 } };
    if (!h.ok) return res;
    var agg = aggregateDeposit(rows.slice(h.dataStart), h.cols);
    res.byClient = agg.byClient; res.records = agg.records; res.totals = agg.totals;
    return res;
  }

  /* ---- 고려택배 화물추적 리스트 (생물 25,000 / 그 외 4,620) ---- */
  var TAKBAE_DEFS = {
    client: { any: ["거래처명"], none: ["코드"], required: true, label: "거래처명" },
    qty:    { any: ["수량"], required: true, label: "수량" },
    drug:   { any: ["의약품구분"], required: false, label: "의약품구분" }
  };
  function parseTakbae(rows) {
    var h = detectHeader(rows, TAKBAE_DEFS, { anchor: ["거래처명"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, byName: {}, records: [],
      totals: { rows: 0, qty: 0, bioQty: 0, etcQty: 0, amount: 0 } };
    if (!h.ok) return res;
    var C = h.cols;
    for (var i = h.dataStart; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      var raw = r[C.client]; if (isBlank(raw)) continue; // 합계행(거래처명 없음) 제외
      var name = stripWyk(raw); if (!name) continue;
      var qty = num(r[C.qty]);
      var drug = C.drug !== undefined ? String(isBlank(r[C.drug]) ? "" : r[C.drug]) : "";
      var bio = drug.indexOf("생물") >= 0, unit = bio ? 25000 : 4620, amt = unit * qty;
      var nk = normKey(name);
      var b = res.byName[nk] || (res.byName[nk] = { name: name, amount: 0, qty: 0 });
      b.amount += amt; b.qty += qty;
      res.records.push({ name: name, qty: qty, drug: drug, unit: unit, amount: amt });
      res.totals.rows++; res.totals.qty += qty; res.totals.amount += amt;
      if (bio) res.totals.bioQty += qty; else res.totals.etcQty += qty;
    }
    return res;
  }

  /* ---- 반품 택배 (전부 4,620/개) ---- */
  var BANPUM_DEFS = {
    client: { any: ["매출처명", "거래처명", "거래처"], none: ["코드"], required: true, label: "매출처명" },
    qty:    { any: ["수량"], required: true, label: "수량" }
  };
  function parseBanpum(rows) {
    var h = detectHeader(rows, BANPUM_DEFS, { anchor: ["매출처명", "거래처명"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, byName: {}, records: [],
      totals: { rows: 0, qty: 0, amount: 0 } };
    if (!h.ok) return res;
    var C = h.cols;
    for (var i = h.dataStart; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      var raw = r[C.client]; if (isBlank(raw)) continue; // 합계행 제외
      var name = String(raw).trim(), qty = num(r[C.qty]), amt = 4620 * qty, nk = normKey(name);
      var b = res.byName[nk] || (res.byName[nk] = { name: name, amount: 0, qty: 0 });
      b.amount += amt; b.qty += qty;
      res.records.push({ name: name, qty: qty, unit: 4620, amount: amt });
      res.totals.rows++; res.totals.qty += qty; res.totals.amount += amt;
    }
    return res;
  }

  /* ---- 퀵 배송내역서 (도착지 기준, 정산금액×1.1 = 부가세 포함) ---- */
  var QUICK_DEFS = {
    order:  { any: ["오더번호"], required: true, label: "오더번호" },
    dest:   { any: ["도착지"], none: ["동"], required: true, label: "도착지" },
    amount: { any: ["정산금액"], required: true, label: "정산금액" }
  };
  function parseQuick(rows) {
    var h = detectHeader(rows, QUICK_DEFS, { anchor: ["오더번호", "정산금액"] });
    var res = { ok: h.ok, missing: h.missing, warnings: [], cols: h.cols, labels: h.labels,
      headerRow: h.headerRow, dataStart: h.dataStart, byName: {}, records: [],
      totals: { rows: 0, settle: 0, amount: 0 } };
    if (!h.ok) return res;
    var C = h.cols;
    for (var i = h.dataStart; i < rows.length; i++) {
      var r = rows[i]; if (!r) continue;
      if (isBlank(r[C.order])) continue; // 오더번호 있는 행만
      var dest = r[C.dest]; if (isBlank(dest)) continue;
      var settle = num(r[C.amount]), amt = Math.round(settle * 1.1), nk = normKey(dest);
      var b = res.byName[nk] || (res.byName[nk] = { name: String(dest).trim(), amount: 0, settle: 0 });
      b.amount += amt; b.settle += settle;
      res.records.push({ name: String(dest).trim(), settle: settle, amount: amt });
      res.totals.rows++; res.totals.settle += settle; res.totals.amount += amt;
    }
    return res;
  }

  /* ---- 업로드 파일 종류 자동판별 (헤더 키워드) ---- */
  function detectKind(rows) {
    var hay = "";
    for (var i = 0; i < Math.min(14, rows.length); i++) {
      var r = rows[i] || []; for (var c = 0; c < r.length; c++) hay += normKey(r[c]) + " ";
    }
    function has(k) { return hay.indexOf(normKey(k)) >= 0; }
    if (has("오더번호") && has("정산금액")) return "quick";
    if (has("운송장번호") || (has("거래처명") && has("의약품구분"))) return "takbae";
    if (has("위탁사") && has("매출처명")) return "banpum";
    if (has("결제유형") && has("결제거래처")) return "deposit";
    if (has("수금방식") || has("결제수수료")) return "master";
    if (has("이익금액") && (has("매출처") || has("거래처"))) return "sales";
    if (has("미수잔액") || has("실회전일")) return "snapshots";
    return null;
  }

  /* ---- 매칭: 사업자번호(10자리) 우선 → 정규화 이름 → 별칭 ---- */
  function resolveKey(name, bizno, index, aliases) {
    var b = digits10(bizno);
    if (b && index && index.byBiz && index.byBiz[b]) return index.byBiz[b];
    var nk = normKey(name);
    if (index && index.byName && index.byName[nk]) return index.byName[nk];
    if (aliases && aliases[nk]) return aliases[nk];
    return null;
  }

  /* =====================================================================
   * 과거 월매출 이력 (구글시트 통합문서 xlsx)
   * sheets: { 탭이름: rows2D } — XLSX 비의존 위해 이미 2차원 배열로 변환해 전달.
   * - 헤더(0행)에 매출처명/당월판매액/구분 이 있고 탭이름이 YY.MM 또는 '시트1'인 탭만 월매출.
   * - 구분=="매출" 행의 매출처명별 당월판매액 합을 그 달 매출로.
   * - '딜러'·'○○정산' 탭은 호출 전 제외해야 함(전화·계좌 포함). 여기서도 방어적으로 스킵.
   * - '시트3'(매출처명+담당자+수수료/사업자번호, 당월판매액 없음)은 기준표로.
   * 반환: { months:{ym:{ym,tab,byClient,salesOnly,totalAll,clients}}, master, tabs:[], skipped:[] }
   * ==================================================================== */
  function parseHistoryBook(sheets) {
    var out = { months: {}, master: null, tabs: [], skipped: [] };
    Object.keys(sheets).forEach(function (name) {
      if (/딜러/.test(name) || /정산/.test(name)) { out.skipped.push({ tab: name, why: "개인정보(전화·계좌) 포함 탭 — 읽지 않음" }); return; }
      var rows = sheets[name] || [];
      var h0 = rows[0] || [];
      function idxOf() { var kws = Array.prototype.slice.call(arguments); for (var c = 0; c < h0.length; c++) { var L = normKey(h0[c]); if (kws.some(function (k) { return L.indexOf(normKey(k)) >= 0; })) return c; } return -1; }
      var ci = idxOf("매출처명", "거래처명"), cs = idxOf("당월판매액", "당월매출"), cg = idxOf("구분");
      if (ci >= 0 && cs >= 0 && cg >= 0) {
        var ym = tabToYm(name);
        if (!ym) { out.skipped.push({ tab: name, why: "탭 이름이 YY.MM 형식이 아님" }); return; }
        var ce = idxOf("이익금액"), cd = idxOf("영업담당", "담당자");
        var cf = idxOf("최종이체금액", "최종이체"), cp = idxOf("전월말잔액", "전월잔액");
        var byClient = {}, prevBalance = {}, totalAll = 0, salesOnly = 0, rowsN = 0;
        for (var i = 1; i < rows.length; i++) {
          var r = rows[i]; if (!r) continue;
          var nm = r[ci]; if (isBlank(nm)) continue;
          var nk = normKey(nm);
          if (nk.indexOf("소계") >= 0 || nk.indexOf("합계") >= 0 || nk.indexOf("총계") >= 0) continue;
          var g = String(isBlank(r[cg]) ? "" : r[cg]).trim(), amt = num(r[cs]);
          totalAll += amt;
          // 전월말잔액: 잔고 행(또는 숫자값이 들어온 어느 행이든)에서 수집 — 월별 수금 역산용
          if (cp >= 0 && typeof r[cp] === "number" && isFinite(r[cp])) prevBalance[nk] = (prevBalance[nk] || 0) + r[cp];
          if (g !== "매출") continue;
          salesOnly += amt; rowsN++;
          var b = byClient[nk] || (byClient[nk] = { name: String(nm).trim(), sales: 0, profit: 0, dealer: null, finalTransfer: null });
          b.sales += amt; if (ce >= 0) b.profit += num(r[ce]); if (cd >= 0 && !isBlank(r[cd]) && !b.dealer) b.dealer = String(r[cd]).trim();
          // 최종이체금액(그 달 실적분 수수료): 숫자만 반영('#N/A'/'-'는 제외)
          if (cf >= 0 && typeof r[cf] === "number" && isFinite(r[cf])) b.finalTransfer = (b.finalTransfer || 0) + r[cf];
        }
        out.months[ym] = { ym: ym, tab: name, byClient: byClient, prevBalance: prevBalance, salesOnly: salesOnly, totalAll: totalAll, rows: rowsN, clients: Object.keys(byClient).length };
        out.tabs.push(name);
        return;
      }
      // 기준표(시트3): 매출처명/거래처 + 담당자 + (수수료|결제수수료|사업자) 이면서 당월판매액 없음
      var cm = idxOf("매출처명", "거래처"), cdl = idxOf("담당자"), cfee = idxOf("결제수수료", "수수료", "사업자");
      if (cm >= 0 && cdl >= 0 && cfee >= 0 && cs < 0) {
        out.master = parseMaster(rows);
        out.master._tab = name;
        return;
      }
      out.skipped.push({ tab: name, why: "헤더에 매출처명/당월판매액/구분 없음" });
    });
    return out;
  }

  /* =====================================================================
   * 수금진도 (스냅샷 1개 기준, 선입선출 — 최근 매출부터 거꾸로 채움)
   * args: { balance, snapshotMonth, snapshotMonthSales, monthlySales:{ym:amt} }
   *  - snapshotMonth(S) 분 매출 = snapshotMonthSales
   *  - S 이전 달 매출 = monthlySales[ym] (이익율조회)
   * 반환: { fullyPaid, perMonth:{ym:{sales,unpaid}}, beyondOldest, oldestMonth,
   *         collectedThrough, shortfallOf(m) }
   * ==================================================================== */
  function computeCollectionProgress(args) {
    var balance = num(args.balance);
    var S = args.snapshotMonth;
    var sSales = num(args.snapshotMonthSales);
    var monthly = args.monthlySales || {};
    // 월 목록: monthlySales 키 + S, S 이하만, 내림차순
    var set = {};
    Object.keys(monthly).forEach(function (m) { if (ymCmp(m, S) <= 0) set[m] = true; });
    set[S] = true;
    var monthsDesc = Object.keys(set).sort(function (a, b) { return ymCmp(b, a); });
    var perMonth = {}, remaining = balance, oldest = S;
    if (balance <= 0) {
      monthsDesc.forEach(function (m) { perMonth[m] = { sales: (m === S ? sSales : num(monthly[m])), unpaid: 0 }; oldest = m; });
      return finalize(perMonth, 0, oldest, monthsDesc, true, S);
    }
    monthsDesc.forEach(function (m) {
      var sales = (m === S) ? sSales : num(monthly[m]);
      oldest = m;
      var cap = Math.max(sales, 0);
      var unpaid = remaining > 0 ? Math.min(remaining, cap) : 0;
      perMonth[m] = { sales: sales, unpaid: unpaid };
      remaining -= unpaid;
    });
    var beyondOldest = remaining > 0 ? remaining : 0;
    return finalize(perMonth, beyondOldest, oldest, monthsDesc, false, S);

    function finalize(perMonth, beyondOldest, oldest, monthsDesc, fully, S) {
      // 오름차순으로 누적 미수 — 완료월 계산
      var asc = monthsDesc.slice().sort(function (a, b) { return ymCmp(a, b); });
      var oldestUnpaid = null;
      for (var i = 0; i < asc.length; i++) { if (perMonth[asc[i]].unpaid > 1e-6) { oldestUnpaid = asc[i]; break; } }
      var collectedThrough;
      if (beyondOldest > 1e-6) collectedThrough = null;            // 가장 오래된 달 이전까지 미수 남음
      else if (oldestUnpaid === null) collectedThrough = S;        // 전부 수금
      else collectedThrough = ymAdd(oldestUnpaid, -1);             // 미수 시작 직전 달까지 완납
      function shortfallOf(m) {
        var s = beyondOldest;
        asc.forEach(function (mm) { if (ymCmp(mm, m) <= 0) s += perMonth[mm].unpaid; });
        return s;
      }
      return {
        fullyPaid: (beyondOldest <= 1e-6 && oldestUnpaid === null),
        perMonth: perMonth, beyondOldest: beyondOldest, oldestMonth: oldest,
        oldestUnpaidMonth: oldestUnpaid, collectedThrough: collectedThrough,
        shortfallOf: shortfallOf
      };
    }
  }

  /* 특정 스냅샷에서 실적월 m 이 완납인지 */
  function isMonthCollected(progress, m) {
    if (!progress) return false;
    return progress.shortfallOf(m) <= 1e-6;
  }

  /* 수금 확인월(이력): m 이 완납으로 처음 판정된 스냅샷의 기준월
   * snapshots: [{ month, balance(client), monthSales(client), monthlySales }] 오름차순 정렬 가능 입력
   */
  function firstConfirmedMonth(perfMonth, snapshots) {
    var sorted = snapshots.slice().sort(function (a, b) { return ymCmp(a.month, b.month); });
    for (var i = 0; i < sorted.length; i++) {
      var sn = sorted[i];
      if (ymCmp(sn.month, perfMonth) < 0) continue; // 실적월 이전 스냅샷은 판정 불가
      var prog = computeCollectionProgress({ balance: sn.balance, snapshotMonth: sn.month, snapshotMonthSales: sn.monthSales, monthlySales: sn.monthlySales });
      if (isMonthCollected(prog, perfMonth)) return sn.month;
    }
    return null;
  }

  /* =====================================================================
   * 정산 판단: (client, perfMonth m), 정산월 P
   * args: { perfMonth, P, hasPayment, paymentMonth, collected(bool|null), shortfall }
   *   collected: 완납 확인 여부 (판정 스냅샷 기준). null = 스냅샷 없음.
   * 반환: { state:'done'|'pay'|'hold'|'plan', label, payMonth, carried, shortfall }
   * ==================================================================== */
  function settlementStatus(args) {
    var m = args.perfMonth, P = args.P;
    var due = ymAdd(m, 2);
    // 1) 지급기록 있음
    if (args.hasPayment) return { state: "done", label: "지급 완료", payMonth: args.paymentMonth || due };
    // 2) 2026-09 이하 실적은 자동 지급완료 (지급월 = m+2)
    if (ymCmp(m, CONST.PAID_THROUGH) <= 0) return { state: "done", label: "지급 완료", payMonth: due, auto: true };
    // 3) 아직 지급기 도래 전
    if (ymCmp(due, P) > 0) return { state: "plan", label: due.slice(0, 4) + "-" + due.slice(5) + " 정산 예정", payMonth: due };
    // 4) due <= P
    var needFull = ymCmp(m, CONST.FULLPAY_FROM) >= 0; // 2026-11 이상만 완납조건
    var offset = (args.offset != null) ? args.offset : CONST.JUDGE_SNAPSHOT_OFFSET;
    var judgeMonth = ymAdd(m, offset);                // 판정에 필요한 월말(= m+offset)
    // 완납조건인데 판정용 월말 잔고가 아직 없으면 '대기'
    if (needFull && args.pending && args.collected !== true) {
      var jl = judgeMonth.slice(2, 4) + "." + judgeMonth.slice(5, 7);
      return { state: "wait", label: jl + " 말 잔고 업로드 대기", payMonth: null, judgeMonth: judgeMonth, shortfall: args.shortfall || 0 };
    }
    var eligible = !needFull || args.collected === true;
    if (eligible) {
      var carried = ymCmp(due, P) < 0;
      return { state: "pay", label: carried ? "이번 달 지급 (이월분)" : "이번 달 지급", payMonth: P, carried: carried };
    }
    return { state: "hold", label: "미수 보류", payMonth: null, judgeMonth: judgeMonth, shortfall: args.shortfall || 0 };
  }

  /* =====================================================================
   * 정산금 계산
   * = 이익금액 − 대행수수료(매출×율) − 카드수수료(카드수금×율)
   *   − 회전수수료(해당 실적월 스냅샷 전월말잔액×율) − 물류비
   * args: { profit, sales, platformRate, cardDeposit, cardRate,
   *         prevBalance, turnRate, logistics, has:{card,turn,logistics,rates} }
   * 반환: { amount, breakdown{...}, unapplied:[라벨..] }
   * ==================================================================== */
  function computeSettlementAmount(args) {
    var has = args.has || {};
    var profit = num(args.profit);
    // 대행(플랫폼)수수료 = 당월판매액 × 대행수수료율. 카드수수료 = 실제 카드수금액 × 결제수수료율.
    // 수수료율은 기준표(시트3) 값을 그대로 사용 — 보령/턴키 등 수금방식 특수처리 없음.
    var platformFee = num(args.sales) * num(args.platformRate);
    var cardFee = has.card ? num(args.cardDeposit) * num(args.cardRate) : 0;
    var turnFee = has.turn ? num(args.prevBalance) * num(args.turnRate) : 0;
    var logistics = has.logistics ? num(args.logistics) : 0;
    var unapplied = [];
    if (!has.card) unapplied.push("카드수수료");
    if (!has.turn) unapplied.push("회전수수료");
    if (!has.logistics) unapplied.push("물류비");
    var amount = profit - platformFee - cardFee - turnFee - logistics;
    return {
      amount: amount,
      breakdown: { profit: profit, platformFee: platformFee, cardFee: cardFee, turnFee: turnFee, logistics: logistics },
      unapplied: unapplied
    };
  }

  var API = {
    normKey: normKey, num: num, isBlank: isBlank, digits10: digits10, stripWyk: stripWyk,
    ymNum: ymNum, numYm: numYm, ymAdd: ymAdd, ymCmp: ymCmp, dateToYm: dateToYm,
    CONST: CONST, detectHeader: detectHeader,
    parseSales: parseSales, parseTurnover: parseTurnover, parseCard: parseCard,
    parseLogistics: parseLogistics, parseMaster: parseMaster,
    parseDeposit: parseDeposit, aggregateDeposit: aggregateDeposit, depositRowMonth: depositRowMonth, depositRowPayNo: depositRowPayNo,
    parseTakbae: parseTakbae, parseBanpum: parseBanpum,
    parseQuick: parseQuick, detectKind: detectKind, resolveKey: resolveKey,
    parseHistoryBook: parseHistoryBook, tabToYm: tabToYm, extractYm: extractYm, extractDate: extractDate,
    computeCollectionProgress: computeCollectionProgress, isMonthCollected: isMonthCollected,
    firstConfirmedMonth: firstConfirmedMonth, settlementStatus: settlementStatus,
    computeSettlementAmount: computeSettlementAmount,
    SALES_DEFS: SALES_DEFS, TURN_DEFS: TURN_DEFS, MASTER_DEFS: MASTER_DEFS,
    DEPOSIT_DEFS: DEPOSIT_DEFS, TAKBAE_DEFS: TAKBAE_DEFS, BANPUM_DEFS: BANPUM_DEFS, QUICK_DEFS: QUICK_DEFS
  };
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  else root.KMDCalc = API;
})(typeof window !== "undefined" ? window : globalThis);
