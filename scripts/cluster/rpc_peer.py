"""One Linux RPC child per authorized SSH session. No persistent service."""
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import time

REV = "12e4ac331a5de4b905a9f07a0af6de7aa7d61666"

def free_mib():
    available = next(int(s.split()[1]) for s in Path("/proc/meminfo").read_text().splitlines()
                     if s.startswith("MemAvailable:")) // 1024
    root = Path("/sys/fs/cgroup")
    for line in Path("/proc/self/cgroup").read_text().splitlines():
        if not line.startswith("0::/"):
            continue
        directory = root / line[4:]
        if ".." in directory.parts:
            continue
        while directory == root or root in directory.parents:
            limit = directory / "memory.max"
            if limit.is_file():
                value = limit.read_text().strip()
                if value.isdigit():
                    used = int((directory / "memory.current").read_text())
                    inactive = 0
                    stat = directory / "memory.stat"
                    if stat.is_file():
                        for row in stat.read_text().splitlines():
                            if row.startswith("inactive_file "):
                                parts = row.split()
                                if len(parts) >= 2 and parts[1].isdigit():
                                    inactive = int(parts[1])
                                break
                    effective = max(0, used - inactive)
                    available = min(available, max(0, int(value) - effective) // 1048576)
            directory = directory.parent
    return available

def listening(pid, port):
    try:
        sockets = {os.readlink(p) for p in Path("/proc/%d/fd" % pid).iterdir() if p.is_symlink()}
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        return False
    for line in Path("/proc/net/tcp").read_text().splitlines()[1:]:
        row = line.split()
        if len(row) >= 10 and row[1] == "0100007F:%04X" % port and row[3] == "0A" and "socket:[%s]" % row[9] in sockets:
            return True
    return False

def child_pids(parent_pid):
    try:
        kids = Path("/proc/%d/task/%d/children" % (parent_pid, parent_pid)).read_text().split()
        return [int(k) for k in kids if k.isdigit()]
    except (FileNotFoundError, ProcessLookupError, PermissionError):
        pass
    found = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text()
            rest = stat.rsplit(")", 1)[1].split()
            if len(rest) >= 2 and int(rest[1]) == parent_pid:
                found.append(int(entry.name))
        except (FileNotFoundError, ProcessLookupError, PermissionError, IndexError, ValueError):
            continue
    return found

def serve(port, required):
    binary = Path.home() / ".gleipnir-rpc" / REV / "ggml-rpc-server"
    if not binary.is_file():
        sys.exit("RPC component missing")
    if free_mib() < required:
        sys.exit("Insufficient peer RAM")
    def handle_stop(signum, frame):
        raise SystemExit(0)
    for sig_name in ("SIGTERM", "SIGHUP", "SIGINT"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            signal.signal(sig, handle_stop)
    # The SSH input stays open for the lifetime of the request. A lost link also
    # has a hard deadline, even if sshd hasn't noticed the disconnect yet.
    child = subprocess.Popen(["timeout", "-k", "5", "1260", str(binary), "--host", "127.0.0.1",
                              "--port", str(port), "--device", "CPU"],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, env={**os.environ, "GGML_RPC_NO_RDMA":"1"})
    try:
        for _ in range(120):
            if child.poll() is not None:
                sys.exit("RPC peer failed to start")
            kids = child_pids(child.pid)
            if any(listening(kid, port) for kid in kids):
                break
            if select.select([sys.stdin], [], [], 0)[0]:
                return
            time.sleep(.05)
        else:
            sys.exit("No RPC listener")
        print("READY", flush=True)
        while child.poll() is None and free_mib() > 1536:
            if select.select([sys.stdin], [], [], .5)[0]:
                return
    finally:
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError, AttributeError):
                    child.kill()
                child.wait()
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, AttributeError):
            pass

if __name__ == "__main__":
    serve(int(sys.argv[1]), int(sys.argv[2]))
