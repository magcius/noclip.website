/**
 * Check whether a buffer starts with a RefPack (EA QFS) header.
 *
 * Only the second byte (`0xFB`) is checked.
 *
 * @param data Bytes to test.
 * @returns `true` if `data[1]` is `0xFB`.
 */
export function isRefPack(data: Uint8Array): boolean {
    return data.length >= 2 && data[1] === 0xfb;
}

/**
 * Decompress a RefPack (EA QFS) stream.
 *
 * The header is a flags byte, then `0xFB`, then an optional compressed-size field (present
 * if flag `0x80` is set, then skipped), then the big-endian decompressed size. Each size
 * field is 4 bytes if flag `0x01` is set, 3 bytes otherwise. The rest is a run of
 * literal/back-reference commands, ending at a `0xFC` to `0xFF` stop command or the end of
 * the input.
 *
 * Commands are not bounds-checked. Bad input does not throw. Writes past the declared size
 * are dropped, and reads past the input give `undefined` (stored as 0).
 *
 * @param data A complete RefPack stream, header included.
 * @returns The decompressed bytes. If the stream ends early, a shorter subarray is
 *     returned.
 * @throws {Error} If the second byte is not `0xFB`.
 */
export function decompress(data: Uint8Array): Uint8Array {
    let i = 0;
    const b0 = data[i],
        b1 = data[i + 1];
    i += 2;
    if (b1 !== 0xfb) {
        throw new Error(`Monopoly2008: not RefPack (sig ${b0.toString(16)}${b1.toString(16)})`);
    }
    const wide = (b0 & 0x01) !== 0;
    const szlen = wide ? 4 : 3;
    if (b0 & 0x80) {
        i += szlen;
    }
    let outsize = 0;
    for (let k = 0; k < szlen; k++) {
        outsize = outsize * 256 + data[i + k];
    }
    i += szlen;

    const out = new Uint8Array(outsize);
    let o = 0;
    const n = data.length;
    while (i < n) {
        const op = data[i++];
        if (op < 0x80) {
            const b = data[i++];
            let num = op & 0x03;
            while (num-- > 0) {
                out[o++] = data[i++];
            }
            let cnt = ((op & 0x1c) >> 2) + 3;
            let ref = o - (((op & 0x60) << 3) + b + 1);
            while (cnt-- > 0) {
                out[o++] = out[ref++];
            }
        } else if (op < 0xc0) {
            const c1 = data[i++],
                c2 = data[i++];
            let num = (c1 >> 6) & 0x03;
            while (num-- > 0) {
                out[o++] = data[i++];
            }
            let cnt = (op & 0x3f) + 4;
            let ref = o - (((c1 & 0x3f) << 8) + c2 + 1);
            while (cnt-- > 0) {
                out[o++] = out[ref++];
            }
        } else if (op < 0xe0) {
            const c1 = data[i++],
                c2 = data[i++],
                c3 = data[i++];
            let num = op & 0x03;
            while (num-- > 0) {
                out[o++] = data[i++];
            }
            let cnt = ((op & 0x0c) << 6) + c3 + 5;
            let ref = o - (((op & 0x10) << 12) + (c1 << 8) + c2 + 1);
            while (cnt-- > 0) {
                out[o++] = out[ref++];
            }
        } else if (op < 0xfc) {
            let num = ((op & 0x1f) << 2) + 4;
            while (num-- > 0) {
                out[o++] = data[i++];
            }
        } else {
            let num = op & 0x03;
            while (num-- > 0) {
                out[o++] = data[i++];
            }
            break;
        }
    }
    return o === out.length ? out : out.subarray(0, o);
}
