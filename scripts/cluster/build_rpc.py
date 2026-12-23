"""Install a matched CPU-only RPC component. Builds only, never runs the backend."""
import os
from pathlib import Path
import signal
import subprocess
import shutil
import sys
import tempfile

REV = "12e4ac331a5de4b905a9f07a0af6de7aa7d61666"

def cmake_binary():
    tool = shutil.which("cmake")
    if tool:
        return tool
    if os.name == "nt":
        finder = Path(os.environ.get("ProgramFiles(x86)", "")) / "Microsoft Visual Studio/Installer/vswhere.exe"
        if finder.is_file():
            rel = r"Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe"
            paths = subprocess.check_output([str(finder), "-products", "*", "-utf8", "-find", rel])
            for candidate in paths.decode("utf-8-sig").splitlines():
                if Path(candidate).is_file():
                    return candidate
    raise RuntimeError("Install CMake and C++ build tools")


def build(component):
    if component not in ("llama-server", "ggml-rpc-server"):
        raise ValueError("invalid target")
    cmake = cmake_binary()
    parent = Path.home() / ".gleipnir-rpc"
    root = parent / REV
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name != "nt":
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    exe = component + (".exe" if os.name == "nt" else "")
    def handle_stop(signum, frame):
        raise SystemExit(130)
    for sig_name in ("SIGTERM", "SIGHUP", "SIGINT"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            signal.signal(sig, handle_stop)
    with tempfile.TemporaryDirectory(dir=root) as stage:
        def run(*args):
            subprocess.run(args, cwd=stage, check=True, stdin=subprocess.DEVNULL)
        run("git", "init", "-q")
        run("git", "fetch", "--depth=1", "https://github.com/ggml-org/llama.cpp.git", REV)
        run("git", "checkout", "--detach", REV)
        if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=stage).decode().strip() != REV:
            raise RuntimeError("unexpected revision")
        run(cmake, "-S", ".", "-B", "build", "-DGGML_RPC=ON", "-DGGML_NATIVE=OFF",
            "-DGGML_CUDA=OFF", "-DGGML_VULKAN=OFF", "-DGGML_BACKEND_DL=OFF",
            "-DBUILD_SHARED_LIBS=OFF", "-DLLAMA_BUILD_TESTS=OFF", "-DLLAMA_BUILD_TOOLS=ON",
            "-DLLAMA_BUILD_EXAMPLES=OFF", "-DLLAMA_BUILD_UI=OFF", "-DLLAMA_USE_PREBUILT_UI=OFF", "-DLLAMA_BUILD_SERVER=ON", "-DLLAMA_OPENSSL=OFF",
            "-DCMAKE_BUILD_TYPE=Release")
        run(cmake, "--build", "build", "--target", component, "--config", "Release", "-j2")
        files = list((Path(stage) / "build" / "bin").rglob(exe))
        if len(files) != 1:
            raise RuntimeError("expected one " + exe)
        os.chmod(files[0], 0o700)
        os.replace(files[0], root / exe)
        print(root / exe)

if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Usage: build_rpc.py <llama-server|ggml-rpc-server>")
    build(sys.argv[1])
