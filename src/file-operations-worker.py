import contextlib
import ctypes
import json
import os
import posixpath
import stat
import sys
import uuid


class Cancelled(Exception):
    pass


def emit(**event):
    print(json.dumps(event), flush=True)


def receive():
    line = sys.stdin.buffer.readline()
    if not line:
        raise Cancelled()
    response = json.loads(line)
    if response.get("cancelled"):
        raise Cancelled()
    return response


def authorize(path, write=False):
    # The controller checks the current USER policy before each side effect.
    # The worker is independently confined to the initial USER mount profile.
    emit(allow=path, write=write)
    if not receive()["allowed"]:
        raise PermissionError("File access denied")


@contextlib.contextmanager
def parent(path, write=False):
    directory, name = posixpath.split(path)
    if not name or path == "/tmp":
        raise PermissionError("This directory cannot be changed")
    authorize(path, write)
    if write:
        authorize(directory, True)
    flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        for component in directory.split("/")[1:]:
            if component:
                child = os.open(component, flags, dir_fd=fd)
                os.close(fd)
                fd = child
        yield fd, name
    finally:
        os.close(fd)


def info(fd, name):
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def kind(value):
    if stat.S_ISDIR(value.st_mode):
        return "directory"
    if stat.S_ISREG(value.st_mode):
        return "file"
    if stat.S_ISLNK(value.st_mode):
        return "symlink"
    raise ValueError("Only ordinary files, directories and symbolic links are supported")


def same(first, second):
    return (first is not None and second is not None
            and (first.st_dev, first.st_ino) == (second.st_dev, second.st_ino))


def unchanged(first, second):
    return (same(first, second)
            and (first.st_mtime_ns, first.st_ctime_ns, first.st_size)
            == (second.st_mtime_ns, second.st_ctime_ns, second.st_size))


def conflict(path, source_kind, target_kind, new_folder=False):
    choices = ["skip"]
    if not new_folder and source_kind == target_kind and source_kind in ("file", "directory"):
        choices.append("merge" if source_kind == "directory" else "replace")
    choices.append("keepBoth")
    emit(conflict={"path": path, "choices": choices})
    return receive()["choice"]


def next_candidate(requested, number, is_directory):
    base, extension = (requested, "") if is_directory else posixpath.splitext(requested)
    suffix = " (" + str(number) + ")" + extension
    # Leave room for the suffix on a typical POSIX filename of 255 bytes.
    while len(os.fsencode(base + suffix)) > 255 and base:
        base = base[:-1]
    return base + suffix


def choose_target(dir_fd, requested, target, source_kind, source_info=None, new_folder=False):
    existing = info(dir_fd, requested)
    if existing is None:
        return requested, None, "create"
    if same(source_info, existing):
        return requested, existing, "skip"
    try:
        target_kind = kind(existing)
    except ValueError:
        target_kind = "special"
    choice = conflict(target, source_kind, target_kind, new_folder)
    if choice == "skip":
        return requested, existing, choice
    if choice == "keepBoth":
        for count in range(2, 10002):
            candidate = next_candidate(requested, count, source_kind == "directory")
            candidate_path = posixpath.join(posixpath.dirname(target), candidate)
            authorize(candidate_path, True)
            if info(dir_fd, candidate) is None:
                return candidate, None, "create"
        raise OSError("Unable to find a free name")
    authorize(target, True)
    if not unchanged(existing, info(dir_fd, requested)):
        raise OSError("Destination changed while waiting for confirmation")
    return requested, existing, choice


def unlink_checked(path, expected, is_directory=False, contents_can_change=False):
    with parent(path, True) as (fd, name):
        observed = info(fd, name)
        if not (same if contents_can_change else unchanged)(expected, observed):
            raise OSError("Source changed during the operation")
        if is_directory:
            os.rmdir(name, dir_fd=fd)
        else:
            os.unlink(name, dir_fd=fd)


def children(fd, name, expected):
    handle = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    if not same(os.fstat(handle), expected):
        os.close(handle)
        raise OSError("Directory changed during the operation")
    return handle


def delete(path, depth=0):
    if depth >= 64:
        raise ValueError("Directory nesting is too deep")
    with parent(path, True) as (fd, name):
        observed = info(fd, name)
        if observed is None:
            raise FileNotFoundError("File not found")
        directory = kind(observed) == "directory"
        if directory:
            handle = children(fd, name, observed)
            try:
                with os.scandir(handle) as entries:
                    for entry in entries:
                        delete(posixpath.join(path, entry.name), depth + 1)
            finally:
                os.close(handle)
    unlink_checked(path, observed, directory, directory)


def transfer_data(out, target, read, size=None):
    pending = size
    since_check = 0
    while pending is None or pending:
        chunk = read(min(pending, 256 * 1024) if pending is not None else 256 * 1024)
        if not chunk:
            if pending is not None:
                raise OSError("Incomplete upload")
            break
        out.write(chunk)
        if pending is not None:
            pending -= len(chunk)
        since_check += len(chunk)
        if since_check >= 4 * 1024 * 1024 and size is None:
            authorize(target, True)
            since_check = 0


def write_target(dir_fd, name, target, existing, mode, content):
    # The staged file is created beside the destination, on the same filesystem.
    # Publish only a complete file. Exclusive linking protects a free name
    # against concurrent creators, including after Keep both.
    temp = ".pappai-upload-" + uuid.uuid4().hex
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(temp, flags, 0o600, dir_fd=dir_fd)
    staged_file = os.fstat(fd)
    try:
        with os.fdopen(fd, "wb") as stream:
            content(stream)
            stream.flush()
            os.fchmod(stream.fileno(), mode & 0o777)
            staged = os.fstat(stream.fileno())
        authorize(target, True)
        if not unchanged(staged, info(dir_fd, temp)):
            raise OSError("Temporary file changed during the operation")
        if existing is None:
            os.link(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd, follow_symlinks=False)
        else:
            if not unchanged(existing, info(dir_fd, name)):
                raise OSError("Destination changed during the operation")
            os.replace(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    finally:
        try:
            if same(staged_file, info(dir_fd, temp)):
                os.unlink(temp, dir_fd=dir_fd)
        except FileNotFoundError:
            pass


def copy_leaf(src_fd, src_name, source, source_info, dst_fd, dst_name, target, existing, require_write):
    pinned = os.open(src_name, os.O_PATH | os.O_NOFOLLOW, dir_fd=src_fd)
    try:
        if not unchanged(source_info, os.fstat(pinned)):
            raise OSError("Source changed before copying")
        with open("/proc/self/fd/" + str(pinned), "rb") as stream:
            def content(output):
                transfer_data(output, target, stream.read)
                authorize(source, require_write)
                if not unchanged(source_info, os.fstat(pinned)):
                    raise OSError("Source changed while copying")
            write_target(dst_fd, dst_name, target, existing, source_info.st_mode, content)
    finally:
        os.close(pinned)


def transfer_tree(source, target, move, depth=0):
    if depth >= 64:
        raise ValueError("Directory nesting is too deep")
    if source == target or target.startswith(source + "/"):
        raise ValueError("Choose a destination outside the source")
    with parent(source, move) as (src_fd, src_name), parent(target, True) as (dst_fd, requested):
        original = info(src_fd, src_name)
        if original is None:
            raise FileNotFoundError("Source file not found")
        source_kind = kind(original)
        name, existing, choice = choose_target(dst_fd, requested, target, source_kind, original)
        if choice == "skip":
            return False
        target = posixpath.join(posixpath.dirname(target), name)
        if source_kind == "file":
            copy_leaf(src_fd, src_name, source, original, dst_fd, name, target, existing, move)
        elif source_kind == "symlink":
            link = os.readlink(src_name, dir_fd=src_fd)
            authorize(source, move)
            authorize(target, True)
            if not unchanged(original, info(src_fd, src_name)):
                raise OSError("Source changed while copying")
            os.symlink(link, name, dir_fd=dst_fd)
        else:
            handle = children(src_fd, src_name, original)
            try:
                if choice != "merge":
                    os.mkdir(name, 0o700, dir_fd=dst_fd)
                with os.scandir(handle) as entries:
                    complete = True
                    for entry in entries:
                        copied = transfer_tree(posixpath.join(source, entry.name),
                                               posixpath.join(target, entry.name), move, depth + 1)
                        complete = copied and complete
            finally:
                os.close(handle)
            if not complete:
                return False
    if move:
        unlink_checked(source, original, source_kind == "directory", source_kind == "directory")
    return True


def rename_without_replacing(src_fd, source, dst_fd, target):
    # Alpine's musl may expose the Linux syscall only through syscall(2).
    # Refuse the rename where no atomic no-clobber primitive is available.
    libc = ctypes.CDLL(None, use_errno=True)
    renameat2 = getattr(libc, "renameat2", None)
    rename_noreplace = 1
    arguments = (ctypes.c_int(src_fd), os.fsencode(source), ctypes.c_int(dst_fd), os.fsencode(target),
                 ctypes.c_uint(rename_noreplace))
    if renameat2 is None:
        number = {"x86_64": 316, "aarch64": 276}.get(os.uname().machine)
        if number is None:
            raise OSError("Atomic no-clobber rename is unavailable")
        result = libc.syscall(ctypes.c_long(number), *arguments)
    else:
        result = renameat2(*arguments)
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def rename(source, target, depth=0):
    if depth >= 64:
        raise ValueError("Directory nesting is too deep")
    with parent(source, True) as (src_fd, src_name), parent(target, True) as (dst_fd, requested):
        original = info(src_fd, src_name)
        if original is None:
            raise FileNotFoundError("Source file not found")
        source_kind = kind(original)
        dst_name, existing, choice = choose_target(dst_fd, requested, target, source_kind, original)
        if choice == "skip":
            return False
        authorize(source, True)
        target = posixpath.join(posixpath.dirname(target), dst_name)
        authorize(target, True)
        if not unchanged(original, info(src_fd, src_name)):
            raise OSError("Source changed while waiting for confirmation")
        if choice == "create":
            rename_without_replacing(src_fd, src_name, dst_fd, dst_name)
            return True
        if not unchanged(existing, info(dst_fd, dst_name)):
            raise OSError("Destination changed while waiting for confirmation")
        if choice == "replace":
            os.replace(src_name, dst_name, src_dir_fd=src_fd, dst_dir_fd=dst_fd)
            return True
        handle = children(src_fd, src_name, original)
        try:
            with os.scandir(handle) as entries:
                complete = True
                for entry in entries:
                    renamed = rename(posixpath.join(source, entry.name), posixpath.join(target, entry.name), depth + 1)
                    complete = renamed and complete
        finally:
            os.close(handle)
        if not complete:
            return False
    unlink_checked(source, original, is_directory=True, contents_can_change=True)
    return True


def mkdir(target):
    with parent(target, True) as (fd, requested):
        name, _, choice = choose_target(fd, requested, target, "directory", new_folder=True)
        if choice == "skip":
            return False
        os.mkdir(name, 0o755, dir_fd=fd)
    return True


def upload(target, index, size):
    with parent(target, True) as (fd, requested):
        name, existing, choice = choose_target(fd, requested, target, "file")
        if choice == "skip":
            return False
        actual = posixpath.join(posixpath.dirname(target), name)

        def content(output):
            emit(upload=index)
            receive()
            transfer_data(output, actual, sys.stdin.buffer.read, size)
        write_target(fd, name, actual, existing, 0o644, content)
    return True


def run(request):
    operation = request["operation"]
    for index, item in enumerate(request["items"]):
        source = item.get("source")
        target = item.get("target")
        emit(current=source or target)
        receive()
        if operation == "delete":
            delete(source)
            changed = True
        elif operation == "mkdir":
            changed = mkdir(target)
        elif operation == "upload":
            changed = upload(target, index, item["size"])
        elif operation == "rename":
            changed = rename(source, target)
        else:
            changed = transfer_tree(source, target, operation != "copy")
        emit(completed=changed)
    emit(done=True)


try:
    run(receive())
except Cancelled:
    emit(cancelled=True)
except PermissionError:
    emit(error="File access denied")
except FileNotFoundError:
    emit(error="A file or directory was not found")
except FileExistsError:
    emit(error="The destination already exists")
except OSError as error:
    emit(error=error.strerror or str(error))
except ValueError as error:
    emit(error=str(error))
