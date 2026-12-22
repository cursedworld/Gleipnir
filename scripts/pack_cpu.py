"""Pin and stage llama.cpp CPU without executing the server."""
from pathlib import Path
import hashlib, subprocess, sys, tarfile, zipfile

stage = Path("src-tauri/target/cpu-stage")
out = Path("src-tauri/target/cpu-package")
stage.mkdir(parents=True, exist_ok=True)
out.mkdir(exist_ok=True)
base = "https://github.com/ggml-org/llama.cpp/releases/download/b13586/llama-b13586-bin-"


def fetch(name, digest, url=None):
    path = stage / name
    if not path.exists():
        subprocess.run(["curl", "-fsSL", "--retry", "3", url or base + name, "-o", str(path)], check=True)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Bad checksum for {path}")
    return path


license_file = fetch("LICENSE", "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d",
                     "https://raw.githubusercontent.com/ggml-org/llama.cpp/b13586/LICENSE")
(out / "LICENSE.llama.cpp").write_bytes(license_file.read_bytes())
if sys.platform == "win32":
    with zipfile.ZipFile(fetch("win-cpu-x64.zip", "1f90910ec5b28f7e66e15c1910cd86572fda9c8a6e560aead6bea932a22e91f3")) as archive:
        for fn in archive.namelist():
            if fn in ("llama-server.exe", "LICENSE-LLVM-OpenMP", "ggml.dll", "ggml-base.dll",
                      "libomp.dll", "mtmd.dll", "llama.dll", "llama-common.dll",
                      "llama-server-impl.dll") or fn.startswith("ggml-cpu-"):
                (out / Path(fn).name).write_bytes(archive.read(fn))
else:
    with tarfile.open(fetch("ubuntu-x64.tar.gz", "c0f37beab0a94a8e774eef03d72e311711b1b5f8f2116e5edfde26423f22b92f")) as archive:
        for item in archive:
            fn = Path(item.name).name
            if fn == "llama-server" or fn.startswith(("libggml-cpu-", "libggml.so", "libggml-base.so",
                                                      "libllama.so", "libmtmd.so", "libllama-server-impl.so",
                                                      "libllama-common.so")):
                if item.issym():
                    (out / fn).unlink(missing_ok=True)
                    (out / fn).symlink_to(Path(item.linkname).name)
                elif item.isfile():
                    (out / fn).write_bytes(archive.extractfile(item).read())
    (out / "llama-server").chmod(0o755)
