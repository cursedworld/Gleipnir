"""Offline tests using tiny files. No engine, weights or network required."""
from hashlib import sha256
from pathlib import Path
import io
import struct
import tempfile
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
        constants = patch.multiple(draft, ORIGINAL_SIZE=len(self.original),
                                   ORIGINAL_HEADER=sha256(self.header).hexdigest(),
                                   ORIGINAL_SHA=sha256(self.original).hexdigest(),
                                   DRAFT_SIZE=len(self.original) + len(self.tail))
        constants.start()
        self.addCleanup(constants.stop)

    def test_aligned_append_and_exact_rollback_without_sidecar(self):
        old = bytearray(self.header)
        struct.pack_into("<8sIIQ", old, 0, b"BASALTMF", 2, 15, draft.ORIGINAL_SIZE)
        struct.pack_into("<64s", old, 64 + 14 * 128, b"meta")
        source = old + self.original[draft.HEADER:]
        self.path.write_bytes(source)
        head, vocab, meta = b"head", b"ids", b"{}"
        end = (6 << 20) + len(meta)
        expected = bytearray(old)
        struct.pack_into("<IQ", expected, 12, 18, end)
        struct.pack_into("<64s", expected, 64 + 14 * 128, b"gleipnir/original_meta")
        sections = [(b"head_i8", head), (b"mtp/draft_vocab", vocab), (b"meta", meta)]
        for i, (name, data) in enumerate(sections):
            struct.pack_into("<64sQQ32s", expected, 64 + (15 + i) * 128, name,
                             (i + 1) * (2 << 20), len(data), sha256(data).digest())
        with patch.multiple(draft, ORIGINAL_HEADER=sha256(old).hexdigest(),
                            ORIGINAL_SHA=sha256(source).hexdigest(), DRAFT_SIZE=end,
                            DRAFT_HEADER=sha256(expected).hexdigest(), HEAD_SIZE=len(head),
                            HEAD_SHA=sha256(head).hexdigest(), VOCAB_SHA=sha256(vocab).hexdigest()):
            header, tail = draft.layout(old, meta, vocab, io.BytesIO(head))
            with self.path.open("r+b") as f:
                draft.commit(f, old, header, tail)
                for i, (_, data) in enumerate(sections):
                    f.seek((i + 1) * (2 << 20))
                    self.assertEqual(f.read(len(data)), data)
                draft.update(f, self.path, "restore", None)
        self.assertEqual(self.path.read_bytes(), source)

    def test_commit_and_recover_interrupted_publication(self):
        with self.path.open("r+b") as f:
            draft.commit(f, self.header, self.new, [[self.tail]])
        self.assertEqual(self.path.read_bytes(), self.new + self.original[draft.HEADER:] + self.tail)
        pending = Path(str(self.path) + ".draft.pending")
        draft.backup(pending, self.header)
        with self.path.open("r+b") as f:
            f.write(b"torn header")
            draft.update(f, self.path, "restore", None)
        self.assertFalse(pending.exists())
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_failure_while_appending(self):
        def interrupted():
            yield b"dr"
            raise OSError("full disk")
        with self.path.open("r+b") as f, self.assertRaisesRegex(OSError, "full disk"):
            draft.commit(f, self.header, self.new, [interrupted()])
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_refuse_modified_original(self):
        draft.backup(Path(str(self.path) + ".draft.pending"), self.header)
        corrupted = self.original[:-1] + b"?"
        self.path.write_bytes(corrupted)
        with self.path.open("r+b") as f, self.assertRaisesRegex(ValueError, "SHA-256"):
            draft.update(f, self.path, "restore", None)
        self.assertEqual(self.path.read_bytes(), corrupted)

    def test_refuse_unknown_file(self):
        with self.path.open("r+b") as f, self.assertRaisesRegex(ValueError, "Not a Gleipnir"):
            draft.update(f, self.path, "restore", None)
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
