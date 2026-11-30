// 원내 수금·정산 — 원본 vanilla 앱이 기대하는 window.claude 어댑터.
// 원본이 쓰는 메서드만 구현한다:
//   claude.use("db")        -> Firestore 유사 문서/컬렉션 API (경로 평탄화하여 KMD API 호출)
//   claude.use("user")      -> { canEdit() }  (페이지가 이미 ADMIN 전용이므로 항상 true)
//   claude.use("downloads") -> { save() }      (Blob + a[download] 로 실제 다운로드)
//
// onSnapshot 은 실시간 구독 대신 "초기 1회 조회 + 저장 후 재조회"로 대체.
// 쓰기(set/update/delete) 후 등록된 구독을 다시 조회해 화면을 갱신한다.
// 다량 저장(입출금 월별 ~80개)은 batchSet 으로 일괄 저장 + 진행 표시.

const BASE = "/api/inhouse-settlement/docs";

// batchSet 1회 요청 상한 (API 서버 한도보다 보수적으로).
const BATCH_MAX_OPS = 25;
const BATCH_MAX_BYTES = 3_000_000;

type DocData = unknown;

interface DocSnap {
  exists: boolean;
  id: string;
  data(): DocData;
}
interface QuerySnap {
  docs: DocSnap[];
  forEach(cb: (d: DocSnap) => void): void;
}
type DocCb = (snap: DocSnap) => void;
type QueryCb = (snap: QuerySnap) => void;
type ErrCb = (err: unknown) => void;

interface DocRef {
  get(): Promise<DocSnap>;
  set(data: DocData): Promise<void>;
  update(data: DocData): Promise<void>;
  delete(): Promise<void>;
  collection(name: string): CollRef;
  onSnapshot(cb: DocCb, errCb?: ErrCb): () => void;
}
interface CollRef {
  doc(id: string): DocRef;
  get(): Promise<QuerySnap>;
  onSnapshot(cb: QueryCb, errCb?: ErrCb): () => void;
}

type Sub =
  | { type: "doc"; path: string; cb: DocCb; errCb?: ErrCb }
  | { type: "coll"; path: string; cb: QueryCb; errCb?: ErrCb };

interface BatchOp { path: string; data: DocData }

const JSON_HEADERS = { "Content-Type": "application/json" };

export interface ClaudeAdapter {
  claude: { use(name: string): unknown };
  dispose(): void;
}

export function createClaudeAdapter(): ClaudeAdapter {
  let disposed = false;
  const subs = new Set<Sub>();

  /* ---------- HTTP ---------- */
  async function apiGetDoc(path: string): Promise<{ exists: boolean; data: DocData }> {
    const r = await fetch(`${BASE}?path=${encodeURIComponent(path)}`, { credentials: "same-origin" });
    if (!r.ok) throw new Error(`조회 실패(${r.status})`);
    return (await r.json()) as { exists: boolean; data: DocData };
  }
  async function apiGetChildren(prefix: string): Promise<Array<{ id: string; data: DocData }>> {
    const r = await fetch(`${BASE}?prefix=${encodeURIComponent(prefix)}`, { credentials: "same-origin" });
    if (!r.ok) throw new Error(`조회 실패(${r.status})`);
    const j = (await r.json()) as { docs?: Array<{ id: string; data: DocData }> };
    return j.docs ?? [];
  }
  async function apiWrite(method: "PUT" | "PATCH", path: string, data: DocData): Promise<void> {
    const r = await fetch(BASE, {
      method, headers: JSON_HEADERS, credentials: "same-origin",
      body: JSON.stringify({ path, data }),
    });
    if (!r.ok) throw new Error(`저장 실패(${r.status})`);
  }
  async function apiDelete(path: string): Promise<void> {
    const r = await fetch(`${BASE}?path=${encodeURIComponent(path)}`, { method: "DELETE", credentials: "same-origin" });
    if (!r.ok) throw new Error(`삭제 실패(${r.status})`);
  }

  /* ---------- snapshot 생성 ---------- */
  function makeDocSnap(fullPath: string, exists: boolean, data: DocData): DocSnap {
    const id = fullPath.split("/").pop() ?? fullPath;
    return { exists, id, data: () => data };
  }
  function makeQuerySnap(children: Array<{ id: string; data: DocData }>): QuerySnap {
    const docs: DocSnap[] = children.map((c) => ({ exists: true, id: c.id, data: () => c.data }));
    return { docs, forEach: (cb) => docs.forEach(cb) };
  }

  /* ---------- 저장 후 재조회 (onSnapshot 대체) ---------- */
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleRefresh() {
    if (disposed || refreshTimer) return;
    refreshTimer = setTimeout(() => { refreshTimer = null; void refreshAll(); }, 120);
  }
  async function refreshAll() {
    for (const sub of Array.from(subs)) {
      if (disposed) return;
      try {
        if (sub.type === "doc") {
          const s = await apiGetDoc(sub.path);
          if (!disposed) sub.cb(makeDocSnap(sub.path, s.exists, s.data));
        } else {
          const docs = await apiGetChildren(sub.path);
          if (!disposed) sub.cb(makeQuerySnap(docs));
        }
      } catch (e) {
        if (sub.errCb) sub.errCb(e);
      }
    }
  }

  /* ---------- refs ---------- */
  function docRef(path: string): DocRef {
    return {
      async get() {
        const s = await apiGetDoc(path);
        return makeDocSnap(path, s.exists, s.data);
      },
      async set(data) { await apiWrite("PUT", path, data); scheduleRefresh(); },
      async update(data) { await apiWrite("PATCH", path, data); scheduleRefresh(); },
      async delete() { await apiDelete(path); scheduleRefresh(); },
      collection(name) { return collRef(`${path}/${name}`); },
      onSnapshot(cb, errCb) {
        const sub: Sub = { type: "doc", path, cb, errCb };
        subs.add(sub);
        apiGetDoc(path)
          .then((s) => { if (!disposed) cb(makeDocSnap(path, s.exists, s.data)); })
          .catch((e) => { if (errCb) errCb(e); });
        return () => subs.delete(sub);
      },
    };
  }
  function collRef(path: string): CollRef {
    return {
      doc(id) { return docRef(`${path}/${id}`); },
      async get() { return makeQuerySnap(await apiGetChildren(path)); },
      onSnapshot(cb, errCb) {
        const sub: Sub = { type: "coll", path, cb, errCb };
        subs.add(sub);
        apiGetChildren(path)
          .then((docs) => { if (!disposed) cb(makeQuerySnap(docs)); })
          .catch((e) => { if (errCb) errCb(e); });
        return () => subs.delete(sub);
      },
    };
  }

  /* ---------- 일괄 저장 + 진행 표시 ---------- */
  function chunkOps(ops: BatchOp[]): BatchOp[][] {
    const groups: BatchOp[][] = [];
    let cur: BatchOp[] = [];
    let curBytes = 0;
    for (const op of ops) {
      let bytes = 0;
      try { bytes = new Blob([JSON.stringify(op.data ?? null)]).size; } catch { bytes = 0; }
      if (cur.length > 0 && (cur.length >= BATCH_MAX_OPS || curBytes + bytes > BATCH_MAX_BYTES)) {
        groups.push(cur); cur = []; curBytes = 0;
      }
      cur.push(op); curBytes += bytes;
    }
    if (cur.length) groups.push(cur);
    return groups;
  }

  async function batchSet(ops: BatchOp[], onProgress?: (done: number, total: number) => void): Promise<void> {
    if (!ops || !ops.length) return;
    const groups = chunkOps(ops);
    const total = ops.length;
    let done = 0;
    showProgress(0, total, false);
    try {
      for (const g of groups) {
        if (disposed) return;
        const r = await fetch(`${BASE}/batch`, {
          method: "POST", headers: JSON_HEADERS, credentials: "same-origin",
          body: JSON.stringify({ ops: g }),
        });
        if (!r.ok) {
          const t = await r.text().catch(() => "");
          throw new Error(`일괄 저장 실패(${r.status}) ${t.slice(0, 160)}`);
        }
        done += g.length;
        showProgress(done, total, false);
        if (onProgress) onProgress(done, total);
      }
    } catch (e) {
      showProgress(done, total, true, e);
      throw e;
    } finally {
      scheduleRefresh();
      window.setTimeout(hideProgress, 1200);
    }
  }

  /* ---------- 진행 토스트 ---------- */
  let progressEl: HTMLDivElement | null = null;
  function showProgress(done: number, total: number, isErr: boolean, err?: unknown) {
    if (disposed || typeof document === "undefined") return;
    if (!progressEl) {
      progressEl = document.createElement("div");
      progressEl.className = "ihs-progress";
      const label = document.createElement("span");
      label.setAttribute("data-role", "label");
      const bar = document.createElement("div");
      bar.className = "bar";
      const fill = document.createElement("i");
      bar.appendChild(fill);
      progressEl.appendChild(label);
      progressEl.appendChild(bar);
      document.body.appendChild(progressEl);
    }
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    const label = progressEl.querySelector('[data-role="label"]') as HTMLElement | null;
    const fill = progressEl.querySelector(".bar > i") as HTMLElement | null;
    if (isErr) {
      progressEl.classList.add("err");
      if (label) label.textContent = `저장 실패 (${done}/${total})` + (err ? " — " + String((err as Error).message ?? err).slice(0, 80) : "");
    } else {
      progressEl.classList.remove("err");
      if (label) label.textContent = done >= total ? `저장 완료 (${total})` : `저장 중… ${done}/${total}`;
    }
    if (fill) fill.style.width = `${pct}%`;
  }
  function hideProgress() {
    if (progressEl && progressEl.parentNode && !progressEl.classList.contains("err")) {
      progressEl.parentNode.removeChild(progressEl);
      progressEl = null;
    }
  }

  /* ---------- downloads (Blob) ---------- */
  function blobSave(opts: { filename?: string; data?: BlobPart; mimeType?: string }): void {
    const { filename, data, mimeType } = opts || {};
    const blob = new Blob([data ?? ""], { type: mimeType || "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename || "download";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const db = {
    doc: (path: string) => docRef(path),
    collection: (path: string) => collRef(path),
    batchSet,
  };
  const user = { canEdit: async () => true };
  const downloads = { save: blobSave };

  function dispose() {
    disposed = true;
    subs.clear();
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    if (progressEl && progressEl.parentNode) progressEl.parentNode.removeChild(progressEl);
    progressEl = null;
  }

  return {
    claude: {
      use(name: string) {
        if (name === "db") return db;
        if (name === "user") return user;
        if (name === "downloads") return downloads;
        return null;
      },
    },
    dispose,
  };
}
