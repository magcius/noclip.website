#!/usr/bin/env python3
"""Extract viewer data from installed Interstate '76, Nitro Pack, and Interstate '82.

Requires Python 3, Pillow, and the LZO2 shared library.
Run with --help for installation and output directory arguments.
"""
import argparse
import ctypes
import ctypes.util
import io
import json
from pathlib import Path
import re
import shutil
import struct

from PIL import Image


def asset_name(raw):
    name = raw.split(b"\0", 1)[0].decode("ascii").lower()
    if not re.fullmatch(r"[a-z0-9_!#$%&'()+,=@^ .~-]+", name) or name in (".", ".."):
        raise ValueError(f"Invalid archive member {name!r}")
    return name


def archive(path, suffixes):
    data = path.read_bytes()
    magic, version, _, capacity, count = struct.unpack_from("<4s4I", data)
    if magic not in (b"ZFSF", b"ZFS3") or version != 1 or capacity != 100:
        raise ValueError(f"{path}: unsupported archive header")
    members = {}
    block = 28
    for first in range(0, count, capacity):
        next_block, = struct.unpack_from("<I", data, block)
        for i in range(min(capacity, count - first)):
            raw, offset, _, length, _, flags = struct.unpack_from("<16s5I", data, block + 4 + 36*i)
            if not raw[0]:
                continue
            name = asset_name(raw)
            if Path(name).suffix not in suffixes:
                continue
            if offset + length > len(data):
                raise ValueError(f"{path}: truncated {name}")
            payload = data[offset:offset + length]
            mode = flags & 6
            if mode:
                out_len = ctypes.c_size_t(flags >> 8)
                out = ctypes.create_string_buffer(out_len.value)
                decoder = {2: lzo.lzo1x_decompress_safe, 4: lzo.lzo1y_decompress_safe}[mode]
                result = decoder(payload, ctypes.c_size_t(length), out, ctypes.byref(out_len), None)
                if result:
                    raise ValueError(f"{path}: invalid compressed member {name} ({result})")
                payload = out.raw[:out_len.value]
            members[name] = payload
        block = next_block
    return members


def write_files(directory, members):
    directory.mkdir(parents=True, exist_ok=True)
    for name, data in members.items():
        (directory / name).write_bytes(data)


def extract76(game, nitro, dest):
    gfx_types = set(".sdf .vcf .vdf .wdf .geo .vqm .cbk .act .lum .map .m16 .tmt .vtf .pcx .hzd .rtm".split())
    types = gfx_types | {".pak", ".pix"}
    assets = archive(game / "I76.ZFS", types)
    if nitro:
        for name, data in archive(nitro / "nitro.zfs", types).items():
            assets.setdefault(name, data)
    gfx = {n: d for n, d in assets.items() if Path(n).suffix in gfx_types}
    for index in sorted(n for n in assets if n.endswith(".pix")):
        pack = assets.get(index[:-4] + ".pak")
        if pack is None:
            continue
        for line in assets[index].splitlines()[1:]:
            if not line.strip():
                continue
            raw, start, size = line.split()[:3]
            name = asset_name(raw)
            offset, length = int(start), int(size)
            if min(offset, length) < 0 or offset + length > len(pack):
                raise ValueError(f"{index}: invalid range for {name}")
            gfx[name] = pack[offset:offset + length]
    write_files(dest / "gfx", gfx)
    (dest / "gfx/manifest.json").write_text(json.dumps(sorted(gfx)))
    miss = dest / "miss"
    miss.mkdir(exist_ok=True)
    for install in [game] + ([nitro] if nitro else []):
        used = set()
        staged = {}
        # Keep existing IDs from miss16. Nitro also ships an earlier N35.MSN in miss8.
        sources = [install / "miss16"]
        if (install / "miss8").is_dir():
            sources.append(install / "miss8")
        for directory in sources:
            source = {p.name.lower(): p for p in directory.iterdir()}
            for name, path in sorted(source.items()):
                stem, ext = name.rsplit(".", 1)
                if ext not in ("msn", "rac", "cbt", "cf2", "cf3", "cf4"):
                    continue
                if name in staged:
                    # The heightfield is shared. Keep the complete 8-bit mission, including its object placements.
                    software = dest / "miss8"
                    software.mkdir(exist_ok=True)
                    shutil.copyfile(path, software / (staged[name] + ".msn"))
                    continue
                scene = stem if stem not in used else f"{stem}_{ext}"
                used.add(scene)
                staged[name] = scene
                shutil.copyfile(path, miss / (scene + ".msn"))
                shutil.copyfile(source[stem + ".ter"], miss / (scene + ".ter"))


def extract82(game, dest):
    types = set(".msa .stf .cdf .vdf .sbx .tga .bmp".split())
    assets = archive(game / "i82.zfs", types)
    terrain = archive(game / "mrm.zfs", {".mrm"})
    worlds = {n: d for n, d in assets.items() if n.endswith(".msa")}
    terrain = {Path(n).stem + ".mrm": terrain[Path(n).stem + ".mrm"] for n in worlds}
    write_files(dest / "terrain", terrain)
    write_files(dest / "worlds", worlds)
    write_files(dest / "meshes", {n: d for n, d in assets.items() if Path(n).suffix in (".sbx", ".cdf", ".vdf", ".stf")})
    world_textures = set()
    for data in worlds.values():
        world_textures.update(n.decode().lower() for n in re.findall(rb"[\w-]+\.(?:bmp|tga)", data, re.I))
    for name, data in terrain.items():
        if data[:4] != b"ZONV":
            raise ValueError(f"{name}: invalid terrain header")
        count, = struct.unpack_from("<I", data, 12)
        for i in range(count):
            raw = data[16 + i*128:48 + i*128]
            if raw[0]:
                world_textures.add(asset_name(raw))
    images = {n: d for n, d in assets.items() if Path(n).suffix in (".bmp", ".tga")}
    for ext in ("bmp", "tga"):
        images.update(archive(game / (ext + ".zfs"), {"." + ext}))
    for directory in ("tex", "objtex"):
        (dest / directory).mkdir(exist_ok=True)
    for name, data in images.items():
        out_name = name + ".png" if name.endswith(".tga") else name[:-4] + ".png"
        target = dest / "objtex" / out_name
        with Image.open(io.BytesIO(data)) as image:
            image.convert("RGBA").save(target)
        if name in world_textures:
            shutil.copyfile(target, dest / "tex" / out_name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--i76", type=Path, required=True)
    parser.add_argument("--nitro", type=Path)
    parser.add_argument("--i82", type=Path, required=True)
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "data")
    args = parser.parse_args()
    library = ctypes.util.find_library("lzo2")
    if not library:
        parser.error("Install the LZO2 shared library to read Interstate '76 archives")
    lzo = ctypes.CDLL(library)
    extract76(args.i76, args.nitro, args.output / "Interstate76")
    extract82(args.i82, args.output / "Interstate82")
