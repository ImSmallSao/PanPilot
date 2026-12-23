import os
import json
import time
import uuid
import shutil
import signal
import stat
import ctypes
import tempfile
import hashlib
import secrets
import hmac
from pathlib import Path
from flask import session
import threading
import subprocess
import re
from datetime import datetime
from flask import Flask, request, jsonify, send_file, Response, after_this_request, redirect
from functools import wraps
from contextlib import contextmanager
from PIL import Image
from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
import logging

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA = Path(os.getenv('PANPILOT_DATA', Path(BASE_DIR) / 'data')).resolve()
FILES = Path(os.getenv('PANPILOT_FILES', Path(BASE_DIR) / 'files')).resolve()
if DATA == FILES or DATA.is_relative_to(FILES) or FILES.is_relative_to(DATA):
    raise RuntimeError('数据目录和文件目录必须分开')
DOWNLOADS = str(FILES / 'downloads')
BACKUP = str(FILES / 'backup')
UPLOAD_DIR = str(DATA / 'uploads')
THUMB_DIR = str(DATA / 'thumbnails')
for directory in (DATA, UPLOAD_DIR, THUMB_DIR, DOWNLOADS, BACKUP):
    Path(directory).mkdir(mode=0o700, parents=True, exist_ok=True)
if any(os.path.islink(d) for d in (DOWNLOADS, BACKUP)):
    raise RuntimeError('共享根目录不能是符号链接')
BPCS = os.getenv('PANPILOT_CLI', str(Path(BASE_DIR) / 'BaiduPCS-Go'))
logger = logging.getLogger('panpilot')
app = Flask(__name__)
app.config.update(MAX_CONTENT_LENGTH=500 * 1024 * 1024, SECRET_KEY=secrets.token_bytes(32),
                  SESSION_COOKIE_NAME='panpilot', SESSION_COOKIE_SAMESITE='Strict',
                  SESSION_COOKIE_SECURE=os.getenv('COOKIE_SECURE') == '1',
                  PERMANENT_SESSION_LIFETIME=3600)
password_file = DATA / 'admin-password'
if not password_file.exists():
    with os.fdopen(os.open(password_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
        f.write(secrets.token_urlsafe(24) + '\n')
ADMIN_PASSWORD = password_file.read_text().strip().encode()
if len(ADMIN_PASSWORD) < 16:
    raise RuntimeError('管理员密码至少需要 16 字节')


def verify_admin():
    return session.get('admin') is True


@app.before_request
def check_admin():
    if request.method not in ('GET', 'HEAD', 'OPTIONS') and request.headers.get('X-PanPilot') != '1':
        return jsonify(error='请求缺少标识'), 403
    if request.endpoint in ('static', 'index', 'admin_session', 'health'):
        return
    if not verify_admin():
        return jsonify(error='admin_required'), 401


@app.route('/healthz')
def health():
    return jsonify(ok=True)


@app.route('/api/session', methods=['GET', 'POST', 'DELETE'])
def admin_session():
    if request.method == 'POST':
        password = str(request.get_json().get('password', '')).encode()
        if not hmac.compare_digest(password, ADMIN_PASSWORD):
            time.sleep(0.5)
            return jsonify(error='管理员密码错误'), 401
        session.clear()
        session.permanent = True
        session['admin'] = True
    elif request.method == 'DELETE':
        session.clear()
    return jsonify(authenticated=verify_admin())


@app.after_request
def set_security_headers(response):
    """设置安全响应头"""
    response.headers['Cache-Control'] = 'no-store'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['X-Frame-Options'] = 'SAMEORIGIN'
    response.headers['Referrer-Policy'] = 'strict-origin-when-cross-origin'
    # CSP: 限制资源来源，仅允许同源
    response.headers['Content-Security-Policy'] = (
        "default-src 'self'; "
        "img-src 'self' data:; "
        "style-src 'self' 'unsafe-inline'; "
        "script-src 'self'; "
        "connect-src 'self'"
    )
    return response


def _inside(path, root):
    return bool(path and os.path.isabs(path) and
                os.path.commonpath([os.path.realpath(path), root]) == root)


def _is_safe_server_path(path):
    return _inside(path, DOWNLOADS) or _inside(path, BACKUP)


def _validate_path_chars(path):
    """校验路径字符白名单，只允许安全字符"""
    if not path:
        return False
    # 允许字母数字、中文、常见路径字符
    # 禁止控制字符、反引号、$、|、;、&、<、>、"、'、\、`
    forbidden = set('\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0a\x0b\x0c\x0d\x0e\x0f'
                    '\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f'
                    '`$|;\'"\\<>')
    if any(c in forbidden for c in path):
        return False
    return True


def _is_writeable_server_path(path):
    return _inside(path, DOWNLOADS)


# 全局任务存储
tasks = {}
tasks_lock = threading.Lock()
share_transfer_lock = threading.Lock()

# ---- 定时备份系统 ----
BACKUP_JOBS_FILE = os.path.join(DATA, 'backup_jobs.json')
BACKUP_LOGS_FILE = os.path.join(DATA, 'backup_logs.json')
backup_jobs = {}
backup_jobs_lock = threading.Lock()
scheduler = BackgroundScheduler()


def load_backup_jobs():
    global backup_jobs
    if os.path.exists(BACKUP_JOBS_FILE):
        try:
            with open(BACKUP_JOBS_FILE, 'r', encoding='utf-8') as f:
                data = json.load(f)
            if isinstance(data, dict):
                with backup_jobs_lock:
                    backup_jobs = data
        except Exception:
            pass


def save_backup_jobs():
    with backup_jobs_lock:
        try:
            with open(BACKUP_JOBS_FILE, 'w', encoding='utf-8') as f:
                json.dump(backup_jobs, f, ensure_ascii=False, indent=2)
        except Exception:
            pass


def load_backup_logs():
    if os.path.exists(BACKUP_LOGS_FILE):
        try:
            with open(BACKUP_LOGS_FILE, 'r', encoding='utf-8') as f:
                return json.load(f)
        except Exception:
            pass
    return {}


def save_backup_log(job_id, status, message='', file_count=0):
    logs = load_backup_logs()
    if job_id not in logs:
        logs[job_id] = []
    logs[job_id].insert(0, {
        'time': int(time.time()),
        'status': status,
        'message': message,
        'file_count': file_count
    })
    logs[job_id] = logs[job_id][:50]  # 保留最近 50 条
    try:
        with open(BACKUP_LOGS_FILE, 'w', encoding='utf-8') as f:
            json.dump(logs, f, ensure_ascii=False, indent=2)
    except Exception:
        pass


def parse_schedule(schedule_str):
    """解析调度表达式，返回 APScheduler Trigger
    支持格式:
      daily@HH:MM       -> 每天指定时间
      weekly@D@HH:MM    -> 每周指定星期几(0-6,0=周日)和时间
      hourly@MM         -> 每小时指定分钟
      其他              -> 按标准 cron 解析
    """
    schedule_str = schedule_str.strip()
    m = re.match(r'daily@(\d{1,2}):(\d{2})$', schedule_str)
    if m:
        return CronTrigger(hour=int(m.group(1)), minute=int(m.group(2)))
    m = re.match(r'weekly@([0-6])@(\d{1,2}):(\d{2})$', schedule_str)
    if m:
        return CronTrigger(day_of_week=(int(m.group(1)) + 6) % 7, hour=int(m.group(2)), minute=int(m.group(3)))
    m = re.match(r'hourly@(\d{1,2})$', schedule_str)
    if m:
        return CronTrigger(minute=int(m.group(1)))
    # 尝试标准 cron
    parts = schedule_str.split()
    if len(parts) == 5:
        return CronTrigger(minute=parts[0], hour=parts[1], day=parts[2], month=parts[3], day_of_week=parts[4])
    raise ValueError(f'Unsupported schedule format: {schedule_str}')


def _collect_backup_files(source):
    """收集需要备份的文件列表，过滤不安全路径
    source 可以是单个路径或多行路径（每行一个）"""
    files = []
    sources = [s.strip() for s in source.split('\n') if s.strip()]
    for src in sources:
        if os.path.isfile(src):
            if _is_safe_server_path(src):
                files.append(src)
        elif os.path.isdir(src):
            for root, _, filenames in os.walk(src):
                for fname in filenames:
                    fp = os.path.join(root, fname)
                    if _is_safe_server_path(fp):
                        files.append(fp)
    return files


def execute_backup_job(job_id):
    """执行备份任务，在后台线程中运行"""
    with backup_jobs_lock:
        job = backup_jobs.get(job_id)
    if not job or not job.get('enabled'):
        return

    source = job['source']
    dest = job['dest']

    # 验证路径
    if any(not _is_safe_server_path(src.strip()) for src in source.splitlines() if src.strip()):
        save_backup_log(job_id, 'failed', f'源路径不安全: {source}')
        with backup_jobs_lock:
            if job_id in backup_jobs:
                backup_jobs[job_id]['last_run'] = int(time.time())
        save_backup_jobs()
        return

    files = _collect_backup_files(source)
    if not files:
        save_backup_log(job_id, 'failed', '没有可备份的文件')
        with backup_jobs_lock:
            if job_id in backup_jobs:
                backup_jobs[job_id]['last_run'] = int(time.time())
        save_backup_jobs()
        return

    # 创建任务用于进度跟踪
    tid = add_task('backup', job['name'], dest_path=dest)

    def do_backup():
        try:
            update_task(tid, status='running', progress=10, message=f'正在备份 {len(files)} 个文件...')
            rc, out, err = run_bpcs(['upload'] + files + [dest], timeout=None, task_id=tid)
            if not command_failed(rc, out, err):
                update_task(tid, status='done', progress=100, message=f'备份完成: {len(files)} 个文件')
                save_backup_log(job_id, 'success', '备份完成', len(files))
            else:
                detail = (out + err)[-300:] if (out or err) else '未知错误'
                update_task(tid, status='failed', progress=0, message=f'备份失败: {detail}')
                save_backup_log(job_id, 'failed', detail, len(files))
        except Exception as e:
            update_task(tid, status='failed', progress=0, message=str(e))
            save_backup_log(job_id, 'failed', str(e), len(files))
        finally:
            with backup_jobs_lock:
                if job_id in backup_jobs:
                    backup_jobs[job_id]['last_run'] = int(time.time())
                    try:
                        trigger = parse_schedule(backup_jobs[job_id]['schedule'])
                        backup_jobs[job_id]['next_run'] = int(trigger.get_next_fire_time(None, datetime.now()).timestamp())
                    except Exception:
                        backup_jobs[job_id]['next_run'] = None
            save_backup_jobs()

    threading.Thread(target=do_backup, daemon=True).start()


def register_backup_job(job_id):
    """将备份任务注册到 APScheduler"""
    with backup_jobs_lock:
        job = backup_jobs.get(job_id)
    if not job or not job.get('enabled'):
        return
    try:
        trigger = parse_schedule(job['schedule'])
        scheduler.add_job(
            id=job_id,
            func=execute_backup_job,
            trigger=trigger,
            args=[job_id],
            replace_existing=True
        )
        with backup_jobs_lock:
            if job_id in backup_jobs:
                try:
                    backup_jobs[job_id]['next_run'] = int(trigger.get_next_fire_time(None, datetime.now()).timestamp())
                except Exception:
                    backup_jobs[job_id]['next_run'] = None
        save_backup_jobs()
    except Exception as e:
        print(f'Register backup job failed: {e}', flush=True)


def unregister_backup_job(job_id):
    try:
        scheduler.remove_job(job_id)
    except Exception:
        pass


def make_task_id():
    return str(uuid.uuid4())[:8]


def update_task(task_id, status=None, progress=None, message=None, result=None):
    with tasks_lock:
        if task_id in tasks:
            if tasks[task_id].get('cancelled'):
                return
            if status is not None:
                tasks[task_id]['status'] = status
            if progress is not None:
                tasks[task_id]['progress'] = progress
            if message is not None:
                tasks[task_id]['message'] = message
            tasks[task_id]['updated_at'] = time.time()
            if result is not None:
                tasks[task_id]['result'] = result


def add_task(task_type, name, dest_path='', local_path=''):
    tid = make_task_id()
    with tasks_lock:
        tasks[tid] = {
            'id': tid,
            'type': task_type,
            'name': name,
            'status': 'pending',
            'progress': 0,
            'message': '等待中...',
            'dest_path': dest_path,
            'local_path': local_path,
            'created_at': time.time(),
            'updated_at': time.time(),
            'result': None,
            'proc': None
        }
    return tid


def _parse_bpcs_progress(line):
    """解析 BaiduPCS-Go 上传/下载日志行，返回 (progress, message)"""
    line = line.strip()
    if not line:
        return None, None
    # 上传阶段
    if '准备上传' in line:
        return 10, line
    if '计算文件元信息' in line:
        return 15, line
    if '计算文件分块md5' in line:
        return 20, line
    if '开始上传' in line:
        return 30, line
    if '秒传成功' in line or '上传文件成功' in line or '上传目录成功' in line:
        return 100, line
    if '已存在, 跳过' in line:
        return 100, line
    # 下载阶段
    if '准备下载' in line:
        return 10, line
    if '开始下载' in line:
        return 20, line
    # 解析进度条: ↓ 16.50MB/20.00MB 21.67MB/s ...
    m = re.search(r'↓\s+([\d.]+[KMGTPE]?B)/\s*([\d.]+[KMGTPE]?B)', line)
    if m:
        downloaded, total = map(_parse_size, m.groups())
        if total > 0:
            return min(99, int(downloaded * 100 / total)), line
    if '下载完成' in line or '下载文件成功' in line:
        return 99, '正在核对下载文件...'
    return None, line


def command_failed(rc, out, err):
    if rc:
        return True
    return bool(re.search(
        r'遇到错误|远端服务器返回错误|(?:上传|下载|创建|删除|移动|复制|还原|转存|重命名|校验)失败(?![:： ]*0(?:\D|$))'
        r'|文件或目录不存在|失败文件列表|^\s*(?:error:|incorrect usage|flag provided but not defined)',
        out + '\n' + err, re.I | re.M))


def run_bpcs(args, timeout=120, task_id=None):
    """执行 BaiduPCS-Go 命令，返回 (returncode, stdout, stderr)
    当提供 task_id 时使用流式模式，实时解析进度"""
    for arg in args:
        if isinstance(arg, str) and not _validate_path_chars(arg):
            return -1, '', f'invalid characters in path: {arg}'
    if any(isinstance(arg, str) and arg.startswith('-')
           and arg not in ('-l', '-r', '--saveto')
           and not (args[0] in ('search', 'offlinedl') and arg.startswith('-path=/'))
           and not (args[0] == 'login' and arg.startswith(('-bduss=', '-stoken=')))
           for arg in args[1:]):
        return -1, '', '不支持的命令选项'
    cmd = [BPCS] + args
    # Keep CLI state separate from any existing desktop installation.
    env = dict(HOME=str(DATA), XDG_CONFIG_HOME=str(DATA / '.config'),
               PATH=os.defpath, LANG='C.UTF-8', TZ=os.getenv('TZ', 'Asia/Shanghai'))
    if task_id is None:
        try:
            result = subprocess.run(cmd, env=env, cwd=DATA, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
            return result.returncode, result.stdout, result.stderr
        except subprocess.TimeoutExpired:
            return -1, '', 'timeout'
        except FileNotFoundError:
            return -1, '', 'BaiduPCS-Go binary not found'

    # 流式模式：使用 Popen 以便可以 kill 进程并实时读取输出
    try:
        proc = subprocess.Popen(cmd, env=env, cwd=DATA, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    except FileNotFoundError:
        return -1, '', 'BaiduPCS-Go binary not found'
    with tasks_lock:
        if task_id in tasks:
            if tasks[task_id].get('cancelled'):
                proc.kill()
            tasks[task_id]['proc'] = proc

    output_lines = []

    def reader(pipe):
        with pipe:
            read_progress(pipe)

    def read_progress(pipe):
        for line in pipe:
            line = line.rstrip('\n')
            if not line.strip():
                continue
            output_lines.append(line)
            prog, msg = _parse_bpcs_progress(line)
            with tasks_lock:
                if task_id in tasks and tasks[task_id]['status'] == 'running':
                    if prog is not None:
                        tasks[task_id]['progress'] = prog
                        tasks[task_id]['message'] = msg
                    else:
                        tasks[task_id]['message'] = msg
                    tasks[task_id]['updated_at'] = time.time()

    t_out = threading.Thread(target=reader, args=(proc.stdout,), daemon=True)
    t_err = threading.Thread(target=reader, args=(proc.stderr,), daemon=True)
    t_out.start()
    t_err.start()

    try:
        rc = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        rc = proc.wait()

    t_out.join(timeout=5)
    t_err.join(timeout=5)

    with tasks_lock:
        if task_id in tasks:
            tasks[task_id]['proc'] = None

    full_output = '\n'.join(output_lines)
    return rc, full_output, ''


def bpcs_ok():
    """检查 BaiduPCS-Go 是否已登录"""
    rc, out, _ = run_bpcs(['who'])
    return rc == 0 and bool(re.search(r'当前帐号\s+uid:\s*[1-9]\d*\b', out))


def require_auth(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not bpcs_ok():
            return jsonify({'error': 'unauthorized', 'message': '请先完成百度网盘授权'}), 401
        return f(*args, **kwargs)
    return decorated


def _find_name_col(lines, marker):
    """在表头行中找到指定列名的起始索引"""
    for line in lines:
        if marker in line:
            return line.index(marker)
    return None


def _parse_size(size_str):
    """解析 BaiduPCS-Go 的文件大小字符串为字节数"""
    if not size_str or size_str == '-':
        return 0
    try:
        size_str = size_str.strip()
        if size_str.endswith('TB'):
            return int(float(size_str[:-2]) * 1024 ** 4)
        elif size_str.endswith('GB'):
            return int(float(size_str[:-2]) * 1024 ** 3)
        elif size_str.endswith('MB'):
            return int(float(size_str[:-2]) * 1024 ** 2)
        elif size_str.endswith('KB'):
            return int(float(size_str[:-2]) * 1024)
        elif size_str.endswith('B'):
            return int(float(size_str[:-1]))
        else:
            return int(float(size_str))
    except Exception:
        return 0


def _parse_time(date_str, time_str):
    """解析日期时间字符串为 unix 时间戳"""
    try:
        dt = datetime.strptime(f'{date_str} {time_str}', '%Y-%m-%d %H:%M:%S')
        return int(dt.timestamp())
    except Exception:
        return 0


def parse_ls(path='/', recursive=False):
    """解析 ls -l 输出，返回 items 列表和原始 stdout"""
    args = ['ls', '-l', path]
    if recursive:
        pending, files = [path], []
        while pending:
            folder = pending.pop()
            children, raw = parse_ls(folder)
            if children is None:
                return None, raw
            for child in children:
                if child['isdir']:
                    pending.append(child['path'])
                else:
                    files.append(child)
        return files, ''
    rc, out, err = run_bpcs(args)
    if rc or ('文件大小' not in out and command_failed(rc, out, err)):
        return None, out

    items = []
    for line in out.split('\n'):
        line = line.rstrip()
        if not line.strip() or '当前目录:' in line or '文件(目录)' in line or line.strip().startswith('总:') or line.strip().startswith('----'):
            continue
        if not line.strip() or not line.strip()[0].isdigit():
            continue

        # 只拆分元数据列，保留文件名中的连续空格。
        parts = re.split(r'\s{2,}', line.strip(), maxsplit=6)
        if len(parts) != 7:
            continue
        if re.match(r'^(?:\(可能不正确\))?[a-fA-F0-9]{32}\s{2,}', parts[6]):
            parts[6:] = re.split(r'\s{2,}', parts[6], maxsplit=1)
        name = parts[-1]
        if not name or name.rstrip('/') in ('.', '..'):
            continue

        isdir = name.endswith('/')
        if isdir:
            name = name[:-1]

        # ls -l 列顺序: #, FS_ID, APP_ID, 大小, 创建日期时间, 修改日期时间, MD5(可选), 文件名
        size = _parse_size(parts[3]) if len(parts) > 3 else 0
        ctime = _parse_time(*parts[4].split(' ')) if len(parts) > 4 and ' ' in parts[4] else 0
        mtime = _parse_time(*parts[5].split(' ')) if len(parts) > 5 and ' ' in parts[5] else 0
        md5 = ''
        if len(parts) > 7:
            md5 = parts[-2]
            if md5.startswith('(可能不正确)'):
                md5 = md5[len('(可能不正确)'):]

        rel_path = (path.rstrip('/') + '/' + name) if path != '/' else '/' + name
        items.append({
            'name': name,
            'path': rel_path,
            'isdir': isdir,
            'size': size,
            'ctime': ctime,
            'mtime': mtime,
            'md5': md5
        })

    return items, out


def parse_recycle():
    """解析 recycle list 输出"""
    rc, out, err = run_bpcs(['recycle', 'list'])
    if rc or ('文件大小' not in out and command_failed(rc, out, err)):
        return None, out

    items = []
    for line in out.split('\n'):
        line = line.rstrip()
        if not line.strip() or '路径' in line or line.strip().startswith('总:'):
            continue
        if not line.strip() or not line.strip()[0].isdigit():
            continue

        parts = [p.strip() for p in line.rstrip().split('  ') if p.strip()]
        if len(parts) < 4:
            continue

        name = parts[-1]
        if not name or name.rstrip('/') in ('.', '..'):
            continue

        isdir = name.endswith('/')
        if isdir:
            name = name[:-1]

        # 列顺序: #, FS_ID, 大小, 创建日期时间, 修改日期时间, MD5(可选), 剩余时间, 路径
        fs_id = parts[1] if len(parts) > 1 else ''
        size = _parse_size(parts[2]) if len(parts) > 2 else 0
        ctime = _parse_time(*parts[3].split(' ')) if len(parts) > 3 and ' ' in parts[3] else 0
        mtime = _parse_time(*parts[4].split(' ')) if len(parts) > 4 and ' ' in parts[4] else 0
        md5 = ''
        left_days = 0
        if len(parts) > 6:
            try:
                left_days = int(parts[-2])
            except:
                md5 = parts[-2]
        if len(parts) > 7:
            md5 = parts[-3] if not md5 else md5

        path = parts[-1] if len(parts) > 1 else name
        items.append({
            'name': name,
            'path': path,
            'fs_id': fs_id,
            'isdir': isdir,
            'size': size,
            'mtime': mtime,
            'ctime': ctime,
            'md5': md5,
            'left_days': left_days
        })

    return items, out


def parse_offlinedl():
    """解析 offlinedl list 输出"""
    rc, out, _ = run_bpcs(['offlinedl', 'list'])
    if rc != 0:
        return None, out

    lines = out.split('\n')
    # 表头: # 任务ID 任务名称 文件大小 创建日期 保存路径 资源地址 状态
    name_col = _find_name_col(lines, '状态')
    path_col = _find_name_col(lines, '保存路径')
    if name_col is None:
        return [], out

    items = []
    for line in lines:
        line = line.rstrip()
        if not line.strip() or '任务ID' in line or line.strip().startswith('总:'):
            continue
        if not line.strip() or not line.strip()[0].isdigit():
            continue

        status = line[name_col:].strip()
        left = line[:name_col].strip()
        parts = left.split()

        task_id = ''
        name = ''
        size = 0
        ctime = 0
        save_path = ''
        source_url = ''

        if len(parts) >= 2:
            task_id = parts[1]
        # 任务名称可能包含空格，不好解析，先取 parts[2]
        if len(parts) >= 3:
            name = parts[2]
        if len(parts) >= 4:
            size = _parse_size(parts[3])
        if len(parts) >= 6:
            ctime = _parse_time(parts[4], parts[5])

        # 保存路径和资源地址在 name_col 和 path_col 之间
        if path_col and path_col < name_col:
            middle = line[path_col:name_col].strip()
            # 中间部分包含保存路径和资源地址，不好分割
            # 简单处理：取最后一个 URL 作为 source_url
            url_match = re.findall(r'https?://\S+', middle)
            if url_match:
                source_url = url_match[-1]
                save_path = middle[:middle.rfind(source_url)].strip()
            else:
                save_path = middle

        items.append({
            'task_id': task_id,
            'name': name,
            'size': size,
            'ctime': ctime,
            'save_path': save_path,
            'source_url': source_url,
            'status': status
        })

    return items, out


def parse_search(stdout):
    """解析 search -l 输出"""
    items = []
    for line in stdout.split('\n'):
        line = line.rstrip()
        if not line.strip() or '路径' in line or line.strip().startswith('总:'):
            continue
        if not line.strip() or not line.strip()[0].isdigit():
            continue

        parts = [p.strip() for p in line.rstrip().split('  ') if p.strip()]
        if len(parts) < 4:
            continue

        full_path = parts[-1]
        if not full_path:
            continue

        isdir = full_path.endswith('/')
        if isdir:
            full_path = full_path[:-1]

        name = os.path.basename(full_path)

        # search -l 列顺序: #, FS_ID, APP_ID, 大小, 创建日期时间, 修改日期时间, MD5(可选), 路径
        size = _parse_size(parts[3]) if len(parts) > 3 else 0
        ctime = _parse_time(*parts[4].split(' ')) if len(parts) > 4 and ' ' in parts[4] else 0
        mtime = _parse_time(*parts[5].split(' ')) if len(parts) > 5 and ' ' in parts[5] else 0
        md5 = ''
        if len(parts) > 7:
            md5 = parts[-2]
            if md5.startswith('(可能不正确)'):
                md5 = md5[len('(可能不正确)'):]

        items.append({
            'name': name,
            'path': full_path,
            'isdir': isdir,
            'size': size,
            'ctime': ctime,
            'mtime': mtime,
            'md5': md5
        })

    return items, stdout


# ---- 授权路由 ----
@app.route('/api/auth/status')
def auth_status():
    return jsonify(authorized=bpcs_ok(), downloads=DOWNLOADS, backup=BACKUP)


@app.route('/api/auth', methods=['POST'])
def auth_submit():
    data = request.get_json()
    bduss = data.get('bduss', '').strip() or data.get('code', '').strip()
    stoken = data.get('stoken', '').strip()
    if not bduss:
        return jsonify({'error': 'bduss required'}), 400

    args = ['login', f'-bduss={bduss}']
    if stoken:
        args.append(f'-stoken={stoken}')

    rc, out, err = run_bpcs(args, timeout=30)
    if rc == 0 and bpcs_ok():
        return jsonify({'success': True})
    return jsonify(error='登录失败，请检查网盘凭据与网络'), 400


@app.route('/api/auth', methods=['DELETE'])
def auth_delete():
    run_bpcs(['logout'])
    return jsonify({'success': True})


# ---- 配额与信息 ----
@app.route('/api/quota')
@require_auth
def api_quota():
    rc, out, _ = run_bpcs(['quota'])
    if rc != 0:
        return jsonify({'error': 'failed to get quota'}), 500

    # 用户名: xxx, 总空间: xxTB, 已用空间: xxTB, 比率: xx%
    m = re.search(r'总空间:\s*([\d.]+\w+),\s*已用空间:\s*([\d.]+\w+)', out)
    if m:
        total = _parse_size(m.group(1))
        used = _parse_size(m.group(2))
        return jsonify({'quota': total, 'used': used})
    return jsonify({'error': 'parse failed', 'raw': out}), 500


@app.route('/api/whoami')
@require_auth
def api_whoami():
    rc, out, _ = run_bpcs(['who'])
    if rc != 0:
        return jsonify({'error': 'failed'}), 500
    m = re.search(r'用户名:\s*(\S+)', out)
    if m:
        return jsonify({'username': m.group(1)})
    return jsonify({'raw': out})


# ---- 文件列表 ----
@app.route('/api/list')
@require_auth
def api_list():
    path = request.args.get('path', '/')
    items, raw = parse_ls(path)
    if items is None:
        return jsonify({'error': 'failed to list', 'detail': raw}), 500
    return jsonify({'items': items})


# ---- 文件操作 ----
@app.route('/api/mkdir', methods=['POST'])
@require_auth
def api_mkdir():
    data = request.get_json()
    path = data.get('path', '')
    if not path:
        return jsonify({'error': 'path required'}), 400
    rc, out, _ = run_bpcs(['mkdir', path])
    if command_failed(rc, out, err):
        return jsonify({'error': (out + err).strip()[-250:] or '操作失败'}), 502
    return jsonify({'success': True})


@app.route('/api/delete', methods=['POST'])
@require_auth
def api_delete():
    data = request.get_json()
    paths = data.get('paths', [])
    if not paths:
        return jsonify({'error': 'paths required'}), 400
    errors = []
    for p in paths:
        rc, out, err = run_bpcs(['rm', p])
        if command_failed(rc, out, err):
            errors.append(p)
    return jsonify({'success': len(errors) == 0, 'errors': errors})


@app.route('/api/rename', methods=['POST'])
@require_auth
def api_rename():
    data = request.get_json()
    from_path = data.get('from', '')
    to_path = data.get('to', '')
    if not from_path or not to_path:
        return jsonify({'error': 'from and to required'}), 400
    rc, out, err = run_bpcs(['mv', from_path, to_path])
    if command_failed(rc, out, err):
        return jsonify({'error': (out + err).strip()[-250:] or '操作失败'}), 502
    return jsonify({'success': True})


@app.route('/api/move', methods=['POST'])
@require_auth
def api_move():
    data = request.get_json()
    paths = data.get('paths', [])
    dest = data.get('dest', '')
    if not paths or not dest:
        return jsonify({'error': 'paths and dest required'}), 400
    errors = []
    for p in paths:
        name = os.path.basename(p)
        dest_path = dest.rstrip('/') + '/' + name
        rc, out, err = run_bpcs(['mv', p, dest_path])
        if command_failed(rc, out, err):
            errors.append(p)
    return jsonify({'success': len(errors) == 0, 'errors': errors})


@app.route('/api/copy', methods=['POST'])
@require_auth
def api_copy():
    data = request.get_json()
    paths = data.get('paths', [])
    dest = data.get('dest', '')
    if not paths or not dest:
        return jsonify({'error': 'paths and dest required'}), 400
    errors = []
    for p in paths:
        name = os.path.basename(p)
        dest_path = dest.rstrip('/') + '/' + name
        rc, out, err = run_bpcs(['cp', p, dest_path])
        if command_failed(rc, out, err):
            errors.append(p)
    return jsonify({'success': len(errors) == 0, 'errors': errors})


@app.route('/api/search')
@require_auth
def api_search():
    keyword = request.args.get('keyword', '')
    path = request.args.get('path', '/')
    if not keyword:
        return jsonify({'items': []})

    rc, out, _ = run_bpcs(['search', '-r', '-l', f'-path={path}', keyword])
    if rc != 0:
        return jsonify({'error': 'search failed', 'detail': out}), 500

    items, _ = parse_search(out)
    return jsonify({'items': items})


@app.route('/api/meta')
@require_auth
def api_meta():
    path = request.args.get('path', '/')
    rc, out, _ = run_bpcs(['meta', path])
    if rc != 0:
        return jsonify({'error': 'failed', 'detail': out}), 500

    # meta 输出是多行文本，简单提取关键信息
    result = {'path': path, 'raw': out}
    m = re.search(r'文件大小\s+([\d.]+\w+)', out)
    if m:
        result['size'] = _parse_size(m.group(1))
    m = re.search(r'文件名称\s+(\S+)', out)
    if m:
        result['name'] = m.group(1)
    m = re.search(r'MD5.*([a-f0-9]{32})', out)
    if m:
        result['md5'] = m.group(1)
    return jsonify(result)


# ---- 回收站 ----
@app.route('/api/recycle')
@require_auth
def api_recycle():
    items, raw = parse_recycle()
    if items is None:
        return jsonify({'error': 'failed', 'detail': raw}), 500
    return jsonify({'items': items})


@app.route('/api/restore', methods=['POST'])
@require_auth
def api_restore():
    data = request.get_json()
    fs_id = str(data.get('fs_id', ''))
    before, _ = parse_recycle()
    if before is None:
        return jsonify({'error': '无法读取回收站'}), 502
    if not fs_id and data.get('path'):
        matches = [item['fs_id'] for item in before if item['path'] == data['path']]
        if len(matches) == 1:
            fs_id = matches[0]
    if not re.fullmatch(r'[0-9]+', fs_id) or not any(item['fs_id'] == fs_id for item in before):
        return jsonify({'error': '请刷新回收站并选择要还原的文件'}), 400
    rc, out, err = run_bpcs(['recycle', 'restore', fs_id])
    if command_failed(rc, out, err):
        return jsonify({'error': (out + err).strip()[-250:] or '还原失败'}), 502
    items, _ = parse_recycle()
    if items is None or any(item['fs_id'] == fs_id for item in items):
        return jsonify({'error': '尚未确认还原结果，请刷新回收站'}), 409
    return jsonify({'success': True})


# ---- 上传 ----
@app.route('/api/upload', methods=['POST'])
@require_auth
def api_upload():
    if 'file' not in request.files:
        return jsonify({'error': 'no file'}), 400
    file = request.files['file']
    remote_dir = request.form.get('path', '/')
    if file.filename == '':
        return jsonify({'error': 'empty filename'}), 400

    safe_basename = os.path.basename(file.filename.replace('\\', '/'))
    if safe_basename in ('', '.', '..') or not _validate_path_chars(safe_basename):
        return jsonify({'error': '文件名无效或含不支持的字符'}), 400
    tmp_dir = tempfile.mkdtemp(prefix='upload_', dir=UPLOAD_DIR)
    local_path = os.path.join(tmp_dir, safe_basename)
    try:
        file.save(local_path)
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise

    args = ['upload', local_path, remote_dir]
    tid = add_task('upload', safe_basename, dest_path=remote_dir, local_path=local_path)

    def do_upload():
        try:
            update_task(tid, status='running', progress=10, message='正在上传到百度网盘...')
            rc, out, err = run_bpcs(args, timeout=None, task_id=tid)
            if not command_failed(rc, out, err):
                update_task(tid, status='done', progress=100, message='上传完成')
            else:
                detail = (out + err)[-200:] if (out or err) else '未知错误'
                update_task(tid, status='failed', progress=0, message=f'上传失败: {detail}')
        except Exception as e:
            update_task(tid, status='failed', progress=0, message=str(e))
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    threading.Thread(target=do_upload, daemon=True).start()
    return jsonify({'task_id': tid, 'message': '上传任务已创建'})


# ---- 浏览服务器文件 ----
@app.route('/api/server-files')
@require_auth
def api_server_files():
    path = request.args.get('path', '/')
    if path in ('/', str(FILES)):
        roots = [dict(name=os.path.basename(d), path=d, isdir=True, size=0, mtime=0)
                 for d in (DOWNLOADS, BACKUP)]
        return jsonify(path='/', items=roots, can_manage=False)
    if not os.path.isabs(path):
        return jsonify({'error': 'path must be absolute'}), 400
    real_path = os.path.realpath(path)
    if not _is_safe_server_path(real_path):
        return jsonify({'error': 'path not allowed'}), 403
    if not os.path.exists(real_path):
        return jsonify({'error': 'path not found'}), 404
    if not os.path.isdir(real_path):
        return jsonify({'error': 'not a directory'}), 400
    try:
        items = []
        for entry in os.scandir(real_path):
            if entry.is_symlink():
                continue
            try:
                stat = entry.stat(follow_symlinks=False)
                items.append({
                    'name': entry.name,
                    'path': entry.path,
                    'isdir': entry.is_dir(follow_symlinks=False),
                    'size': stat.st_size if entry.is_file(follow_symlinks=False) else 0,
                    'mtime': stat.st_mtime
                })
            except (OSError, PermissionError):
                continue
        items.sort(key=lambda x: (not x['isdir'], x['name'].lower()))
        return jsonify({'path': real_path, 'items': items, 'can_manage': _is_writeable_server_path(real_path) and os.access(real_path, os.W_OK | os.X_OK)})
    except PermissionError:
        return jsonify({'error': 'permission denied'}), 403


def _directory_in_use(path):
    with tasks_lock:
        for task in tasks.values():
            if task['status'] not in ('pending', 'running', 'paused'):
                continue
            target = task['dest_path'] if task['type'] == 'share_download' else task['local_path']
            if target and os.path.commonpath([path, os.path.realpath(target)]) == path:
                return True
    return False


def _rename_folder(fd, old, new):
    # Linux renameat2(RENAME_NOREPLACE) prevents replacing even an empty directory.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(fd, os.fsencode(old), fd, os.fsencode(new), 1) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


@app.route('/api/server-folders', methods=['POST'])
@require_auth
def api_server_folders():
    data = request.get_json() or {}
    parent = data.get('parent')
    name = data.get('name')
    old = data.get('old_name')
    if not isinstance(parent, str) or not os.path.isabs(parent) or '\x00' in parent:
        return jsonify({'error': '保存目录无效'}), 400
    parent = os.path.realpath(parent)
    if not _is_writeable_server_path(parent):
        return jsonify({'error': '该位置不允许管理下载文件夹'}), 403
    for part in ([old, name] if 'old_name' in data else [name]):
        if (not isinstance(part, str) or not part.strip() or part in ('.', '..')
                or '/' in part or '\\' in part or '\x00' in part):
            return jsonify({'error': '请输入单个文件夹名称，不能包含路径分隔符'}), 400
    if not _validate_path_chars(name) or name != name.strip() or len(os.fsencode(name)) > 255:
        return jsonify({'error': '名称过长、首尾有空格或含不支持的字符'}), 400
    try:
        fd = os.open(parent, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
        try:
            if old is None:
                os.mkdir(name, dir_fd=fd)
            else:
                source = os.path.join(parent, old)
                if not stat.S_ISDIR(os.stat(old, dir_fd=fd, follow_symlinks=False).st_mode):
                    return jsonify({'error': '只能重命名实际文件夹'}), 400
                if source in (DOWNLOADS, BACKUP):
                    return jsonify({'error': '不能重命名受保护目录'}), 403
                if _directory_in_use(source):
                    return jsonify({'error': '文件夹中有传输任务，请等任务结束后再重命名'}), 409
                if old != name:
                    _rename_folder(fd, old, name)
        finally:
            os.close(fd)
    except FileExistsError:
        return jsonify({'error': '该名称已被占用，请换一个名称'}), 409
    except (FileNotFoundError, NotADirectoryError):
        return jsonify({'error': '文件夹不存在，请刷新目录'}), 404
    except PermissionError:
        return jsonify({'error': '没有权限修改该文件夹'}), 403
    except OSError as e:
        return jsonify({'error': f'文件夹操作失败：{e.strerror}'}), 500
    return jsonify({'path': os.path.join(parent, name)})


# ---- 上传服务器文件 ----
@app.route('/api/upload-server', methods=['POST'])
@require_auth
def api_upload_server():
    data = request.get_json()
    remote_dir = data.get('path', '/')
    local_paths = data.get('local_paths')
    if not local_paths:
        local_path = data.get('local_path', '').strip()
        if not local_path:
            return jsonify({'error': 'local_paths required'}), 400
        local_paths = [local_path]
    if not isinstance(local_paths, list):
        return jsonify({'error': 'local_paths must be an array'}), 400

    valid_paths = []
    for p in local_paths:
        p = p.strip()
        if not os.path.isabs(p):
            return jsonify({'error': f'path must be absolute: {p}'}), 400
        if not _is_safe_server_path(p):
            return jsonify({'error': f'path not allowed: {p}'}), 403
        if os.path.isdir(p) and any(os.path.islink(os.path.join(root, entry))
                                     for root, dirs, files in os.walk(p)
                                     for entry in dirs + files):
            return jsonify(error='上传目录包含符号链接，请改选具体文件'), 400
        if not os.path.exists(p):
            return jsonify({'error': f'path not found: {p}'}), 404
        valid_paths.append(p)

    display_name = os.path.basename(valid_paths[0]) if len(valid_paths) == 1 else f'{os.path.basename(valid_paths[0])} 等 {len(valid_paths)} 项'
    args = ['upload'] + valid_paths + [remote_dir]
    tid = add_task('upload', display_name, dest_path=remote_dir)

    def do_upload():
        try:
            update_task(tid, status='running', progress=10, message='正在上传到百度网盘...')
            rc, out, err = run_bpcs(args, timeout=None, task_id=tid)
            if not command_failed(rc, out, err):
                update_task(tid, status='done', progress=100, message='上传完成')
            else:
                detail = (out + err)[-300:] if (out or err) else '未知错误'
                update_task(tid, status='failed', progress=0, message=f'上传失败: {detail}')
        except Exception as e:
            update_task(tid, status='failed', progress=0, message=str(e))

    threading.Thread(target=do_upload, daemon=True).start()
    return jsonify({'task_id': tid, 'message': '上传任务已创建'})


# ---- 下载 ----
@app.route('/api/download')
@require_auth
def api_download():
    path = request.args.get('path', '')
    if not path:
        return jsonify({'error': 'path required'}), 400

    filename = os.path.basename(path)
    tmp_dir = os.path.join(UPLOAD_DIR, f'dl_{make_task_id()}')
    os.makedirs(tmp_dir, exist_ok=True)

    downloaded = None
    try:
        rc, out, err = run_bpcs(['download', path, '--saveto', tmp_dir], timeout=300)
        if rc != 0:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            return jsonify({'error': 'download failed', 'detail': (out + err)[:200]}), 500

        for f in os.listdir(tmp_dir):
            if f == filename or f.startswith(filename):
                downloaded = os.path.join(tmp_dir, f)
                break

        if not downloaded or not os.path.exists(downloaded):
            shutil.rmtree(tmp_dir, ignore_errors=True)
            return jsonify({'error': 'file not found after download'}), 500
    except Exception as e:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        return jsonify({'error': str(e)}), 500

    @after_this_request
    def cleanup(response):
        try:
            shutil.rmtree(tmp_dir, ignore_errors=True)
        except:
            pass
        return response

    return send_file(downloaded, as_attachment=True, download_name=filename)


# ---- 下载到服务器 ----
def verified_download(task_id, remote_path, save_dir):
    target = os.path.join(save_dir, os.path.basename(remote_path))
    if os.path.islink(target):
        raise ValueError('目标文件不能是符号链接')
    rc, meta, err = run_bpcs(['meta', remote_path], task_id=task_id)
    size = re.search(r'^\s*文件大小\s+(\d+)\b', meta, re.M)
    if rc or not size:
        raise ValueError('无法获取网盘文件大小，请刷新列表检查路径。' + (meta + err).strip()[-240:])
    expected = int(size.group(1))
    with tasks_lock:
        if tasks[task_id]['status'] != 'running':
            raise RuntimeError("任务已停止")
    rc, out, err = run_bpcs(['download', '--saveto', save_dir, remote_path],
                            timeout=None, task_id=task_id)
    detail = (out + err).strip()[-300:]
    if rc or '下载完成, 保存位置:' not in out or '下载失败' in out or '校验失败' in out:
        raise ValueError('未确认下载完成。' + detail)
    if not os.path.isfile(target) or os.path.islink(target):
        raise ValueError('目标文件不存在或不是普通文件：' + target)
    actual = os.path.getsize(target)
    if actual != expected:
        raise ValueError(f'文件大小不符，实际 {actual} 字节，预期 {expected} 字节')
    return target


def download_server_file(task_id, remote_path, save_dir):
    try:
        update_task(task_id, status='running', progress=0, message='正在核对网盘文件...')
        target = verified_download(task_id, remote_path, save_dir)
        status, message = 'done', '下载完成：' + target
    except Exception as exc:
        status, message = 'failed', f'下载失败：{exc}'
    with tasks_lock:
        task = tasks.get(task_id)
        if task and task['status'] == 'running':
            task.update(status=status, progress=100 if status == 'done' else 0,
                        message=message, updated_at=time.time())


@app.route('/api/download-to-server', methods=['POST'])
@require_auth
def api_download_to_server():
    data = request.get_json()
    paths = data.get('paths', [])
    local_dir = data.get('local_dir', '').strip()
    if not isinstance(paths, list) or not paths or any(
            not isinstance(p, str) or not p.startswith('/') or os.path.basename(p) in ('', '.', '..')
            for p in paths):
        return jsonify(error='请选择网盘文件'), 400
    if not local_dir:
        return jsonify({'error': 'local_dir required'}), 400
    if not os.path.isabs(local_dir):
        return jsonify({'error': 'local_dir must be absolute path'}), 400
    if not _is_writeable_server_path(local_dir):
        return jsonify({'error': '请选择 downloads 中的目录'}), 403

    os.makedirs(local_dir, exist_ok=True)

    task_ids = []
    for path in paths:
        filename = os.path.basename(path)
        tid = add_task('download', filename, dest_path=path, local_path=os.path.join(local_dir, filename))
        threading.Thread(target=download_server_file, args=(tid, path, local_dir), daemon=True).start()
        task_ids.append(tid)

    return jsonify({'task_ids': task_ids, 'message': '下载任务已创建'})


@contextmanager
def transferred_share(url, pwd):
    """转存时串行切换 CLI 当前目录，下载期间释放锁。"""
    root = '/.share_tmp_' + uuid.uuid4().hex
    created = False
    try:
        with share_transfer_lock:
            rc, out, err = run_bpcs(['pwd'], timeout=30)
            original = out.strip().splitlines()[-1] if out.strip() else ''
            if rc or not original.startswith('/'):
                raise ValueError('无法确认网盘工作目录')
            if command_failed(*run_bpcs(['mkdir', root], timeout=30)):
                raise ValueError('无法创建转存目录')
            created = True
            try:
                run_bpcs(['cd', root], timeout=30)
                if run_bpcs(['pwd'], timeout=30)[1].strip().rstrip('/') != root:
                    raise ValueError('无法进入转存目录')
                args = ['transfer', url] + ([pwd] if pwd else [])
                if command_failed(*run_bpcs(args, timeout=300)):
                    raise ValueError('转存失败，请检查分享链接和提取码')
            finally:
                run_bpcs(['cd', original], timeout=30)
        items, _ = parse_ls(root, recursive=True)
        if not items:
            raise ValueError('未找到转存文件，请检查分享链接和提取码')
        yield root, items
    finally:
        if created:
            with share_transfer_lock:
                if command_failed(*run_bpcs(['rm', root], timeout=60)):
                    logger.warning('转存目录清理失败 %s', root)


@app.route('/api/share-download-to-server', methods=['POST'])
@require_auth
def api_share_download_to_server():
    """把别人的分享链接转存到自己网盘临时目录，下载到服务器指定目录，清理临时目录"""
    data = request.get_json()
    url = data.get('url', '').strip()
    pwd = data.get('pwd', '').strip()
    local_dir = data.get('local_dir', '').strip()

    if not url:
        return jsonify({'error': 'url required'}), 400
    if not local_dir:
        return jsonify({'error': 'local_dir required'}), 400
    if not os.path.isabs(local_dir):
        return jsonify({'error': 'local_dir must be absolute path'}), 400
    if not _is_writeable_server_path(local_dir):
        return jsonify({'error': '请选择 downloads 中的目录'}), 403

    # 整合链接中提取提取码
    m = re.search(r'[?&]pwd=([^&]+)', url)
    if m:
        pwd = pwd or m.group(1)
        url = re.sub(r'[?&]pwd=[^&]+', '', url).rstrip('?')

    tid = add_task('share_download', '分享下载', dest_path=local_dir)

    def do_share_download():
        try:
            os.makedirs(local_dir, exist_ok=True)
            update_task(tid, status='running', progress=5, message='准备转存...')
            with transferred_share(url, pwd) as (root, items):
                total = len(items)
                for i, item in enumerate(items, 1):
                    with tasks_lock:
                        if tasks[tid].get('cancelled'):
                            return
                    path = item['path']
                    relative = os.path.relpath(path, root)
                    folder = os.path.join(local_dir, os.path.dirname(relative))
                    base = os.path.realpath(local_dir)
                    if os.path.commonpath([base, os.path.realpath(folder)]) != base:
                        raise ValueError('分享文件路径超出目标目录')
                    os.makedirs(folder, exist_ok=True)
                    update_task(tid, message=f'下载 {i}/{total}: {item["name"]}')
                    verified_download(tid, path, folder)
            update_task(tid, status='done', progress=100, message=f'下载完成，共 {total} 项')
        except Exception as e:
            update_task(tid, status='failed', progress=0, message=f'分享下载失败：{e}')

    threading.Thread(target=do_share_download, daemon=True).start()
    return jsonify({'success': True, 'task_id': tid})


# ---- 获取直链 ----
@app.route('/api/download-link')
@require_auth
def api_download_link():
    path = request.args.get('path', '')
    if not path:
        return jsonify({'error': 'path required'}), 400
    rc, out, err = run_bpcs(['locate', path], timeout=60)
    if rc != 0:
        return jsonify({'error': 'failed to get link', 'detail': (out + err)[:200]}), 500
    links = re.findall(r'https?://\S+', out)
    if not links:
        return jsonify({'error': 'no link found'}), 500
    return jsonify({'links': links})


@app.route('/api/share-link', methods=['POST'])
@require_auth
def api_share_link():
    data = request.get_json()
    url = data.get('url', '').strip()
    pwd = data.get('pwd', '').strip()

    if not url:
        return jsonify({'error': 'url required'}), 400

    # 从整合链接中提取提取码
    m = re.search(r'[?&]pwd=([^&]+)', url)
    if m:
        pwd = pwd or m.group(1)
        url = re.sub(r'[?&]pwd=[^&]+', '', url).rstrip('?')

    links = []
    try:
        with transferred_share(url, pwd) as (_, items):
            for item in items:
                rc, out, _ = run_bpcs(['locate', item['path']], timeout=60)
                urls = re.findall(r'https?://\S+', out)
                if not rc and urls:
                    links.append({'name': item['name'], 'path': item['path'], 'url': urls[0]})
    except ValueError as e:
        return jsonify({'error': str(e)}), 502
    return jsonify({'links': links})


# ---- 预览 ----
@app.route('/api/preview')
@require_auth
def api_preview():
    path = request.args.get('path', '')
    if not path:
        return jsonify({'error': 'path required'}), 400

    filename = os.path.basename(path)
    ext = os.path.splitext(filename)[1].lower()
    tmp_dir = os.path.join(UPLOAD_DIR, f'pv_{make_task_id()}')
    os.makedirs(tmp_dir, exist_ok=True)

    downloaded = None
    try:
        rc, out, err = run_bpcs(['download', path, '--saveto', tmp_dir], timeout=300)
        if rc != 0:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            return jsonify({'error': 'download failed', 'detail': (out + err)[:200]}), 500

        for f in os.listdir(tmp_dir):
            if f == filename or f.startswith(filename):
                downloaded = os.path.join(tmp_dir, f)
                break

        if not downloaded or not os.path.exists(downloaded):
            shutil.rmtree(tmp_dir, ignore_errors=True)
            return jsonify({'error': 'file not found after download'}), 500
    except Exception as e:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        return jsonify({'error': str(e)}), 500

    @after_this_request
    def cleanup(response):
        try:
            shutil.rmtree(tmp_dir, ignore_errors=True)
        except:
            pass
        return response

    if ext in ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp']:
        mt = f'image/{ext.lstrip(".")}'
        if ext == '.jpg':
            mt = 'image/jpeg'
        return send_file(downloaded, mimetype=mt)
    elif ext in ['.mp4', '.webm', '.mov']:
        mt = f'video/{ext.lstrip(".")}'
        return send_file(downloaded, mimetype=mt)
    elif ext in ['.mp3', '.wav', '.ogg', '.m4a']:
        mt = f'audio/{ext.lstrip(".")}'
        if ext == '.m4a':
            mt = 'audio/mp4'
        return send_file(downloaded, mimetype=mt)
    else:
        try:
            with open(downloaded, 'r', encoding='utf-8') as f:
                content = f.read(1024 * 1024)
            return jsonify({'type': 'text', 'content': content})
        except UnicodeDecodeError:
            return jsonify({'type': 'binary', 'message': '该文件类型不支持预览'})


# ---- 缩略图 ----
@app.route('/api/thumbnail')
@require_auth
def api_thumbnail():
    path = request.args.get('path', '')
    if not path:
        return jsonify({'error': 'path required'}), 400

    ext = os.path.splitext(path)[1].lower()
    if ext not in ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp']:
        return jsonify({'error': 'not an image'}), 400

    cache_key = hashlib.md5(f'{path}_250x250'.encode()).hexdigest()
    cache_path = os.path.join(THUMB_DIR, f'{cache_key}.jpg')

    if os.path.exists(cache_path):
        return send_file(cache_path, mimetype='image/jpeg')

    filename = os.path.basename(path)
    tmp_dir = os.path.join(UPLOAD_DIR, f'thumb_{make_task_id()}')
    os.makedirs(tmp_dir, exist_ok=True)

    try:
        rc, out, err = run_bpcs(['download', path, '--saveto', tmp_dir], timeout=120)
        if rc != 0:
            return jsonify({'error': 'download failed', 'detail': (out + err)[:200]}), 500

        downloaded = None
        for f in os.listdir(tmp_dir):
            if f == filename or f.startswith(filename):
                downloaded = os.path.join(tmp_dir, f)
                break

        if not downloaded or not os.path.exists(downloaded):
            return jsonify({'error': 'file not found after download'}), 500

        with Image.open(downloaded) as img:
            img.thumbnail((250, 250), Image.LANCZOS)
            if img.mode in ('RGBA', 'P'):
                img = img.convert('RGB')
            img.save(cache_path, 'JPEG', quality=85)
    except Exception as e:
        return jsonify({'error': str(e)}), 500
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    return send_file(cache_path, mimetype='image/jpeg')


# ---- 离线下载 ----
@app.route('/api/offline/add', methods=['POST'])
@require_auth
def api_offline_add():
    data = request.get_json()
    url = data.get('url', '')
    save_path = data.get('path', '/')
    if not url:
        return jsonify({'error': 'url required'}), 400
    rc, out, _ = run_bpcs(['offlinedl', 'add', f'-path={save_path}', url])
    return jsonify({'success': rc == 0, 'detail': out})


@app.route('/api/offline/list')
@require_auth
def api_offline_list():
    items, raw = parse_offlinedl()
    if items is None:
        return jsonify({'error': 'failed', 'detail': raw}), 500
    return jsonify({'tasks': items})


@app.route('/api/offline/cancel', methods=['POST'])
@require_auth
def api_offline_cancel():
    data = request.get_json()
    task_id = data.get('task_id', '')
    if not task_id:
        return jsonify({'error': 'task_id required'}), 400
    rc, _, _ = run_bpcs(['offlinedl', 'cancel', task_id])
    return jsonify({'success': rc == 0})


# ---- 任务进度 ----
@app.route('/api/tasks/<task_id>')
@require_auth
def api_task(task_id):
    with tasks_lock:
        t = tasks.get(task_id)
    if not t:
        return jsonify({'error': 'not found'}), 404
    # 进程和本地临时路径仅供后台使用。
    resp = {k: v for k, v in t.items() if k not in ('proc', 'local_path', 'action_args', 'cancelled')}
    return jsonify(resp)


@app.route('/api/tasks')
@require_auth
def api_tasks():
    with tasks_lock:
        ts = [{k: v for k, v in t.items() if k not in ('proc', 'local_path', 'action_args', 'cancelled')} for t in tasks.values()]
    return jsonify({'tasks': ts})


@app.route('/api/tasks/<task_id>/cancel', methods=['POST'])
@require_auth
def api_task_cancel(task_id):
    with tasks_lock:
        t = tasks.get(task_id)
        if not t:
            return jsonify({'error': 'not found'}), 404
        if t['status'] not in ('running', 'pending', 'paused'):
            return jsonify({'error': '任务已结束'}), 409
        t.update(cancelled=True, status='failed', message='已取消', updated_at=time.time())
        if t['proc']:
            t['proc'].kill()
    return jsonify({'status': 'cancelled'})


def signal_transfer(task_id, pause):
    with tasks_lock:
        t = tasks.get(task_id)
        if not t:
            return jsonify({'error': 'not found'}), 404
        proc = t['proc']
        if (t['status'] != ('running' if pause else 'paused') or not proc
                or proc.poll() is not None or proc.args[1] not in ('upload', 'download')):
            return jsonify({'error': '当前阶段无法暂停或继续，请稍后重试'}), 409
        proc.send_signal(signal.SIGSTOP if pause else signal.SIGCONT)
        if proc.poll() is not None:
            return jsonify({'error': '传输进程已经退出'}), 409
        t.update(status='paused' if pause else 'running',
                 message='已暂停' if pause else '传输中...', updated_at=time.time())
        return jsonify({'status': t['status']})


@app.route('/api/tasks/<task_id>/pause', methods=['POST'])
@require_auth
def api_task_pause(task_id):
    return signal_transfer(task_id, True)


@app.route('/api/tasks/<task_id>/resume', methods=['POST'])
@require_auth
def api_task_resume(task_id):
    return signal_transfer(task_id, False)


# ---- 缓存管理 API ----
def cached_thumbnails():
    if os.path.islink(THUMB_DIR) or not os.path.isdir(THUMB_DIR):
        return
    with os.scandir(THUMB_DIR) as entries:
        for entry in entries:
            if re.fullmatch(r'[a-f0-9]{32}\.jpg', entry.name) and entry.is_file(follow_symlinks=False):
                yield entry


def thumbnail_cache_size():
    total = 0
    for entry in cached_thumbnails():
        try:
            total += entry.stat(follow_symlinks=False).st_size
        except FileNotFoundError:
            continue
    return total


@app.route('/api/cache/status')
@require_auth
def api_cache_status():
    return jsonify({'items': [{'key': 'thumbnails', 'path': THUMB_DIR,
                               'size': thumbnail_cache_size(), 'desc': '缩略图缓存',
                               'exists': os.path.isdir(THUMB_DIR)}]})


@app.route('/api/cache/clear', methods=['POST'])
@require_auth
def api_cache_clear():
    target = (request.get_json() or {}).get('target')
    if target != 'thumbnails':
        return jsonify({'error': '只允许清理缩略图缓存'}), 400
    cleared = 0
    try:
        for entry in cached_thumbnails():
            try:
                os.remove(entry.path)
                cleared += 1
            except FileNotFoundError:
                continue
    except OSError as e:
        return jsonify({'error': str(e)}), 500
    return jsonify({'cleared': cleared, 'remaining_size': thumbnail_cache_size(), 'target': target})


# ---- 定时备份 API ----
@app.route('/api/backup/jobs')
@require_auth
def api_backup_jobs():
    with backup_jobs_lock:
        jobs = []
        for jid, j in backup_jobs.items():
            job_copy = dict(j)
            job_copy.pop('next_run', None)
            # 尝试获取下次执行时间
            try:
                trigger = parse_schedule(j['schedule'])
                nxt = trigger.get_next_fire_time(None, datetime.now())
                job_copy['next_run'] = int(nxt.timestamp()) if nxt else None
            except Exception:
                job_copy['next_run'] = None
            jobs.append(job_copy)
    return jsonify({'jobs': jobs})


@app.route('/api/backup/jobs', methods=['POST'])
@require_auth
def api_backup_create():
    data = request.get_json()
    name = data.get('name', '').strip()
    source = data.get('source', '').strip()
    dest = data.get('dest', '').strip()
    schedule_str = data.get('schedule', '').strip()

    if not name:
        return jsonify({'error': 'name required'}), 400
    if not source:
        return jsonify({'error': 'source required'}), 400

    # 校验每一个源路径
    sources = [s.strip() for s in source.split('\n') if s.strip()]
    if not sources:
        return jsonify({'error': 'source required'}), 400
    for s in sources:
        if not os.path.isabs(s):
            return jsonify({'error': f'source must be absolute path: {s}'}), 400
        if not _is_safe_server_path(s):
            return jsonify({'error': f'source path not allowed: {s}'}), 403

    if not dest:
        return jsonify({'error': 'dest required'}), 400
    if not dest.startswith('/'):
        return jsonify({'error': 'dest must be absolute path starting with /'}), 400
    if not schedule_str:
        return jsonify({'error': 'schedule required'}), 400

    try:
        parse_schedule(schedule_str)
    except ValueError as e:
        return jsonify({'error': str(e)}), 400

    jid = make_task_id()
    job = {
        'id': jid,
        'name': name,
        'source': source,
        'dest': dest,
        'schedule': schedule_str,
        'enabled': True,
        'created_at': int(time.time()),
        'last_run': None,
        'next_run': None
    }
    with backup_jobs_lock:
        backup_jobs[jid] = job
    save_backup_jobs()
    register_backup_job(jid)
    return jsonify({'job': job})


@app.route('/api/backup/jobs/<job_id>', methods=['DELETE'])
@require_auth
def api_backup_delete(job_id):
    with backup_jobs_lock:
        job = backup_jobs.pop(job_id, None)
    if not job:
        return jsonify({'error': 'not found'}), 404
    unregister_backup_job(job_id)
    save_backup_jobs()
    return jsonify({'success': True})


@app.route('/api/backup/jobs/<job_id>/toggle', methods=['POST'])
@require_auth
def api_backup_toggle(job_id):
    with backup_jobs_lock:
        job = backup_jobs.get(job_id)
    if not job:
        return jsonify({'error': 'not found'}), 404
    job['enabled'] = not job.get('enabled', True)
    save_backup_jobs()
    if job['enabled']:
        register_backup_job(job_id)
    else:
        unregister_backup_job(job_id)
    return jsonify({'enabled': job['enabled']})


@app.route('/api/backup/jobs/<job_id>/run', methods=['POST'])
@require_auth
def api_backup_run(job_id):
    with backup_jobs_lock:
        job = backup_jobs.get(job_id)
    if not job:
        return jsonify({'error': 'not found'}), 404
    if not job.get('enabled'):
        return jsonify({'error': '请先启用备份任务'}), 409
    execute_backup_job(job_id)
    return jsonify({'success': True})


@app.route('/api/backup/jobs/<job_id>/logs')
@require_auth
def api_backup_logs(job_id):
    logs = load_backup_logs().get(job_id, [])
    return jsonify({'logs': logs})


# ---- 静态页面 ----
@app.route('/')
def index():
    return send_file('index.html')


if __name__ == '__main__':
    load_backup_jobs()
    for jid in list(backup_jobs.keys()):
        if backup_jobs[jid].get('enabled'):
            register_backup_job(jid)
    scheduler.start()
    from waitress import serve
    serve(app, host=os.getenv('PANPILOT_HOST', '127.0.0.1'),
          port=int(os.getenv('PANPILOT_PORT', '8080')), threads=8)
