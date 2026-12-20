"""pappai file operations inside a sandbox: one JSON request on stdin, one JSON reply on stdout."""
import base64
import errno
import json
import os
import shutil
import stat
import sys
import tempfile

CODES = {
    errno.EACCES: 'pappai.permission_denied', errno.EPERM: 'pappai.permission_denied', errno.EROFS: 'pappai.permission_denied',
    errno.ENOENT: 'pappai.not_found', errno.EEXIST: 'pappai.file_exists', errno.ENOTEMPTY: 'pappai.not_empty',
    errno.ENOTDIR: 'pappai.wrong_type', errno.EISDIR: 'pappai.wrong_type',
}
LIMIT = 1024 * 1024


class Fail(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def describe(path, entry_stat):
    mode = entry_stat.st_mode
    kind = 'directory' if stat.S_ISDIR(mode) else 'file' if stat.S_ISREG(mode) else 'symlink' if stat.S_ISLNK(mode) else 'other'
    info = {'type': kind, 'size': entry_stat.st_size, 'mtime': int(entry_stat.st_mtime * 1000)}
    if kind == 'file' and mode & 0o111:
        info['executable'] = True
    if kind == 'symlink':
        info['target'] = os.readlink(path)
    return info


def decode(req):
    content = req.get('content', '')
    data = base64.b64decode(content) if req.get('encoding') == 'base64' else content.encode()
    if len(data) > LIMIT:
        raise Fail('pappai.invalid_input', 'Inline content is limited to 1 MiB')
    return data


def write(req):
    path, mode = req['path'], req.get('mode', 'replace')
    data = decode(req)
    if mode == 'create':
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
    elif mode == 'append':
        with open(path, 'ab') as f:
            f.write(data)
    elif mode == 'replace':
        if req.get('atomic', True):
            directory = os.path.dirname(path) or '/'
            fd, tmp = tempfile.mkstemp(dir=directory, prefix='.pappai-write-')
            try:
                with os.fdopen(fd, 'wb') as f:
                    f.write(data)
                if os.path.exists(path):
                    shutil.copymode(path, tmp)
                os.replace(tmp, path)
            except BaseException:
                if os.path.exists(tmp):
                    os.unlink(tmp)
                raise
        else:
            with open(path, 'wb') as f:
                f.write(data)
    else:
        raise Fail('pappai.invalid_input', 'mode is create, replace or append')
    return {}


def copy(src, dst, overwrite, recursive):
    if os.path.lexists(dst) and not overwrite:
        raise OSError(errno.EEXIST, 'exists')
    if os.path.isdir(src) and not os.path.islink(src):
        if not recursive:
            raise Fail('pappai.wrong_type', 'Copying a directory needs recursive')
        shutil.copytree(src, dst, symlinks=True, dirs_exist_ok=overwrite)
    else:
        shutil.copy2(src, dst, follow_symlinks=False)


def handle(req):
    op = req['op']
    path = req.get('path')
    if op == 'stat':
        return describe(path, os.lstat(path))
    if op == 'list':
        entries = []
        with os.scandir(path) as it:
            for e in it:
                entries.append(dict(describe(e.path, e.stat(follow_symlinks=False)), name=e.name))
        return {'entries': sorted(entries, key=lambda x: x['name'])}
    if op == 'read':
        offset, length = req.get('offset', 0), req.get('length', LIMIT)
        if not isinstance(offset, int) or not isinstance(length, int) or isinstance(offset, bool) or isinstance(length, bool) or offset < 0 or length < 0:
            raise Fail('pappai.invalid_input', 'offset and length must be non-negative integers')
        if length > LIMIT:
            raise Fail('pappai.invalid_input', 'Inline reads are limited to 1 MiB')
        with open(path, 'rb') as f:
            f.seek(offset)
            data = f.read(length)
        if req.get('encoding', 'base64') == 'utf8':
            return {'content': data.decode('utf-8', errors='replace'), 'encoding': 'utf8'}
        return {'content': base64.b64encode(data).decode(), 'encoding': 'base64'}
    if op == 'write':
        return write(req)
    if op == 'mkdir':
        (os.makedirs if req.get('parents') else os.mkdir)(path)
        return {}
    if op == 'remove':
        if os.path.isdir(path) and not os.path.islink(path):
            if req.get('recursive'):
                shutil.rmtree(path)
            else:
                os.rmdir(path)
        else:
            os.unlink(path)
        return {}
    if op == 'move':
        src, dst = req['from'], req['to']
        # preserveMode (used by HTTP uploads): a replaced regular file keeps its permission bits.
        if req.get('preserveMode') and os.path.isfile(dst) and not os.path.islink(dst):
            shutil.copymode(dst, src)
        if os.path.lexists(dst) and not req.get('overwrite'):
            raise OSError(errno.EEXIST, 'exists')
        # Without overwrite a file moves by link and unlink: link fails if the target appeared meanwhile, where a
        # check before rename would replace it. Directories, and filesystems without hard links, fall back to rename.
        if not req.get('overwrite') and (os.path.islink(src) or not os.path.isdir(src)):
            try:
                os.link(src, dst, follow_symlinks=False)
            except OSError as e:
                if e.errno == errno.EEXIST:
                    raise
            else:
                os.unlink(src)
                return {}
        try:
            os.rename(src, dst)
        except OSError as e:
            if e.errno != errno.EXDEV:
                raise
            copy(src, dst, req.get('overwrite'), True)
            if os.path.isdir(src) and not os.path.islink(src):
                shutil.rmtree(src)
            else:
                os.unlink(src)
        return {}
    if op == 'copy':
        copy(req['from'], req['to'], req.get('overwrite'), req.get('recursive'))
        return {}
    raise Fail('pappai.invalid_input', 'Unknown file operation')


def main():
    try:
        req = json.loads(sys.stdin.readline())
        reply = {'result': handle(req)}
    except Fail as e:
        reply = {'error': {'code': e.code, 'message': str(e)}}
    except OSError as e:
        code = CODES.get(e.errno, 'pappai.io')
        reply = {'error': {'code': code, 'message': os.strerror(e.errno) if e.errno else str(e), **({'data': {'errno': e.errno}} if code == 'pappai.io' else {})}}
    except (KeyError, ValueError, TypeError) as e:
        reply = {'error': {'code': 'pappai.invalid_input', 'message': f'Invalid request: {e}'}}
    sys.stdout.write(json.dumps(reply) + '\n')


main()
