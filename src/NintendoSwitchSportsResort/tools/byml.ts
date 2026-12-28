import type { Params } from './common.js';
import { readFileSync } from 'node:fs';

export function readByml(path: string | Buffer) {
    const b = Buffer.isBuffer(path) ? path : readFileSync(path);
    const magic = b.toString('ascii', 0, 2);
    if (magic !== 'YB' && magic !== 'BY') throw new Error('Expected BYML');
    const big = magic === 'BY';
    const u32 = (p: number) => (big ? b.readUInt32BE(p) : b.readUInt32LE(p));
    const u24 = (p: number) => (big ? b.readUIntBE(p, 3) : b.readUIntLE(p, 3));
    function strings(p: number) {
        if (!p) return [];
        return Array.from({ length: u24(p + 1) }, (_, i) => {
            const start = p + u32(p + 4 + i * 4);
            return b.toString('utf8', start, b.indexOf(0, start));
        });
    }
    const keys = strings(u32(4)),
        values = strings(u32(8)),
        nodes = new Map();
    function value(t: number, p: number) {
        switch (t) {
            case 0xa0:
                return values[u32(p)];
            case 0xa1:
            case 0xa2: {
                const header = u32(p),
                    size = u32(header);
                const alignment = t === 0xa2 ? u32(header + 4) : 1;
                const start = t === 0xa2 ? Math.ceil((header + 8) / alignment) * alignment : header + 4;
                return b.subarray(start, start + size);
            }
            case 0x20:
            case 0xc0:
            case 0xc1:
                return node(u32(p));
            case 0xd0:
                return !!u32(p);
            case 0xd1:
                return u32(p) | 0;
            case 0xd2:
                return big ? b.readFloatBE(p) : b.readFloatLE(p);
            case 0xd3:
                return u32(p);
            case 0xd4:
                return (big ? b.readBigInt64BE(u32(p)) : b.readBigInt64LE(u32(p))).toString();
            case 0xd5:
                return (big ? b.readBigUInt64BE(u32(p)) : b.readBigUInt64LE(u32(p))).toString();
            case 0xd6:
                return big ? b.readDoubleBE(u32(p)) : b.readDoubleLE(u32(p));
            case 0xff:
                return null;
            default:
                throw new Error('Unknown BYML value ' + t + ' at ' + p);
        }
    }
    function node(p: number) {
        if (nodes.has(p)) return nodes.get(p);
        const n = u24(p + 1);
        let result: Params = {};
        if (b[p] === 0xc0) {
            const start = (p + 7 + n) & ~3;
            result = Array.from({ length: n }, (_, i) => value(b[p + 4 + i], start + 4 * i));
        } else if (b[p] === 0xc1 || b[p] === 0x20) {
            for (let i = 0; i < n; i++) {
                const e = p + 4 + i * 8;
                if (b[p] === 0x20) result[u32(e)] = value(b[p + 4 + 8 * n + i], e + 4);
                else result[keys[u24(e)]] = value(b[e + 3], e + 4);
            }
        } else throw new Error('Unknown BYML node at ' + p);
        nodes.set(p, result);
        return result;
    }
    return node(u32(12));
}
