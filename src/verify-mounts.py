import os
import re
import stat

def verify_mounts(expected):
    # Confirm overlays at their exact destinations before starting user code.
    # mountinfo escapes whitespace and backslash as three octal digits.
    mounts = {}
    with open('/proc/self/mountinfo', 'rb') as table:
        for line in table:
            before, after = line.split(b' - ', 1)
            fields = before.split()
            name = re.sub(rb'\\([0-7]{3})', lambda m: bytes([int(m[1], 8)]), fields[4])
            mounts[os.fsdecode(name)] = (fields[5].split(b','), after.split()[0])
    for entry in expected:
        path = entry['path']
        flags, filesystem = mounts.get(path, ([], None))
        mode = b'rw' if entry['mode'] == 'rw' else b'ro'
        if os.path.realpath(path) != path or mode not in flags:
            raise ValueError('Terminal mount destination changed')
        if entry['mode'] == 'mask-dir' and filesystem != b'tmpfs':
            raise ValueError('Invalid terminal directory mask')
        if entry['mode'] == 'mask-file':
            node = os.lstat(path)
            if not stat.S_ISCHR(node.st_mode) or node.st_rdev != os.makedev(1, 3):
                raise ValueError('Invalid terminal file mask')
        if 'inode' in entry:
            node = os.lstat(path)
            if node.st_dev != int(entry['dev']) or node.st_ino != int(entry['inode']):
                raise ValueError('Terminal mount source changed')
