"""One Linux RPC child per authorized SSH session. No persistent service."""
import os
from pathlib import Path
import select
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
                    available = min(available, (int(value) - used) // 1048576)
            directory = directory.parent
    return available

def listening(pid, port):
    sockets = {os.readlink(p) for p in Path("/proc/%d/fd" % pid).iterdir() if p.is_symlink()}
    for line in Path("/proc/net/tcp").read_text().splitlines()[1:]:
        row = line.split()
        if row[1] == "0100007F:%04X" % port and row[3] == "0A" and "socket:[%s]" % row[9] in sockets:
            return True
    return False

def serve(port, required):
    binary = Path.home() / ".gleipnir-rpc" / REV / "ggml-rpc-server"
    if not binary.is_file():
        sys.exit("RPC component missing")
    if free_mib() < required:
        sys.exit("Insufficient peer RAM")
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
            try:
                kids = Path("/proc/%d/task/%d/children" % (child.pid, child.pid)).read_text().split()
                if kids and listening(int(kids[0]), port):
                    break
            except FileNotFoundError:
                pass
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
                os.killpg(child.pid, 9)
                child.wait()

if __name__ == "__main__":
    serve(int(sys.argv[1]), int(sys.argv[2]))
