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


def write_in_place(path, data):
    """Overwrites an existing regular file without following a link."""
    fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'wb') as f:
        f.truncate(0)
        f.write(data)


def write_atomically(path, data):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or '/', prefix='.pappai-write-')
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
        atomic = req.get('atomic')
        if atomic is None and os.path.isfile(path) and not os.path.islink(path):
            # A file opened by a key of its own is a mount point: it cannot be renamed over (EBUSY), and its directory
            # may be closed to the node. It is then written in place.
            try:
                write_atomically(path, data)
            except OSError as e:
                if e.errno not in (errno.EBUSY, errno.EROFS, errno.EACCES):
                    raise
                write_in_place(path, data)
        elif atomic is None or atomic:
            write_atomically(path, data)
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


def tree_bytes(path):
    """Bytes of the regular files under a path, without following links."""
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode):
        return st.st_size if stat.S_ISREG(st.st_mode) else 0
    total = 0
    for root, dirs, files in os.walk(path):
        for name in files:
            try:
                s = os.lstat(os.path.join(root, name))
            except OSError:
                continue
            if stat.S_ISREG(s.st_mode):
                total += s.st_size
    return total


def signature(path):
    """What a copy must reproduce: relative paths with their type and size, links with their target."""
    out = {}
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode):
        return {'.': (stat.S_IFMT(st.st_mode), st.st_size if stat.S_ISREG(st.st_mode) else os.readlink(path) if stat.S_ISLNK(st.st_mode) else 0)}
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            p = os.path.join(root, name)
            s = os.lstat(p)
            out[os.path.relpath(p, path)] = (stat.S_IFMT(s.st_mode), s.st_size if stat.S_ISREG(s.st_mode) else os.readlink(p) if stat.S_ISLNK(s.st_mode) else 0)
    return out


def free_name(path):
    """The first of 'name (2).ext', 'name (3).ext', ... that does not exist."""
    head, tail = os.path.split(path)
    stem, ext = os.path.splitext(tail)
    n = 2
    while True:
        candidate = os.path.join(head, f'{stem} ({n}){ext}')
        if not os.path.lexists(candidate):
            return candidate
        n += 1


def contains(directory, path):
    """Whether path (resolved) is directory (resolved) or lies inside it."""
    d, p = os.path.realpath(directory), os.path.realpath(path)
    return p == d or p.startswith(d.rstrip('/') + '/')


def remove_any(path):
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path)
    else:
        os.unlink(path)


def move_one(src, dst, overwrite):
    """rename, or across mounts (EXDEV) copy, check the copy, then remove the source."""
    if not overwrite and os.path.lexists(dst):
        raise OSError(errno.EEXIST, 'exists')
    try:
        os.rename(src, dst)
    except OSError as e:
        if e.errno != errno.EXDEV:
            raise
        expected = signature(src)
        copy(src, dst, overwrite, True)
        if signature(dst) != expected:
            raise Fail('pappai.io', 'The copy differs from the source; the source was kept')
        remove_any(src)


def merge(src, dst, move):
    """Merges the directory src into the directory dst. New entries arrive, the target's own stay, two directories
    merge again, and any other clash keeps both under a free name. A move removes what it took from src."""
    for name in sorted(os.listdir(src)):
        s, d = os.path.join(src, name), os.path.join(dst, name)
        s_dir = os.path.isdir(s) and not os.path.islink(s)
        if os.path.lexists(d):
            if s_dir and os.path.isdir(d) and not os.path.islink(d):
                merge(s, d, move)
                continue
            d = free_name(d)
        if move:
            move_one(s, d, False)
        else:
            copy(s, d, False, True)
    if move:
        os.rmdir(src)


def handle(req):
    op = req['op']
    path = req.get('path')
    if op == 'probe':
        entries = []
        for p in req['paths']:
            try:
                st = os.lstat(p)
                entries.append(dict(describe(p, st), bytes=tree_bytes(p)))
            except OSError as e:
                entries.append({'error': {'code': CODES.get(e.errno, 'pappai.io'), 'message': os.strerror(e.errno) if e.errno else str(e)}})
        return {'entries': entries}
    if op == 'free':
        return {'path': free_name(path)}
    if op == 'merge':
        merge(req['from'], req['to'], bool(req.get('move')))
        return {}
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
        # keep: an entry that must survive (a batch's source when it replaces the target). A path that contains it is
        # refused; a link is only unlinked, so it never counts as containing.
        keep = req.get('keep')
        if keep is not None and not os.path.islink(path) and contains(path, keep):
            raise Fail('pappai.invalid_input', 'The target contains the source; it was not removed')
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
        # The fallback keeps the request's overwrite: a target that appeared meanwhile is not replaced.
        move_one(src, dst, bool(req.get('overwrite')))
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
