"""Offline tests. All subprocesses and all model APIs are mocked."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, MagicMock
import build_rpc
import rpc_peer


class RpcTests(unittest.TestCase):
    def test_pinned_components_and_no_execution(self):
        self.assertEqual(build_rpc.REV, rpc_peer.REV)
        rust = (Path(__file__).resolve().parents[2] / "src-tauri/src/fleet/inference.rs").read_text(encoding="utf8")
        self.assertIn(build_rpc.REV, rust)
        for component in ("llama-server", "ggml-rpc-server"):
            exe = component + (".exe" if build_rpc.os.name == "nt" else "")
            def fake_run(args, cwd, **kwargs):
                if "--build" in args:
                    output = Path(cwd) / "build/bin" / exe
                    output.parent.mkdir(parents=True)
                    output.write_bytes(b"mock")
                self.assertIn(args[0], ["git", "cmake"])
            with tempfile.TemporaryDirectory() as tmp, patch.object(Path, "home", return_value=Path(tmp)), \
                    patch.object(build_rpc, "cmake_binary", return_value="cmake"), \
                    patch.object(build_rpc.subprocess, "run", side_effect=fake_run) as run, \
                    patch.object(build_rpc.subprocess, "check_output", return_value=build_rpc.REV.encode()):
                build_rpc.build(component)
                commands = [c.args[0] for c in run.call_args_list]
                self.assertIn("-DGGML_RPC=ON", commands[-2])
                self.assertIn(component, commands[-1])
                self.assertEqual((Path(tmp) / ".gleipnir-rpc" / build_rpc.REV / exe).read_bytes(), b"mock")

    def test_missing_ram(self):
        with patch.object(Path, "is_file", return_value=True), patch.object(rpc_peer, "free_mib", return_value=1024), \
                patch.object(rpc_peer.subprocess, "Popen") as start:
            with self.assertRaisesRegex(SystemExit, "RAM"):
                rpc_peer.serve(31415, 4096)
            start.assert_not_called()

    def test_cgroup_parent(self):
        files = {"/proc/meminfo": "MemAvailable: 16777216 kB", "/proc/self/cgroup": "0::/limit/task",
                 "/sys/fs/cgroup/limit/memory.max": str(8192*1048576),
                 "/sys/fs/cgroup/limit/memory.current": str(6144*1048576)}
        with patch.object(Path, "read_text", lambda p: files[p.as_posix()]), \
                patch.object(Path, "is_file", lambda p: p.as_posix() in files):
            self.assertEqual(rpc_peer.free_mib(), 2048)

    def test_cgroup_subtracts_inactive_file(self):
        files = {"/proc/meminfo": "MemAvailable: 16777216 kB", "/proc/self/cgroup": "0::/limit/task",
                 "/sys/fs/cgroup/limit/memory.max": str(8192*1048576),
                 "/sys/fs/cgroup/limit/memory.current": str(7168*1048576),
                 "/sys/fs/cgroup/limit/memory.stat": "anon 1048576\ninactive_file %d\n" % (4096*1048576)}
        with patch.object(Path, "read_text", lambda p: files[p.as_posix()]), \
                patch.object(Path, "is_file", lambda p: p.as_posix() in files):
            self.assertEqual(rpc_peer.free_mib(), 5120)

    def test_ssh_eof_stops_peer(self):
        proc = MagicMock(pid=42)
        proc.poll.return_value = None
        with patch.object(Path, "is_file", return_value=True), patch.object(rpc_peer, "free_mib", return_value=8192), \
                patch.object(rpc_peer.subprocess, "Popen", return_value=proc) as start, \
                patch.object(rpc_peer.select, "select", return_value=([True], [], [])), \
                patch.object(Path, "read_text", return_value="51"), \
                patch.object(rpc_peer, "listening", return_value=True):
            rpc_peer.serve(31415, 4096)
            argv = start.call_args.args[0]
            self.assertEqual(argv[argv.index("--host")+1], "127.0.0.1")
            self.assertEqual(argv[argv.index("--device")+1], "CPU")
            proc.terminate.assert_called_once()
            proc.wait.assert_called_once()


if __name__ == "__main__":
    unittest.main()
