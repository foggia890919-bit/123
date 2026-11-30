/* 원내 수금·정산 — 화면/저장 글루 (원본 index.html <script id="app-glue"> 본문). */
/* window.KMDCalc / window.XLSX / window.claude(어댑터) / 전역 document 에 의존. */
/* 영속화(저장) 경로는 claude.use("db") 어댑터로 대체됨. 입출금 저장은 일괄저장(batchSet)으로 조정(주석 표시). */

(function () {
  "use strict";
  var K = window.KMDCalc;
  var $ = function (s, r) { return (r || document).querySelector(s); };

  /* ---------- 상태 ---------- */
  // 담당자 확정 기준: 'master'(기준표 우선) | 'deposit'(입출금내역 영업담당 우선). 기본 기준표.
  var DEALER_SOURCE = "master";

  var state = {
    db: null, dbReady: false, canEdit: false, memoryMode: false, downloads: null,
    sales: {},      // ym -> {month, totals, byClient, labels, chunks, items?}
    snapshots: {},  // date -> {date, month, totals, byClient, labels, chunks}
    card: {},       // ym -> {month, kind:'deposit', records[], totals, rowChunks, cols, labels, byClient(resolved)}
    logistics: {},  // ym -> {month, sources:{takbae,banpum,quick}, byClient(resolved), totals}
    master: null,   // {byClient, byBiz, defaults, labels}
    aliases: {},    // 정규화이름 -> 거래처키 (수동 지정 별칭)
    settings: {},   // master/settings 문서 (judgeOffset 등)
    payments: {},   // P -> {month, records:{key:{client,perfMonth,amount,dealer,at}}}
    unmatched: {},  // nk -> {name, card, logistics, months:{}}  (resolveAll 이 채움)
    P: null,        // 선택 정산월
    ui: { salesMonth: "", turnoverDate: "", depositMonth: "", logiMonth: "", search: "", holdOnly: false,
      expanded: {}, salesFilter: {}, turnFilter: {}, depFilter: {}, logiFilter: {},
      monthly: { view: "sales", dealer: "__all", q: "" } }
  };

  function fmt(n) { n = Math.round(num(n)); return (n < 0 ? "-" : "") + Math.abs(n).toLocaleString("ko-KR"); }
  function num(n) { return K.num(n); }
  function ymLabel(ym) { if (!ym) return "-"; var p = String(ym).split("-"); return p[0] + "." + p[1]; }
  function esc(s) { return s == null ? "" : String(s); }

  /* ---------- DOM 헬퍼 ---------- */
  function h(tag, props, kids) {
    var e = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      if (k === "class") e.className = props[k];
      else if (k === "text") e.textContent = props[k];
      else if (k === "html") { /* 사용 안 함 */ }
      else if (k.slice(0, 2) === "on" && typeof props[k] === "function") e.addEventListener(k.slice(2), props[k]);
      else if (k === "dataset") Object.keys(props[k]).forEach(function (d) { e.dataset[d] = props[k][d]; });
      else if (props[k] != null) e.setAttribute(k, props[k]);
    });
    if (kids != null) (Array.isArray(kids) ? kids : [kids]).forEach(function (c) {
      if (c == null) return;
      e.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
    });
    return e;
  }
  function td(content, cls) { return h("td", cls ? { class: cls } : null, content); }
  function th(content, cls) { return h("th", cls ? { class: cls } : null, content); }

  /* ================= db 저장/로드 ================= */
  var CHUNK = 400;
  async function saveDataset(kind, id, summary, rawRows) {
    if (state.memoryMode || !state.db) return;
    var chunks = 0;
    if (rawRows && rawRows.length) chunks = Math.ceil(rawRows.length / CHUNK);
    var doc = {}; Object.keys(summary).forEach(function (k) { doc[k] = summary[k]; });
    doc.rowChunks = chunks; doc.savedAt = new Date().toISOString();
    await state.db.doc(kind + "/" + id).set(doc);
    for (var i = 0; i < chunks; i++) {
      await state.db.doc(kind + "/" + id).collection("rows").doc(String(i)).set({ rows: rawRows.slice(i * CHUNK, (i + 1) * CHUNK) });
    }
  }
  async function loadChunks(kind, id, chunks) {
    var rows = [];
    for (var i = 0; i < chunks; i++) {
      var snap = await state.db.doc(kind + "/" + id).collection("rows").doc(String(i)).get();
      if (snap.exists) rows = rows.concat(snap.data().rows || []);
    }
    return rows;
  }
  async function deleteDataset(kind, id, chunks) {
    if (state.memoryMode || !state.db) return;
    for (var i = 0; i < (chunks || 0); i++) {
      try { await state.db.doc(kind + "/" + id).collection("rows").doc(String(i)).delete(); } catch (e) {}
    }
    await state.db.doc(kind + "/" + id).delete();
  }

  /* ================= 초기화 ================= */
  async function init() {
    bindTabs();
    window.addEventListener("hashchange", render);
    // 메모리 기본값(즉시 렌더 가능하도록 로딩 상태 유지)
    var dbP = Promise.resolve(null), userP = Promise.resolve(null);
    try { if (window.claude && window.claude.use) { dbP = window.claude.use("db"); userP = window.claude.use("user"); } } catch (e) {}
    var timed = new Promise(function (res) { setTimeout(function () { res("timeout"); }, 10000); });
    var db = await Promise.race([dbP, timed]);
    if (db === "timeout" || !db) {
      state.memoryMode = true; state.dbReady = true;
      showBanner(db === "timeout" ? "데이터 저장소 응답이 없어 이 브라우저 메모리에서만 동작합니다 (저장 안 됨)."
        : "공유 저장소를 쓸 수 없어 이 브라우저 메모리에서만 동작합니다 (저장 안 됨).", "warn");
    } else {
      state.db = db; state.dbReady = true;
      subscribeAll();
    }
    var user = await Promise.race([userP, Promise.resolve(null)]);
    try { state.canEdit = user ? (await user.canEdit()) : false; } catch (e) { state.canEdit = false; }
    // 파일 저장(내보내기) 기능: claude.use("downloads") 가 있으면 사용, 없으면 버튼 숨김
    try { state.downloads = (window.claude && window.claude.use) ? (await Promise.race([window.claude.use("downloads"), new Promise(function (r) { setTimeout(function () { r(null); }, 4000); })])) : null; }
    catch (e) { state.downloads = null; }
    if (!location.hash) location.hash = "#status";
    render();
  }

  function subscribeAll() {
    var subs = [
      ["sales", function (snap) { indexCollection(snap, "sales", "month"); }],
      ["snapshots", function (snap) { indexCollection(snap, "snapshots", "date"); }],
      ["card", function (snap) { indexCollection(snap, "card", "month"); }],
      ["logistics", function (snap) { indexCollection(snap, "logistics", "month"); }],
      ["payments", function (snap) { indexCollection(snap, "payments", "month"); }]
    ];
    subs.forEach(function (s) {
      try {
        state.db.collection(s[0]).onSnapshot(s[1], function (err) { console.warn("sub err", s[0], err); });
      } catch (e) { console.warn(e); }
    });
    try {
      state.db.doc("master/current").onSnapshot(function (snap) {
        state.master = snap.exists ? snap.data() : null; render();
      }, function (e) { console.warn(e); });
    } catch (e) {}
    try {
      state.db.doc("master/aliases").onSnapshot(function (snap) {
        state.aliases = (snap.exists && snap.data() && snap.data().map) ? snap.data().map : {}; render();
      }, function (e) { console.warn(e); });
    } catch (e) {}
    try {
      state.db.doc("master/settings").onSnapshot(function (snap) {
        state.settings = snap.exists ? (snap.data() || {}) : {}; render();
      }, function (e) { console.warn(e); });
    } catch (e) {}
  }
  // 현재 수금 판정 오프셋 (설정 → 없으면 상수 기본값 -1)
  function judgeOffset() {
    var v = state.settings && state.settings.judgeOffset;
    return (v === -1 || v === 0 || v === 1) ? v : K.CONST.JUDGE_SNAPSHOT_OFFSET;
  }
  function indexCollection(snap, kind, idField) {
    var map = {};
    snap.docs.forEach(function (d) { var data = d.data(); map[d.id] = data; });
    state[kind] = map;
    if (!state.P) autoP();
    render();
  }
  function autoP() {
    var snapMonths = Object.keys(state.snapshots).map(function (d) { return K.dateToYm(d); });
    if (snapMonths.length) state.P = snapMonths.sort(function (a, b) { return K.ymCmp(b, a); })[0];
  }

  /* ================= 탭 / 라우팅 ================= */
  function bindTabs() {
    $("#tabs").querySelectorAll(".tab").forEach(function (b) {
      b.addEventListener("click", function () { location.hash = "#" + b.dataset.route; });
    });
  }
  function route() { return (location.hash || "#status").replace("#", "").split("?")[0] || "status"; }
  function showBanner(msg, cls) {
    var area = $("#banner-area"); if (!area) return;
    area.appendChild(h("div", { class: "banner " + (cls || "info") }, msg));
  }

  function render() {
    if (!state.dbReady) return;
    resolveAll();
    invalidateMonthlyCache();
    var r = route();
    $("#tabs").querySelectorAll(".tab").forEach(function (b) { b.setAttribute("aria-current", b.dataset.route === r ? "true" : "false"); });
    var view = $("#view"); view.innerHTML = "";
    if (r === "status") view.appendChild(renderStatus());
    else if (r === "monthly") view.appendChild(renderMonthly());
    else if (r === "sales") view.appendChild(renderSales());
    else if (r === "turnover") view.appendChild(renderTurnover());
    else if (r === "deposit") view.appendChild(renderDeposit());
    else if (r === "logistics") view.appendChild(renderLogistics());
    else if (r === "upload") view.appendChild(renderUpload());
    else view.appendChild(renderStatus());
  }

  /* ================= 매칭/해석 (카드·물류 → 거래처키) ================= */
  // 알려진 거래처 유니버스: 이익율조회 + 회전일조회 + 기준표 (이름키=정규화이름)
  function buildKnownIndex() {
    var byName = {}, byBiz = {}, nameOf = {};
    Object.keys(state.sales).forEach(function (ym) {
      var bc = state.sales[ym].byClient || {};
      Object.keys(bc).forEach(function (k) { byName[k] = k; if (!nameOf[k]) nameOf[k] = bc[k].name; });
    });
    Object.keys(state.snapshots).forEach(function (d) {
      var bc = state.snapshots[d].byClient || {};
      Object.keys(bc).forEach(function (k) { byName[k] = k; if (!nameOf[k]) nameOf[k] = bc[k].name; });
    });
    if (state.master && state.master.byClient) {
      Object.keys(state.master.byClient).forEach(function (k) {
        var mc = state.master.byClient[k]; byName[k] = k; if (!nameOf[k]) nameOf[k] = mc.name;
        if (mc.bizno) byBiz[mc.bizno] = k;
      });
    }
    return { byName: byName, byBiz: byBiz, nameOf: nameOf };
  }
  // 카드·물류 원본 레코드를 거래처키로 집계. 미매칭은 state.unmatched 로.
  function resolveAll() {
    var idx = buildKnownIndex();
    var aliases = state.aliases || {};
    state.unmatched = {};
    function addUnmatched(name, kind, amt, month) {
      var nk = K.normKey(name);
      var u = state.unmatched[nk] || (state.unmatched[nk] = { name: String(name).trim(), card: 0, logistics: 0, months: {} });
      u[kind] = (u[kind] || 0) + num(amt); if (month) u.months[month] = 1;
    }
    // 카드(입출금내역)
    Object.keys(state.card).forEach(function (m) {
      var doc = state.card[m]; var recs = doc.records || [];
      var by = {};
      recs.forEach(function (rec) {
        var key = K.resolveKey(rec.name, rec.bizno, idx, aliases);
        if (!key) { if (num(rec.card) !== 0) addUnmatched(rec.name, "card", rec.card, m); return; }
        var b = by[key] || (by[key] = { card: 0, cash: 0, deposit: 0, dealer: null, bizno: rec.bizno || "" });
        b.card += num(rec.card); b.cash += num(rec.cash); b.deposit += num(rec.deposit != null ? rec.deposit : (num(rec.card) + num(rec.cash)));
        if (rec.dealer && !b.dealer) b.dealer = rec.dealer;
      });
      doc.byClient = by;
    });
    // 물류(택배/반품/퀵 합산)
    Object.keys(state.logistics).forEach(function (m) {
      var doc = state.logistics[m]; var srcs = doc.sources || {};
      var by = {}, total = 0, parts = { takbae: 0, banpum: 0, quick: 0 };
      ["takbae", "banpum", "quick"].forEach(function (sk) {
        var s = srcs[sk]; if (!s || !s.records) return;
        s.records.forEach(function (rec) {
          var key = K.resolveKey(rec.name, "", idx, aliases);
          if (!key) { addUnmatched(rec.name, "logistics", rec.amount, m); return; }
          var b = by[key] || (by[key] = { logistics: 0, parts: { takbae: 0, banpum: 0, quick: 0 } });
          b.logistics += num(rec.amount); b.parts[sk] += num(rec.amount);
          total += num(rec.amount); parts[sk] += num(rec.amount);
        });
      });
      doc.byClient = by; doc.totals = { logistics: total, clients: Object.keys(by).length, parts: parts };
    });
  }
  function depositDealer(key) {
    var d = null;
    Object.keys(state.card).forEach(function (m) { var bc = state.card[m].byClient; if (bc && bc[key] && bc[key].dealer) d = bc[key].dealer; });
    return d;
  }

  function hasAnyData() {
    return Object.keys(state.sales).length || Object.keys(state.snapshots).length ||
      Object.keys(state.card).length || Object.keys(state.logistics).length || state.master;
  }

  /* ================= 정산 계산 (집계) ================= */
  // 특정 정산월 P 에서 판정에 쓸 스냅샷(P월 이하 중 최신)
  function judgingSnapshot(P) {
    var dates = Object.keys(state.snapshots).filter(function (d) { return K.ymCmp(K.dateToYm(d), P) <= 0; });
    if (!dates.length) return null;
    dates.sort(); return state.snapshots[dates[dates.length - 1]];
  }
  function latestSnapshot() {
    var dates = Object.keys(state.snapshots).sort();
    if (!dates.length) return null;
    return { key: dates[dates.length - 1], sn: state.snapshots[dates[dates.length - 1]] };
  }
  // 실적월 m 판정용 월말 잔고: (m+offset) 말 '잔액' 우선, 없으면 (m+offset+1) 파일의 '전월말잔액'.
  function monthEndSnapshotFor(m) {
    var off = judgeOffset();
    var t1 = K.ymAdd(m, off);     // 목표 월말
    var t2 = K.ymAdd(m, off + 1); // 그 다음달 파일의 전월말잔액으로도 동일 월말 확보 가능
    var d1 = Object.keys(state.snapshots).filter(function (d) { return K.dateToYm(d) === t1; }).sort();
    if (d1.length) return { date: d1[d1.length - 1], field: "balance", month: t1 };
    var d2 = Object.keys(state.snapshots).filter(function (d) { return K.dateToYm(d) === t2; }).sort();
    if (d2.length) return { date: d2[d2.length - 1], field: "prevBalance", month: t1 };
    return null;
  }
  // 실적월 m 에 대한 수금진도(FIFO). 필요한 월말 스냅샷 없으면 pending + 최신 스냅샷으로 잠정.
  function progressForMonth(clientKey, m) {
    var monthlySales = allMonthlySalesFor(clientKey);
    var info = monthEndSnapshotFor(m);
    if (!info) {
      var latest = latestSnapshot();
      if (!latest) return { pending: true, prog: null, info: null };
      var lm = K.dateToYm(latest.key);
      var lbc = latest.sn.byClient ? latest.sn.byClient[clientKey] : null;
      var prog0 = K.computeCollectionProgress({ balance: lbc ? lbc.balance : 0, snapshotMonth: lm,
        snapshotMonthSales: (lbc && lbc.monthSales != null) ? lbc.monthSales : (monthlySales[lm] || 0), monthlySales: monthlySales });
      return { pending: true, prog: prog0, info: { date: latest.key, field: "balance", month: lm, tentative: true } };
    }
    var sn = state.snapshots[info.date];
    var bc = sn.byClient ? sn.byClient[clientKey] : null;
    var bal = bc ? num(bc[info.field]) : 0;
    var prog = K.computeCollectionProgress({ balance: bal, snapshotMonth: info.month,
      snapshotMonthSales: (monthlySales[info.month] || 0), monthlySales: monthlySales });
    return { pending: false, prog: prog, info: info };
  }
  function allMonthlySalesFor(clientKey) {
    var m = {};
    Object.keys(state.sales).forEach(function (ym) {
      var bc = state.sales[ym].byClient || {};
      if (bc[clientKey]) m[ym] = bc[clientKey].sales;
    });
    return m;
  }
  function rateFor(clientKey) {
    // 기준표(시트3)에 적힌 거래처별 값을 그대로 사용 — 페이지가 임의로 바꾸지 않음.
    //  대행(플랫폼)수수료율: 값 있으면 그대로, 빈칸/'-' → 0% (프로모션).
    //  결제(카드)수수료율: 값 있으면 그대로, 빈칸이면 기본 3%.
    var mc = state.master && state.master.byClient ? state.master.byClient[clientKey] : null;
    return {
      platformRate: (mc && mc.platformRate != null) ? mc.platformRate : 0,
      cardRate: (mc && mc.cardRate != null) ? mc.cardRate : 0.03,
      turnRate: (mc && mc.turnRate != null) ? mc.turnRate : 0.02
    };
  }
  // 담당자는 기준표(마스터) 기준으로 확정. 기준표에 없으면 입출금내역 영업담당 → 실적/스냅샷 순.
  function dealerFor(clientKey, fallbackName) {
    var mc = state.master && state.master.byClient ? state.master.byClient[clientKey] : null;
    var masterD = mc && mc.dealer ? mc.dealer : null;
    var depD = depositDealer(clientKey);
    var primary = DEALER_SOURCE === "deposit" ? (depD || masterD) : (masterD || depD);
    if (primary) return primary;
    var ym, s;
    for (ym in state.sales) { s = state.sales[ym].byClient; if (s && s[clientKey] && s[clientKey].dealer) return s[clientKey].dealer; }
    var sn = judgingSnapshot(state.P); if (sn && sn.byClient && sn.byClient[clientKey] && sn.byClient[clientKey].dealer) return sn.byClient[clientKey].dealer;
    return "(미지정)";
  }
  function paymentFor(clientKey, perfMonth) {
    var found = null;
    Object.keys(state.payments).forEach(function (P) {
      var recs = (state.payments[P] && state.payments[P].records) || {};
      var key = clientKey + "__" + perfMonth;
      if (recs[key]) found = { P: P, rec: recs[key] };
    });
    return found;
  }

  // 선택 스냅샷 월 P 의 스냅샷(정확히 P월, 없으면 P 이하 최신=잠정)
  function snapshotForMonth(P) {
    var exact = Object.keys(state.snapshots).filter(function (d) { return K.dateToYm(d) === P; }).sort();
    if (exact.length) return { date: exact[exact.length - 1], exact: true };
    var le = Object.keys(state.snapshots).filter(function (d) { return K.ymCmp(K.dateToYm(d), P) <= 0; }).sort();
    if (le.length) return { date: le[le.length - 1], exact: false };
    return null;
  }
  // 지급된 가장 최근 실적월 (payments 기준). 없으면 자동지급 상한(PAID_THROUGH).
  function paidThroughFor(clientKey) {
    var last = null;
    Object.keys(state.payments).forEach(function (Pk) {
      var recs = (state.payments[Pk] && state.payments[Pk].records) || {};
      Object.keys(recs).forEach(function (rk) {
        var rec = recs[rk]; if (rec.clientKey === clientKey || rk.indexOf(clientKey + "__") === 0) { if (!last || K.ymCmp(rec.perfMonth, last) > 0) last = rec.perfMonth; }
      });
    });
    if (!last || K.ymCmp(K.CONST.PAID_THROUGH, last) > 0) last = K.CONST.PAID_THROUGH;
    return last;
  }

  // 한 거래처의 전체 뷰 — N월 내역서(=선택 스냅샷 월 P). N월 말 '잔액'으로 FIFO 판정.
  function clientView(clientKey, P) {
    var monthlySales = allMonthlySalesFor(clientKey);
    var rate = rateFor(clientKey);
    var fullpayStart = settleStart();
    var name = (function () {
      if (state.master && state.master.byClient && state.master.byClient[clientKey]) return state.master.byClient[clientKey].name;
      for (var ym in state.sales) { var b = state.sales[ym].byClient; if (b && b[clientKey]) return b[clientKey].name; }
      var sforn = snapshotForMonth(P); if (sforn) { var bc = state.snapshots[sforn.date].byClient; if (bc && bc[clientKey]) return bc[clientKey].name; }
      return clientKey;
    })();

    var snInfo = snapshotForMonth(P);
    var snBC = snInfo ? (state.snapshots[snInfo.date].byClient || {})[clientKey] : null;
    var pending = !!(snInfo && !snInfo.exact);
    // 회전일조회에 없는 거래처 = 잔고 0 (완납 → 지급). 스냅샷 자체가 없을 때만 null.
    var balCurr = snInfo ? (snBC && snBC.balance != null ? num(snBC.balance) : 0) : null;
    var balPrev = snInfo ? (snBC && snBC.prevBalance != null ? num(snBC.prevBalance) : 0) : null;
    var prevMonth = K.ymAdd(P, -1);
    // 당월 말 '잔액' 기준 수금진도 (N월 매출부터 거꾸로)
    var progCurr = (balCurr != null) ? K.computeCollectionProgress({ balance: balCurr, snapshotMonth: P, snapshotMonthSales: (monthlySales[P] || 0), monthlySales: monthlySales }) : null;
    // 같은 파일 '전월말잔액'(N-1월 말) 기준 수금진도
    var progPrev = (balPrev != null) ? K.computeCollectionProgress({ balance: balPrev, snapshotMonth: prevMonth, snapshotMonthSales: (monthlySales[prevMonth] || 0), monthlySales: monthlySales }) : null;
    var collNow = progCurr ? progCurr.collectedThrough : null;   // 당월 말 기준 수금 완료월
    var collPrev = progPrev ? progPrev.collectedThrough : null;  // 전월 말 기준 수금 완료월
    var paidThrough = paidThroughFor(clientKey);

    function monthData(m) {
      var sb = (state.sales[m] && state.sales[m].byClient) ? state.sales[m].byClient[clientKey] : null;
      var cardAmt = state.card[m] && state.card[m].byClient && state.card[m].byClient[clientKey] ? state.card[m].byClient[clientKey].card : 0;
      var logiAmt = state.logistics[m] && state.logistics[m].byClient && state.logistics[m].byClient[clientKey] ? state.logistics[m].byClient[clientKey].logistics : 0;
      // 회전수수료용 전월말잔액: 기준월=m 스냅샷의 prevBalance. 없고 m==P 면 선택 스냅샷의 prevBalance.
      var prevBal = null, hasTurn = false;
      Object.keys(state.snapshots).forEach(function (d) {
        if (K.dateToYm(d) === m) { var bc = state.snapshots[d].byClient; if (bc && bc[clientKey] && bc[clientKey].prevBalance != null) { prevBal = bc[clientKey].prevBalance; hasTurn = true; } }
      });
      if (!hasTurn && m === P && balPrev != null) { prevBal = balPrev; hasTurn = true; }
      return { sb: sb, cardAmt: cardAmt, logiAmt: logiAmt, prevBal: prevBal,
        hasCard: !!(state.card[m]), hasLogi: !!(state.logistics[m]), hasTurn: hasTurn };
    }
    function amountOf(m) {
      var md = monthData(m);
      if (!md.sb) return { amount: 0, unapplied: [], breakdown: { profit: 0, platformFee: 0, cardFee: 0, turnFee: 0, logistics: 0 } };
      return K.computeSettlementAmount({
        profit: md.sb.profit, sales: md.sb.sales,
        platformRate: rate.platformRate, cardDeposit: md.cardAmt, cardRate: rate.cardRate,
        prevBalance: md.prevBal, turnRate: rate.turnRate, logistics: md.logiAmt,
        has: { card: md.hasCard, turn: md.hasTurn, logistics: md.hasLogi }
      });
    }
    // 실적월 m 의 상태 (내역서 P 기준)
    function statusOf(m) {
      if (paymentFor(clientKey, m)) return { state: "done", m: m };
      if (K.ymCmp(m, K.CONST.PAID_THROUGH) <= 0) return { state: "done", m: m, auto: true };
      if (K.ymCmp(m, paidThrough) <= 0) return { state: "done", m: m };
      if (K.ymCmp(m, P) > 0) return { state: "plan", m: m };           // 아직 내역서 작성 전
      var unconditional = K.ymCmp(m, fullpayStart) < 0;                 // 완납 조건 이전(무조건 지급)
      if (unconditional) return { state: "pay", m: m };
      // 완납 조건: 당월 말 기준 수금 완료월 이하이면 수금 완료 → 지급
      if (collNow != null && K.ymCmp(m, collNow) <= 0) return { state: "pay", m: m };
      if (!snInfo || pending) return { state: "wait", m: m };           // 필요한 월말 잔고 없음
      return { state: "hold", m: m };
    }

    var salesMonths = Object.keys(monthlySales).filter(function (m) { return K.ymCmp(m, P) <= 0 && K.ymCmp(m, K.CONST.PAID_THROUGH) > 0; }).sort();
    var payTotal = 0, holdTotal = 0, holdReasons = [], waitReasons = [], payItems = [];
    var deduct = { profit: 0, platformFee: 0, cardFee: 0, turnFee: 0, logistics: 0, net: 0 };
    var logiParts = { takbae: 0, banpum: 0, quick: 0 };
    salesMonths.forEach(function (m) {
      var st = statusOf(m), amt = amountOf(m);
      if (st.state === "pay") {
        payTotal += amt.amount; payItems.push({ m: m, amount: amt.amount });
        var bd = amt.breakdown || {};
        deduct.profit += num(bd.profit); deduct.platformFee += num(bd.platformFee);
        deduct.cardFee += num(bd.cardFee); deduct.turnFee += num(bd.turnFee); deduct.logistics += num(bd.logistics);
        var lp = state.logistics[m] && state.logistics[m].byClient && state.logistics[m].byClient[clientKey] ? state.logistics[m].byClient[clientKey].parts : null;
        if (lp) { logiParts.takbae += num(lp.takbae); logiParts.banpum += num(lp.banpum); logiParts.quick += num(lp.quick); }
      } else if (st.state === "hold") { holdTotal += amt.amount > 0 ? amt.amount : 0; holdReasons.push(ymLabel(m) + "분 미수"); }
      else if (st.state === "wait") { waitReasons.push(ymLabel(m) + "분 잔고대기"); }
    });
    deduct.net = payTotal;

    var oldestUnpaid = progCurr ? progCurr.oldestUnpaidMonth : null;
    var beyond = progCurr ? progCurr.beyondOldest : 0;
    var shortfallStart = oldestUnpaid ? progCurr.shortfallOf(oldestUnpaid) : (beyond > 1e-6 ? beyond : 0);
    var payMonths = payItems.map(function (pi) { return pi.m; }).sort();
    var overall = payItems.length ? "pay" : (waitReasons.length ? "wait" : (holdReasons.length ? "hold" : "done"));
    // 내역서(시트1) 표시용 주 실적월 = P (스냅샷 월). 당월판매/이익은 P월.
    var mcP = state.master && state.master.byClient ? state.master.byClient[clientKey] : null;
    var sbP = (state.sales[P] && state.sales[P].byClient) ? state.sales[P].byClient[clientKey] : null;
    var primary = {
      month: P, prevBal: balPrev, balCurr: balCurr, pending0: pending,
      sales: sbP ? sbP.sales : (monthlySales[P] || 0), profit: sbP ? sbP.profit : 0,
      method: mcP && mcP.method ? mcP.method : null,
      collectNow: collNow, collectPrev: collPrev, oldestUnpaid: oldestUnpaid, beyond: beyond, shortfallStart: shortfallStart,
      paidThrough: paidThrough, payMonths: payMonths, overall: overall
    };

    return {
      key: clientKey, name: name, dealer: dealerFor(clientKey, name),
      balance: balCurr, pending: pending, snMonth: P,
      collectNow: collNow, collectPrev: collPrev,
      payTotal: payTotal, holdTotal: holdTotal, holdReasons: holdReasons, waitReasons: waitReasons, payItems: payItems, deduct: deduct, logiParts: logiParts,
      primary: primary, statusOf: statusOf, amountOf: amountOf, monthData: monthData, rate: rate,
      shortfallOf: function (m) { return progCurr ? progCurr.shortfallOf(m) : 0; }
    };
  }
  // 완납 조건 시작월 (설정 → 기본 CONST.FULLPAY_FROM). 2026-10 또는 2026-11.
  function settleStart() {
    var v = state.settings && state.settings.fullpayStart;
    return (v === "2026-10" || v === "2026-11") ? v : K.CONST.FULLPAY_FROM;
  }

  function allClientKeys() {
    var set = {};
    Object.keys(state.sales).forEach(function (ym) { Object.keys(state.sales[ym].byClient || {}).forEach(function (k) { set[k] = true; }); });
    Object.keys(state.snapshots).forEach(function (d) { Object.keys(state.snapshots[d].byClient || {}).forEach(function (k) { set[k] = true; }); });
    if (state.master && state.master.byClient) Object.keys(state.master.byClient).forEach(function (k) { set[k] = true; });
    return Object.keys(set);
  }

  /* ================= 탭1: 수금·정산현황 ================= */
  function renderStatus() {
    var root = h("div");
    if (!hasAnyData()) return emptyState();
    if (!state.P) autoP();
    if (!state.P) { root.appendChild(h("div", { class: "banner info" }, "회전일조회(스냅샷)를 올리면 정산월이 설정됩니다. ‘자료 올리기’ 탭에서 업로드하세요.")); return root; }

    var P = state.P;
    var keys = allClientKeys();
    var views = keys.map(function (k) { return clientView(k, P); }).filter(function (v) {
      // 활동 있는 거래처만 (스냅샷 잔액 또는 매출/정산). 기준표에만 있는 미거래처 제외.
      return (v.balance != null && num(v.balance) !== 0) || v.payTotal !== 0 || v.holdTotal !== 0 ||
        num(v.primary.sales) !== 0 || (v.collectNow != null);
    });

    // 담당자 집계
    var dealers = {};
    var totalPay = 0, totalHold = 0, totalBal = 0, holdClients = 0;
    views.forEach(function (v) {
      var d = v.dealer || "(미지정)";
      var g = dealers[d] || (dealers[d] = { dealer: d, clients: 0, balance: 0, pay: 0, hold: 0, holdClients: 0,
        ded: { platformFee: 0, cardFee: 0, turnFee: 0, logistics: 0 }, views: [] });
      g.clients++; g.balance += num(v.balance); g.pay += v.payTotal; g.hold += v.holdTotal;
      g.ded.platformFee += v.deduct.platformFee; g.ded.cardFee += v.deduct.cardFee;
      g.ded.turnFee += v.deduct.turnFee; g.ded.logistics += v.deduct.logistics;
      if (v.holdReasons.length) { g.holdClients++; holdClients++; }
      g.views.push(v);
      totalPay += v.payTotal; totalHold += v.holdTotal; totalBal += num(v.balance);
    });

    // 정산월 선택 + 요약
    var months = Object.keys(state.snapshots).map(function (d) { return K.dateToYm(d); });
    months = months.filter(function (v, i, a) { return a.indexOf(v) === i; }).sort();
    var sel = h("select", { id: "sel-P", onchange: function () { state.P = this.value; render(); } },
      months.map(function (m) { return h("option", { value: m, selected: m === P ? "selected" : null }, ymLabel(m) + " 정산"); }));

    root.appendChild(h("div", { class: "card" }, [
      h("div", { class: "controls" }, [
        h("div", { class: "field" }, [h("label", { for: "sel-P" }, "정산월"), sel]),
        h("div", { class: "field" }, [h("label", { for: "q" }, "담당자·거래처 검색"),
          h("input", { type: "text", id: "q", value: state.ui.search, placeholder: "이름 일부", oninput: function () { state.ui.search = this.value; renderStatusBody(); } })]),
        h("label", { class: "toggle" }, [
          h("input", { type: "checkbox", id: "holdonly", checked: state.ui.holdOnly ? "checked" : null, onchange: function () { state.ui.holdOnly = this.checked; renderStatusBody(); } }),
          "보류만 보기"]),
        h("div", { class: "right small muted" }, "판정 스냅샷 기준일: " + (judgingSnapshotDate(P) || "-"))
      ])
    ]));

    root.appendChild(h("div", { class: "summary" }, [
      stat("이번 달 지급 총액", fmt(totalPay), "pos", "원"),
      stat("보류 총액", fmt(totalHold), "warn", "원"),
      stat("보류 거래처 수", holdClients.toLocaleString("ko-KR"), "warn", "곳"),
      stat("총 미수잔액", fmt(totalBal), "", "원")
    ]));

    var body = h("div", { id: "status-body" });
    root.appendChild(body);
    root._dealers = dealers;
    setTimeout(renderStatusBody, 0);
    function renderStatusBody() {
      var b = $("#status-body"); if (!b) return; b.innerHTML = "";
      var q = K.normKey(state.ui.search);
      var list = Object.keys(dealers).map(function (d) { return dealers[d]; })
        .filter(function (g) {
          if (state.ui.holdOnly && !g.holdClients) return false;
          if (!q) return true;
          if (K.normKey(g.dealer).indexOf(q) >= 0) return true;
          return g.views.some(function (v) { return K.normKey(v.name).indexOf(q) >= 0; });
        })
        .sort(function (a, b) { return b.balance - a.balance; });
      b.appendChild(dealerTable(list, P));
    }
    return root;
  }
  function judgingSnapshotDate(P) {
    var dates = Object.keys(state.snapshots).filter(function (d) { return K.ymCmp(K.dateToYm(d), P) <= 0; });
    if (!dates.length) return null; dates.sort(); return dates[dates.length - 1];
  }
  function stat(k, v, cls, unit) {
    return h("div", { class: "stat" }, [h("div", { class: "k" }, k), h("div", { class: "v " + (cls || "") }, [v, unit ? h("span", { class: "sub", style: "font-size:11px;font-weight:500" }, " " + unit) : null])]);
  }

  function dealerTable(groups, P) {
    var wrap = h("div", { class: "tablewrap" });
    var table = h("table");
    table.appendChild(h("thead", null, h("tr", null, [
      th("담당자", "sticky-col"), th("거래처 수", "num"), th("총잔액", "num"),
      th("대행수수료", "num"), th("카드수수료", "num"), th("회전수수료", "num"), th("물류비", "num"),
      th("공제 후 정산금", "num"), th("보류액", "num"), th("보류 거래처", "num")
    ])));
    var tb = h("tbody");
    if (!groups.length) tb.appendChild(h("tr", null, td(h("span", { class: "muted" }, "표시할 담당자가 없습니다."), null)));
    groups.forEach(function (g) {
      var open = !!state.ui.expanded[g.dealer];
      var tr = h("tr", { class: "row-click", "aria-expanded": open ? "true" : "false", tabindex: "0",
        onclick: function () { toggleDealer(g, tr, P); },
        onkeydown: function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleDealer(g, tr, P); } } }, [
        td((open ? "▾ " : "▸ ") + g.dealer, "sticky-col"),
        td(g.clients.toLocaleString("ko-KR"), "num"),
        td(fmt(g.balance), "num"),
        td(fmt(g.ded.platformFee), "num"),
        td(fmt(g.ded.cardFee), "num"),
        td(fmt(g.ded.turnFee), "num"),
        td(fmt(g.ded.logistics), "num"),
        td(h("b", { class: "num" }, fmt(g.pay)), "num"),
        td(fmt(g.hold), "num"),
        td(g.holdClients.toLocaleString("ko-KR"), "num")
      ]);
      tb.appendChild(tr);
      if (open) tb.appendChild(clientSubRow(g, P));
    });
    table.appendChild(tb);
    wrap.appendChild(table);
    return wrap;
  }
  function toggleDealer(g, tr, P) {
    state.ui.expanded[g.dealer] = !state.ui.expanded[g.dealer];
    render();
  }
  function clientSubRow(g, P) {
    var tr = h("tr", { class: "sub-table" });
    var cell = h("td", { colspan: "10", style: "padding:0" });
    cell.appendChild(dealerSummaryLine(g));
    cell.appendChild(clientTable(g.views, P));
    tr.appendChild(cell);
    return tr;
  }
  function dealerSummaryLine(g) {
    var targets = {}, payN = 0, holdN = 0, waitN = 0, payAmt = 0;
    g.views.forEach(function (v) {
      if (v.payItems.length) { payN++; payAmt += v.payTotal; v.primary.payMonths.forEach(function (m) { targets[m] = 1; }); }
      if (v.holdReasons.length) holdN++;
      if (v.waitReasons.length) waitN++;
    });
    var tms = Object.keys(targets).sort();
    var range = tms.length ? (ymLabel(tms[0]) + (tms.length > 1 ? "~" + ymLabel(tms[tms.length - 1]) : "") + "분") : "없음";
    var parts = [h("b", null, "이번 내역서 정산 "), payN + "곳 · " + range + " · 합계 " + fmt(payAmt) + "원"];
    if (holdN) parts.push(" · 미수 " + holdN + "곳");
    if (waitN) parts.push(" · 잔고대기 " + waitN + "곳");
    return h("div", { class: "small", style: "padding:8px 12px;background:var(--surface-2);border-bottom:1px solid var(--border)" }, parts);
  }
  // 거래처 표 — 당월 내역서(시트1) 열 순서 + 수금/정산 진행 열
  function clientTable(views, P) {
    var m0 = K.ymAdd(P, -2);
    var wrap = h("div", { class: "tablewrap", style: "border:none;border-radius:0" });
    var table = h("table");
    var head = [th("매출처명", "sticky-col"), th("전월말잔액", "num"), th(ymLabel(m0) + " 판매액", "num"), th("이익금액", "num"),
      th("수금방식", null), th("최종이체금액", "num"), th("수수료", "num"), th("실비비용", "num"),
      th("대행", "num"), th("카드", "num"), th("회전", "num"), th("택배", "num"), th("반품", "num"), th("퀵", "num"),
      th("수금 완료월", null), th("미수 시작월·미수액", null), th("정산 완료월", null), th("이번 달 대상월", null), th("상태", null)];
    table.appendChild(h("thead", null, h("tr", null, head)));
    var tb = h("tbody");
    views.filter(function (v) {
      var q = K.normKey(state.ui.search);
      if (state.ui.holdOnly && !(v.holdReasons.length || v.waitReasons.length)) return false;
      if (q && K.normKey(v.name).indexOf(q) < 0 && K.normKey(v.dealer).indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) { return num(b.balance) - num(a.balance); }).forEach(function (v) {
      var p = v.primary, dd = v.deduct, lp = v.logiParts, feeSum = dd.platformFee + dd.cardFee + dd.turnFee;
      var prevBalNode = p.prevBal == null ? h("span", { class: "muted" }, "대기") : h("span", { class: p.pending0 ? "tentative" : "" }, fmt(p.prevBal));
      var collNode = p.collectNow === null
        ? h("span", { class: "coll miss" }, (p.beyond > 1e-6 ? "이력 이전 미수" : (p.oldestUnpaid ? ymLabel(p.oldestUnpaid) + " 이전 미수" : "미수")))
        : h("span", { title: "전월 말 기준: " + (p.collectPrev ? ymLabel(p.collectPrev) + "분까지" : "-") }, (p.collectNow ? ymLabel(p.collectNow) + "분까지" : "-"));
      var missNode = (p.beyond > 1e-6)
        ? h("span", { class: "coll miss" }, "이력 이전 " + fmt(p.beyond) + "원")
        : (p.oldestUnpaid ? h("span", { class: "coll miss" }, ymLabel(p.oldestUnpaid) + "분 " + fmt(p.shortfallStart) + "원") : h("span", { class: "muted" }, "완납"));
      var settledNode = p.paidThrough ? ymLabel(p.paidThrough) + "분까지" : h("span", { class: "muted" }, "-");
      var targetNode = p.payMonths.length ? p.payMonths.map(ymLabel).join(", ") + "분" : h("span", { class: "muted" }, "-");
      var ag = agingFor(v.key);
      var cells = [
        td(v.name, "sticky-col"),
        td(prevBalNode, "num"),
        td(fmt(p.sales), "num"),
        td(fmt(p.profit), "num"),
        td(p.method ? h("span", { class: "chip" }, p.method) : h("span", { class: "muted" }, "-"), null),
        td(h("b", { class: "num" }, fmt(v.payTotal)), "num"),
        td(fmt(feeSum), "num"),
        td(fmt(dd.logistics), "num"),
        td(fmt(dd.platformFee), "num"),
        td(fmt(dd.cardFee), "num"),
        td(fmt(dd.turnFee), "num"),
        td(fmt(lp.takbae), "num"),
        td(fmt(lp.banpum), "num"),
        td(fmt(lp.quick), "num"),
        td(collNode, null),
        td(missNode, null),
        td(settledNode, null),
        td(targetNode, null),
        td(h("span", ag ? { title: ag } : null, [statusPill(v)]), null)
      ];
      tb.appendChild(h("tr", null, cells));
    });
    table.appendChild(tb);
    wrap.appendChild(table);
    return wrap;
  }
  function statusPill(v) {
    var ov = v.primary.overall;
    var label = { pay: "이번 내역서 지급", wait: "잔고 대기", hold: "미수 보류", done: "해당 없음" }[ov] || "-";
    return h("span", { class: "pill " + ov }, label);
  }
  // 회전일조회 구간(1개월내~)을 0~30/31~60/61~90/91~120/120초과 로 묶어 참고 표시 (판정엔 미사용)
  function agingFor(clientKey) {
    var latest = latestSnapshot(); if (!latest) return null;
    var sn = latest.sn, bcols = sn.bucketCols || [];
    if (!bcols.length) return null;
    var bc = sn.byClient ? sn.byClient[clientKey] : null; if (!bc || !bc.buckets) return null;
    var g = [0, 0, 0, 0, 0];
    bcols.forEach(function (b, i) {
      var L = K.normKey(b.label), val = num(bc.buckets[i]), m = L.match(/(\d+)개월/);
      if (m) { var mm = parseInt(m[1], 10); g[mm <= 1 ? 0 : mm === 2 ? 1 : mm === 3 ? 2 : mm === 4 ? 3 : 4] += val; }
      else g[4] += val;
    });
    if (!g.some(function (x) { return x; })) return null;
    return "경과(참고): 0~30 " + fmt(g[0]) + " / 31~60 " + fmt(g[1]) + " / 61~90 " + fmt(g[2]) + " / 91~120 " + fmt(g[3]) + " / 120초과 " + fmt(g[4]);
  }
  function computeSettledThrough(v, P) {
    var months = [];
    Object.keys(state.sales).forEach(function (ym) { if (state.sales[ym].byClient && state.sales[ym].byClient[v.key]) months.push(ym); });
    months.sort();
    var last = null;
    months.forEach(function (m) { if (K.ymCmp(m, K.ymAdd(P, -1)) > 0) return; var st = v.statusOf(m); if (st.state === "done") last = m; });
    return last;
  }
  function monthCell(v, m) {
    var sb = state.sales[m] && state.sales[m].byClient ? state.sales[m].byClient[v.key] : null;
    var st = v.statusOf(m);
    var pillCls = { done: "done", pay: "pay", hold: "hold", plan: "plan", wait: "wait" }[st.state] || "plan";
    var collText = "-", collCls = "coll";
    if (sb && st._shortfall != null) {
      if (st._shortfall <= 1e-6) collText = "완납";
      else { collText = fmt(st._shortfall) + "원 미수"; collCls = "coll miss"; }
    }
    var pillText = st.label;
    if (st.state === "done" && st.payMonth) pillText = "지급완료(" + ymLabel(st.payMonth) + ")";
    if (st.state === "plan") pillText = st.payMonth ? ymLabel(st.payMonth) + " 예정" : st.label;
    return h("div", { class: "cell3" }, [
      h("span", { class: "amt num" }, sb ? fmt(sb.sales) : "-"),
      h("span", { class: collCls + (st._pending ? " tentative" : "") }, sb ? collText : ""),
      h("span", { class: "pill " + pillCls + (st._pending && st.state !== "wait" ? " tentative" : "") }, pillText)
    ]);
  }
  function snapshotsForClient(clientKey) {
    var arr = [];
    Object.keys(state.snapshots).forEach(function (d) {
      var sn = state.snapshots[d], bc = sn.byClient ? sn.byClient[clientKey] : null;
      if (!bc) return;
      arr.push({ month: K.dateToYm(d), balance: bc.balance, monthSales: bc.monthSales != null ? bc.monthSales : 0, monthlySales: allMonthlySalesFor(clientKey) });
    });
    return arr;
  }

  function emptyState() {
    return h("div", { class: "card" }, h("div", { class: "empty" }, [
      h("h3", null, "아직 올라온 자료가 없습니다"),
      h("div", { class: "small" }, "‘자료 올리기’ 탭에서 ERP(이팜스) 엑셀을 올리면 아래가 자동으로 계산됩니다."),
      h("ul", null, [
        h("li", null, "이익율조회(월 실적) → 거래처·담당자별 매출/이익, 원내 실적 표"),
        h("li", null, "회전일조회(기준일 수금 스냅샷) → 수금진도·잔액, 정산월 판정"),
        h("li", null, "카드 입금내역 → 카드수수료 공제"),
        h("li", null, "물류비 → 물류비 공제"),
        h("li", null, "거래처 기준(마스터) → 담당자·수수료율·수금방식")
      ]),
      h("div", { class: "small muted mt12" }, state.canEdit ? "" : "※ 업로드는 편집 권한이 있는 사용자만 가능합니다.")
    ]));
  }

  /* ================= 탭: 월별 현황 (거래처 × 월 매트릭스) ================= */
  // 월 축: 이력 시작월 ~ 최신 업로드월 (연속)
  function monthlyAxis() {
    var set = {};
    Object.keys(state.sales).forEach(function (m) { set[m] = true; });
    Object.keys(state.snapshots).forEach(function (d) { set[K.dateToYm(d)] = true; });
    var months = Object.keys(set).filter(function (m) { return /^\d{4}-\d{2}$/.test(m); });
    if (!months.length) return [];
    months.sort(function (a, b) { return K.ymCmp(a, b); });
    var lo = months[0], hi = months[months.length - 1], out = [];
    for (var m = lo; K.ymCmp(m, hi) <= 0; m = K.ymAdd(m, 1)) { out.push(m); if (out.length > 120) break; }
    return out;
  }
  // 정확히 그 달(YYYY-MM)인 회전일조회 스냅샷 중 최신
  function snapshotExactMonth(m) {
    var dates = Object.keys(state.snapshots).filter(function (d) { return K.dateToYm(d) === m; }).sort();
    return dates.length ? state.snapshots[dates[dates.length - 1]] : null;
  }
  function mSalesOf(key, m) { var sd = state.sales[m]; return (sd && sd.byClient && sd.byClient[key]) ? num(sd.byClient[key].sales) : 0; }
  function mProfitOf(key, m) { var sd = state.sales[m]; return (sd && sd.byClient && sd.byClient[key]) ? num(sd.byClient[key].profit) : 0; }
  // 월별 수금: 업로드된 입출금내역(구분=입금, 결제유형 전체)만 거래처·월별 합산.
  // 입출금내역이 올라오지 않은 달 → null(화면 '–'). 회전일조회 당월입금/잔고 역산은 쓰지 않음.
  function depositMonths() { return Object.keys(state.card).sort(); }
  function mCollectionOf(key, m) {
    var cd = state.card[m];
    if (!cd || !cd.byClient) return { v: null }; // 입출금내역 없는 달
    var b = cd.byClient[key];
    return { v: b ? num(b.deposit) : 0 };
  }
  // 월별 수수료(최종이체금액). 과거=이력값, 당월(erp)=현 규칙 계산.
  function mFeeOf(view, m) {
    var sd = state.sales[m];
    if (!sd || !sd.byClient || !sd.byClient[view.key]) return null;
    if (sd.source === "erp") return view.amountOf(m).amount;
    var ft = sd.byClient[view.key].finalTransfer;
    return (ft != null) ? num(ft) : null;
  }
  // 월별 지급유무: { kind:'none'|'done'|'pay'|'hold', isNew?, shortfall? }
  function mPayStatusOf(view, m, fullpayStart) {
    var sd = state.sales[m], b = sd && sd.byClient ? sd.byClient[view.key] : null;
    var hasSales = b && num(b.sales) !== 0;
    var hasRecord = b && (num(b.profit) !== 0 || b.finalTransfer != null || sd.source === "erp");
    if (!hasSales && !hasRecord) return { kind: "none" };
    if (K.ymCmp(m, fullpayStart) < 0) return { kind: "done" };   // 완납규칙 적용 이전 → 이미 지급
    var st = view.statusOf(m);
    if (st.state === "done") return { kind: "done" };
    if (st.state === "pay") {
      var isNew = view.collectNow != null && K.ymCmp(m, view.collectNow) <= 0 &&
        (view.collectPrev == null || K.ymCmp(m, view.collectPrev) > 0);
      return { kind: "pay", isNew: isNew };
    }
    if (st.state === "hold" || st.state === "wait") return { kind: "hold", shortfall: view.shortfallOf(m) };
    return { kind: "none" };
  }

  // 월별 매트릭스 행 구성 (활동 있는 거래처만, 담당자 포함)
  function monthlyViews(P, months) {
    return allClientKeys().map(function (k) { return clientView(k, P); }).filter(function (v) {
      if (num(v.balance) !== 0 || v.payTotal !== 0 || v.holdTotal !== 0) return true;
      return months.some(function (m) { return mSalesOf(v.key, m) !== 0 || mProfitOf(v.key, m) !== 0; });
    });
  }
  // 캐시: 같은 정산월이면 clientView 전체 재계산을 피함(검색·필터·내보내기 공용)
  var _mCache = { P: null, views: null };
  function cachedMonthlyViews(P, months) {
    if (_mCache.P === P && _mCache.views) return _mCache.views;
    _mCache = { P: P, views: monthlyViews(P, months) };
    return _mCache.views;
  }
  function invalidateMonthlyCache() { _mCache = { P: null, views: null }; }

  // 보고/내보내기용 집계 (UI 와 동일한 셀 값으로)
  function monthlyTotals(P) {
    var months = monthlyAxis(), views = monthlyViews(P, months), fullpayStart = settleStart();
    var salesTotal = 0, collectTotal = 0, feeTotal = 0;
    var byMonth = {};
    months.forEach(function (m) { byMonth[m] = { sales: 0, collect: 0, fee: 0 }; });
    var payCounts = {}; // m -> {done,pay,hold,none}
    months.forEach(function (m) { payCounts[m] = { done: 0, pay: 0, paynew: 0, hold: 0, none: 0 }; });
    views.forEach(function (v) {
      months.forEach(function (m) {
        var s = mSalesOf(v.key, m); salesTotal += s; byMonth[m].sales += s;
        var c = mCollectionOf(v.key, m); if (c.v != null) { collectTotal += c.v; byMonth[m].collect += c.v; }
        var f = mFeeOf(v, m); if (f != null) { feeTotal += f; byMonth[m].fee += f; }
        var ps = mPayStatusOf(v, m, fullpayStart);
        if (ps.kind === "done") payCounts[m].done++;
        else if (ps.kind === "pay") { payCounts[m].pay++; if (ps.isNew) payCounts[m].paynew++; }
        else if (ps.kind === "hold") payCounts[m].hold++;
        else payCounts[m].none++;
      });
    });
    var logiMatched = {};
    months.forEach(function (m) { var d = state.logistics[m]; logiMatched[m] = (d && d.totals) ? num(d.totals.logistics) : null; });
    return { months: months, clients: views.length, salesTotal: salesTotal, collectTotal: collectTotal, feeTotal: feeTotal, byMonth: byMonth, payCounts: payCounts, fullpayStart: fullpayStart, logiMatched: logiMatched };
  }

  var MVIEWS = [["sales", "월별 매출"], ["collect", "월별 수금"], ["fee", "월별 수수료"], ["pay", "월별 수수료 지급유무"]];
  function renderMonthly() {
    var root = h("div");
    if (!hasAnyData()) return emptyState();
    var months = monthlyAxis();
    if (!months.length) return wrapEmpty("월별로 볼 자료가 없습니다. ‘자료 올리기’에서 이익율조회·회전일조회·과거 내역서를 올리세요.");
    var P = state.P || months[months.length - 1];
    var mu = state.ui.monthly;

    // 보기 전환 버튼
    var btns = h("div", { class: "viewbtns" }, MVIEWS.map(function (vw) {
      return h("button", { class: "tab", "aria-current": mu.view === vw[0] ? "true" : "false",
        onclick: function () { mu.view = vw[0]; render(); } }, vw[1]);
    }));

    var views = cachedMonthlyViews(P, months);
    var dealerSet = {}; views.forEach(function (v) { dealerSet[v.dealer || "(미지정)"] = true; });
    var dealerOpts = Object.keys(dealerSet).sort();

    var controls = h("div", { class: "controls" }, [
      field("보기", btns),
      field("담당자", selectFilter("m-dealer", dealerOpts, mu.dealer, function (val) { mu.dealer = val; renderMonthlyBody(); })),
      field("거래처 검색", h("input", { type: "text", id: "m-q", value: mu.q || "", oninput: function () { mu.q = this.value; renderMonthlyBody(); } })),
      h("div", { class: "right flex" }, state.downloads ? [
        h("button", { class: "btn ghost sm", onclick: function () { exportMonthlyCsv(P); } }, "현재 보기 CSV"),
        h("button", { class: "btn ghost sm", onclick: function () { exportMonthlyXlsx(P); } }, "xlsx (4시트)")
      ] : [h("span", { class: "small muted" }, "내보내기는 이 뷰어에서 지원되지 않습니다")])
    ]);
    root.appendChild(h("div", { class: "card" }, [
      h("div", { class: "card-title" }, "월별 현황 — 거래처별 매출·수금·수수료·지급유무"),
      h("div", { class: "banner info", style: "margin:0 0 10px" }, "완납 규칙 적용 시작: " + ymLabel(settleStart()) + " (이 달 이전 실적은 수금과 무관하게 ‘지급완료’로 표시)"),
      controls,
      h("div", { class: "small muted mt8" }, "거래처 " + views.length.toLocaleString("ko-KR") + "곳 · 기간 " + ymLabel(months[0]) + " ~ " + ymLabel(months[months.length - 1])),
      h("div", { class: "small muted" }, "월별 수금 = 입출금내역(구분=입금) 기준 · 입출금내역이 올라온 달: " + (depositMonths().length ? depositMonths().map(ymLabel).join(", ") : "없음") + " (그 외 달은 ‘–’)")
    ]));
    var body = h("div", { id: "monthly-body" }); root.appendChild(body);
    setTimeout(renderMonthlyBody, 0);
    return root;

    function renderMonthlyBody() {
      var b = $("#monthly-body"); if (!b) return; b.innerHTML = "";
      b.appendChild(monthlyTable(P, months, mu.view));
    }
  }

  function monthlyFilteredViews(P, months) {
    var mu = state.ui.monthly, q = K.normKey(mu.q || "");
    return cachedMonthlyViews(P, months).filter(function (v) {
      if (mu.dealer && mu.dealer !== "__all" && (v.dealer || "(미지정)") !== mu.dealer) return false;
      if (q && K.normKey(v.name).indexOf(q) < 0 && K.normKey(v.dealer || "").indexOf(q) < 0) return false;
      return true;
    });
  }
  function monthlyTable(P, months, viewKind) {
    var fullpayStart = settleStart();
    var views = monthlyFilteredViews(P, months).sort(function (a, b) {
      var da = a.dealer || "(미지정)", db = b.dealer || "(미지정)";
      if (da !== db) return da < db ? -1 : 1;
      return a.name < b.name ? -1 : 1;
    });
    var wrap = h("div", { class: "tablewrap" }), table = h("table");
    var head = [th("담당자 · 거래처", "sticky-col")];
    months.forEach(function (m) { head.push(th(ymLabel(m), "num")); });
    table.appendChild(h("thead", null, h("tr", null, head)));
    var tb = h("tbody");
    if (!views.length) { tb.appendChild(h("tr", null, td(h("span", { class: "muted" }, "표시할 거래처가 없습니다."), "sticky-col"))); }

    // 담당자 그룹 + 소계
    var isAmount = (viewKind !== "pay");
    var groups = {}, order = [];
    views.forEach(function (v) { var d = v.dealer || "(미지정)"; if (!groups[d]) { groups[d] = []; order.push(d); } groups[d].push(v); });
    var grand = {}; months.forEach(function (m) { grand[m] = 0; });

    order.forEach(function (d) {
      var sub = {}; months.forEach(function (m) { sub[m] = 0; });
      groups[d].forEach(function (v) {
        var cells = [td(h("span", null, [h("span", { class: "muted" }, d + " · "), v.name]), "sticky-col")];
        months.forEach(function (m) {
          if (viewKind === "sales") { var s = mSalesOf(v.key, m); sub[m] += s; grand[m] += s; cells.push(amtCell(s)); }
          else if (viewKind === "collect") { var c = mCollectionOf(v.key, m); if (c.v != null) { sub[m] += c.v; grand[m] += c.v; } cells.push(collectCell(c)); }
          else if (viewKind === "fee") { var f = mFeeOf(v, m); if (f != null) { sub[m] += f; grand[m] += f; } cells.push(amtCell(f)); }
          else { cells.push(payCell(mPayStatusOf(v, m, fullpayStart), m)); }
        });
        tb.appendChild(h("tr", null, cells));
      });
      if (isAmount) {
        var subCells = [td(h("b", null, "▸ " + d + " 소계"), "sticky-col")];
        months.forEach(function (m) { subCells.push(td(h("b", { class: "m-mono" }, sub[m] ? fmt(sub[m]) : "–"), "num")); });
        var subTr = h("tr", { class: "sub-table" }, subCells); tb.appendChild(subTr);
      }
    });
    table.appendChild(tb);
    // 합계 푸터
    if (isAmount) {
      var foot = [h("td", { class: "sticky-col" }, "전체 합계")];
      months.forEach(function (m) { foot.push(h("td", { class: "num m-mono" }, grand[m] ? fmt(grand[m]) : "–")); });
      table.appendChild(h("tfoot", null, h("tr", null, foot)));
    }
    wrap.appendChild(table); return wrap;
  }
  function amtCell(v) { return td(v ? fmt(v) : h("span", { class: "muted" }, "–"), "num m-mono"); }
  function collectCell(c) {
    if (c.v == null) return td(h("span", { class: "muted", title: "이 달 입출금내역이 올라오지 않음" }, "–"), "num m-mono");
    return td(fmt(c.v), "num m-mono");
  }
  function payCell(ps, m) {
    if (ps.kind === "none") return td(h("span", { class: "muted" }, "–"), null);
    if (ps.kind === "done") return td(h("span", { class: "pill done" }, "지급완료"), null);
    if (ps.kind === "pay") return td(h("span", { class: "pill " + (ps.isNew ? "paynew" : "pay") }, ps.isNew ? "이번 지급" : "지급"), null);
    // hold
    return td(h("span", { class: "pill holdred", title: ps.shortfall ? ("미수 " + fmt(ps.shortfall) + "원") : null }, "보류"), null);
  }

  /* ---- 내보내기: 현재 보기 CSV + 4시트 xlsx ---- */
  function monthlyMatrix(P, viewKind) {
    var months = monthlyAxis(), fullpayStart = settleStart();
    var views = monthlyFilteredViews(P, months).sort(function (a, b) {
      var da = a.dealer || "(미지정)", db = b.dealer || "(미지정)";
      if (da !== db) return da < db ? -1 : 1; return a.name < b.name ? -1 : 1;
    });
    var header = ["담당자", "거래처"].concat(months.map(ymLabel));
    var rows = [header];
    views.forEach(function (v) {
      var row = [v.dealer || "(미지정)", v.name];
      months.forEach(function (m) {
        if (viewKind === "sales") row.push(mSalesOf(v.key, m) || "");
        else if (viewKind === "collect") { var c = mCollectionOf(v.key, m); row.push(c.v == null ? "" : Math.round(c.v)); }
        else if (viewKind === "fee") { var f = mFeeOf(v, m); row.push(f == null ? "" : Math.round(f)); }
        else { var ps = mPayStatusOf(v, m, fullpayStart); row.push({ none: "", done: "지급완료", pay: ps.isNew ? "이번지급" : "지급", hold: "보류" }[ps.kind]); }
      });
      rows.push(row);
    });
    return rows;
  }
  // claude.use("downloads") 로 저장. 규약이 불확실하므로 방어적으로 호출(여러 형태 시도).
  async function saveViaDownloads(filename, data, mime) {
    var dl = state.downloads;
    if (!dl) { alert0("이 환경에서는 파일 저장을 지원하지 않습니다."); return; }
    try {
      if (typeof dl.save === "function") { await dl.save({ filename: filename, data: data, mimeType: mime }); return; }
      if (typeof dl.download === "function") { await dl.download({ filename: filename, data: data, mimeType: mime }); return; }
      if (typeof dl === "function") { await dl({ filename: filename, data: data, mimeType: mime }); return; }
      alert0("파일 저장 기능 형식을 알 수 없어 저장하지 못했습니다.");
    } catch (e) { alert0("내보내기 실패: " + (e && e.message ? e.message : String(e))); }
  }
  function exportMonthlyCsv(P) {
    var rows = monthlyMatrix(P, state.ui.monthly.view);
    var csv = rows.map(function (r) { return r.map(function (c) {
      var s = (c == null ? "" : String(c));
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }).join(","); }).join("\r\n");
    var label = (MVIEWS.filter(function (x) { return x[0] === state.ui.monthly.view; })[0] || [])[1] || "월별";
    saveViaDownloads("월별현황_" + label + ".csv", "﻿" + csv, "text/csv;charset=utf-8");
  }
  function exportMonthlyXlsx(P) {
    var out;
    try {
      var wb = XLSX.utils.book_new();
      MVIEWS.forEach(function (vw) {
        var ws = XLSX.utils.aoa_to_sheet(monthlyMatrix(P, vw[0]));
        XLSX.utils.book_append_sheet(wb, ws, vw[1].slice(0, 31));
      });
      out = XLSX.write(wb, { bookType: "xlsx", type: "array" });
    } catch (e) { return alert0("xlsx 생성 실패: " + e.message); }
    saveViaDownloads("월별현황_4시트.xlsx", out, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  }

  /* ================= 탭2: 원내 실적 ================= */
  function renderSales() {
    var root = h("div");
    var months = Object.keys(state.sales).sort();
    if (!months.length) return wrapEmpty("이익율조회(월 실적) 자료가 아직 없습니다. ‘자료 올리기’에서 업로드하세요.");
    var cur = state.ui.salesMonth && state.sales[state.ui.salesMonth] ? state.ui.salesMonth : months[months.length - 1];
    state.ui.salesMonth = cur;
    var ds = state.sales[cur];

    var controls = h("div", { class: "controls" }, [
      field("실적월", h("select", { id: "s-month", onchange: function () { state.ui.salesMonth = this.value; state.ui.salesFilter = {}; render(); } },
        months.map(function (m) { return h("option", { value: m, selected: m === cur ? "selected" : null }, ymLabel(m)); }))),
      field("담당자", selectFilter("s-dealer", dealerOptions(ds), state.ui.salesFilter.dealer, function (val) { state.ui.salesFilter.dealer = val; renderSalesBody(); })),
      field("거래처 검색", h("input", { type: "text", id: "s-q", value: state.ui.salesFilter.q || "", oninput: function () { state.ui.salesFilter.q = this.value; renderSalesBody(); } }))
    ]);
    root.appendChild(h("div", { class: "card" }, [h("div", { class: "card-title" }, "원내 실적 (이익율조회 · " + ymLabel(cur) + ")"), controls,
      h("div", { class: "small muted mt8" }, "행 " + (ds.totals.rows).toLocaleString("ko-KR") + " · 거래처 " + ds.totals.clients.toLocaleString("ko-KR") + "곳 · 매출 합계 " + fmt(ds.totals.sales) + "원 · 이익 합계 " + fmt(ds.totals.profit) + "원")]));
    var body = h("div", { id: "sales-body" }); root.appendChild(body);
    setTimeout(renderSalesBody, 0);
    return root;

    function renderSalesBody() {
      var b = $("#sales-body"); if (!b) return; b.innerHTML = "";
      var ds = state.sales[state.ui.salesMonth]; if (!ds) return;
      // 원본 행이 저장돼 있으면 열 순서대로, 아니면 items 로 구성
      if (ds.rowChunks && !ds._rows && !state.memoryMode && state.db) {
        b.appendChild(h("div", { class: "loading" }, [h("span", { class: "spin" }), "원본 행 불러오는 중…"]));
        loadChunks("sales", state.ui.salesMonth, ds.rowChunks).then(function (rows) { ds._rows = rows; renderSalesBody(); });
        return;
      }
      var items = ds.items || [];
      var f = state.ui.salesFilter, q = K.normKey(f.q || "");
      var labels = ds.labels || [];
      var wrap = h("div", { class: "tablewrap" }), table = h("table");
      // 엑셀 열 순서 그대로
      table.appendChild(h("thead", null, h("tr", null, labels.map(function (l, i) { return th(l || ("열" + (i + 1)), i === 0 ? "sticky-col" : (looksNumericCol(ds, i) ? "num" : null)); }))));
      var tbody = h("tbody");
      var src = ds._rows ? ds._rows : items.map(function (it) { return it.raw; });
      var clientCol = ds.cols ? ds.cols.client : 0;
      var dealerCol = ds.cols ? ds.cols.dealer : undefined;
      var tsum = {}, shown = 0;
      src.forEach(function (r) {
        if (!r) return;
        var clientName = r[clientCol];
        if (f.dealer && f.dealer !== "__all") {
          var dlr = dealerCol !== undefined && r[dealerCol] ? r[dealerCol] : dealerFor(K.normKey(clientName));
          if (dlr !== f.dealer) return;
        }
        if (q && K.normKey(clientName).indexOf(q) < 0) return;
        var tr = h("tr");
        labels.forEach(function (l, i) {
          var isNum = looksNumericCol(ds, i);
          tr.appendChild(td(isNum ? fmt(r[i]) : esc(r[i]), i === 0 ? "sticky-col" : (isNum ? "num" : null)));
          if (isNum) tsum[i] = (tsum[i] || 0) + num(r[i]);
        });
        tbody.appendChild(tr); shown++;
      });
      table.appendChild(tbody);
      var foot = h("tr", null, labels.map(function (l, i) {
        if (i === 0) return h("td", { class: "sticky-col" }, "합계 (" + shown + "행)");
        return looksNumericCol(ds, i) ? h("td", { class: "num" }, fmt(tsum[i] || 0)) : h("td", null, "");
      }));
      table.appendChild(h("tfoot", null, foot));
      wrap.appendChild(table); b.appendChild(wrap);
    }
  }
  function looksNumericCol(ds, i) {
    if (!ds.cols) return false;
    var c = ds.cols;
    return i === c.sales || i === c.purchase || i === c.profit || i === c.rate ||
      (ds._numCols && ds._numCols.indexOf(i) >= 0);
  }
  function dealerOptions(ds) {
    var set = {};
    (ds.items || []).forEach(function (it) { var d = it.dealer || dealerFor(K.normKey(it.client)); set[d] = true; });
    return Object.keys(set);
  }

  /* ================= 탭3: 회전일조회 ================= */
  function renderTurnover() {
    var root = h("div");
    var dates = Object.keys(state.snapshots).sort();
    if (!dates.length) return wrapEmpty("회전일조회(수금 스냅샷) 자료가 아직 없습니다. ‘자료 올리기’에서 업로드하세요.");
    var cur = state.ui.turnoverDate && state.snapshots[state.ui.turnoverDate] ? state.ui.turnoverDate : dates[dates.length - 1];
    state.ui.turnoverDate = cur;
    var ds = state.snapshots[cur];
    var controls = h("div", { class: "controls" }, [
      field("기준일", h("select", { id: "t-date", onchange: function () { state.ui.turnoverDate = this.value; state.ui.turnFilter = {}; render(); } },
        dates.map(function (d) { return h("option", { value: d, selected: d === cur ? "selected" : null }, d); }))),
      field("담당자", selectFilter("t-dealer", turnDealerOptions(ds), state.ui.turnFilter.dealer, function (val) { state.ui.turnFilter.dealer = val; renderTurnoverBody(); })),
      field("거래처 검색", h("input", { type: "text", id: "t-q", value: state.ui.turnFilter.q || "", oninput: function () { state.ui.turnFilter.q = this.value; renderTurnoverBody(); } }))
    ]);
    root.appendChild(h("div", { class: "card" }, [h("div", { class: "card-title" }, "회전일조회 (기준일 " + cur + ")"), controls,
      h("div", { class: "small muted mt8" }, "거래처 " + ds.totals.clients.toLocaleString("ko-KR") + "곳 · 잔액 합계 " + fmt(ds.totals.balance) + "원")]));
    var body = h("div", { id: "turn-body" }); root.appendChild(body);
    setTimeout(renderTurnoverBody, 0);
    return root;

    function renderTurnoverBody() {
      var b = $("#turn-body"); if (!b) return; b.innerHTML = "";
      var ds = state.snapshots[state.ui.turnoverDate]; if (!ds) return;
      if (ds.rowChunks && !ds._rows && !state.memoryMode && state.db) {
        b.appendChild(h("div", { class: "loading" }, [h("span", { class: "spin" }), "원본 행 불러오는 중…"]));
        loadChunks("snapshots", state.ui.turnoverDate, ds.rowChunks).then(function (rows) { ds._rows = rows; renderTurnoverBody(); });
        return;
      }
      var labels = ds.labels || [];
      var f = state.ui.turnFilter, q = K.normKey(f.q || "");
      var wrap = h("div", { class: "tablewrap" }), table = h("table");
      table.appendChild(h("thead", null, h("tr", null, labels.map(function (l, i) { return th(l || ("열" + (i + 1)), i === (ds.cols ? ds.cols.client : 1) ? "sticky-col" : (turnNumericCol(ds, i) ? "num" : null)); }))));
      var tbody = h("tbody"), src = ds._rows || [], tsum = {}, shown = 0, lastDealer = "";
      var dealerCol = ds.cols ? ds.cols.dealer : undefined, clientCol = ds.cols ? ds.cols.client : 1;
      src.forEach(function (r) {
        if (!r) return;
        var combo = K.normKey(r[clientCol]) + "|" + K.normKey(dealerCol !== undefined ? r[dealerCol] : "");
        if (combo.indexOf("소계") >= 0 || combo.indexOf("합계") >= 0 || combo.indexOf("총계") >= 0) return;
        if (K.isBlank(r[clientCol])) return;
        var dlr = dealerCol !== undefined && !K.isBlank(r[dealerCol]) ? r[dealerCol] : lastDealer;
        if (dealerCol !== undefined && !K.isBlank(r[dealerCol])) lastDealer = r[dealerCol];
        if (f.dealer && f.dealer !== "__all" && dlr !== f.dealer) return;
        if (q && K.normKey(r[clientCol]).indexOf(q) < 0) return;
        var tr = h("tr");
        labels.forEach(function (l, i) {
          var isNum = turnNumericCol(ds, i);
          var val = (dealerCol !== undefined && i === dealerCol) ? dlr : r[i]; // 담당자 채움 표시
          tr.appendChild(td(isNum ? fmt(val) : esc(val), i === clientCol ? "sticky-col" : (isNum ? "num" : null)));
          if (isNum) tsum[i] = (tsum[i] || 0) + num(r[i]);
        });
        tbody.appendChild(tr); shown++;
      });
      table.appendChild(tbody);
      table.appendChild(h("tfoot", null, h("tr", null, labels.map(function (l, i) {
        if (i === clientCol) return h("td", { class: "sticky-col" }, "합계 (" + shown + "곳)");
        return turnNumericCol(ds, i) ? h("td", { class: "num" }, fmt(tsum[i] || 0)) : h("td", null, "");
      }))));
      wrap.appendChild(table); b.appendChild(wrap);
    }
  }
  function turnNumericCol(ds, i) {
    if (!ds.cols) return false; var c = ds.cols;
    if (i === c.prevBalance || i === c.monthSales || i === c.monthDeposit || i === c.balance) return true;
    if (ds.bucketCols && ds.bucketCols.some(function (b) { return b.idx === i; })) return true;
    return false;
  }
  function turnDealerOptions(ds) {
    var set = {}; Object.keys(ds.byClient || {}).forEach(function (k) { var d = ds.byClient[k].dealer; if (d) set[d] = true; });
    return Object.keys(set);
  }

  /* ================= 탭: 입출금내역 (원본 양식 + 카드수금 필터) ================= */
  function renderDeposit() {
    var months = Object.keys(state.card).sort();
    if (!months.length) return wrapEmpty("입출금내역(이팜스) 자료가 아직 없습니다. ‘자료 올리기’에서 업로드하세요.");
    var cur = state.ui.depositMonth && state.card[state.ui.depositMonth] ? state.ui.depositMonth : months[months.length - 1];
    state.ui.depositMonth = cur;
    var ds = state.card[cur], t = ds.totals || {};
    var root = h("div");
    var controls = h("div", { class: "controls" }, [
      field("대상월", h("select", { id: "dep-month", onchange: function () { state.ui.depositMonth = this.value; render(); } },
        months.map(function (m) { return h("option", { value: m, selected: m === cur ? "selected" : null }, ymLabel(m)); }))),
      h("label", { class: "toggle" }, [h("input", { type: "checkbox", checked: state.ui.depFilter.cardOnly ? "checked" : null,
        onchange: function () { state.ui.depFilter.cardOnly = this.checked; renderDepBody(); } }), "카드수금만 보기"]),
      field("거래처 검색", h("input", { type: "text", id: "dep-q", value: state.ui.depFilter.q || "", oninput: function () { state.ui.depFilter.q = this.value; renderDepBody(); } }))
    ]);
    root.appendChild(h("div", { class: "card" }, [h("div", { class: "card-title" }, "입출금내역 (" + ymLabel(cur) + ")"), controls,
      h("div", { class: "small muted mt8" }, "카드수금 " + fmt(t.card) + "원 (" + (t.cardClients || 0) + "곳) · 현금입금 " + fmt(t.cash) + "원 (" + (t.cashClients || 0) + "곳)")]));
    var body = h("div", { id: "dep-body" }); root.appendChild(body);
    setTimeout(renderDepBody, 0);
    return root;

    function renderDepBody() {
      var b = $("#dep-body"); if (!b) return; b.innerHTML = "";
      var ds = state.card[state.ui.depositMonth]; if (!ds) return;
      if (ds.rowChunks && !ds._rows && !state.memoryMode && state.db) {
        b.appendChild(h("div", { class: "loading" }, [h("span", { class: "spin" }), "원본 행 불러오는 중…"]));
        loadChunks("card", state.ui.depositMonth, ds.rowChunks).then(function (rows) { ds._rows = rows; renderDepBody(); });
        return;
      }
      var C = ds.cols || {}, rows = ds._rows || [];
      var cols = [["구분", C.gubun], ["결제일", C.payDate], ["결제유형", C.payType], ["결제수단", C.payMethod],
        ["영업담당", C.dealer], ["결제거래처", C.client], ["결제금액", C.amount, 1], ["수수료율", C.feeRate], ["수수료", C.fee, 1], ["실수령액", C.netAmount, 1]];
      cols = cols.filter(function (c) { return c[1] !== undefined; });
      var f = state.ui.depFilter, q = K.normKey(f.q || "");
      var wrap = h("div", { class: "tablewrap" }), table = h("table");
      table.appendChild(h("thead", null, h("tr", null, cols.map(function (c, i) { return th(c[0], c[2] ? "num" : (i === 0 ? "sticky-col" : null)); }))));
      var tbody = h("tbody"), sums = {}, shown = 0;
      rows.forEach(function (r) {
        if (!r) return;
        var g = String(r[C.gubun] == null ? "" : r[C.gubun]).trim();
        if (g !== "입금" && g !== "출금") return;
        if (f.cardOnly && !(g === "입금" && String(r[C.payType]).trim() === "카드수금")) return;
        if (q && K.normKey(r[C.client]).indexOf(q) < 0) return;
        var tr = h("tr");
        cols.forEach(function (c, i) { var isNum = !!c[2]; tr.appendChild(td(isNum ? fmt(r[c[1]]) : esc(r[c[1]]), isNum ? "num" : (i === 0 ? "sticky-col" : null))); if (isNum) sums[c[1]] = (sums[c[1]] || 0) + num(r[c[1]]); });
        tbody.appendChild(tr); shown++;
      });
      table.appendChild(tbody);
      table.appendChild(h("tfoot", null, h("tr", null, cols.map(function (c, i) {
        if (i === 0) return h("td", { class: "sticky-col" }, "합계 (" + shown.toLocaleString("ko-KR") + "행)");
        return c[2] ? h("td", { class: "num" }, fmt(sums[c[1]] || 0)) : h("td", null, "");
      }))));
      wrap.appendChild(table); b.appendChild(wrap);
    }
  }

  /* ================= 탭: 물류비 (택배/반품/퀵) ================= */
  function renderLogistics() {
    var months = Object.keys(state.logistics).sort();
    if (!months.length) return wrapEmpty("물류비(택배/반품/퀵) 자료가 아직 없습니다. ‘자료 올리기’에서 업로드하세요.");
    var cur = state.ui.logiMonth && state.logistics[state.ui.logiMonth] ? state.ui.logiMonth : months[months.length - 1];
    state.ui.logiMonth = cur;
    var ds = state.logistics[cur], srcs = ds.sources || {}, tp = (ds.totals && ds.totals.parts) || { takbae: 0, banpum: 0, quick: 0 };
    var root = h("div");
    root.appendChild(h("div", { class: "card" }, [h("div", { class: "card-title" }, "물류비 (" + ymLabel(cur) + ")"),
      h("div", { class: "controls" }, [field("대상월", h("select", { onchange: function () { state.ui.logiMonth = this.value; render(); } },
        months.map(function (m) { return h("option", { value: m, selected: m === cur ? "selected" : null }, ymLabel(m)); })))]),
      h("div", { class: "small muted mt8" }, "합계 " + fmt((ds.totals && ds.totals.logistics) || 0) + "원 · 택배 " + fmt(tp.takbae) + " · 반품 " + fmt(tp.banpum) + " · 퀵 " + fmt(tp.quick))]));
    // 택배
    if (srcs.takbae) root.appendChild(logiSection("택배 (고려택배)", srcs.takbae, [["거래처명", "name"], ["수량", "qty", 1], ["의약품구분", "drug"], ["단가", "unit", 1], ["금액", "amount", 1]]));
    if (srcs.banpum) root.appendChild(logiSection("반품 택배", srcs.banpum, [["매출처명", "name"], ["수량", "qty", 1], ["단가", "unit", 1], ["금액", "amount", 1]]));
    if (srcs.quick) root.appendChild(logiSection("퀵 배송", srcs.quick, [["도착지", "name"], ["정산금액", "settle", 1], ["공제금액(×1.1)", "amount", 1]]));
    // 거래처별 합계(매칭된 것)
    var by = ds.byClient || {};
    if (Object.keys(by).length) {
      var wrap = h("div", { class: "tablewrap" }), table = h("table");
      table.appendChild(h("thead", null, h("tr", null, [th("거래처", "sticky-col"), th("택배", "num"), th("반품", "num"), th("퀵", "num"), th("합계", "num")])));
      var tbody = h("tbody");
      Object.keys(by).map(function (k) { return { k: k, b: by[k] }; }).sort(function (a, b) { return b.b.logistics - a.b.logistics; }).forEach(function (o) {
        var nm = (buildKnownIndex().nameOf[o.k]) || o.k, pr = o.b.parts || {};
        tbody.appendChild(h("tr", null, [td(nm, "sticky-col"), td(fmt(pr.takbae), "num"), td(fmt(pr.banpum), "num"), td(fmt(pr.quick), "num"), td(h("b", { class: "num" }, fmt(o.b.logistics)), "num")]));
      });
      table.appendChild(tbody);
      root.appendChild(h("div", { class: "card" }, [h("div", { class: "card-title" }, "거래처별 물류비 (매칭된 거래처)"), wrap]));
      wrap.appendChild(table);
    }
    return root;

    function logiSection(title, src, cols) {
      var recs = src.records || [], card = h("div", { class: "card" });
      card.appendChild(h("div", { class: "card-title" }, title + " · " + recs.length.toLocaleString("ko-KR") + "건 · " + fmt(src.totals ? src.totals.amount : 0) + "원"));
      var wrap = h("div", { class: "tablewrap" }), table = h("table");
      table.appendChild(h("thead", null, h("tr", null, cols.map(function (c, i) { return th(c[0], c[2] ? "num" : (i === 0 ? "sticky-col" : null)); }))));
      var tbody = h("tbody"), sums = {};
      recs.forEach(function (rec) {
        var tr = h("tr");
        cols.forEach(function (c, i) { var isNum = !!c[2], v = rec[c[1]]; tr.appendChild(td(isNum ? fmt(v) : esc(v), isNum ? "num" : (i === 0 ? "sticky-col" : null))); if (isNum) sums[c[1]] = (sums[c[1]] || 0) + num(v); });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      table.appendChild(h("tfoot", null, h("tr", null, cols.map(function (c, i) {
        if (i === 0) return h("td", { class: "sticky-col" }, "합계");
        return c[2] ? h("td", { class: "num" }, fmt(sums[c[1]] || 0)) : h("td", null, "");
      }))));
      wrap.appendChild(table); card.appendChild(wrap); return card;
    }
  }

  /* ================= 확인 필요 (미매칭 → 별칭 지정) ================= */
  function unmatchedCard() {
    var card = h("div", { class: "card" });
    card.appendChild(h("div", { class: "card-title" }, "확인 필요 — 미매칭 거래처 (카드·물류)"));
    var items = Object.keys(state.unmatched).map(function (k) { var u = state.unmatched[k]; return { nk: k, name: u.name, card: num(u.card), logistics: num(u.logistics) }; })
      .filter(function (u) { return u.card + u.logistics !== 0; })
      .sort(function (a, b) { return (b.card + b.logistics) - (a.card + a.logistics); });
    if (!items.length) { card.appendChild(h("div", { class: "muted small" }, "미매칭 건이 없습니다.")); return card; }
    card.appendChild(h("div", { class: "small muted", style: "margin-bottom:8px" }, "아래 이름을 알려진 거래처로 지정하면 별칭으로 저장되어 다음 달부터 자동 적용됩니다. 미지정 건은 공제에서 제외됩니다."));
    var idx = buildKnownIndex();
    var known = Object.keys(idx.byName).map(function (k) { return { key: k, name: idx.nameOf[k] || k }; }).sort(function (a, b) { return a.name < b.name ? -1 : 1; });
    var nameToKey = {}; known.forEach(function (n) { nameToKey[K.normKey(n.name)] = n.key; });
    var dl = h("datalist", { id: "known-clients" }, known.map(function (n) { return h("option", { value: n.name }); }));
    card.appendChild(dl);
    var wrap = h("div", { class: "tablewrap" }), table = h("table");
    table.appendChild(h("thead", null, h("tr", null, [th("미매칭 이름", "sticky-col"), th("카드수금", "num"), th("물류비", "num"), th("거래처 지정", null)])));
    var tbody = h("tbody");
    items.forEach(function (u) {
      var inp = h("input", { type: "text", list: "known-clients", placeholder: "거래처 검색…", style: "min-width:180px" });
      var btn = h("button", { class: "btn sm", onclick: function () { assignAlias(u.nk, inp.value, nameToKey); } }, "지정");
      tbody.appendChild(h("tr", null, [td(u.name, "sticky-col"), td(fmt(u.card), "num"), td(fmt(u.logistics), "num"), td(h("div", { class: "flex" }, [inp, btn]), null)]));
    });
    table.appendChild(tbody); wrap.appendChild(table); card.appendChild(wrap);
    return card;
  }
  function assignAlias(nk, typedName, nameToKey) {
    if (!state.canEdit) { alert0("편집 권한이 필요합니다."); return; }
    var key = nameToKey[K.normKey(typedName || "")];
    if (!key) { alert0("목록에 있는 거래처명을 선택하세요."); return; }
    saveAlias(nk, key);
  }
  async function saveAlias(nk, key) {
    var map = Object.assign({}, state.aliases || {}); map[nk] = key;
    if (state.memoryMode || !state.db) { state.aliases = map; }
    else { try { await state.db.doc("master/aliases").set({ map: map }); } catch (e) { return alert0("저장 실패: " + e.message); } }
    render();
  }

  /* ================= 탭4: 자료 올리기 ================= */
  function renderUpload() {
    var root = h("div");
    if (!state.canEdit) root.appendChild(h("div", { class: "banner warn" }, "읽기 전용 모드입니다. 업로드·삭제·지급확정은 편집 권한이 있는 사용자만 가능합니다."));
    if (state.memoryMode) root.appendChild(h("div", { class: "banner warn" }, "저장소에 연결되지 않아 올린 자료는 이 브라우저에서만 임시로 보입니다 (새로고침 시 사라짐)."));

    if (state.canEdit) {
      var grid = h("div", { class: "upload-grid" });
      grid.appendChild(uploadCard("sales", "이익율조회 (월 실적)", "실적월을 고르고 엑셀을 올리세요. 거래처·담당자·매출·이익을 집계합니다.", true, false));
      grid.appendChild(uploadCard("snapshots", "회전일조회 (수금 스냅샷)", "기준일을 고르고 올리세요. 잔액·수금진도·정산 판정에 쓰입니다.", false, true));
      grid.appendChild(uploadCard("card", "입출금내역 (이팜스)", "결제일 기준으로 월을 자동 분리해 누적 저장(결제번호로 중복 제외). 입금(수금) 전체와 카드수금·보통예금·영업담당을 추출합니다. 대상월은 결제일이 비어 있는 행의 기본값으로만 쓰입니다.", true, false));
      grid.appendChild(uploadCard("takbae", "물류비 — 택배 (고려택배)", "대상월 선택. 생물 25,000원 / 그 외 4,620원 × 수량.", true, false));
      grid.appendChild(uploadCard("banpum", "물류비 — 반품 택배", "대상월 선택. 전부 4,620원 × 수량.", true, false));
      grid.appendChild(uploadCard("quick", "물류비 — 퀵 배송", "대상월 선택. 도착지 기준, 정산금액×1.1(부가세 포함).", true, false));
      grid.appendChild(uploadCard("master", "거래처 기준표 (마스터)", "구글시트 CSV 또는 엑셀. 담당자·대행/결제수수료율·수금방식·사업자번호.", false, false));
      grid.appendChild(uploadCard("history", "과거 내역서 (구글시트 통합 xlsx) 가져오기", "YY.MM 탭 + 시트1(=2026-09)에서 월매출(구분=매출), 시트3에서 기준표를 가져옵니다. 딜러·정산 탭(전화·계좌)은 읽지 않습니다. 이익율조회가 이미 올라간 달은 덮어쓰지 않습니다.", false, false));
      root.appendChild(h("div", { class: "card" }, [h("div", { class: "card-title" }, "자료 올리기 — 보내주신 엑셀 양식 그대로"),
        h("div", { class: "small muted", style: "margin:-4px 0 10px" }, "파일 종류는 헤더로 자동 판별하며, 칸이 달라도 올바른 칸으로 안내합니다."), grid]));
      root.appendChild(unmatchedCard());
    }
    root.appendChild(storedList());
    root.appendChild(settingsCard());
    return root;
  }
  var KIND_LABEL = { sales: "이익율조회", snapshots: "회전일조회", card: "입출금내역", takbae: "택배(물류)", banpum: "반품(물류)", quick: "퀵(물류)", master: "거래처 기준표" };
  // 업로드 kind → 자동판별 detectKind 결과값
  var KIND_DETECT = { sales: "sales", snapshots: "snapshots", card: "deposit", takbae: "takbae", banpum: "banpum", quick: "quick", master: "master" };

  function uploadCard(kind, title, desc, needMonth, needDate) {
    var card = h("div", { class: "up-card" });
    card.appendChild(h("h3", null, title));
    card.appendChild(h("p", null, desc));
    var inputs = [];
    var monthId = "m-" + kind, dateId = "d-" + kind, fileId = "f-" + kind;
    if (needMonth) inputs.push(field("대상월", h("input", { type: "month", id: monthId, value: defaultMonth() })));
    if (needDate) inputs.push(field("기준일", h("input", { type: "date", id: dateId, value: "2026-11-25" })));
    inputs.push(field("엑셀 파일", h("input", { type: "file", id: fileId, accept: ".xls,.xlsx,.htm,.html" })));
    card.appendChild(h("div", { class: "controls" }, inputs));
    var report = h("div", { class: "up-report", style: "display:none" });
    var btn = h("button", { class: "btn mt8", onclick: function () { doUpload(kind, needMonth ? $("#" + monthId).value : null, needDate ? $("#" + dateId).value : null, $("#" + fileId).files[0], report); } }, "올리기");
    card.appendChild(btn);
    card.appendChild(report);
    return card;
  }
  function defaultMonth() {
    // 가장 최근 회전일조회(스냅샷) 월 → 없으면 최근 실적월 → 없으면 2026-11
    var snm = Object.keys(state.snapshots).map(function (d) { return K.dateToYm(d); }).sort();
    if (snm.length) return snm[snm.length - 1];
    var sm = Object.keys(state.sales).sort();
    if (sm.length) return sm[sm.length - 1];
    return "2026-11";
  }

  function doUpload(kind, month, date, file, report) {
    if (!file) { showReport(report, "err", "파일을 선택하세요."); return; }
    showReport(report, "", "읽는 중…");
    var isCsv = /\.csv$/i.test(file.name || "");
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var wb;
        if (isCsv) wb = XLSX.read(e.target.result, { type: "string" });            // CSV: UTF-8 텍스트로 읽어 한글 보존
        else wb = XLSX.read(new Uint8Array(e.target.result), { type: "array" });    // xls/xlsx: 바이너리
        if (kind === "history") {                                                   // 통합문서: 전체 탭을 맵으로
          var sheets = {};
          wb.SheetNames.forEach(function (n) { sheets[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: null }); });
          processHistory(sheets, report);
          return;
        }
        var ws = wb.Sheets[wb.SheetNames[0]];
        var rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
        // 종류 자동판별 — 올린 칸과 다르면 안내만 (강제 아님)
        var det = K.detectKind(rows);
        if (det && KIND_DETECT[kind] && det !== KIND_DETECT[kind]) {
          var detLabel = { deposit: "입출금내역", takbae: "택배", banpum: "반품", quick: "퀵", master: "기준표", sales: "이익율조회", snapshots: "회전일조회" }[det] || det;
          report._detNote = "※ 이 파일은 '" + detLabel + "' 양식으로 보입니다. 올린 칸이 맞는지 확인하세요.";
        } else { report._detNote = null; }
        processUpload(kind, month, date, rows, report);
      } catch (err) { showReport(report, "err", (isCsv ? "CSV" : "엑셀") + "를 읽지 못했습니다: " + err.message); }
    };
    reader.onerror = function () { showReport(report, "err", "파일 읽기 실패"); };
    if (isCsv) reader.readAsText(file, "UTF-8"); else reader.readAsArrayBuffer(file);
  }

  async function processUpload(kind, month, date, rows, report) {
    var parsed, id, summary, labels;
    if (kind === "sales") {
      parsed = K.parseSales(rows);
      if (!parsed.ok) return showReport(report, "err", "열을 못 찾음: " + parsed.missing.join(", "));
      id = parsed.detectedMonth || month; labels = buildLabels(parsed);
      summary = { month: id, source: "erp", totals: parsed.totals, byClient: parsed.byClient, labels: labels, cols: parsed.cols, _numCols: numericColsFor(parsed, rows) };
      reportOk(report, kind, parsed, parsed.totals.rows, parsed.totals.clients, parsed.totals.sales);
      if (parsed.detectedMonth && parsed.detectedMonth !== month) report.appendChild(h("div", { class: "small" }, "실적월 자동 인식: " + ymLabel(parsed.detectedMonth) + " (선택값 대신 사용)"));
    } else if (kind === "snapshots") {
      parsed = K.parseTurnover(rows);
      if (!parsed.ok) return showReport(report, "err", "열을 못 찾음: " + parsed.missing.join(", "));
      id = parsed.detectedDate || date; labels = buildLabels(parsed);
      summary = { date: id, month: K.dateToYm(id), totals: parsed.totals, byClient: parsed.byClient, labels: labels, cols: parsed.cols, bucketCols: parsed.bucketCols };
      reportOk(report, kind, parsed, parsed.totals.clients, parsed.totals.clients, parsed.totals.balance, "잔액");
      if (parsed.detectedDate && parsed.detectedDate !== date) report.appendChild(h("div", { class: "small" }, "기준일 자동 인식: " + parsed.detectedDate + " (선택값 대신 사용)"));
      date = id;
    } else if (kind === "card") {
      // 입출금내역(이팜스): 입금(수금) 전체 + 원본행(표시용). 결제일 기준으로 월별 분리·누적 저장.
      parsed = K.parseDeposit(rows);
      if (!parsed.ok) return showReport(report, "err", "열을 못 찾음: " + parsed.missing.join(", "));
      reportOk(report, kind, parsed, parsed.totals.rows, parsed.totals.depositClients, parsed.totals.deposit, "입금(수금)");
      reportUnmatched(report, parsed.records, "card");
      var saved;
      try { saved = await mergeDeposit(month, rows.slice(parsed.dataStart), parsed.cols, buildLabels(parsed)); }
      catch (e) { return showReport(report, "err", "저장 실패: " + e.message); }
      if (saved) report.appendChild(h("div", { class: "small" }, "반영된 달: " + (saved.months.length ? saved.months.map(ymLabel).join(", ") : "-") + (saved.dupSkipped ? (" · 중복 " + saved.dupSkipped + "건 제외") : "")));
      render(); return;
    } else if (kind === "takbae" || kind === "banpum" || kind === "quick") {
      parsed = (kind === "takbae" ? K.parseTakbae : kind === "banpum" ? K.parseBanpum : K.parseQuick)(rows);
      if (!parsed.ok) return showReport(report, "err", "열을 못 찾음: " + parsed.missing.join(", "));
      reportOk(report, kind, parsed, parsed.totals.rows, Object.keys(parsed.byName).length, parsed.totals.amount, "물류비");
      reportUnmatched(report, parsed.records, "logistics");
      try { await mergeLogistics(month, kind, parsed); }
      catch (e) { return showReport(report, "err", "저장 실패: " + e.message); }
      render(); return;
    } else if (kind === "master") {
      parsed = K.parseMaster(rows);
      if (!parsed.ok) return showReport(report, "err", "열을 못 찾음: " + parsed.missing.join(", "));
      summary = { byClient: parsed.byClient, byBiz: parsed.byBiz, defaults: parsed.defaults, labels: buildLabels(parsed), totals: parsed.totals };
      if (state.memoryMode || !state.db) { state.master = summary; }
      else { try { await state.db.doc("master/current").set(objClean(summary)); } catch (e) { return showReport(report, "err", "저장 실패: " + e.message); } }
      reportOk(report, kind, parsed, parsed.totals.clients, parsed.totals.clients, null, "거래처");
      render(); return;
    }
    var rawForDisplay = (kind === "sales" || kind === "snapshots" || kind === "card") ? rows.slice(parsed.dataStart) : null;
    if (state.memoryMode || !state.db) {
      summary.rowChunks = 0; summary._rows = rawForDisplay;
      state[kind][id] = summary;
    } else {
      try { await saveDataset(kind, id, objClean(summary), rawForDisplay); }
      catch (e) { return showReport(report, "err", "저장 실패: " + e.message); }
    }
    if (kind === "snapshots" && !state.P) state.P = K.dateToYm(date);
    render();
  }
  // 입출금내역을 결제일 기준 월별로 분리하고, 각 달에 누적 저장(결제번호로 중복 제외).
  async function mergeDeposit(fallbackMonth, dataRows, cols, labels) {
    var groups = {};
    (dataRows || []).forEach(function (r) {
      if (!r) return;
      var g = String(r[cols.gubun] == null ? "" : r[cols.gubun]).trim();
      if (g !== "입금" && g !== "출금") return; // 합계/조회기간 꼬리행 제외 (출금은 표시용으로만 보관)
      var ym = K.depositRowMonth(r, cols) || fallbackMonth;
      (groups[ym] = groups[ym] || []).push(r);
    });
    var months = Object.keys(groups).sort(), dupSkipped = 0;
    // (어댑터 조정) 입출금 전체 파일 1회 업로드 = 월별 문서 ~80개 저장. 월마다 개별 요청하지 않고
    // 모았다가 batchSet 으로 일괄 저장(요청 수 절감 + 진행 표시). 저장 구조는 saveDataset 과 동일.
    // 계산·중복제거·집계 로직(아래 루프 내부)은 원본 그대로.
    var pendingOps = [];
    for (var gi = 0; gi < months.length; gi++) {
      var ym = months[gi];
      var existing = state.card[ym];
      var existingRows = [];
      if (existing) {
        if (existing._rows) existingRows = existing._rows;
        else if (existing.rowChunks && state.db && !state.memoryMode) existingRows = await loadChunks("card", ym, existing.rowChunks);
      }
      var seen = {};
      existingRows.forEach(function (r) { var p = K.depositRowPayNo(r, cols); if (p) seen[p] = 1; });
      var add = [];
      groups[ym].forEach(function (r) { var p = K.depositRowPayNo(r, cols); if (p && seen[p]) { dupSkipped++; return; } if (p) seen[p] = 1; add.push(r); });
      var merged = existingRows.concat(add);
      var agg = K.aggregateDeposit(merged, cols);
      var summary = { month: ym, kind: "deposit", totals: agg.totals, records: agg.records, labels: labels, cols: cols };
      if (state.memoryMode || !state.db) { summary.rowChunks = 0; summary._rows = merged; state.card[ym] = summary; }
      else {
        // saveDataset("card", ym, objClean(summary), merged) 와 동일한 문서(doc + rows 청크)를 ops 로 적재.
        var cDoc = objClean(summary);
        var chunks = merged.length ? Math.ceil(merged.length / CHUNK) : 0;
        cDoc.rowChunks = chunks; cDoc.savedAt = new Date().toISOString();
        pendingOps.push({ path: "card/" + ym, data: cDoc });
        for (var ci = 0; ci < chunks; ci++) pendingOps.push({ path: "card/" + ym + "/rows/" + ci, data: { rows: merged.slice(ci * CHUNK, (ci + 1) * CHUNK) } });
      }
    }
    if (pendingOps.length) {
      if (state.db && typeof state.db.batchSet === "function") await state.db.batchSet(pendingOps);
      else for (var pi = 0; pi < pendingOps.length; pi++) await state.db.doc(pendingOps[pi].path).set(pendingOps[pi].data);
    }
    return { months: months, dupSkipped: dupSkipped };
  }
  // 택배/반품/퀵을 logistics/<month> 한 문서로 병합 저장
  async function mergeLogistics(month, srcKey, parsed) {
    var existing = state.logistics[month] || { month: month, sources: {} };
    var sources = Object.assign({}, existing.sources || {});
    sources[srcKey] = { records: parsed.records, totals: parsed.totals };
    var doc = { month: month, sources: sources };
    if (state.memoryMode || !state.db) { state.logistics[month] = doc; }
    else { await state.db.doc("logistics/" + month).set(objClean(doc)); }
  }
  // 방금 올린 파일의 미매칭 건수/금액을 리포트에 덧붙임 (현재 기준표/실적 기준)
  function reportUnmatched(report, records, kind) {
    if (!records || !records.length) return;
    var idx = buildKnownIndex(), aliases = state.aliases || {}, n = 0, amt = 0;
    records.forEach(function (rec) {
      var key = K.resolveKey(rec.name, rec.bizno || "", idx, aliases);
      if (!key) { n++; amt += num(kind === "card" ? rec.card : rec.amount); }
    });
    if (n > 0) {
      report.appendChild(h("div", { class: "warnlist" }, "미매칭 " + n + "건 · 금액 " + fmt(amt) + "원 — ‘확인 필요’에서 거래처를 지정하세요(미지정 건은 공제에서 제외)."));
    }
  }

  // 과거 내역서(통합 xlsx) 가져오기
  async function processHistory(sheets, report) {
    var H;
    try { H = K.parseHistoryBook(sheets); } catch (e) { return showReport(report, "err", "통합문서 분석 실패: " + e.message); }
    var monthsAll = Object.keys(H.months).sort();
    if (!monthsAll.length && !H.master) return showReport(report, "err", "월매출 탭(매출처명·당월판매액·구분)이나 기준표(시트3)를 찾지 못했습니다.");
    var imported = [], skipped = [];
    for (var i = 0; i < monthsAll.length; i++) {
      var ym = monthsAll[i], mm = H.months[ym];
      var existing = state.sales[ym];
      if (existing && existing.source === "erp") { skipped.push(ym + "(이익율조회 있음)"); continue; }
      var byClient = {}, rows = [], totalSales = 0;
      Object.keys(mm.byClient).forEach(function (k) {
        var b = mm.byClient[k]; byClient[k] = { key: k, name: b.name, sales: b.sales, profit: b.profit, dealer: b.dealer, finalTransfer: b.finalTransfer != null ? b.finalTransfer : null };
        rows.push([b.name, b.dealer, b.sales, b.profit]); totalSales += b.sales;
      });
      var summary = { month: ym, source: "history", totals: { rows: mm.clients, clients: mm.clients, sales: totalSales, profit: 0 },
        byClient: byClient, prevBalance: mm.prevBalance || {}, labels: ["매출처", "담당자", "당월판매액", "이익금액"], cols: { client: 0, dealer: 1, sales: 2, profit: 3 }, _numCols: [2, 3] };
      if (state.memoryMode || !state.db) { summary.rowChunks = 0; summary._rows = rows; state.sales[ym] = summary; }
      else { try { await saveDataset("sales", ym, objClean(summary), rows); } catch (e) { return showReport(report, "err", ym + " 저장 실패: " + e.message); } }
      imported.push(ym);
    }
    var masterNote = "";
    if (H.master && H.master.ok) {
      var msum = { byClient: H.master.byClient, byBiz: H.master.byBiz, defaults: H.master.defaults, labels: (H.master.labels || []).map(function (l) { return l || ""; }), totals: H.master.totals };
      if (state.memoryMode || !state.db) { state.master = msum; }
      else { try { await state.db.doc("master/current").set(objClean(msum)); } catch (e) { masterNote = " (기준표 저장 실패: " + e.message + ")"; } }
      masterNote = masterNote || (" · 기준표(시트3) " + H.master.totals.clients + "곳 갱신");
    }
    report.className = "up-report ok"; report.style.display = "block"; report.innerHTML = "";
    report.appendChild(h("b", null, "과거 내역서 가져오기 완료"));
    report.appendChild(h("div", null, "월매출 " + imported.length + "개월 반영" + (imported.length ? " (" + imported.map(ymLabel).join(", ") + ")" : "") + masterNote));
    if (skipped.length) report.appendChild(h("div", { class: "small muted" }, "건너뜀(덮어쓰기 안 함): " + skipped.join(", ")));
    if (H.skipped && H.skipped.length) report.appendChild(h("div", { class: "small muted" }, "읽지 않은 탭 " + H.skipped.length + "개(딜러·정산·형식불일치 등)"));
    render();
  }
  function buildLabels(parsed) { return parsed.labels ? parsed.labels.map(function (l) { return l || ""; }) : []; }
  function numericColsFor(parsed, rows) {
    // 샘플 데이터 몇 행으로 숫자열 추정 (표시용 정렬/합계)
    var cols = {}, start = parsed.dataStart, end = Math.min(start + 30, rows.length), width = (parsed.labels || []).length;
    for (var c = 0; c < width; c++) { var n = 0, t = 0; for (var i = start; i < end; i++) { var v = rows[i] && rows[i][c]; if (v == null || v === "") continue; t++; if (typeof v === "number") n++; } if (t && n / t > 0.6) cols[c] = true; }
    return Object.keys(cols).map(Number);
  }
  function objClean(o) { return JSON.parse(JSON.stringify(o, function (k, v) { return k === "raw" ? undefined : v; })); }

  function reportOk(report, kind, parsed, rowsN, clientsN, sum, sumLabel) {
    var lines = [h("b", null, KIND_LABEL[kind] + " 인식 완료")];
    var detail = "행 " + (rowsN || 0).toLocaleString("ko-KR") + " · 거래처 " + (clientsN || 0).toLocaleString("ko-KR") + "곳";
    if (sum != null) detail += " · " + (sumLabel || "매출") + " 합계 " + fmt(sum) + "원";
    lines.push(h("div", null, detail));
    lines.push(h("div", { class: "small muted" }, "원본과 대조해 주세요."));
    if (parsed.warnings && parsed.warnings.length) {
      var ul = h("ul", { class: "warnlist" }); parsed.warnings.forEach(function (w) { ul.appendChild(h("li", null, w)); }); lines.push(ul);
    }
    report.className = "up-report ok"; report.style.display = "block"; report.innerHTML = ""; lines.forEach(function (l) { report.appendChild(l); });
  }
  function showReport(report, cls, msg) { report.className = "up-report" + (cls ? " " + cls : ""); report.style.display = "block"; report.textContent = msg; }

  function checkUnmatched(report) {
    if (!state.master || !state.master.byClient) return;
    var masterKeys = state.master.byClient;
    var unmatched = {};
    Object.keys(state.sales).forEach(function (ym) { Object.keys(state.sales[ym].byClient || {}).forEach(function (k) { if (!masterKeys[k]) unmatched[k] = state.sales[ym].byClient[k].name; }); });
    var list = Object.keys(unmatched);
    if (list.length) {
      var box = h("div", { class: "warnlist" }, [h("div", null, "거래처 기준(마스터)에 없는 거래처 " + list.length + "곳 — 확인 필요:")]);
      var ul = h("ul", null); list.slice(0, 20).forEach(function (k) { ul.appendChild(h("li", null, unmatched[k])); });
      if (list.length > 20) ul.appendChild(h("li", null, "외 " + (list.length - 20) + "곳"));
      box.appendChild(ul); report.appendChild(box);
    }
  }

  function storedList() {
    var card = h("div", { class: "card" });
    card.appendChild(h("div", { class: "card-title" }, "보관 중인 자료"));
    var list = h("div", { class: "stored-list" });
    var rows = [];
    Object.keys(state.sales).sort().forEach(function (m) { var src = state.sales[m].source === "history" ? "월매출(이력) " : "이익율조회 "; rows.push(["sales", m, src + ymLabel(m), "거래처 " + state.sales[m].totals.clients + " · 매출 " + fmt(state.sales[m].totals.sales), state.sales[m].rowChunks]); });
    Object.keys(state.snapshots).sort().forEach(function (d) { rows.push(["snapshots", d, "회전일조회 " + d, "거래처 " + state.snapshots[d].totals.clients + " · 잔액 " + fmt(state.snapshots[d].totals.balance), state.snapshots[d].rowChunks]); });
    Object.keys(state.card).sort().forEach(function (m) { var t = state.card[m].totals || {}; rows.push(["card", m, "입출금내역 " + ymLabel(m), "카드수금 " + fmt(t.card) + " · 현금 " + fmt(t.cash), state.card[m].rowChunks || 0]); });
    Object.keys(state.logistics).sort().forEach(function (m) { var t = state.logistics[m].totals || {}; rows.push(["logistics", m, "물류비 " + ymLabel(m), "물류비 " + fmt(t.logistics || 0), 0]); });
    if (state.master) rows.push(["master", "current", "거래처 기준(마스터)", "거래처 " + (state.master.byClient ? Object.keys(state.master.byClient).length : 0) + "곳", 0]);
    if (!rows.length) list.appendChild(h("div", { class: "muted small" }, "보관 중인 자료가 없습니다."));
    rows.forEach(function (r) {
      var row = h("div", { class: "row" }, [
        h("span", { class: "lbl" }, r[2]),
        h("span", { class: "small muted" }, r[3]),
        state.canEdit ? h("button", { class: "btn ghost sm right", onclick: function () { confirmDelete(r[0], r[1], r[2], r[4]); } }, "삭제") : h("span", { class: "right" })
      ]);
      list.appendChild(row);
    });
    card.appendChild(list);
    return card;
  }

  function settingsCard() {
    var c = h("div", { class: "card" });
    c.appendChild(h("div", { class: "card-title" }, "정산 기준 · 일정"));
    c.appendChild(h("div", { class: "sched" }, [
      h("span", null, ["매월 ", h("b", null, K.CONST.DOC_DAY + "일"), "경 내역서 완성"]),
      h("span", null, "→"),
      h("span", null, [h("b", null, K.CONST.BILL_DAY + "일"), "까지 계산서"]),
      h("span", null, "→"),
      h("span", null, [h("b", null, K.CONST.PAY_DAY + "일"), " 일괄지급 (N월 내역서 = N+2월 25일 지급)"])
    ]));
    c.appendChild(h("div", { class: "small" }, [
      h("div", null, "• 수금 판정: N월 내역서는 N월 말 잔고(회전일조회 ‘잔액’)를 N월 매출부터 거꾸로 세어 ‘수금 완료월’ 결정. 같은 파일 ‘전월말잔액’과의 차이 = 이번 내역서 정산 대상월."),
      h("div", null, "• " + K.CONST.PAID_THROUGH + " 실적까지: 수금과 무관하게 지급 완료 (지급월 = 실적월 + 2)."),
      h("div", null, "• 완납조건 시작월: " + ymLabel(settleStart()) + " 실적부터 수금 완료분만 지급. 그 이전·완납조건 전 달은 지급기 도래 시 지급."),
      h("div", null, "• 대행(플랫폼)수수료 = 당월판매액 × 대행수수료율. 기준표(시트3) 값을 그대로 사용하며, 빈칸/‘-’ 이면 0%(신규 프로모션). 페이지가 임의로 채우거나 바꾸지 않음."),
      h("div", null, "• 카드수수료 = 실제 카드수금액 × 결제수수료율. 기준표(시트3)의 거래처별 값을 그대로 쓰고, 빈칸이면 기본 3%."),
      h("div", null, "• 회전수수료 = 전월말잔액 × 2%. 물류비 = 택배+반품+퀵(부가세 포함). 월별 수금은 입출금내역(구분=입금) 기준."),
      h("div", { class: "muted mt8" }, "기본 수수료율: 대행 0%(빈칸) · 카드 3%(빈칸) · 회전 2% · 담당자 기준: " + (DEALER_SOURCE === "master" ? "기준표" : "입출금내역"))
    ]));
    if (state.canEdit) c.appendChild(adminSettings());
    if (state.canEdit) c.appendChild(paymentConfirmCard());
    return c;
  }
  function adminSettings() {
    var box = h("div", { class: "mt12" });
    box.appendChild(h("div", { class: "hr" }));
    box.appendChild(h("div", { class: "card-title" }, "관리자 설정"));
    var off = judgeOffset(), start = settleStart();
    box.appendChild(h("div", { class: "controls" }, [
      field("수금 판정 월말(오프셋)", h("select", { onchange: function () { saveSettings({ judgeOffset: parseInt(this.value, 10) }); } }, [
        opt("-1", "전월말(N−1월 말)", off === -1), opt("0", "당월말(N월 말, 기본)", off === 0), opt("1", "익월말(N+1월 말)", off === 1)])),
      field("완납조건 시작월", h("select", { onchange: function () { saveSettings({ fullpayStart: this.value }); } }, [
        opt("2026-10", "2026-10", start === "2026-10"), opt("2026-11", "2026-11 (기본)", start === "2026-11")]))
    ]));
    box.appendChild(h("div", { class: "small muted mt8" }, "이 설정은 모든 사용자에게 공유 저장(master/settings)됩니다."));
    return box;
  }
  function opt(v, label, sel) { return h("option", { value: v, selected: sel ? "selected" : null }, label); }
  async function saveSettings(patch) {
    var s = Object.assign({}, state.settings || {}, patch);
    if (state.memoryMode || !state.db) { state.settings = s; }
    else { try { await state.db.doc("master/settings").set(s); } catch (e) { return alert0("설정 저장 실패: " + e.message); } }
    render();
  }
  function pct(r) { return (Math.round(r * 1000) / 10) + "%"; }

  /* ---- 지급 확정 ---- */
  function paymentConfirmCard() {
    var box = h("div", { class: "mt12" });
    box.appendChild(h("div", { class: "hr" }));
    box.appendChild(h("div", { class: "card-title" }, "지급 확정"));
    if (!state.P) { box.appendChild(h("div", { class: "muted small" }, "스냅샷이 있어야 지급 확정을 할 수 있습니다.")); return box; }
    var P = state.P;
    var dealers = pendingPayByDealer(P);
    var names = Object.keys(dealers);
    if (!names.length) { box.appendChild(h("div", { class: "muted small" }, ymLabel(P) + " 정산에 ‘이번 달 지급’ 대상이 없습니다.")); }
    var sel = h("select", { id: "pay-dealer" }, [h("option", { value: "__all" }, "전체 담당자")].concat(names.map(function (n) { return h("option", { value: n }, n + " (" + dealers[n].items.length + "건 · " + fmt(dealers[n].total) + "원)"); })));
    box.appendChild(h("div", { class: "controls mt8" }, [
      field("대상", sel),
      h("button", { class: "btn", onclick: function () { openPayConfirm(P, $("#pay-dealer").value); } }, "지급 확정"),
      h("button", { class: "btn ghost", onclick: function () { openPayReverse(P); } }, "확정 취소")
    ]));
    return box;
  }
  function pendingPayByDealer(P) {
    var out = {};
    allClientKeys().forEach(function (k) {
      var v = clientView(k, P);
      v.payItems.forEach(function (pi) {
        var d = v.dealer || "(미지정)";
        var g = out[d] || (out[d] = { total: 0, items: [] });
        g.total += pi.amount; g.items.push({ clientKey: k, name: v.name, perfMonth: pi.m, amount: pi.amount, dealer: d });
      });
    });
    return out;
  }
  function openPayConfirm(P, dealer) {
    var dealers = pendingPayByDealer(P);
    var items = [];
    if (dealer === "__all") Object.keys(dealers).forEach(function (d) { items = items.concat(dealers[d].items); });
    else if (dealers[dealer]) items = dealers[dealer].items;
    if (!items.length) return;
    var total = items.reduce(function (s, i) { return s + i.amount; }, 0);
    modal("지급 확정", [
      h("div", null, ymLabel(P) + " 정산 · " + (dealer === "__all" ? "전체 담당자" : dealer)),
      h("div", { class: "mt8" }, items.length + "건 · 합계 " + h2(fmt(total)) + "원"),
      h("div", { class: "small muted mt8" }, "확정하면 해당 건이 ‘지급 완료’로 바뀌고 지급기록이 저장됩니다. ‘확정 취소’로 되돌릴 수 있습니다.")
    ], "지급 확정", function () { commitPayments(P, items); });
  }
  function h2(s) { return s; }
  async function commitPayments(P, items) {
    var docRef = state.payments[P] || { month: P, records: {} };
    var records = Object.assign({}, docRef.records || {});
    items.forEach(function (it) {
      records[it.clientKey + "__" + it.perfMonth] = { client: it.name, clientKey: it.clientKey, perfMonth: it.perfMonth, payMonth: P, amount: Math.round(it.amount), dealer: it.dealer, at: new Date().toISOString() };
    });
    var doc = { month: P, records: records };
    if (state.memoryMode || !state.db) { state.payments[P] = doc; }
    else { try { await state.db.doc("payments/" + P).set(doc); } catch (e) { alert0("저장 실패: " + e.message); } }
    closeModal(); render();
  }
  function openPayReverse(P) {
    var doc = state.payments[P];
    var recs = doc && doc.records ? doc.records : {};
    var keys = Object.keys(recs);
    if (!keys.length) { modalInfo("확정 취소", ymLabel(P) + " 정산에 취소할 지급기록이 없습니다."); return; }
    var total = keys.reduce(function (s, k) { return s + num(recs[k].amount); }, 0);
    modal("확정 취소", [
      h("div", null, ymLabel(P) + " 정산 지급기록 " + keys.length + "건 · 합계 " + fmt(total) + "원"),
      h("div", { class: "small muted mt8" }, "모두 취소하면 해당 건이 다시 ‘이번 달 지급/보류’ 상태로 돌아갑니다.")
    ], "모두 취소", function () { reversePayments(P); });
  }
  async function reversePayments(P) {
    if (state.memoryMode || !state.db) { delete state.payments[P]; }
    else { try { await state.db.doc("payments/" + P).delete(); } catch (e) {} }
    closeModal(); render();
  }

  function confirmDelete(kind, id, label, chunks) {
    modal("삭제 확인", [h("div", null, "‘" + label + "’ 자료를 삭제할까요?"), h("div", { class: "small muted mt8" }, "삭제하면 이 자료가 저장소에서 제거됩니다.")], "삭제", function () {
      (async function () {
        if (kind === "master") { if (!state.memoryMode && state.db) { try { await state.db.doc("master/current").delete(); } catch (e) {} } state.master = null; }
        else { await deleteDataset(kind, id, chunks); if (state.memoryMode) delete state[kind][id]; }
        closeModal(); render();
      })();
    }, true);
  }

  /* ---- 모달 ---- */
  function modal(title, bodyNodes, okText, onOk, danger) {
    var root = $("#modal-root"); root.innerHTML = "";
    var back = h("div", { class: "modal-back", onclick: function (e) { if (e.target === back) closeModal(); } });
    var m = h("div", { class: "modal", role: "dialog", "aria-modal": "true" });
    m.appendChild(h("h3", null, title));
    (bodyNodes || []).forEach(function (n) { m.appendChild(typeof n === "string" ? h("div", null, n) : n); });
    m.appendChild(h("div", { class: "actions" }, [
      h("button", { class: "btn ghost", onclick: closeModal }, "취소"),
      h("button", { class: "btn" + (danger ? " danger" : ""), onclick: function () { onOk && onOk(); } }, okText || "확인")
    ]));
    back.appendChild(m); root.appendChild(back);
  }
  function modalInfo(title, msg) { modal(title, [h("div", null, msg)], "확인", closeModal); }
  function closeModal() { $("#modal-root").innerHTML = ""; }
  function alert0(msg) { modalInfo("오류", msg); }

  /* ---- 소도구 ---- */
  function field(label, control) { return h("div", { class: "field" }, [h("label", null, label), control]); }
  function selectFilter(id, opts, cur, onChange) {
    return h("select", { id: id, onchange: function () { onChange(this.value); } },
      [h("option", { value: "__all", selected: (!cur || cur === "__all") ? "selected" : null }, "전체")]
        .concat(opts.map(function (o) { return h("option", { value: o, selected: o === cur ? "selected" : null }, o); })));
  }
  function wrapEmpty(msg) { return h("div", { class: "card" }, h("div", { class: "empty" }, [h("h3", null, "자료 없음"), h("div", { class: "small" }, msg)])); }

  /* ---- 시작 ---- */
  // 테스트/보고용 집계 훅 (UI 와 동일한 셀 값)
  try {
    window.__monthlyTotals = function (P) { return monthlyTotals(P || state.P); };
    window.__monthlyCell = function (P, key, m) {
      var v = clientView(key, P);
      return { sales: mSalesOf(key, m), collect: mCollectionOf(key, m), fee: mFeeOf(v, m), pay: mPayStatusOf(v, m, settleStart()) };
    };
    // 입출금내역 업로드 경로(parseDeposit→결제일 월별 분리→누적 저장)를 그대로 실행 (테스트용)
    window.__ingestDeposit = async function (dataRows2d, fallbackMonth) {
      var parsed = K.parseDeposit(dataRows2d);
      if (!parsed.ok) return { ok: false, missing: parsed.missing };
      var saved = await mergeDeposit(fallbackMonth || "2026-10", dataRows2d.slice(parsed.dataStart), parsed.cols, buildLabels(parsed));
      render();
      return { ok: true, saved: saved, cardMonths: Object.keys(state.card).sort(), fileTotals: parsed.totals };
    };
    // 현재 UI 필터(기본=전체) 기준 매트릭스 [header, ...rows] (내보내기/엑셀용)
    window.__matrix = function (P, viewKind) { return monthlyMatrix(P || state.P, viewKind); };
    // 해당 erp 실적월(예: 2026-10)의 공제 내역 합계 (profit/대행/카드/회전/물류/최종이체)
    window.__octBreakdown = function (P) {
      var sum = { profit: 0, platform: 0, card: 0, turn: 0, logistics: 0, final: 0, clients: 0 };
      var sd = state.sales[P]; if (!sd || sd.source !== "erp" || !sd.byClient) return sum;
      Object.keys(sd.byClient).forEach(function (k) {
        var a = clientView(k, P).amountOf(P), bd = a.breakdown;
        sum.profit += num(bd.profit); sum.platform += num(bd.platformFee); sum.card += num(bd.cardFee);
        sum.turn += num(bd.turnFee); sum.logistics += num(bd.logistics); sum.final += num(a.amount); sum.clients++;
      });
      return sum;
    };
  } catch (e) {}
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
