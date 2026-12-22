"""Prepare a separate Q5 Draft Vocabulary file. Never open the source for writing."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from types import SimpleNamespace

import basalt_draft as draft


def prepare(source, destination, engine):
    catalog = Path(__file__).with_name("basalt_packs.json")
    inventory = {k: SimpleNamespace(**v) for k, v in json.loads(catalog.read_text()).items()}
    spec = next((v for v in inventory.values() if v.file == source.name), None)
    if not spec or not source.is_file() or source.is_symlink() or source.stat().st_size != spec.size:
        raise ValueError("Select the original supported Q5 or Swift Heretic Q5 pack")
    if Path(str(source) + ".draft.pending").exists():
        raise ValueError("Unfinished update, restore the original first")
    if destination.exists() or destination.is_symlink() or destination.suffix != ".basalt":
        raise ValueError("Choose an unused .basalt output path")
    vocabulary = engine / "data/draft-vocab/qwen4-mtp.txt"
    draft.vocabulary(vocabulary)
    if shutil.disk_usage(destination.parent).free < spec.draftSize + draft.HEAD_SIZE + (512 << 20):
        raise ValueError("Insufficient free space for the output and temporary data")
    cp_bin = shutil.which("cp") or "/usr/bin/cp"
    with tempfile.TemporaryDirectory(dir=destination.parent) as folder:
        probe_src = Path(folder) / ".link_probe"
        probe_dst = Path(folder) / ".link_probe_dst"
        probe_src.write_bytes(b"ok")
        try:
            os.link(probe_src, probe_dst)
        except OSError as exc:
            raise ValueError(f"Destination filesystem must support hard links: {exc}") from exc
        probe_dst.unlink(missing_ok=True)
        probe_src.unlink(missing_ok=True)
        tmp = Path(folder) / spec.file
        subprocess.run([cp_bin, "--reflink=auto", "--", str(source), str(tmp)], check=True)
        tmp.chmod(0o600)
        with tmp.open("r+b", buffering=0) as stream:
            draft.update(stream, tmp, "draft", vocabulary, spec, inventory)
            draft.update(stream, tmp, "verify", vocabulary, spec, inventory)
        # Atomic, same filesystem and refuses to replace even a racing destination.
        os.link(tmp, destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("engine", type=Path)
    args = parser.parse_args()
    prepare(args.source, args.destination, args.engine)
