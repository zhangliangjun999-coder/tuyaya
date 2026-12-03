"""Accounts, sessions, project grants and quota reservations."""
import hashlib
import hmac
import re
import secrets
import sqlite3
import time
from contextlib import closing, contextmanager
from http.cookies import CookieError, SimpleCookie

COOKIE = 'dashuai_session'
SESSION_TTL = 7 * 86400

class Accounts:
    def __init__(self, directory):
        self.db_path = directory / 'accounts.sqlite3'
        directory.mkdir(parents=True, exist_ok=True)
        with self.db() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL,
                    salt TEXT NOT NULL, password TEXT NOT NULL,
                    role TEXT NOT NULL CHECK(role IN ('admin','client')), quota INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS grants (
                    project_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
                    access TEXT NOT NULL CHECK(access IN ('viewer','editor')), PRIMARY KEY(project_id,user_id)
                );
                CREATE TABLE IF NOT EXISTS project_assets (
                    asset_id TEXT PRIMARY KEY, project_id TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS charges (
                    request_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), project_id TEXT NOT NULL,
                    signature TEXT NOT NULL, operation TEXT NOT NULL, description TEXT NOT NULL,
                    quoted INTEGER NOT NULL, reserved INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0,
                    state TEXT NOT NULL, task_id TEXT, created INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS charges_project ON charges(project_id);
                CREATE INDEX IF NOT EXISTS charges_task ON charges(task_id);
            """)

    @contextmanager
    def db(self):
        with closing(sqlite3.connect(self.db_path, timeout=10)) as db:
            db.row_factory=sqlite3.Row
            db.execute('PRAGMA foreign_keys=ON')
            with db:
                yield db

    def initialized(self):
        with self.db() as db:
            return bool(db.execute('SELECT 1 FROM users LIMIT 1').fetchone())

    def create(self,name,password,role='client',quota=0,first=False):
        name=name.strip()
        if not re.fullmatch(r'[\w .@-]{3,48}',name):
            raise ValueError('账号须为 3–48 个字，可用中英文、数字、空格、点、横线和 @。')
        if not 10<=len(password)<=128:
            raise ValueError('密码须为 10–128 个字符。')
        if type(quota) is not int or not 0<=quota<=10**9:
            raise ValueError('额度须为 0 至 10 亿之间的整数 Token。')
        salt=secrets.token_hex(16)
        hashed=self.hash_password(password,salt)
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            if first and db.execute('SELECT 1 FROM users LIMIT 1').fetchone():
                raise ValueError('管理员已经初始化。')
            try:
                db.execute('INSERT INTO users VALUES(?,?,?,?,?,?)',
                           (secrets.token_hex(16),name,salt,hashed,role,quota))
            except sqlite3.IntegrityError:
                raise ValueError('账号已存在。') from None
        return self.sign_in(name,password) if first else self.users()

    @staticmethod
    def hash_password(password,salt):
        return hashlib.scrypt(password.encode(),salt=bytes.fromhex(salt),n=16384,r=8,p=1).hex()

    def sign_in(self,name,password):
        with self.db() as db:
            user=db.execute('SELECT * FROM users WHERE name=?',(name.strip(),)).fetchone()
            digest=self.hash_password(password[:128],user['salt'] if user else '0'*32)
            if not user or not hmac.compare_digest(user['password'],digest):
                raise ValueError('账号或密码错误。')
            token=secrets.token_urlsafe(32)
            db.execute('DELETE FROM sessions WHERE expires<=?',(int(time.time()),))
            db.execute('INSERT INTO sessions VALUES(?,?,?)',(self.digest(token),user['id'],int(time.time())+SESSION_TTL))
            return token

    @staticmethod
    def digest(token):
        return hashlib.sha256(token.encode()).hexdigest()

    def token(self,raw):
        try:
            cookie=SimpleCookie(raw or '')
            return cookie[COOKIE].value if COOKIE in cookie else ''
        except CookieError:
            return ''

    def session(self,raw):
        token=self.token(raw)
        if not token:
            return None
        with self.db() as db:
            entry=db.execute("""SELECT u.id,u.name,u.role,u.quota FROM sessions s JOIN users u ON u.id=s.user_id
                              WHERE s.digest=? AND s.expires>?""",(self.digest(token),int(time.time()))).fetchone()
            return dict(entry) if entry else None

    def logout(self,raw):
        token=self.token(raw)
        if token:
            with self.db() as db:
                db.execute('DELETE FROM sessions WHERE digest=?',(self.digest(token),))

    def users(self):
        with self.db() as db:
            return [dict(row) for row in db.execute("""SELECT u.id,u.name,u.role,u.quota,
                COALESCE(SUM(c.consumed),0) consumed,COALESCE(SUM(c.reserved),0) reserved
                FROM users u LEFT JOIN charges c ON u.id=c.user_id GROUP BY u.id ORDER BY u.name""")]

    def set_quota(self,user_id,quota):
        if type(quota) is not int or not 0<=quota<=10**9:
            raise ValueError('请输入有效的整数 Token 额度。')
        with self.db() as db:
            result=db.execute("UPDATE users SET quota=? WHERE id=? AND role='client'",(quota,user_id))
            if not result.rowcount:
                raise ValueError('找不到客户账号。')
        return self.users()

    def access(self,user,project):
        if user['role']=='admin' or project.get('ownerId')==user['id']:
            return 'owner'
        with self.db() as db:
            row=db.execute('SELECT access FROM grants WHERE project_id=? AND user_id=?',
                           (project['id'],user['id'])).fetchone()
            return row['access'] if row else None

    def project_grants(self,project_id):
        with self.db() as db:
            return [dict(row) for row in db.execute('SELECT user_id,name,access FROM grants JOIN users ON users.id=grants.user_id WHERE project_id=?',(project_id,))]

    def set_grant(self,project_id,user_id,access):
        if access not in ('viewer','editor',''):
            raise ValueError('权限只能为查看或编辑。')
        with self.db() as db:
            if not db.execute("SELECT 1 FROM users WHERE id=? AND role='client'",(user_id,)).fetchone():
                raise ValueError('找不到客户账号。')
            if access:
                db.execute('INSERT OR REPLACE INTO grants VALUES(?,?,?)',(project_id,user_id,access))
            else:
                db.execute('DELETE FROM grants WHERE project_id=? AND user_id=?',(project_id,user_id))
        return self.project_grants(project_id)

    def register_asset(self,project_id,asset_id):
        with self.db() as db:
            db.execute('INSERT OR IGNORE INTO project_assets VALUES(?,?)',(asset_id,project_id))

    def owns_assets(self,project_id,asset_ids):
        if not isinstance(asset_ids,list) or len(asset_ids)>30:
            return False
        with self.db() as db:
            return all(isinstance(asset_id,str) and db.execute(
                'SELECT 1 FROM project_assets WHERE project_id=? AND asset_id=?',
                (project_id,asset_id)).fetchone() for asset_id in asset_ids)

    def reserve(self,request_id,user,project_id,signature,operation,description,amount):
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            old=db.execute('SELECT * FROM charges WHERE request_id=?',(request_id,)).fetchone()
            if old:
                if (old['user_id'],old['project_id'],old['signature'])!=(user['id'],project_id,signature):
                    raise ValueError('该请求编号已用于其他内容。')
                return False
            row=db.execute("""SELECT quota,COALESCE(SUM(consumed+reserved),0) used
                           FROM users LEFT JOIN charges ON users.id=user_id WHERE users.id=?""",
                           (user['id'],)).fetchone()
            if user['role']!='admin' and row['used']+amount>row['quota']:
                raise ValueError('客户 Token 额度不足，请联系管理员调整。')
            db.execute("""INSERT INTO charges(request_id,user_id,project_id,signature,operation,
                           description,quoted,reserved,state,created) VALUES(?,?,?,?,?,?,?,?,'submitting',?)""",
                       (request_id,user['id'],project_id,signature,operation,description[:7000],amount,amount,int(time.time())))
            return True

    def outstanding(self):
        with self.db() as db:
            return [dict(row) for row in db.execute("""SELECT request_id,project_id FROM charges WHERE task_id IS NULL
                      AND state='submitting' ORDER BY created LIMIT 4""")]

    def reconcile(self,task,request_id=None):
        task_id=task.get('task_id')
        if not task_id:
            return
        state=task.get('state') or 'pending'
        credits=task.get('credits') or {}
        reserved=credits.get('reserved')
        consumed=credits.get('consumed')
        with self.db() as db:
            if request_id:
                db.execute('UPDATE charges SET task_id=? WHERE request_id=?',(task_id,request_id))
            db.execute("""UPDATE charges SET state=?,reserved=COALESCE(?,reserved),consumed=COALESCE(?,consumed)
                        WHERE task_id=? AND state NOT IN ('completed','failed','cancelled')""",
                       (state,reserved if type(reserved) is int and reserved>=0 else None,
                        consumed if type(consumed) is int and consumed>=0 else None,task_id))

    def reject(self,request_id):
        with self.db() as db:
            db.execute("UPDATE charges SET state='failed',reserved=0 WHERE request_id=? AND task_id IS NULL",(request_id,))

    def find(self,request_id=None,task_id=None):
        with self.db() as db:
            result=db.execute('SELECT * FROM charges WHERE request_id=? OR task_id=?',(request_id,task_id)).fetchone()
            return dict(result) if result else None

    def statistics(self,project_id):
        with self.db() as db:
            return [dict(row) for row in db.execute("""SELECT request_id,task_id,operation,quoted,reserved,consumed,state,created
                            FROM charges WHERE project_id=? ORDER BY created DESC""",(project_id,))]
