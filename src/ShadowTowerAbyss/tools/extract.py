import argparse
import struct
from pathlib import Path


def file_hash(name):
    value = 0
    for byte in name.upper().encode("ascii"):
        value = (((value << 6) | (value >> 26)) & 0xFFFFFFFF) ^ byte
    return value


def find_archive(iso):
    sector = 2048
    iso.seek(16 * sector)
    volume = iso.read(sector)
    if volume[:7] != b"\x01CD001\x01":
        raise ValueError("Expected an ISO 9660 disc image")
    record = volume[156:]
    for name in (b"TARGET", b"STAZ.STZ;1"):
        extent = int.from_bytes(record[2:6], "little")
        length = int.from_bytes(record[10:14], "little")
        iso.seek(extent * sector)
        directory = iso.read(length)
        pos = 0
        while pos < len(directory):
            size = directory[pos]
            if size == 0:
                pos = (pos // sector + 1) * sector
                continue
            record = directory[pos:pos + size]
            if record[33:33 + record[32]] == name:
                break
            pos += size
        else:
            raise ValueError(f"Missing ISO entry {name!r}")
    return int.from_bytes(record[2:6], "little") * sector, int.from_bytes(record[10:14], "little")


def extract(iso, output):
    start, length = find_archive(iso)
    iso.seek(start)
    magic, _, count, alignment = struct.unpack("<4s3I", iso.read(16))
    if magic != b"STAZ" or alignment != 2048 or count * 32 + 16 > length:
        raise ValueError("Invalid STAZ directory")
    candidates = (f"m{i:04d}m.stm" for i in range(10000))
    names = {file_hash(name): name for name in candidates}
    table = iso.read(count * 32)
    stages = {}
    for tag, size, packed, _, _, key, sector, _ in struct.iter_unpack("<4s7I", table):
        if key not in names:
            continue
        if tag != b"STZ0" or size != packed or sector * alignment + size > length:
            raise ValueError(f"Invalid or compressed stage {names[key]}")
        stages[names[key]] = (start + sector * alignment, size)
    if len(stages) != 42:
        raise ValueError(f"Expected 42 Japanese retail stages, found {len(stages)}")
    output.mkdir(parents=True, exist_ok=True)
    for name, (offset, size) in stages.items():
        iso.seek(offset)
        stage = iso.read(size)
        if len(stage) != size or stage[:4] != b"STAM" or int.from_bytes(stage[4:8], "little") != size:
            raise ValueError(f"Invalid stage {name}")
        (output / name).write_bytes(stage)
    print(f"Extracted {len(stages)} stages to {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Extract Shadow Tower Abyss maps from a Japanese retail ISO.")
    parser.add_argument("iso", type=Path)
    args = parser.parse_args()
    with args.iso.open("rb") as disc:
        extract(disc, Path(__file__).resolve().parents[3] / "data" / "ShadowTowerAbyss")
