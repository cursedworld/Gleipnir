"""Offline tests using tiny files. No engine, weights or network required."""
from hashlib import sha256
from pathlib import Path
import io
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from src import basalt_draft as draft


class DraftTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "test.basalt"
        self.header = bytes(draft.HEADER)
        self.original = self.header + b"original tensors"
        self.path.write_bytes(self.original)
        self.new = b"!" * draft.HEADER
        self.tail = b"draft"
        self.spec = SimpleNamespace(size=len(self.original), header=sha256(self.header).hexdigest(),
                                    sha=sha256(self.original).hexdigest(),
                                    draftSize=len(self.original) + len(self.tail),
                                    tail=sha256(self.tail).hexdigest())

    def test_stock_pack_round_trip(self):
        self.round_trip(15)

    def test_swift_round_trip_with_existing_vocabulary(self):
        self.round_trip(19)

    def round_trip(self, count):
        old = bytearray(self.header)
        struct.pack_into("<8sIIQ", old, 0, b"BASALTMF", 2, count, self.spec.size)
        struct.pack_into("<64s", old, 64 + (count - 1) * 128, b"meta")
        if count == 19:
            struct.pack_into("<64s", old, 64 + 13 * 128, b"mtp/draft_vocab")
        source = old + self.original[draft.HEADER:]
        self.path.write_bytes(source)
        head, vocab, meta = b"head", b"ids", b"{}"
        end = (6 << 20) + len(meta)
        expected = bytearray(old)
        struct.pack_into("<IQ", expected, 12, count + 3, end)
        struct.pack_into("<64s", expected, 64 + (count - 1) * 128, b"gleipnir/original_meta")
        if count == 19:
            struct.pack_into("<64s", expected, 64 + 13 * 128, b"gleipnir/original_vocab")
        sections = [(b"head_i8", head), (b"mtp/draft_vocab", vocab), (b"meta", meta)]
        for i, (name, data) in enumerate(sections):
            struct.pack_into("<64sQQ32s", expected, 64 + (count + i) * 128, name,
                             (i + 1) * (2 << 20), len(data), sha256(data).digest())
        tail = bytearray(end - len(source))
        for i, (_, data) in enumerate(sections):
            offset = (i + 1) * (2 << 20) - len(source)
            tail[offset:offset + len(data)] = data
        self.spec = SimpleNamespace(header=sha256(old).hexdigest(), sha=sha256(source).hexdigest(),
                                    size=len(source), draftSize=end, draftHeader=sha256(expected).hexdigest(),
                                    tail=sha256(tail).hexdigest())
        with patch.multiple(draft, HEAD_SIZE=len(head),
                            HEAD_SHA=sha256(head).hexdigest(), VOCAB_SHA=sha256(vocab).hexdigest()):
            header, tail = draft.layout(old, meta, vocab, io.BytesIO(head), self.spec)
            with self.path.open("r+b") as f:
                draft.commit(f, old, header, tail, self.spec)
                draft.update(f, self.path, "verify", None, self.spec, {})
                for i, (_, data) in enumerate(sections):
                    f.seek((i + 1) * (2 << 20))
                    self.assertEqual(f.read(len(data)), data)
                draft.update(f, self.path, "restore", None, self.spec, {})
        self.assertEqual(self.path.read_bytes(), source)

    def test_commit_and_recover_interrupted_publication(self):
        with self.path.open("r+b") as f:
            draft.commit(f, self.header, self.new, [[self.tail]], self.spec)
        self.assertEqual(self.path.read_bytes(), self.new + self.original[draft.HEADER:] + self.tail)
        pending = Path(str(self.path) + ".draft.pending")
        draft.backup(pending, self.header)
        with self.path.open("r+b") as f:
            f.write(b"torn header")
            draft.update(f, self.path, "restore", None, self.spec, {})
        self.assertFalse(pending.exists())
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_failure_while_appending(self):
        def interrupted():
            yield b"dr"
            raise OSError("full disk")
        with self.path.open("r+b") as f, self.assertRaisesRegex(OSError, "full disk"):
            draft.commit(f, self.header, self.new, [interrupted()], self.spec)
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_reject_wrong_tail_before_publishing(self):
        with self.path.open("r+b") as f, self.assertRaisesRegex(ValueError, "readback"):
            draft.commit(f, self.header, self.new, [[b"wrong"]], self.spec)
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_copy_only_verified_head_from_sibling(self):
        other = self.path.with_name("other.basalt")
        header = bytearray(self.header)
        struct.pack_into("<I", header, 12, 1)
        struct.pack_into("<64sQQ", header, 64, b"head_i8", len(header), 4)
        sibling = SimpleNamespace(file=other.name, draftHeader=sha256(header).hexdigest())
        with patch.multiple(draft, HEAD_SIZE=4, HEAD_SHA=sha256(b"head").hexdigest()), \
                patch.object(draft, "download") as fetch:
            other.write_bytes(header + b"head")
            dst = io.BytesIO()
            draft.prepare_head(dst, self.path, {"other": sibling})
            fetch.assert_not_called()
            self.assertEqual(dst.read(), b"head")
            other.write_bytes(header + b"oops")
            draft.prepare_head(io.BytesIO(), self.path, {"other": sibling})
            fetch.assert_called_once()

    def test_refuse_modified_original(self):
        draft.backup(Path(str(self.path) + ".draft.pending"), self.header)
        corrupted = self.original[:-1] + b"?"
        self.path.write_bytes(corrupted)
        with self.path.open("r+b") as f, self.assertRaisesRegex(ValueError, "SHA-256"):
            draft.update(f, self.path, "restore", None, self.spec, {})
        self.assertEqual(self.path.read_bytes(), corrupted)

    def test_refuse_unknown_file(self):
        with self.path.open("r+b") as f, self.assertRaisesRegex(ValueError, "Not a Gleipnir"):
            draft.update(f, self.path, "restore", None, self.spec, {})
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_refuse_bad_ids(self):
        path = self.path.with_suffix(".txt")
        path.write_text("1 1 248320")
        with self.assertRaisesRegex(ValueError, "vocabulary"):
            draft.vocabulary(path)

    def test_refuse_non_range_response(self):
        with patch.object(draft.urllib.request, "urlopen") as fetch:
            fetch.return_value.__enter__.return_value.status = 200
            with self.assertRaisesRegex(ValueError, "byte range"):
                draft.download(None)
