"""Reversible, streaming Draft Vocabulary upgrade for Gleipnir Q5 packs."""
import ctypes
import hashlib
import json
from types import SimpleNamespace
import os
from pathlib import Path
import shutil
import struct
import sys
import tempfile
import urllib.request

HEADER = 65536
BLOCK = 4 << 20
# Only these two entries are shadowed. The original data never moves.
SHADOW = {b"meta": b"gleipnir/original_meta", b"mtp/draft_vocab": b"gleipnir/original_vocab"}
URL = ("https://huggingface.co/jesdga/Qwen4-35B-A3B-Basalt/resolve/"
       "e986e975935d96b01f491dd9f9bf4ca9dce112d5/Qwen4-35B-A3B-NVFP4.basalt")
HEAD_START = 33508294656
HEAD_SIZE = 509552640
HEAD_SHA = "9a15060eb86b3c228595dddd2a1cdf59009e8af869d5339a28497d48dcb8bafb"
VOCAB_SHA = "30f10720df944a7ab3d9ec924788bafc78053cac9e7c77620d090a9fa71e911e"
META_SUFFIX = (b',"head_i8":{"section":"head_i8","bytes":509552640,"in":2048,"out":248320,'
               b'"align":256,"scales_offset":508559360,"scale":"fp32"}}')


def require(ok, message):
    if not ok:
        raise ValueError(message)


def exclusive(path):
    # Deny both other writers and an engine opening the pack during a change.
    import msvcrt
    from ctypes import wintypes as w
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
    create.restype = w.HANDLE
    handle = create(str(path), 0xC0000000, 0, None, 3, 0x80, None)
    if handle == w.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDWR | os.O_BINARY)
    except Exception:
        kernel.CloseHandle(w.HANDLE(handle))
        raise
    return os.fdopen(fd, "r+b", buffering=0)


def sync(f):
    f.flush()
    os.fsync(f.fileno())


def blocks(f, size):
    while size:
        b = f.read(min(BLOCK, size))
        require(b, "Unexpected EOF")
        size -= len(b)
        yield b


def verify_original(f, header, spec):
    require(hashlib.sha256(header).hexdigest() == spec.header, "Unknown Q5 header")
    h = hashlib.sha256(header)
    f.seek(HEADER)
    for i, chunk in enumerate(blocks(f, spec.size - HEADER)):
        if i % 512 == 0:
            print(f"SHA-256 Q5 {i * BLOCK * 100 // spec.size}%")
        h.update(chunk)
    require(h.hexdigest() == spec.sha, "Q5 SHA-256 mismatch")


def vocabulary(path):
    ids = [int(x) for line in path.read_text(encoding="utf8").splitlines()
           if not line.startswith("#") for x in line.split()]
    require(len(ids) == 24000 and ids == sorted(set(ids)) and 0 <= ids[0] <= ids[-1] < 248320,
            "Invalid Qwen4 draft vocabulary")
    data = struct.pack("<24000i", *ids)
    require(hashlib.sha256(data).hexdigest() == VOCAB_SHA, "Unexpected draft vocabulary SHA-256")
    return data


def download(f):
    for offset in range(0, HEAD_SIZE, 16 << 20):
        size = min(16 << 20, HEAD_SIZE - offset)
        span = f"{HEAD_START + offset}-{HEAD_START + offset + size - 1}"
        print(f"GET head_i8 {offset * 100 // HEAD_SIZE}%")
        req = urllib.request.Request(URL, headers={"Range": "bytes=" + span})
        with urllib.request.urlopen(req, timeout=90) as r:
            require(r.status == 206 and r.url.startswith("https://") and
                    r.headers.get("Content-Range") == f"bytes {span}/34384266513",
                    "Expected only the pinned head_i8 byte range")
            for b in blocks(r, size):
                f.write(b)
    f.seek(0)


def checked_head(head):
    h = hashlib.sha256()
    for chunk in blocks(head, HEAD_SIZE):
        h.update(chunk)
        yield chunk
    require(h.hexdigest() == HEAD_SHA, "head_i8 SHA-256 mismatch")


def entries(header):
    count = struct.unpack_from("<I", header, 12)[0]
    for i in range(count):
        pos = 64 + i * 128
        name, offset, size = struct.unpack_from("<64sQQ", header, pos)
        yield pos, name.rstrip(b"\0"), offset, size


def original_header(current, spec):
    # The published header was checked before following any section offsets.
    header = bytearray(current)
    count = struct.unpack_from("<I", current, 12)[0] - 3
    struct.pack_into("<IQ", header, 12, count, spec.size)
    del header[64 + count * 128:]
    header.extend(bytes(HEADER - len(header)))
    reverse = {v: k for k, v in SHADOW.items()}
    for pos, name, _, _ in entries(header):
        if name in reverse:
            struct.pack_into("<64s", header, pos, reverse[name])
    return header


def layout(original, meta, vocab, head, spec):
    # Keep the old meta and every tensor in place. Only the table changes.
    header = bytearray(original)
    count = struct.unpack_from("<I", original, 12)[0]
    struct.pack_into("<IQ", header, 12, count + 3, spec.draftSize)
    for pos, name, _, _ in entries(original):
        if name in SHADOW:
            struct.pack_into("<64s", header, pos, SHADOW[name])
    sections = [
        (b"head_i8", HEAD_SIZE, HEAD_SHA, checked_head(head)),
        (b"mtp/draft_vocab", len(vocab), VOCAB_SHA, [vocab]),
        (b"meta", len(meta), hashlib.sha256(meta).hexdigest(), [meta]),
    ]
    end = spec.size
    tail = []
    for i, (name, size, sha, chunks) in enumerate(sections, count):
        pad = -end % (2 << 20)
        struct.pack_into("<64sQQ32s16x", header, 64 + i * 128,
                         name, end + pad, size, bytes.fromhex(sha))
        tail.extend(([bytes(pad)], chunks))
        end += pad + size
    require(end == spec.draftSize and hashlib.sha256(header).hexdigest() == spec.draftHeader,
            "Unexpected Q5 draft layout")
    return header, tail


def write(f, data):
    if f.write(data) != len(data):
        raise OSError("Short write")


def restore(f, original, spec):
    f.seek(0)
    write(f, original)
    sync(f)
    f.seek(0)
    require(f.read(HEADER) == original, "Header restore failed")
    f.truncate(spec.size)
    sync(f)


def verify_tail(f, spec):
    f.seek(spec.size)
    check = hashlib.sha256()
    for data in blocks(f, spec.draftSize - spec.size):
        check.update(data)
    require(check.hexdigest() == spec.tail, "Draft readback failed")


def commit(f, original, header, tail, spec):
    # Publish the new table only after reading the entire appended region back.
    try:
        f.seek(spec.size)
        for chunks in tail:
            for data in chunks:
                write(f, data)
        require(f.tell() == spec.draftSize, "Invalid append length")
        sync(f)
        verify_tail(f, spec)
        f.seek(0)
        write(f, header)
        sync(f)
        f.seek(0)
        require(f.read(HEADER) == header, "Draft header readback failed")
    except BaseException:
        restore(f, original, spec)
        raise


def backup(path, original):
    if not path.exists():
        # Publish the recovery record atomically before touching the pack.
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
            write(out, original)
            sync(out)
        Path(out.name).rename(path)
    require(path.stat().st_size == HEADER and path.read_bytes() == original, "Check " + str(path))


def prepare_head(head, source, inventory):
    # The two pinned packs have byte-identical Q8_0 output weights. Reuse only
    # the matching INT8 section, under its pinned digest, never an arbitrary head.
    for candidate in inventory.values():
        path = source.parent / candidate.file
        if candidate.file == source.name or not path.is_file():
            continue
        try:
            with path.open("rb") as other:
                header = other.read(HEADER)
                if hashlib.sha256(header).hexdigest() != candidate.draftHeader:
                    continue
                for _, name, offset, size in entries(header):
                    if name == b"head_i8" and size == HEAD_SIZE:
                        print("Copying verified head_i8 from " + candidate.file)
                        other.seek(offset)
                        for chunk in checked_head(other):
                            write(head, chunk)
                        head.seek(0)
                        return
        except (ValueError, OSError):
            head.seek(0)
            head.truncate()
    download(head)


def update(f, path, action, vocab_path, spec, inventory):
    size = f.seek(0, os.SEEK_END)
    f.seek(0)
    current = f.read(HEADER)
    undo = Path(str(path) + ".draft.undo")
    pending = Path(str(path) + ".draft.pending")
    if action == "verify":
        require(not pending.exists() and size == spec.draftSize and
                hashlib.sha256(current).hexdigest() == spec.draftHeader, "Unexpected draft pack")
        verify_original(f, original_header(current, spec), spec)
        verify_tail(f, spec)
        return
    if action == "restore":
        require(spec.size <= size <= spec.draftSize, "Unexpected Q5 size")
        if pending.exists():
            require(pending.stat().st_size == HEADER, "Invalid recovery record")
            original = pending.read_bytes()
        else:
            require(size == spec.draftSize and hashlib.sha256(current).hexdigest() == spec.draftHeader,
                    "Not a Gleipnir Draft Vocabulary pack")
            # Recover even if the user moved the pack without its .undo file.
            original = original_header(current, spec)
        verify_original(f, original, spec)
        backup(pending, original)
        restore(f, original, spec)
        pending.unlink()
        return

    require(action == "draft" and size == spec.size and not pending.exists(),
            "Expected an original Q5. Restore any unfinished upgrade first.")
    vocab = vocabulary(vocab_path)
    require(shutil.disk_usage(path.parent).free > HEAD_SIZE + spec.draftSize - spec.size + (256 << 20),
            "Draft Vocabulary needs 1.25 GiB free")
    verify_original(f, current, spec)
    offset, length = next((a, b) for _, name, a, b in entries(current) if name == b"meta")
    f.seek(offset)
    meta = f.read(length)[:-1] + META_SUFFIX
    with tempfile.TemporaryFile(dir=path.parent) as head:
        prepare_head(head, path, inventory)
        require(os.fstat(head.fileno()).st_size == HEAD_SIZE and
                hashlib.file_digest(head, "sha256").hexdigest() == HEAD_SHA, "head_i8 SHA-256 mismatch")
        head.seek(0)
        header, tail = layout(current, meta, vocab, head, spec)
        backup(undo, current)
        backup(pending, current)
        print("Draft Vocabulary 24000 - writing and verifying")
        commit(f, current, header, tail, spec)
        pending.unlink()


if __name__ == "__main__":
    try:
        inventory = {key: SimpleNamespace(**value)
                     for key, value in json.loads(os.environ["GLEIPNIR_PACKS"]).items()}
        spec = inventory[os.environ["GLEIPNIR_VARIANT"]]
        pack = Path(sys.argv[2])
        require(pack.name == spec.file, "Unexpected model name")
        require(not pack.is_symlink() and pack.stat().st_nlink == 1, "Expected a standalone Q5 file")
        with (pack.open("rb") if sys.argv[1] == "verify" else exclusive(pack)) as stream:
            update(stream, pack, sys.argv[1], Path(sys.argv[3]), spec, inventory)
    except Exception as exc:
        print(f"ERROR: {exc}")
        sys.exit(1)
