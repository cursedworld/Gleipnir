"""Check ELF64 little-endian machine type without executing the binaries."""
import sys

MACHINES = {"amd64": 62, "arm64": 183, "riscv64": 243}


def check(arch, filename):
    with open(filename, "rb") as binary:
        header = binary.read(64)
    if (len(header) != 64 or header[:6] != b"\x7fELF\x02\x01"
            or int.from_bytes(header[18:20], "little") != MACHINES[arch]):
        raise ValueError(f"Expected a Linux {arch} binary: {filename}")


if __name__ == "__main__":
    if len(sys.argv) < 3 or sys.argv[1] not in MACHINES:
        sys.exit("check_arch.py amd64|arm64|riscv64 BINARY ...")
    for name in sys.argv[2:]:
        check(sys.argv[1], name)
