import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { isRefPack, decompress } from './refpack.js';
import { nameHash } from './namehash.js';

/** One `ASET` entry from an RPK asset group. */
export interface RpkAsset {
    /** Hash of the asset's name (see `nameHash`); several assets can share one. */
    nameHash: number;
    /** Asset type code (for example `0x7892` for a skeleton, `0x694b` for an animation bank). */
    typeId: number;
    /** Byte offset of the asset's data in `Rpk.buf`. */
    offset: number;
    /** Size of the asset's data in bytes. */
    size: number;
    /** Unidentified field that follows `size` in the `ASET` record. */
    extra: number;
    /** File stem from the `STRS` table, or `asset_<hash>` if the hash does not match a stem. */
    name: string;
    /** First four bytes of the asset's data, read as ASCII (cut short at a NUL). */
    magic: string;
}

/** A parsed RPK (`STRM`) container. */
export interface Rpk {
    /** The whole container, already decompressed if it was RefPack-compressed. */
    buf: Uint8Array;
    /** Every asset from every `AGRP` group, in file order. */
    assets: RpkAsset[];
    /** Non-empty NUL-separated strings from the last `STRS` chunk. */
    strings: string[];
}

function readStr(buf: Uint8Array, offs: number, len: number): string {
    let s = '';
    for (let k = 0; k < len; k++) {
        const c = buf[offs + k];
        if (c === 0) {
            break;
        }
        s += String.fromCharCode(c);
    }
    return s;
}

function splitStrings(buf: Uint8Array, start: number, end: number): string[] {
    const out: string[] = [];
    let s = '';
    for (let k = start; k < end; k++) {
        const c = buf[k];
        if (c === 0) {
            if (s.length > 0) {
                out.push(s);
            }
            s = '';
        } else {
            s += String.fromCharCode(c);
        }
    }
    if (s.length > 0) {
        out.push(s);
    }
    return out;
}

function stem(path: string): string {
    const norm = path.replace(/\\/g, '/');
    const base = norm.slice(norm.lastIndexOf('/') + 1);
    const dot = base.indexOf('.');
    return dot >= 0 ? base.slice(0, dot) : base;
}

function buildNameIndex(strings: string[]): Map<number, string> {
    const index = new Map<number, string>();
    for (const s of strings) {
        if (!s.includes('\\') && !s.includes('/') && !s.includes('.')) {
            continue;
        }
        const st = stem(s);
        if (st.length > 0 && !index.has(nameHash(st))) {
            index.set(nameHash(st), st);
        }
    }
    return index;
}

function iterAssets(
    buf: Uint8Array,
    dv: DataView,
    group: number,
    size: number,
    out: RpkAsset[],
): void {
    let j = group + 8;
    const end = group + size;
    while (j + 8 <= end) {
        const tag = readStr(buf, j, 4);
        const cs = dv.getUint32(j + 4, false);
        if (tag === 'ASET') {
            out.push({
                nameHash: dv.getUint32(j + 8, false),
                typeId: dv.getUint32(j + 12, false),
                offset: dv.getUint32(j + 24, false),
                size: dv.getUint32(j + 28, false),
                extra: dv.getUint32(j + 32, false),
                name: '',
                magic: '',
            });
        }
        if (cs < 8) {
            break;
        }
        j += cs;
    }
}

/**
 * Parse an RPK resource pack.
 *
 * Decompresses the pack first if it is RefPack-compressed. The result must begin
 * with `STRM`. The top-level chunks start at offset 8, each with a 4-byte tag and
 * a big-endian size that counts its 8-byte header. `AGRP` chunks include the `ASET`
 * records and `STRS` stores the string table. Parsing stops at the first unknown or
 * bad chunk. Names come from matching `nameHash` against the file stems of the
 * strings that look like paths.
 *
 * @param slice Raw pack bytes, compressed or not.
 * @returns The (decompressed) buffer, its assets with names and magics filled in,
 *     and the string table.
 * @throws {Error} If the data does not begin with `STRM`.
 */
export function parseRPK(slice: ArrayBufferSlice): Rpk {
    let buf: Uint8Array = slice.createTypedArray(Uint8Array);
    if (isRefPack(buf)) {
        buf = decompress(buf);
    }
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

    if (readStr(buf, 0, 4) !== 'STRM') {
        throw new Error(`Monopoly2008: expected STRM container, got "${readStr(buf, 0, 4)}"`);
    }

    const assets: RpkAsset[] = [];
    let strings: string[] = [];
    const length = buf.length;
    let i = 8;
    while (i + 8 <= length) {
        const tag = readStr(buf, i, 4);
        const size = dv.getUint32(i + 4, false);
        if (size < 8 || i + size > length + 8) {
            break;
        }
        if (tag === 'AGRP') {
            iterAssets(buf, dv, i, size, assets);
            i += size;
        } else if (tag === 'STRS') {
            strings = splitStrings(buf, i + 8, i + size);
            i += size;
        } else {
            break;
        }
    }

    const index = buildNameIndex(strings);
    for (const a of assets) {
        a.magic = readStr(buf, a.offset, 4);
        const resolved = index.get(a.nameHash);
        a.name =
            resolved !== undefined
                ? resolved
                : `asset_${(a.nameHash >>> 0).toString(16).padStart(8, '0')}`;
    }
    return { buf, assets, strings };
}
