"""Pin and stage llama.cpp CPU without executing the server."""
from pathlib import Path
import hashlib, subprocess, sys, tarfile, zipfile

import argparse, os, platform, shutil

parser = argparse.ArgumentParser()
parser.add_argument("--arch", choices=["amd64", "arm64", "riscv64"])
machine = platform.machine().lower()
native = {"x86_64":"amd64", "x64":"amd64", "aarch64":"arm64"}.get(machine, machine)
arch = parser.parse_args().arch or native
if arch not in ("amd64", "arm64", "riscv64") or (sys.platform == "win32" and arch == "riscv64"):
    parser.error(f"Unsupported CPU: {arch}")
cross = sys.platform == "linux" and native == "amd64" and arch == "riscv64" and os.getenv("CROSS_RISCV") == "1"
if sys.platform != "win32" and arch != native and not cross:
    parser.error("Use native Linux to build this CPU package")

stage = Path("src-tauri/target/cpu-stage")
out = Path("src-tauri/target/cpu-package" + ("" if arch == "amd64" else "-" + arch))
stage.mkdir(parents=True, exist_ok=True)
if out.exists():
    shutil.rmtree(out)
out.mkdir(parents=True, exist_ok=True)
base = "https://github.com/ggml-org/llama.cpp/releases/download/b13586/llama-b13586-bin-"


def fetch(name, digest, url=None):
    path = stage / name
    if not path.exists():
        part = path.with_suffix(path.suffix + ".part")
        subprocess.run(["curl", "-fsSL", "--retry", "3", url or base + name, "-o", str(part)], check=True)
        if hashlib.sha256(part.read_bytes()).hexdigest() != digest:
            part.unlink(missing_ok=True)
            raise ValueError(f"Bad checksum for {path}")
        os.replace(part, path)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Bad checksum for {path}")
    return path


license_file = fetch("LICENSE", "94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d",
                     "https://raw.githubusercontent.com/ggml-org/llama.cpp/b13586/LICENSE")
(out / "LICENSE.llama.cpp").write_bytes(license_file.read_bytes())
if sys.platform == "win32":
    digest = {"amd64": "1f90910ec5b28f7e66e15c1910cd86572fda9c8a6e560aead6bea932a22e91f3",
              "arm64": "f3241c28ac55f20e9d8e7e601d1651a23d6c0ef5addf63c7a844a22de4b54340"}
    name = "win-cpu-arm64.zip" if arch == "arm64" else "win-cpu-x64.zip"
    with zipfile.ZipFile(fetch(name, digest[arch])) as archive:
        for fn in archive.namelist():
            if fn in ("llama-server.exe", "LICENSE-LLVM-OpenMP", "ggml.dll", "ggml-base.dll",
                      "ggml-cpu.dll", "libomp.dll", "mtmd.dll", "llama.dll", "llama-common.dll",
                      "llama-server-impl.dll") or fn.startswith("ggml-cpu-"):
                (out / Path(fn).name).write_bytes(archive.read(fn))
    for file in [out / "llama-server.exe", *out.glob("*.dll")]:
        with file.open("rb") as binary:
            binary.seek(60)
            binary.seek(int.from_bytes(binary.read(4), "little"))
            if binary.read(6) != b"PE\x00\x00" + {"amd64": b"\x64\x86", "arm64": b"\x64\xaa"}[arch]:
                raise ValueError(f"Wrong {arch} binary: {file}")
elif arch != "amd64":
    subprocess.run(["bash", "scripts/linux/native_cpu.sh", arch, str(out)], check=True)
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
                    target = out / fn
                    target.unlink(missing_ok=True)
                    target.write_bytes(archive.extractfile(item).read())
    (out / "llama-server").chmod(0o755)
    elf_files = [str(out / "llama-server"), *[str(p) for p in out.glob("*.so*") if not p.is_symlink()]]
    subprocess.run([sys.executable, "scripts/linux/check_arch.py", arch, *elf_files], check=True)
