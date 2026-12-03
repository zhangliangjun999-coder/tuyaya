import base64
import hashlib
import logging
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import threading
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from xml.etree import ElementTree

from archive import MediaArchive
from key_store import load_key, save_key
from accounts import Accounts, COOKIE, SESSION_TTL

ROOT = Path(__file__).resolve().parent
STATE = ROOT / 'data' / 'projects.json'
API = 'https://haoliangai.app/api/v1'
LOCK = threading.Lock()
API_KEY = os.environ.get('HAOLIANG_API_KEY', '').strip()
VIDEO_SECONDS = 5
VIDEO_SIZE = '768p'
ID = re.compile(r'^[A-Za-z0-9_-]{1,100}$')
ARCHIVE = None
ACCOUNTS = None


def sync_projects(projects):
    for project in projects:
        for job in project.get('jobs', []):
            task_id = job.get('taskId', '')
            if isinstance(task_id,str) and ID.fullmatch(task_id):
                ARCHIVE.register(task_id,job.get('state') or 'pending',project,job)

def remember_response(status, data, request_id=None):
    if status not in (200,201,202) or not isinstance(data,dict):
        return
    task = data.get('task') or (data.get('response') or {}).get('task') or {}
    task_id = task.get('task_id', '')
    if not isinstance(task_id,str) or not ID.fullmatch(task_id):
        return
    project = job = None
    if request_id:
        with LOCK:
            records = json.loads(STATE.read_text(encoding='utf-8')) if STATE.exists() else []
        for entry in records:
            match = next((item for item in entry.get('jobs',[]) if item.get('id') == request_id), None)
            if match:
                project,job = entry,match
                break
    charge=ACCOUNTS.find(request_id=request_id,task_id=task_id) if ACCOUNTS else None
    if charge and not project:
        with LOCK:
            project=next((p for p in load_projects() if p['id']==charge['project_id']),None)
    ARCHIVE.register(task_id,task.get('state') or 'pending',project,job)
    if ACCOUNTS:
        ACCOUNTS.reconcile(task,request_id)

def archive_task(item):
    task_id = item['task_id']
    ARCHIVE.defer(task_id)
    try:
        if item['state'] != 'completed':
            status, result, _ = request_api('/tasks/' + task_id)
            remember_response(status,result)
            if status != 200:
                ARCHIVE.defer(task_id,60,result.get('error',{}).get('message','状态查询失败。'))
                return
            if result.get('task',{}).get('state') != 'completed':
                return
        request = Request(API + '/tasks/' + task_id + '/content',
                          headers={'Authorization':'Bearer ' + API_KEY})
        with urlopen(request,timeout=60) as response:
            mime = response.headers.get_content_type()
            length = response.headers.get('Content-Length')
            ARCHIVE.save(task_id,mime,response,int(length) if length else None)
    except HTTPError as error:
        ARCHIVE.defer(task_id,120,f'远端暂未返回可保存的文件（HTTP {error.code}）。')
        error.close()
    except (OSError,ValueError,sqlite3.Error) as error:
        logging.warning('素材归档重试 %s %s',task_id,error)
        ARCHIVE.defer(task_id,60,'保存未完成，后台将重试。')

def load_projects():
    return json.loads(STATE.read_text(encoding='utf-8')) if STATE.exists() else []

def store_projects(projects):
    STATE.parent.mkdir(exist_ok=True)
    temp = STATE.with_suffix('.tmp')
    temp.write_text(json.dumps(projects,ensure_ascii=False,indent=2),encoding='utf-8')
    temp.replace(STATE)

def recover_submissions():
    for item in ACCOUNTS.outstanding():
        rid=item['request_id']
        status,result,_=request_api('/requests/'+rid)
        remember_response(status,result,rid)
        if status==200:
            task=result.get('task') or (result.get('response') or {}).get('task') or {}
            if task.get('task_id'):
                with LOCK:
                    projects=load_projects()
                    project=next((p for p in projects if p['id']==item['project_id']),None)
                    job=next((j for j in (project or {}).get('jobs',[]) if j.get('id')==rid),None)
                    if job and not job.get('taskId'):
                        job.update(taskId=task['task_id'],state=task.get('state','pending'))
                        store_projects(projects)

def archive_loop():
    with ThreadPoolExecutor(max_workers=4) as pool:
        running = {}
        recovery=None
        last=0
        while True:
            for task_id, future in list(running.items()):
                if future.done():
                    error = future.exception()
                    if error:
                        logging.warning('素材归档任务 %s 失败：%s',task_id,error)
                    del running[task_id]
            if API_KEY and time.monotonic()-last>45 and (not recovery or recovery.done()):
                recovery=pool.submit(recover_submissions)
                last=time.monotonic()
            if API_KEY and len(running)<3:
                for item in ARCHIVE.due(6):
                    task_id=item['task_id']
                    if task_id not in running:
                        running[task_id]=pool.submit(archive_task,item)
                    if len(running)==3:
                        break
            time.sleep(4)

def request_api(path, payload=None, request_id=None, key_override=None):
    key = API_KEY if key_override is None else key_override
    if not key:
        return 503, {'error': {'message': '浩量尚未连接，请由管理员在工作台配置 API Key。'}}, 'application/json'
    headers = {'Authorization': 'Bearer ' + key}
    if payload is not None:
        headers['Content-Type'] = 'application/json'
    if request_id:
        headers['Idempotency-Key'] = request_id
    request = Request(API + path, headers=headers,
                      data=None if payload is None else json.dumps(payload).encode())
    try:
        response = urlopen(request, timeout=60)
    except HTTPError as error:
        response = error
    except (URLError, TimeoutError):
        return 502, {'error': {'message': '浩量请求超时或网络不可用。若已提交，请查询原请求。'}}, 'application/json'
    with response:
        kind = response.headers.get_content_type()
        if kind == 'application/json':
            return response.status, json.load(response), kind
        if 'content' in path and response.status == 200:
            return response.status, response.read(), kind
        return 502, {'error': {'message': '浩量返回了非预期响应。'}}, 'application/json'

def read_script(body):
    raw = base64.b64decode(body['data'], validate=True)
    if len(raw) > 10 * 1024 * 1024:
        raise ValueError('剧本文件最大 10 MB。')
    if body['name'].lower().endswith('.txt'):
        for encoding in ('utf-8-sig', 'gb18030'):
            try:
                return raw.decode(encoding)
            except UnicodeError:
                continue
        raise ValueError('无法识别 TXT 编码。')
    if not body['name'].lower().endswith('.docx'):
        raise ValueError('请选择 TXT 或 DOCX 文件。')
    with zipfile.ZipFile(BytesIO(raw)) as archive:
        part = archive.getinfo('word/document.xml')
        if part.file_size > 20 * 1024 * 1024:
            raise ValueError('DOCX 正文过大。')
        root = ElementTree.fromstring(archive.read(part))
    ns = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
    return '\n'.join(''.join(t.text or '' for t in p.findall('.//w:t', ns))
                     for p in root.findall('.//w:p', ns))

class Handler(BaseHTTPRequestHandler):
    def send_data(self, status, data, kind='application/json', cookie=None):
        body = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Cache-Control', 'no-store')
        if cookie: self.send_header('Set-Cookie',cookie)
        self.end_headers()
        self.wfile.write(body)

    def local_host(self):
        return self.headers.get('Host') in (f'127.0.0.1:{self.server.server_port}',
                                            f'localhost:{self.server.server_port}')

    def do_GET(self):
        if not self.local_host():
            return self.send_data(403, {'error': {'message': '请通过本机地址打开工作台。'}})
        try:
            self.get_route()
        except (OSError, ValueError) as error:
            self.send_data(500, {'error': {'message': str(error)}})

    def user(self):
        return ACCOUNTS.session(self.headers.get('Cookie'))

    def deny(self,message='没有执行此操作的权限。',code=403):
        return self.send_data(code,{'error':{'message':message}})

    def project(self,project_id):
        with LOCK:
            return next((p for p in load_projects() if p['id']==project_id),None)

    def can_read_task(self,user,task_id):
        local=ARCHIVE.get(task_id)
        charge=ACCOUNTS.find(task_id=task_id)
        project_id=(local or {}).get('project_id') or (charge or {}).get('project_id')
        project=self.project(project_id) if project_id else None
        return bool(project and ACCOUNTS.access(user,project))

    def get_route(self):
        parsed=urlsplit(self.path)
        path=parsed.path
        params=parse_qs(parsed.query)
        if path in ('/','/app.js','/style.css'):
            name,kind={'/':('index.html','text/html'),'/app.js':('app.js','text/javascript'),
                       '/style.css':('style.css','text/css')}[path]
            return self.send_data(200,(ROOT/name).read_bytes(),kind+'; charset=utf-8')
        user=self.user()
        if path=='/api/session':
            return self.send_data(200,{'user':user,'initialized':ACCOUNTS.initialized()})
        if not user:
            return self.deny('请先登录。',401)
        if path=='/api/users':
            return self.send_data(200,ACCOUNTS.users()) if user['role']=='admin' else self.deny()
        if path=='/api/config':
            return self.send_data(200,{'connected':bool(API_KEY)})
        if path=='/api/projects':
            with LOCK:
                data=load_projects()
            visible=[]
            for project in data:
                access=ACCOUNTS.access(user,project)
                if not access: continue
                project['access']=access
                for job in project.get('jobs',[]):
                    local=ARCHIVE.get(job.get('taskId',''))
                    charge=ACCOUNTS.find(request_id=job.get('id'))
                    if charge:
                        job['state']=charge['state']
                        job['taskId']=charge['task_id'] or job.get('taskId')
                    elif local:
                        job['state']=local['state']
                    if local and local['file']:
                        job['localMedia']='/api/media/'+local['task_id']
                visible.append(project)
            return self.send_data(200,visible)
        if path=='/api/library':
            get=lambda key:params.get(key,[''])[0][:150]
            project_id=get('project')
            with LOCK:
                allowed={p['id'] for p in load_projects() if ACCOUNTS.access(user,p)}
            if project_id and project_id not in allowed:
                return self.deny()
            return self.send_data(200,ARCHIVE.items(project_id,get('q'),get('kind'),allowed))
        info=re.fullmatch(r'/api/projects/([A-Za-z0-9_-]{1,100})/(stats|grants)',path)
        if info:
            project=self.project(info.group(1))
            access=ACCOUNTS.access(user,project) if project else None
            if not access:
                return self.deny()
            if info.group(2)=='grants':
                if access!='owner': return self.deny()
                return self.send_data(200,ACCOUNTS.project_grants(project['id']))
            rows=ACCOUNTS.statistics(project['id'])
            billed={r['task_id'] for r in rows if r['task_id']}
            billed_requests={r['request_id'] for r in rows}
            for job in project.get('jobs',[]):
                task_id=job.get('taskId')
                if task_id in billed or job.get('id') in billed_requests: continue
                if task_id: billed.add(task_id)
                credits=job.get('credits') or {}
                rows.append(dict(task_id=task_id,operation='image.omni' if job.get('assetTarget') else 'video',
                                 quoted=credits.get('quoted'),reserved=credits.get('reserved',0),
                                 consumed=credits.get('consumed'),state=job.get('state'),label=job.get('label')))
            labels={job.get('id'):job.get('label') for job in project.get('jobs',[])}
            for row in rows:
                row['label']=row.get('label') or labels.get(row.get('request_id')) or '生成任务'
            return self.send_data(200,rows)
        media=re.fullmatch(r'/api/media/([A-Za-z0-9_-]{1,100})',path)
        if media:
            if not self.can_read_task(user,media.group(1)): return self.deny()
            return self.send_media(media.group(1),download='download' in params)
        if path.startswith('/api/hao/'):
            route=path.removeprefix('/api/hao')
            task=re.fullmatch(r'/tasks/([A-Za-z0-9_-]{1,100})(/content)?',route)
            request=re.fullmatch(r'/requests/([A-Za-z0-9_-]{1,100})',route)
            if task:
                task_id=task.group(1)
                if not self.can_read_task(user,task_id): return self.deny()
                if task.group(2):
                    local=ARCHIVE.get(task_id)
                    if local and local['file']: return self.send_media(task_id)
                status,data,kind=request_api(route)
                remember_response(status,data)
                if status==200 and task.group(2) and isinstance(data,bytes):
                    ARCHIVE.save(task_id,kind,BytesIO(data),len(data))
                    return self.send_media(task_id)
                return self.send_data(status,data,kind)
            if request:
                entry=ACCOUNTS.find(request_id=request.group(1))
                project=self.project(entry['project_id']) if entry else None
                if not project or not ACCOUNTS.access(user,project): return self.deny()
                status,data,kind=request_api(route)
                remember_response(status,data,request.group(1))
                return self.send_data(status,data,kind)
            if route in ('/balance','/capabilities') and user['role']=='admin':
                status,data,kind=request_api(route)
                return self.send_data(status,data,kind)
        self.send_data(404,{'error':{'message':'未找到页面。'}})

    def send_media(self, task_id, download=False):
        item = ARCHIVE.get(task_id)
        if not item or not item['file']:
            return self.send_data(404, {'error':{'message':'素材尚未归档。'}})
        file = ARCHIVE.directory / item['file']
        if not file.is_file():
            return self.send_data(404, {'error':{'message':'找不到本地素材文件。'}})
        size = file.stat().st_size
        start, end, code = 0, size-1, 200
        requested = self.headers.get('Range')
        if requested:
            found = re.fullmatch(r'bytes=(\d*)-(\d*)',requested)
            if found:
                first,last = found.groups()
                if first:
                    start,end = int(first),min(int(last),end) if last else end
                elif last:
                    start = max(0,size-int(last))
                else:
                    start = size
            if not found or not 0 <= start <= end < size:
                self.send_response(416)
                self.send_header('Content-Range',f'bytes */{size}')
                self.send_header('Content-Length','0')
                self.end_headers()
                return
            code=206
        self.send_response(code)
        self.send_header('Content-Type',item['mime'])
        self.send_header('Content-Length',str(end-start+1))
        self.send_header('Accept-Ranges','bytes')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Cache-Control','private, max-age=3600')
        if code == 206:
            self.send_header('Content-Range',f'bytes {start}-{end}/{size}')
        if download:
            name = (item['label'] or task_id) + file.suffix
            self.send_header('Content-Disposition',"attachment; filename*=UTF-8''" + quote(name,safe=''))
        self.end_headers()
        with file.open('rb') as stream:
            stream.seek(start)
            remaining=end-start+1
            while remaining:
                chunk=stream.read(min(remaining,1024*1024))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):
                    break
                remaining-=len(chunk)

    def do_POST(self):
        global API_KEY
        if not self.local_host():
            return self.send_data(403, {'error': {'message': '请通过本机地址打开工作台。'}})
        if self.headers.get('Origin') not in (None, 'http://' + self.headers.get('Host', '')):
            return self.send_data(403, {'error': {'message': '不允许跨站写入。'}})
        try:
            size = int(self.headers.get('Content-Length', 0))
            if not 0 < size <= 29 * 1024 * 1024:
                raise ValueError('请求大小超出限制。')
            body = json.loads(self.rfile.read(size))
            if self.path in ('/api/setup','/api/login'):
                try:
                    if self.path=='/api/setup':
                        token=ACCOUNTS.create(body['name'],body['password'],'admin',first=True)
                    else:
                        token=ACCOUNTS.sign_in(body['name'],body['password'])
                except ValueError as error:
                    return self.deny(str(error),400)
                cookie=f'{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={SESSION_TTL}'
                return self.send_data(200,{'signedIn':True},cookie=cookie)
            user=self.user()
            if not user:
                return self.deny('请先登录。',401)
            if self.path=='/api/logout':
                ACCOUNTS.logout(self.headers.get('Cookie'))
                cookie=f'{COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
                return self.send_data(200,{'signedOut':True},cookie=cookie)
            if self.path=='/api/users':
                if user['role']!='admin':return self.deny()
                if body.get('userId'):
                    return self.send_data(200,ACCOUNTS.set_quota(body['userId'],body['quota']))
                return self.send_data(200,ACCOUNTS.create(body['name'],body['password'],quota=body['quota']))
            grants=re.fullmatch(r'/api/projects/([A-Za-z0-9_-]{1,100})/grants',self.path)
            if grants:
                project=self.project(grants.group(1))
                if not project or user['role']!='admin':return self.deny()
                return self.send_data(200,ACCOUNTS.set_grant(project['id'],body['userId'],body['access']))
            if self.path == '/api/config':
                if user['role']!='admin':return self.deny()
                key = body.get('key', '').strip()
                if not key or len(key) > 512 or not re.fullmatch(r'[!-~]+', key):
                    raise ValueError('请输入有效的平台 API Key。')
                status, balance, _ = request_api('/balance', key_override=key)
                if status != 200:
                    return self.send_data(status, balance)
                status, capabilities, _ = request_api('/capabilities', key_override=key)
                if status != 200:
                    return self.send_data(status, capabilities)
                with LOCK:
                    save_key(STATE.parent/'haoliang-key.dpapi',key)
                    API_KEY = key
                return self.send_data(200, {'connected': True, 'balance': balance})
            if self.path == '/api/projects':
                if not isinstance(body,list):
                    raise ValueError('项目格式无效。')
                with LOCK:
                    projects={p['id']:p for p in load_projects()}
                    saved=[]
                    for project in body:
                        pid=project['id']
                        if not ID.fullmatch(pid): raise ValueError('无效项目编号。')
                        old=projects.get(pid)
                        access=ACCOUNTS.access(user,old) if old else 'owner'
                        if access not in ('owner','editor'): return self.deny()
                        project.pop('access',None)
                        project['ownerId']=(old or {}).get('ownerId') or user['id']
                        if access!='owner':
                            project['trashed']=old.get('trashed',False)
                        # Existing job metadata stays authoritative; new job request IDs are staged before dispatch.
                        jobs={job['id']:job for job in (old or {}).get('jobs',[])}
                        for item in project.get('jobs',[]):
                            charge=ACCOUNTS.find(request_id=item['id'])
                            if charge and charge['project_id']!=pid: return self.deny()
                            if item['id'] in jobs:
                                previous=jobs[item['id']]
                                if not charge:
                                    continue
                                item['taskId']=charge['task_id'] or previous.get('taskId')
                                item['state']=charge['state']
                                item['credits']=dict(quoted=charge['quoted'],reserved=charge['reserved'],consumed=charge['consumed'])
                            else:
                                item.pop('taskId',None)
                                item.pop('localMedia',None)
                                item.pop('credits',None)
                                item['state']='submitting'
                            jobs[item['id']]=item
                        if not ACCOUNTS.owns_assets(pid,[asset['assetId'] for asset in project.get('assets',[]) if asset.get('assetId')]):
                            return self.deny('有参考素材不属于此项目。')
                        cover=project.get('coverTaskId')
                        if cover:
                            media=ARCHIVE.get(cover)
                            if not media or media['project_id']!=pid or not (media['mime'] or '').startswith('image/'):
                                return self.deny('请从本项目已归档图片中选择封面。')
                        for episode in project.get('episodes',[]):
                            for shot in episode.get('shots',[]):
                                chosen=shot.get('finalJobId')
                                if not chosen: continue
                                version=jobs.get(chosen)
                                if (not version or not version.get('taskId') or version.get('assetTarget')
                                        or version.get('state')!='completed'
                                        or version.get('shotId') not in (None,shot['id'])):
                                    return self.deny('仅可定稿当前镜头已完成的视频版本。')
                        project['jobs']=list(jobs.values())
                        project['updatedAt']=int(time.time())
                        projects[pid]=project
                        saved.append(project)
                    store_projects(list(projects.values()))
                    sync_projects(saved)
                return self.send_data(200,{'saved':True})
            if self.path == '/api/import':
                return self.send_data(200, {'text': read_script(body)})
            route=self.path.removeprefix('/api/hao')
            if self.path.startswith('/api/hao/') and route in ('/assets','/estimate','/tasks'):
                project=self.project(self.headers.get('X-Project-Id',''))
                if not project or project.get('trashed') or ACCOUNTS.access(user,project) not in ('owner','editor'):
                    return self.deny('请在可编辑的项目中使用生成接口。')
                request_id=self.headers.get('Idempotency-Key')
                if route in ('/estimate','/tasks'):
                    if body['operation'] not in ('video.generate','video.animate','video.reference','image.omni'):
                        raise ValueError('当前工作台未开放该媒体操作。')
                    if body['operation'].startswith('video.'):
                        options=body.setdefault('options',{})
                        options['semantic_direction']='disabled'
                        seconds=options.setdefault('length_seconds',VIDEO_SECONDS)
                        if type(seconds) is not int or not 4<=seconds<=15:
                            raise ValueError('生成时长请选择 4 至 15 秒之间的整数。')
                        size=options.setdefault('output_size',VIDEO_SIZE)
                        if size not in ('480p','768p','1080p','2k'):
                            raise ValueError('请选择支持的视频分辨率。')
                if route=='/assets':
                    archive_reference=body.pop('archive_reference',True)
                    status,data,kind=request_api(route,body)
                    if status in (200,201) and data.get('asset_id'):
                        ACCOUNTS.register_asset(project['id'],data['asset_id'])
                        mime=body.get('content_type','')
                        if archive_reference and mime in ('image/png','image/jpeg','image/webp'):
                            try:
                                preview_id='ref_'+hashlib.sha256(data['asset_id'].encode()).hexdigest()
                                content=base64.b64decode(body['data'],validate=True)
                                ARCHIVE.register(preview_id,'completed',project,{'label':body.get('filename') or '上传参考图'})
                                ARCHIVE.save(preview_id,mime,BytesIO(content),len(content))
                                data['local_preview_id']=preview_id
                            except (ValueError,OSError,sqlite3.Error) as error:
                                logging.warning('上传参考图本地归档失败：%s',error)
                    return self.send_data(status,data,kind)
                if not ACCOUNTS.owns_assets(project['id'],body.get('asset_ids',[])):
                    return self.deny('有参考素材不属于此项目。')
                if route=='/tasks' and (not request_id or not ID.fullmatch(request_id) or len(request_id)<8):
                    raise ValueError('任务必须提供稳定的请求编号。')
                old=ACCOUNTS.find(request_id=request_id) if request_id else None
                signature=hashlib.sha256(json.dumps(body,sort_keys=True,ensure_ascii=False).encode()).hexdigest()
                if old:
                    if (old['user_id'],old['project_id'],old['signature'])!=(user['id'],project['id'],signature):
                        return self.deny()
                    status,data,kind=request_api('/requests/'+request_id)
                    remember_response(status,data,request_id)
                    return self.send_data(status,data,kind)
                status,data,kind=request_api('/estimate',body)
                if status!=200: return self.send_data(status,data,kind)
                if data.get('existing_task_id'):
                    existing=ARCHIVE.get(data['existing_task_id'])
                    if not existing or existing['project_id']!=project['id']:
                        return self.deny('同一方案已在其他项目使用，请调整本次提示词或规格。',409)
                    if route=='/tasks':
                        status,data,kind=request_api('/tasks/'+data['existing_task_id'])
                        return self.send_data(status,data,kind)
                if route=='/estimate':
                    if user['role']!='admin':
                        account=next(row for row in ACCOUNTS.users() if row['id']==user['id'])
                        data['credits_available']=max(0,min(data['credits_available'],account['quota']-account['reserved']-account['consumed']))
                    return self.send_data(status,data,kind)
                amount=data.get('total_credits_required',data.get('credits_required'))
                limit=int(self.headers.get('X-Max-Token','-1'))
                if type(amount) is not int or amount<0 or amount>limit:
                    return self.deny('最新报价超过已确认费用，请重新核价。',409)
                if (data.get('semantic_direction') or {}).get('confirmation_required'):
                    return self.deny('该任务要求额外编导确认，当前工作台未启用。',409)
                if not ACCOUNTS.reserve(request_id,user,project['id'],signature,body['operation'],body['description'],amount):
                    return self.deny('原请求正在核对，请勿重复提交。',409)
                status,data,kind=request_api(route,body,request_id)
                remember_response(status,data,request_id)
                if status in (400,401,402,403,422):
                    ACCOUNTS.reject(request_id)
                return self.send_data(status,data,kind)
            self.send_data(404, {'error': {'message': '未找到接口。'}})
        except (ValueError, KeyError, TypeError, zipfile.BadZipFile, ElementTree.ParseError) as error:
            self.send_data(400, {'error': {'message': '无法处理请求：' + str(error)}})
        except OSError as error:
            self.send_data(500, {'error': {'message': str(error)}})

if __name__ == '__main__':
    port = int(os.environ.get('PORT', '8765'))
    try:
        API_KEY = load_key(STATE.parent/'haoliang-key.dpapi') or API_KEY
    except FileNotFoundError:
        pass
    except (OSError,UnicodeError):
        logging.warning('无法读取已保存的浩量密钥，请管理员重新连接。')
    ARCHIVE = MediaArchive(STATE.parent)
    ACCOUNTS = Accounts(STATE.parent)
    if STATE.exists():
        records=load_projects()
        sync_projects(records)
        for project in records:
            for asset in project.get('assets',[]):
                if asset.get('assetId'):
                    ACCOUNTS.register_asset(project['id'],asset['assetId'])
    threading.Thread(target=archive_loop,name='media-archive',daemon=True).start()
    print(f'Dashuai studio: http://127.0.0.1:{port}', flush=True)
    ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()



