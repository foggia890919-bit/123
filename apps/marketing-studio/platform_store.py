"""Local single-process studio persistence and authentication."""
import contextlib
import hashlib
import hmac
import json
import secrets
import sqlite3
import time
import tempfile
import uuid
from pathlib import Path
from taxonomy import KINDS


COLLECTIONS = ("products sources insights plans messages assets reviews campaigns metrics jobs agents "
               "references learning uploads agent_runs").split() + ["knowledge_"+k for k in KINDS]
DEFAULTS = dict(budgetCap=100000, explorePercent=30, emergencyStop=False, maxJobsPerDay=100)


def uid():
    return uuid.uuid4().hex


def now():
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def password_hash(password, salt=None):
    require(isinstance(password, str) and 10 <= len(password) <= 256, "비밀번호는 10~256자로 입력하세요.")
    salt = salt or secrets.token_hex(16)
    key = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1)
    return salt + "." + key.hex()


class Transaction(sqlite3.Connection):
    """Track new files until the matching database transaction commits."""
    promoted: list


class Store:
    def __init__(self, directory):
        self.root = Path(directory).resolve()
        self.files = self.root / "files"
        self.files.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "studio.sqlite3"
        with self.db() as db:
            db.execute("PRAGMA journal_mode=WAL")
            for table in COLLECTIONS:
                db.execute(f'CREATE TABLE IF NOT EXISTS "{table}" (id TEXT PRIMARY KEY, data TEXT NOT NULL)')
            db.executescript("""
                CREATE TABLE IF NOT EXISTS staff(id TEXT PRIMARY KEY,name TEXT UNIQUE COLLATE NOCASE,password TEXT,role TEXT,active INTEGER);
                CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,staffId TEXT,csrf TEXT,expires REAL);
                CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY,data TEXT);
                CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,at TEXT,actor TEXT,action TEXT,record TEXT);
                CREATE TABLE IF NOT EXISTS requests(actor TEXT, token TEXT, fingerprint TEXT, response TEXT, PRIMARY KEY(actor,token));
                CREATE TABLE IF NOT EXISTS legacy_run_outbox(source_run_id TEXT PRIMARY KEY);
                CREATE TRIGGER IF NOT EXISTS enqueue_new_legacy_run AFTER INSERT ON agent_runs
                BEGIN
                    INSERT OR IGNORE INTO legacy_run_outbox(source_run_id) VALUES(NEW.id);
                END;
            """)

    @contextlib.contextmanager
    def db(self, write=False):
        db = sqlite3.connect(self.path, timeout=20, factory=Transaction)
        db.promoted = []
        db.row_factory = sqlite3.Row
        try:
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            for path in db.promoted:
                path.unlink(missing_ok=True)
            raise
        finally:
            db.close()

    def settings(self, db):
        row = db.execute("SELECT data FROM settings WHERE id=1").fetchone()
        return DEFAULTS | (json.loads(row[0]) if row else {})

    def audit(self, db, actor, action, record=""):
        db.execute("INSERT INTO audit(at,actor,action,record) VALUES(?,?,?,?)", (now(), actor, action, str(record)))

    def session(self, db, token):
        digest = hashlib.sha256(token.encode()).hexdigest()
        row = db.execute("""SELECT staff.id,staff.name,staff.role,sessions.csrf FROM sessions
            JOIN staff ON staff.id=sessions.staffId WHERE token=? AND expires>? AND active=1""",
                         (digest, time.time())).fetchone()
        return dict(row) if row else None

    def authenticate(self, db, name, password, setup=False):
        require(isinstance(name, str) and 1 <= len(name.strip()) <= 80, "직원 이름을 확인하세요.")
        name = name.strip()
        if setup:
            require(not db.execute("SELECT 1 FROM staff LIMIT 1").fetchone(), "초기 설정이 완료되었습니다.")
            db.execute("INSERT INTO staff VALUES(?,?,?,?,1)", (uid(), name, password_hash(password), "admin"))
        row = db.execute("SELECT * FROM staff WHERE name=? AND active=1", (name,)).fetchone()
        if not row or not isinstance(password,str) or not 10 <= len(password) <= 256 or not hmac.compare_digest(
                password_hash(password, row["password"].split(".")[0]), row["password"]):
            raise PermissionError("이름 또는 비밀번호를 확인하세요.")
        token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        db.execute("DELETE FROM sessions WHERE expires<=?", (time.time(),))
        db.execute("INSERT INTO sessions VALUES(?,?,?,?)", (hashlib.sha256(token.encode()).hexdigest(), row["id"], csrf, time.time()+43200))
        self.audit(db, row["name"], "setup" if setup else "login")
        return token, csrf, {k: row[k] for k in ("id","name","role")}

    def list(self, db, collection):
        require(collection in COLLECTIONS, "알 수 없는 데이터 유형입니다.")
        return [json.loads(row[0]) for row in db.execute(f'SELECT data FROM "{collection}" ORDER BY rowid')]

    def save(self, db, collection, row):
        require(collection in COLLECTIONS, "알 수 없는 데이터 유형입니다.")
        db.execute(f'INSERT INTO "{collection}" VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
                   (row["id"], encode(row)))


class Context:
    """Stage a complete engine run and reject competing edits at commit time."""
    def __init__(self, store, user, progress=lambda p: None):
        self.store, self.user, self.progress, self.files = store, user, progress, store.files
        with store.db() as db:
            self.settings = store.settings(db)
        self.rows, self.original, self.dirty = {}, {}, {}
        self._staging = None

    @property
    def output_dir(self):
        if self._staging is None:
            self._staging = tempfile.TemporaryDirectory(dir=self.store.root, prefix="stage-")
        return Path(self._staging.name)

    def close(self):
        if self._staging is not None:
            self._staging.cleanup()

    def list(self, collection):
        if collection not in self.rows:
            with self.store.db() as db:
                rows = self.store.list(db, collection)
            self.rows[collection] = {x["id"]: x for x in rows}
            self.original[collection] = {x["id"]: encode(x) for x in rows}
        return list(self.rows[collection].values())

    def add(self, collection, data):
        self.list(collection)
        row = {"createdAt": now(), **data}
        row.setdefault("id", uid())
        require(row["id"] not in self.rows[collection], "중복 식별자입니다.")
        self.rows[collection][row["id"]] = row
        self.dirty[collection,row["id"]] = row
        return row

    def update(self, collection, id, changes):
        self.list(collection)
        old = self.rows[collection].get(id)
        require(old is not None, "대상을 찾을 수 없습니다.")
        row = old | changes | {"id": id, "updatedAt": now()}
        self.rows[collection][id] = row
        self.dirty[collection,id] = row
        if collection=="sources" and (old.get("text"),old.get("rightsConfirmed"))!=(row.get("text"),row.get("rightsConfirmed")):
            for asset in self.list("assets"):
                if id in asset.get("sourceIds",[]):
                    self.update("assets",asset["id"],{"status":"stale","invalidatedAt":now()})
        if collection == "messages" and old.get("version") != row.get("version"):
            for asset in self.list("assets"):
                if asset.get("messageId")==id:
                    self.update("assets",asset["id"],{"status":"stale","invalidatedAt":now()})
        if collection == "assets" and row.get("status") != "approved":
            for campaign in self.list("campaigns"):
                if campaign.get("assetId")==id and campaign.get("status")!="stale":
                    self.update("campaigns",campaign["id"],{"status":"stale"})
        return row

    def commit(self, db):
        for (collection,id), row in self.dirty.items():
            if collection=="assets" and self.original[collection].get(id) is None:
                for table,ids in (("messages",[row.get("messageId")]),("sources",row.get("sourceIds",[]))):
                    for dependency in filter(None,ids):
                        data=db.execute(f'SELECT data FROM "{table}" WHERE id=?',(dependency,)).fetchone()
                        require(data and data[0]==self.original.get(table,{}).get(dependency),"제작 도중 메시지 또는 근거가 변경되었습니다.")
            current = db.execute(f'SELECT data FROM "{collection}" WHERE id=?',(id,)).fetchone()
            require((current[0] if current else None) == self.original[collection].get(id), "동시에 변경되었습니다. 다시 시도하세요.")
            self.store.save(db,collection,row)
        if self._staging:
            for path in self.output_dir.iterdir():
                require(path.is_file() and not path.is_symlink(), "잘못된 출력 경로입니다.")
                require(not (self.files/path.name).exists(), "출력 파일명이 중복되었습니다.")
                destination=self.files/path.name
                path.replace(destination)
                db.promoted.append(destination)
            self.close()
