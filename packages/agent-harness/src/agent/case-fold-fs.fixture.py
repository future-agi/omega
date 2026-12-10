"""Case-insensitive passthrough filesystem for attempts tests (FUSE, libfuse3 through mfusepy).

Usage: case-fold-fs.fixture.py BACKING MOUNTPOINT [--normalize] [--owner-uid UID --owned PATH ...]

Lookups fold letter case (and Unicode normalization with --normalize) the way ext4 casefold or vfat do, and stat
reports the backing inode numbers, so two spellings of one entry share dev and ino. The mount uses
default_permissions, so the kernel checks the reported owner: an --owned PATH (relative to BACKING) reports
--owner-uid, which makes mode and time changes on it fail with EPERM for the mounting user while its mode bits
still allow writes inside it.
"""
import errno
import os
import sys
import unicodedata

import mfusepy as fuse


def parse(argv):
    backing, mountpoint, rest = argv[0], argv[1], argv[2:]
    normalize, owner_uid, owned = False, None, set()
    i = 0
    while i < len(rest):
        if rest[i] == "--normalize":
            normalize = True
        elif rest[i] == "--owner-uid":
            i += 1
            owner_uid = int(rest[i])
        elif rest[i] == "--owned":
            i += 1
            owned.add(rest[i].strip("/"))
        else:
            raise SystemExit(f"unknown argument {rest[i]}")
        i += 1
    return os.path.realpath(backing), mountpoint, normalize, owner_uid, owned


class CaseFold(fuse.Operations):
    use_ns = True

    def __init__(self, backing, normalize, owner_uid, owned):
        self.backing, self.normalize, self.owner_uid, self.owned = backing, normalize, owner_uid, owned

    def fold(self, name):
        return (unicodedata.normalize("NFD", name) if self.normalize else name).casefold()

    def resolve(self, path):
        """Map a mount path to the backing path, matching each existing component without case; a missing name keeps its spelling."""
        current, logical = self.backing, []
        parts = [part for part in path.split("/") if part]
        for part in parts:
            match = None
            if os.path.lexists(os.path.join(current, part)):
                match = part
            else:
                try:
                    names = os.listdir(current)
                except OSError:
                    names = []
                folded = self.fold(part)
                match = next((name for name in names if self.fold(name) == folded), None)
            if match is None:
                match = part
            current = os.path.join(current, match)
            logical.append(match)
        return current, "/".join(logical)

    def real(self, path):
        return self.resolve(path)[0]

    def getattr(self, path, fh=None):
        backing, logical = self.resolve(path)
        st = os.lstat(backing)
        attrs = {key: getattr(st, key) for key in ("st_atime", "st_ctime", "st_gid", "st_mode", "st_mtime",
                                                    "st_nlink", "st_size", "st_uid", "st_ino", "st_blocks")}
        for key in ("st_atime", "st_ctime", "st_mtime"):
            attrs[key] = getattr(st, key + "_ns")
        if self.owner_uid is not None and logical in self.owned:
            attrs["st_uid"] = self.owner_uid
            attrs["st_gid"] = self.owner_uid
        return attrs

    def access(self, path, amode):
        if not os.access(self.real(path), amode, follow_symlinks=False) and amode != os.F_OK:
            raise fuse.FuseOSError(errno.EACCES)
        return 0

    def readdir(self, path, fh):
        return [".", ".."] + os.listdir(self.real(path))

    def readlink(self, path):
        return os.readlink(self.real(path))

    def chmod(self, path, mode):
        os.chmod(self.real(path), mode)
        return 0

    def chown(self, path, uid, gid):
        os.chown(self.real(path), uid, gid, follow_symlinks=False)
        return 0

    def utimens(self, path, times=None):
        os.utime(self.real(path), ns=times, follow_symlinks=False) if times else os.utime(self.real(path), follow_symlinks=False)
        return 0

    def mkdir(self, path, mode):
        os.mkdir(self.resolve(path)[0], mode)
        return 0

    def rmdir(self, path):
        os.rmdir(self.real(path))
        return 0

    def unlink(self, path):
        os.unlink(self.real(path))
        return 0

    def symlink(self, target, source):
        os.symlink(source, self.resolve(target)[0])
        return 0

    def link(self, target, source):
        os.link(self.real(source), self.resolve(target)[0])
        return 0

    def mknod(self, path, mode, dev):
        os.mknod(self.resolve(path)[0], mode, dev)
        return 0

    def rename(self, old, new):
        os.rename(self.real(old), self.resolve(new)[0])
        return 0

    def truncate(self, path, length, fh=None):
        if fh is not None:
            os.ftruncate(fh, length)
        else:
            os.truncate(self.real(path), length)
        return 0

    def open(self, path, flags):
        return os.open(self.real(path), flags)

    def create(self, path, mode, fi=None):
        return os.open(self.resolve(path)[0], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)

    def read(self, path, size, offset, fh):
        return os.pread(fh, size, offset)

    def write(self, path, data, offset, fh):
        return os.pwrite(fh, data, offset)

    def flush(self, path, fh):
        return 0

    def release(self, path, fh):
        os.close(fh)
        return 0

    def fsync(self, path, datasync, fh):
        os.fsync(fh)
        return 0

    def statfs(self, path):
        stv = os.statvfs(self.real(path))
        return {key: getattr(stv, key) for key in ("f_bavail", "f_bfree", "f_blocks", "f_bsize", "f_favail",
                                                    "f_ffree", "f_files", "f_flag", "f_frsize", "f_namemax")}


def main():
    backing, mountpoint, normalize, owner_uid, owned = parse(sys.argv[1:])
    fuse.FUSE(CaseFold(backing, normalize, owner_uid, owned), mountpoint, foreground=True, nothreads=True,
              use_ino=True, default_permissions=True, fsname="casefold-test", attr_timeout=0, entry_timeout=0,
              negative_timeout=0)


if __name__ == "__main__":
    main()
