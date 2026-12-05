import json
import os
import secrets
import select
import signal
import socket
import stat
import subprocess
import sys
import time


DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
TEXT_LIMIT = 256 * 1024
COMMAND_LIMIT = 128 * 1024


class ProjectError(Exception):
    pass


class DirectoryConflict(ProjectError):
    pass


def project(path, identity=None):
    canonical = os.path.realpath(path)
    if canonical == "/" or (identity is not None and canonical != path):
        raise ProjectError("The SSH project directory changed")
    handle = os.open("/", DIR)
    try:
        for name in canonical.split("/")[1:]:
            next_handle = os.open(name, DIR, dir_fd=handle)
            os.close(handle)
            handle = next_handle
        info = os.fstat(handle)
        current = [str(info.st_dev), str(info.st_ino)]
        if identity is not None and current != identity:
            raise ProjectError("The SSH project directory changed")
        os.fchdir(handle)
        return canonical, current
    finally:
        os.close(handle)


def relative(path):
    if not isinstance(path, str) or path.startswith("/") or "\x00" in path:
        raise ProjectError("Use a path relative to the SSH project")
    parts = path.split("/") if path else []
    if any(part in ("", ".", "..", ".git") for part in parts):
        raise ProjectError("Invalid SSH project path")
    return parts


def directory(parts):
    handle = os.open(".", DIR)
    try:
        for name in parts:
            next_handle = os.open(name, DIR, dir_fd=handle)
            os.close(handle)
            handle = next_handle
        return handle
    except OSError:
        os.close(handle)
        raise


def initialize(request):
    shared = request["root"]
    name = request["name"]
    owner = request["owner"].encode("ascii")
    if not name.startswith("task-") or len(name) != 25 or any(value not in "0123456789abcdefghijklmnopqrstuvwxyz" for value in name[5:]):
        raise ProjectError("Invalid SSH task directory name")
    if os.path.realpath(shared) != shared:
        raise ProjectError("The shared SSH workspace root cannot traverse a symbolic link")
    project(shared)
    parent = os.open(".", DIR)
    marker = ".dsbot-workspace-owner"
    created = False
    try:
        ancestor = os.dup(parent)
        try:
            while True:
                try:
                    os.stat(marker, dir_fd=ancestor, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                else:
                    raise ProjectError("The shared SSH workspace root cannot be inside a managed task directory")
                previous = os.fstat(ancestor)
                upper = os.open("..", DIR, dir_fd=ancestor)
                os.close(ancestor)
                ancestor = upper
                current = os.fstat(ancestor)
                if (previous.st_dev, previous.st_ino) == (current.st_dev, current.st_ino):
                    break
        finally:
            os.close(ancestor)
        try:
            os.mkdir(name, mode=0o700, dir_fd=parent)
            created = True
        except FileExistsError:
            pass
        try:
            target = os.open(name, DIR, dir_fd=parent)
        except OSError:
            if not created:
                raise DirectoryConflict("The planned SSH task directory is already occupied")
            raise
        try:
            if created:
                try:
                    fd = os.open(marker, os.O_WRONLY | os.O_NOFOLLOW | os.O_EXCL | os.O_CREAT, 0o600, dir_fd=target)
                    with os.fdopen(fd, "wb") as stream:
                        stream.write(owner)
                        stream.flush()
                        os.fsync(stream.fileno())
                except OSError:
                    try:
                        os.rmdir(name, dir_fd=parent)
                    except OSError:
                        pass
                    raise
            else:
                try:
                    fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=target)
                    with os.fdopen(fd, "rb") as stream:
                        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode) or stream.read(len(owner) + 1) != owner:
                            raise DirectoryConflict("The planned SSH task directory is already occupied")
                except OSError:
                    raise DirectoryConflict("The planned SSH task directory is already occupied") from None
            os.fchdir(target)
            if not os.access(".", os.R_OK | os.W_OK | os.X_OK):
                raise ProjectError("The SSH task directory is not writable")
            info = os.fstat(target)
            return project(os.path.join(shared, name), [str(info.st_dev), str(info.st_ino)])
        finally:
            os.close(target)
    finally:
        os.close(parent)


def files(path, include_hidden):
    entries = []
    handle = directory(relative(path))
    try:
        with os.scandir(handle) as scan:
            for item in scan:
                if item.name == ".git" or (not include_hidden and item.name.startswith(".")):
                    continue
                info = item.stat(follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    kind = "dir"
                elif stat.S_ISREG(info.st_mode):
                    kind = "file"
                else:
                    continue
                entries.append(dict(name=item.name, path="/".join(filter(None, [path, item.name])),
                                    kind=kind, size=info.st_size))
                if len(entries) > 1000:
                    break
    finally:
        os.close(handle)
    entries.sort(key=lambda item: (item["kind"] != "dir", item["name"].casefold()))
    return dict(path=path, entries=entries[:1000], truncated=len(entries) > 1000)


def read_file(path):
    parts = relative(path)
    if not parts:
        raise ProjectError("A file path is required")
    handle = directory(parts[:-1])
    try:
        file_handle = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=handle)
        try:
            info = os.fstat(file_handle)
            if stat.S_ISDIR(info.st_mode):
                return dict(kind="dir", name=parts[-1], path=path)
            if not stat.S_ISREG(info.st_mode):
                raise ProjectError("SSH project path is not a regular file")
            with os.fdopen(file_handle, "rb", closefd=False) as stream:
                data = stream.read(TEXT_LIMIT + 1)
            details = dict(name=parts[-1], path=path, size=info.st_size)
            if b"\x00" in data:
                return dict(kind="binary", **details)
            return dict(kind="text", text=data[:TEXT_LIMIT].decode("utf-8", "replace"),
                        truncated=len(data) > TEXT_LIMIT, **details)
        finally:
            os.close(file_handle)
    finally:
        os.close(handle)


def write_file(path, text):
    parts = relative(path)
    if not parts:
        raise ProjectError("A file path is required")
    data = text.encode("utf-8")
    if len(data) > TEXT_LIMIT:
        raise ProjectError("SSH project file is too large")
    handle = directory(parts[:-1])
    temporary = ".dsbot-" + secrets.token_hex(16)
    created = False
    try:
        try:
            current = os.stat(parts[-1], dir_fd=handle, follow_symlinks=False)
        except FileNotFoundError:
            current = None
        if current is not None and not stat.S_ISREG(current.st_mode):
            raise ProjectError("SSH project path is not a regular file")
        target = os.open(temporary, os.O_WRONLY | os.O_EXCL | os.O_CREAT, 0o600, dir_fd=handle)
        created = True
        with os.fdopen(target, "wb") as stream:
            stream.write(data)
            if current is not None:
                os.fchmod(stream.fileno(), current.st_mode & 0o777)
        os.replace(temporary, parts[-1], src_dir_fd=handle, dst_dir_fd=handle)
        created = False
        return dict(path=path, bytes=len(data))
    finally:
        if created:
            os.unlink(temporary, dir_fd=handle)
        os.close(handle)


def git_status(root):
    def git(*arguments):
        result = subprocess.run(["git", *arguments], capture_output=True, timeout=3,
                                env={"PATH": os.environ.get("PATH", os.defpath),
                                     "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"})
        return result.stdout.decode("utf-8", "replace").rstrip("\n") if result.returncode == 0 else None

    try:
        top = git("rev-parse", "--show-toplevel")
        if top is None:
            return dict(status="not-git")
        if top != root:
            return dict(status="not-worktree")
        internal = git("rev-parse", "--absolute-git-dir")
        common = git("rev-parse", "--git-common-dir")
        head = git("rev-parse", "--verify", "HEAD")
        branch = git("symbolic-ref", "--quiet", "--short", "HEAD")
        if internal is None or common is None or (head is None and branch is None):
            return dict(status="unavailable")
        return dict(status="worktree", root=root, branch=branch, head=head,
                    detached=branch is None, linked=internal != os.path.realpath(common))
    except (OSError, subprocess.TimeoutExpired):
        return dict(status="unavailable")


def run_command(arguments):
    control = sys.stdin.fileno()
    if select.select([control], [], [], 0)[0] and not os.read(control, 1):
        raise ProjectError("SSH project command cancelled")
    process = subprocess.Popen(arguments, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, start_new_session=True)
    data = bytearray()
    output = process.stdout
    deadline = time.monotonic() + 90
    truncated = False
    readers = [control, output]
    try:
        while True:
            if time.monotonic() >= deadline:
                raise ProjectError("SSH project command timed out")
            ready, _, _ = select.select(readers, [], [], 0.2)
            if control in ready and not os.read(control, 1):
                raise ProjectError("SSH project command cancelled")
            if output in ready:
                chunk = os.read(output.fileno(), 8192)
                if not chunk:
                    readers.remove(output)
                remaining = COMMAND_LIMIT - len(data)
                data.extend(chunk[:remaining])
                truncated = truncated or len(chunk) > remaining
            if output not in readers and process.poll() is not None:
                return dict(exitCode=process.returncode, output=data.decode("utf-8", "replace"), truncated=truncated)
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        output.close()
        process.wait()


def main():
    if sys.version_info < (3, 8):
        raise ProjectError("SSH projects require Python 3.8 or later")
    if len(sys.argv) > 1:
        request = json.loads(sys.argv[1])
    else:
        request = json.loads(sys.stdin.buffer.readline(2 * 1024 * 1024))
    action = request["action"]
    root, identity = initialize(request) if action == "initialize" else project(request["root"], request.get("identity"))
    if action == "terminal":
        print(request["ready"], flush=True)
        os.execv("/bin/sh", ["sh", "-i"])
    if action in ("environment", "initialize"):
        value = dict(identity=identity, git=git_status(root))
    elif action == "list":
        value = files(request["path"], request["includeHidden"])
    elif action == "read":
        value = read_file(request["path"])
    elif action == "write":
        value = write_file(request["path"], request["text"])
    elif action == "command":
        value = run_command(request["argv"])
    else:
        raise ProjectError("Unknown SSH project operation")
    print(json.dumps(dict(root=root, host=socket.gethostname(), **value)))


def interrupted(_signal, _frame):
    raise ProjectError("SSH project operation disconnected")


signal.signal(signal.SIGHUP, interrupted)
signal.signal(signal.SIGTERM, interrupted)
try:
    main()
except DirectoryConflict as error:
    print(json.dumps(dict(error=str(error), code="conflict")))
except (ProjectError, OSError, ValueError, subprocess.TimeoutExpired) as error:
    print(json.dumps(dict(error=str(error)[:500])))
