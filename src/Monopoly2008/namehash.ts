/**
 * Hash an asset name the way RPK `ASET` records store it.
 *
 * The hash is PJW/ELF and is case-insensitive for ASCII (`A` to `Z` are lowercased before
 * hashing). Each UTF-16 code unit is hashed as one value.
 *
 * @param name Name to hash, usually a file stem.
 * @param stopAtExtension Stop at the first `.`.
 * @returns The 32-bit unsigned hash. Its top 4 bits are always 0.
 */
export function nameHash(name: string, stopAtExtension = true): number {
    let h = 0;
    for (let k = 0; k < name.length; k++) {
        let c = name.charCodeAt(k);
        if (stopAtExtension && c === 0x2e) {
            break;
        }
        if (c >= 0x41 && c <= 0x5a) {
            c += 0x20;
        }
        h = ((h & 0x0fffffff) * 16 + c) >>> 0;
        const top = h & 0xf0000000;
        if (top !== 0) {
            h ^= top >>> 24;
        }
        h = (h & ~top) >>> 0;
    }
    return h >>> 0;
}
