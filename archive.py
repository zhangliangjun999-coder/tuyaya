"""Local media archive and searchable task index."""
import os
import re
import sqlite3
import time
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4

FORMATS = {'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'video/mp4': '.mp4',
           'video/webm': '.webm'}

class MediaArchive:
    def __init__(self, data_dir):
        self.directory = data_dir / 'media'
        self.directory.mkdir(parents=True, exist_ok=True)
        self.database = data_dir / 'media.sqlite3'
        with self.connect() as db:
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript("""
                CREATE TABLE IF NOT EXISTS media (
                    task_id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL DEFAULT '',
                    project_title TEXT NOT NULL DEFAULT '',
                    label TEXT NOT NULL DEFAULT '',
                    episode_id TEXT NOT NULL DEFAULT '',
                    shot_id TEXT NOT NULL DEFAULT '',
                    asset_id TEXT NOT NULL DEFAULT '',
                    state TEXT NOT NULL DEFAULT 'pending',
                    mime TEXT,
                    bytes INTEGER,
                    file TEXT,
                    saved_at INTEGER,
                    next_check INTEGER NOT NULL DEFAULT 0,
                    error TEXT
                );
                CREATE INDEX IF NOT EXISTS media_search ON media(project_id, saved_at);
                CREATE INDEX IF NOT EXISTS media_queue ON media(next_check, state) WHERE file IS NULL;
            """)

    @contextmanager
    def connect(self):
        with closing(sqlite3.connect(self.database, timeout=10)) as db:
            db.row_factory = sqlite3.Row
            with db:
                yield db

    def register(self, task_id, state='pending', project=None, job=None):
        project, job = project or {}, job or {}
        with self.connect() as db:
            db.execute("""
                INSERT INTO media(task_id,state,project_id,project_title,label,episode_id,shot_id,asset_id)
                VALUES(?,?,?,?,?,?,?,?)
                ON CONFLICT(task_id) DO UPDATE SET
                    state=CASE WHEN media.state IN ('completed','failed','cancelled') OR excluded.state='submitting'
                         THEN media.state ELSE excluded.state END,
                    project_id=COALESCE(NULLIF(excluded.project_id,''),media.project_id),
                    project_title=COALESCE(NULLIF(excluded.project_title,''),media.project_title),
                    label=COALESCE(NULLIF(excluded.label,''),media.label),
                    episode_id=COALESCE(NULLIF(excluded.episode_id,''),media.episode_id),
                    shot_id=COALESCE(NULLIF(excluded.shot_id,''),media.shot_id),
                    asset_id=COALESCE(NULLIF(excluded.asset_id,''),media.asset_id)
                """, (task_id,state,project.get('id') or '',project.get('title') or '',job.get('label') or '',
                      job.get('episodeId') or '',job.get('shotId') or '',job.get('assetTarget') or ''))

    def get(self, task_id):
        with self.connect() as db:
            row = db.execute('SELECT * FROM media WHERE task_id=?', (task_id,)).fetchone()
        return dict(row) if row else None

    def due(self, limit=3):
        with self.connect() as db:
            rows = db.execute("""SELECT task_id,state FROM media WHERE file IS NULL
                                AND state NOT IN ('failed','cancelled') AND next_check<=?
                                ORDER BY next_check, task_id LIMIT ?""", (int(time.time()), limit)).fetchall()
        return [dict(row) for row in rows]

    def defer(self, task_id, seconds=15, error=None):
        with self.connect() as db:
            db.execute('UPDATE media SET next_check=?,error=? WHERE task_id=?',
                       (int(time.time())+seconds,error,task_id))

    def save(self, task_id, mime, source, expected=None):
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', task_id):
            raise ValueError('素材编号无效。')
        extension = FORMATS.get(mime)
        if not extension:
            raise ValueError('远端结果不是受支持的图片或视频。')
        if not self.get(task_id):
            self.register(task_id, 'completed')
        file_name = task_id + extension
        target = self.directory / file_name
        temp = self.directory / (uuid4().hex + '.part')
        try:
            with temp.open('wb') as out:
                while chunk := source.read(1024 * 1024):
                    out.write(chunk)
            size = temp.stat().st_size
            if not size or expected is not None and size != expected:
                raise ValueError('素材下载不完整。')
            os.replace(temp, target)
            with self.connect() as db:
                db.execute("""UPDATE media SET file=?,mime=?,bytes=?,saved_at=?,state='completed',error=NULL
                              WHERE task_id=?""", (file_name,mime,size,int(time.time()),task_id))
        finally:
            temp.unlink(missing_ok=True)
        return self.get(task_id)

    def items(self, project_id='', query='', kind='', allowed=None):
        term = '%' + query.replace('\\','\\\\').replace('%','\\%').replace('_','\\_') + '%'
        if allowed is not None and not allowed:
            return []
        scope = '' if allowed is None else ' AND project_id IN (' + ','.join('?' for _ in allowed) + ')'
        with self.connect() as db:
            rows = db.execute("""
                SELECT task_id,project_id,project_title,label,episode_id,shot_id,asset_id,state,mime,bytes,
                       saved_at,error FROM media
                WHERE (?='' OR project_id=?)
                  AND (label LIKE ? ESCAPE '\\' OR project_title LIKE ? ESCAPE '\\' OR task_id LIKE ? ESCAPE '\\')
                  AND (?='' OR mime LIKE ?)
            """+scope+' ORDER BY saved_at DESC, rowid DESC LIMIT 200',
               (project_id,project_id,term,term,term,kind,kind+'/%',*(allowed or []))).fetchall()
        entries = []
        for row in rows:
            item = dict(row)
            if item['saved_at']:
                item['url'] = '/api/media/' + item['task_id']
            entries.append(item)
        return entries
