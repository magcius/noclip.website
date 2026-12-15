import { unpack, words } from './common.js';

const formats = new Map<number, number[]>([
    [0x02, [1, 1, 1]],
    [0x07, [1, 1, 2]],
    [0x09, [1, 1, 2]],
    [0x0a, [1, 1, 2]],
    [0x0b, [1, 1, 4]],
    [0x0f, [1, 1, 4]],
    [0x15, [1, 1, 8]],
]);
[8, 16, 16, 8, 16, 16, 16].forEach((size, i) => formats.set(0x1a + i, [4, 4, size]));
[
    [4, 4],
    [5, 4],
    [5, 5],
    [6, 5],
    [6, 6],
    [8, 5],
    [8, 6],
    [8, 8],
    [10, 5],
    [10, 6],
    [10, 8],
    [10, 10],
    [12, 10],
    [12, 12],
].forEach(([w, h], i) => formats.set(0x2d + i, [w, h, 16]));

export function linear(data: Buffer, cols: number, rows: number, stride: number, height: number, firmware = false) {
    const pitch = Math.ceil((cols * stride) / 64),
        bytes = cols * stride;
    const out = Buffer.alloc(bytes * rows);
    for (let y = 0; y < rows; y++) {
        const row = Math.floor(y / (8 * height)) * pitch * height * 512 + ((y >> 3) % height) * 512 + (y & 1) * 16;
        const base = row + (firmware ? (y & 6) * 32 : (y & 4) * 32 + (y & 2) * 16);
        for (let x = 0; x < bytes; x += 16) {
            const p = base + (x >> 6) * 512 * height + (x & 32) * 8 + (x & 16) * (firmware ? 2 : 4);
            const n = Math.min(16, bytes - x);
            if (p + n > data.length) throw new Error('Truncated texture data');
            out.set(data.subarray(p, p + n), y * bytes + x);
        }
    }
    return out;
}

export class Surface {
    readonly w: number;
    readonly h: number;
    readonly layers: number;
    readonly fmt: number;
    readonly kind: number;
    readonly levels: number;
    readonly layout: number[];
    get channels() {
        return Array.from(this.data.subarray(this.header + 88, this.header + 92));
    }
    private data: Buffer;
    private header: number;
    constructor(rom: string, name: string) {
        const data = (this.data = unpack(rom, 'Tex', name + '.bntx.zs'));
        const p = (this.header = data.readUInt32LE(data.readUInt32LE(40)));
        this.fmt = data.readUInt32LE(p + 28);
        this.kind = this.fmt >> 8;
        this.levels = data.readUInt16LE(p + 22);
        this.w = data.readUInt32LE(p + 36);
        this.h = data.readUInt32LE(p + 40);
        this.layers = data.readUInt32LE(p + 48);
        this.layout = formats.get(this.kind)!;
        if (!this.layout) throw new Error('Unsupported BNTX format ' + this.fmt + ' in ' + name);
    }
    mip(limit: number) {
        return Math.min(this.levels - 1, Math.max(0, Math.ceil(Math.log2(Math.max(this.w, this.h) / limit))));
    }
    linear(level = 0, layer = 0) {
        const [bw, bh, stride] = this.layout;
        const cols = Math.ceil(Math.max(1, this.w >> level) / bw),
            rows = Math.ceil(Math.max(1, this.h >> level) / bh);
        const p = this.header,
            u = (o: number) => this.data.readUInt32LE(o);
        const offset = u(u(p + 112) + 8 * level) + layer * (u(p + 80) / this.layers);
        let height = 1 << (u(p + 52) & 7);
        while (height > 1 && rows <= height * 4) height >>= 1;
        return linear(this.data.subarray(offset), cols, rows, stride, height);
    }
    blocks(first: number) {
        const buffers = [words(Math.max(1, this.w >> first), Math.max(1, this.h >> first), this.levels - first)];
        for (let i = first; i < this.levels; i++) buffers.push(this.linear(i));
        return Buffer.concat(buffers);
    }
}
