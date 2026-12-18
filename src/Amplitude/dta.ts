import ArrayBufferSlice from '../ArrayBufferSlice.js';

/** A data array value (an integer or float, a symbol or string, or a nested array). */
export type DataNode = number | string | DataArray;
/** A list of data array values. */
export type DataArray = DataNode[];

const enum Tag {
    Int = 0,
    Symbol = 1,
    Float = 2,
    Array = 3,
}
const dataArrayVersion = 2;
const tagsPerWord = 16;

/**
 * Reads a compiled data array file.
 *
 * @param buffer File bytes of a version 2 data array.
 * @returns Root array.
 * @throws {Error} When the file is not a version 2 data array.
 */
export function parseDataArray(buffer: ArrayBufferSlice): DataArray {
    const d = buffer.createTypedArray(Uint8Array);
    const view = buffer.createDataView();
    if (d[0] !== dataArrayVersion) {
        throw new Error('not a version 2 DataArray');
    }
    let pos = 5;
    const n = view.getUint32(1, true);
    for (let i = 0; i < n; i++) {
        pos += 4 + view.getUint32(pos, true);
    }
    const node = (): DataArray => {
        const count = view.getUint16(pos, true);
        pos += 10;
        const tagWords = Math.ceil(count / tagsPerWord);
        const tags: number[] = [];
        for (let i = 0; i < tagWords; i++) {
            tags.push(view.getUint32(pos + i * 4, true));
        }
        pos += tagWords * 4;
        const out: DataArray = [];
        for (let i = 0; i < count; i++) {
            const t = (tags[i >> 4] >>> ((i & 15) * 2)) & 3;
            if (t === Tag.Int) {
                out.push(view.getInt32(pos, true));
                pos += 4;
            } else if (t === Tag.Symbol) {
                const len = view.getUint32(pos, true);
                out.push(String.fromCharCode(...d.subarray(pos + 4, pos + 4 + len)));
                pos += 4 + len;
            } else if (t === Tag.Float) {
                out.push(view.getFloat32(pos, true));
                pos += 4;
            } else {
                out.push(node());
            }
        }
        return out;
    };
    return node();
}

/**
 * Finds a child array by its first value.
 *
 * @param a Array to search.
 * @param key First value to match.
 * @returns First matching child array, or null.
 */
export function findArray(a: DataArray, key: string): DataArray | null {
    for (const n of a) {
        if (Array.isArray(n) && n[0] === key) {
            return n;
        }
    }
    return null;
}

/**
 * Follows `findArray` through each key in turn.
 *
 * @param a Array to start from.
 * @param keys Keys from outermost to innermost.
 * @returns Innermost child array, `a` itself for no keys, or null when a key is missing.
 */
export function findPath(a: DataArray, ...keys: string[]): DataArray | null {
    let cur: DataArray | null = a;
    for (const k of keys) {
        if (cur === null) {
            return null;
        }
        cur = findArray(cur, k);
    }
    return cur;
}

/**
 * Reads a number from a child array.
 *
 * @param a Array to search.
 * @param key First value of the child array.
 * @param index Position in the child array; 1 is the first value after the key.
 * @returns Number at `index`, or null when absent or not a number.
 */
export function findNumber(a: DataArray, key: string, index = 1): number | null {
    const n = findArray(a, key)?.[index];
    return typeof n === 'number' ? n : null;
}

/**
 * Reads the numbers of a child array.
 *
 * @param a Array to search.
 * @param key First value of the child array.
 * @returns Numbers after the key, skipping other values; empty when the child is absent.
 */
export function findNumbers(a: DataArray, key: string): number[] {
    return (findArray(a, key) ?? []).slice(1).filter((x): x is number => typeof x === 'number');
}

/**
 * Reads a symbol or string from a child array.
 *
 * @param a Array to search.
 * @param key First value of the child array.
 * @param index Position in the child array; 1 is the first value after the key.
 * @returns String at `index`, or null when absent or not a string.
 */
export function findSymbol(a: DataArray, key: string, index = 1): string | null {
    const n = findArray(a, key)?.[index];
    return typeof n === 'string' ? n : null;
}
