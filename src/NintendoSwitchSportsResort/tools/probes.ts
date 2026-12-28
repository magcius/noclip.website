import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Course, save, sceneName, unpack, words } from './common.js';
import { half } from './textures.js';

function brick(data: Buffer, offset: number) {
    const n = data.readUInt32LE(offset);
    const cells = offset + 4,
        header = cells + 48 * n ** 3;
    if (data.readUInt32LE(header) !== 3) throw new Error('Unsupported light probe layout');
    const samples = header + 32;
    return { data, n, cells, samples, end: samples + 64 * data.readUInt32LE(header + 4) };
}

const extent = 192;

function writeBrick(page: ReturnType<typeof brick>, base: number, atlas: Uint16Array) {
    const { n, data, cells, samples } = page;
    const stride = atlas.length / 3;
    const light = new Float64Array(12);
    for (let z = 0; z <= n; z++)
        for (let y = 0; y <= n; y++)
            for (let x = 0; x <= n; x++) {
                const cell = cells + 48 * ((Math.min(z, n - 1) * n + Math.min(y, n - 1)) * n + Math.min(x, n - 1));
                const scale = data.readFloatLE(cell + 44);
                const u = data.readFloatLE(cell + 32) + (x === n ? scale : 0);
                const v = data.readFloatLE(cell + 36) + (y === n ? scale : 0);
                const w = data.readFloatLE(cell + 40) + (z === n ? scale : 0);
                light.fill(0);
                for (let i = 0; i < 8; i++) {
                    const weight = (i & 1 ? u : 1 - u) * (i & 2 ? v : 1 - v) * (i & 4 ? w : 1 - w);
                    if (!weight) continue;
                    const sample = samples + data.readUInt32LE(cell + 4 * i) * 64 + 16;
                    for (let k = 0; k < 12; k++) light[k] += weight * data.readFloatLE(sample + 4 * k);
                }
                const pixel = 4 * (base + (z * extent + y) * extent + x);
                for (let c = 0; c < 3; c++)
                    for (let k = 0; k < 4; k++) atlas[pixel + stride * c + k] = half(light[3 * k + c]);
            }
}

export function probes(rom: string, level: Course, dest: string) {
    const folder = join(rom, 'Bake/Probe/Scene', sceneName(level));
    const meta = unpack(folder, 'meta.bkprmb.zs');
    const width = meta.readUInt32LE(32),
        height = meta.readUInt32LE(36),
        depth = meta.readUInt32LE(40);
    const resident = unpack(folder, 'resident.bkprcb.zs'),
        count = resident.readUInt32LE(16);
    if (count !== width * height * depth) throw new Error('Incomplete resident probe grid');
    const pages = [];
    let offset = 32;
    for (let i = 0; i < count; i++) {
        const page = brick(resident, offset);
        offset = page.end;
        pages.push(page);
    }
    if (offset !== resident.length) throw new Error('Unexpected resident probe data');
    const files = readdirSync(folder);
    for (const lod of [1, 0])
        for (const file of files) {
            const m = /^X(\d+)_Y(\d+)_Z(\d+)_([01])\.bkprb\.zs$/.exec(file);
            if (!m || +m[4] !== lod) continue;
            const page = brick(unpack(folder, file), 16);
            if (page.end !== page.data.length) throw new Error('Unexpected probe data in ' + file);
            pages[(+m[3] * height + +m[2]) * width + +m[1]] = page;
        }
    const bySide = new Map<number, number[]>();
    pages.forEach(({ n }, i) => {
        if (!bySide.has(n + 1)) bySide.set(n + 1, []);
        bySide.get(n + 1)!.push(i);
    });
    let packed = 0;
    const table = new Uint32Array(count);
    for (const [side, indices] of [...bySide].sort(([a], [b]) => b - a)) {
        const row = Math.floor(extent / side);
        indices.forEach((index, i) => {
            const x = (i % row) * side,
                y = (Math.floor(i / row) % row) * side,
                z = packed + Math.floor(i / (row * row)) * side;
            table[index] = ((side - 1) << 24) | ((z * extent + y) * extent + x);
        });
        packed += Math.ceil(indices.length / (row * row)) * side;
    }
    if (packed * 3 > 256 || packed * extent * extent >= 1 << 24)
        throw new Error('Probe atlas exceeds WebGL 2 texture limits');
    const atlas = new Uint16Array(3 * packed * extent * extent * 4);
    pages.forEach((page, i) => writeBrick(page, table[i] & 0xffffff, atlas));
    const blob = Buffer.concat([
        Buffer.from('PRB2'),
        meta.subarray(16, 44),
        words(extent, extent, packed),
        Buffer.from(table.buffer),
        Buffer.from(atlas.buffer),
    ]);
    save(join(dest, level.irradianceProbes), gzipSync(blob, { level: 5 }));
}
