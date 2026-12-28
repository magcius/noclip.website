import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { compensated } from './animation.js';
import { Context, dir, floats, json, Params, read, save, temporary, tools, unpack } from './common.js';
import { batch } from './models.js';
import { miiFiles } from './people.js';
import { linear } from './surface.js';
import { fromHalf, Images } from './textures.js';

function entry(blob: Buffer, offset: number) {
    const start = blob.readUInt32LE(offset),
        length = blob.readUInt32LE(offset + 4);
    if (!length) return null;
    const bytes = inflateSync(blob.subarray(start, start + blob.readUInt32LE(offset + 8)), { maxOutputLength: length });
    if (bytes.length !== length) throw new Error('Incomplete Mii resource');
    return bytes;
}

function index(counts: number[], kind: number, id: number) {
    return counts.slice(0, kind).reduce((a, b) => a + b, id);
}

function heads(resources: string, files: Buffer[], dest: string, images: Images) {
    const shapes = readFileSync(join(resources, 'ShapeHigh.dat')),
        textures = readFileSync(join(resources, 'NXTextureMidLinear.dat'));
    if (shapes.toString('ascii', 0, 4) !== 'NFSR' || textures.toString('ascii', 0, 4) !== 'NFTR')
        throw new Error('Invalid Mii firmware resource');
    const palette = read(join(tools, 'mii-colors.json')),
        seen = new Set<string>();
    function feature(kind: number, id: number) {
        const name = kind + '-' + id;
        if (seen.has(name)) return name;
        const p = 100 + 28 * index([132, 62, 24, 2, 12, 12, 20, 2, 37, 6, 18], kind, id);
        const data = entry(textures, p);
        if (!data) return null;
        const w = textures.readUInt16LE(p + 20),
            h = textures.readUInt16LE(p + 22),
            fmt = textures[p + 24];
        const rows = Math.ceil(h / 4);
        let height = 1;
        while (height < 16 && rows > height * 8) height *= 2;
        const raw = linear(data, Math.ceil(w / 4), rows, fmt === 3 ? 8 : 16, height, true);
        const format = [0x1d, 0x1e, 0x20, 0x2d][fmt - 3];
        if (!format) throw new Error('Unsupported Mii image format ' + fmt);
        images.raw(name, raw, w, h, format << 8, join(dest, name + '.png'), 'mii');
        seen.add(name);
        return name;
    }
    const profiles = files.map((v, id) => {
        const face = v[45],
            hair = v[49],
            skin = palette.skin[v[46]],
            color = (k: number) => palette.common[v[k]];
        const pos = (i: number) => floats(shapes, 0x14c24 + 36 * face + 12 * i, 3);
        const parts: Params[] = [],
            buffers: Buffer[] = [];
        let length = 0;
        function part(
            kind: number,
            idx: number,
            tint: string,
            shift = [0, 0, 0],
            scale = 1,
            flip = false,
            layer: string | null = null
        ) {
            const p = 108 + 88 * index([4, 12, 12, 132, 132, 132, 132, 132, 132, 1, 18, 18], kind, idx);
            const bytes = entry(shapes, p);
            if (!bytes) return;
            const u = (at: number) => shapes.readUInt32LE(p + at);
            const n = u(36) / 8,
                count = u(60) / 2;
            const packed = Buffer.alloc(n * 32 + count * 2);
            for (let i = 0; i < n; i++) {
                const bits = bytes.readUInt32LE(u(20) + 4 * i);
                for (let j = 0; j < 3; j++) {
                    const sign = flip && j === 0 ? -1 : 1;
                    const x = fromHalf(bytes.readUInt16LE(u(16) + 8 * i + 2 * j));
                    packed.writeFloatLE(sign * x * scale + shift[j], 12 * i + 4 * j);
                    const normal = (bits << (22 - 10 * j)) >> 22;
                    packed.writeFloatLE(sign * Math.max(-1, normal / 511), n * 20 + 12 * i + 4 * j);
                }
                if (u(44))
                    for (let j = 0; j < 2; j++)
                        packed.writeFloatLE(
                            fromHalf(bytes.readUInt16LE(u(24) + 4 * i + 2 * j)),
                            n * 12 + 8 * i + 4 * j
                        );
            }
            for (let j = 0; j < count; j++) {
                const source = flip ? j + 2 - 2 * (j % 3) : j;
                packed.writeUInt16LE(bytes.readUInt16LE(u(56) + 2 * source), 32 * n + 2 * j);
            }
            const padding = -length & 3;
            buffers.push(Buffer.alloc(padding), packed);
            length += padding;
            parts.push({ offset: length, n, count, tint, layer });
            length += packed.length;
        }
        part(1, face, skin, undefined, 1, false, v[47] || v[48] ? 'skin' : null);
        for (const k of [5, 7, 3]) part(k, hair, k === 5 ? skin : color(50), pos(0), 1, !!v[51]);
        const nose = pos(1);
        nose[1] -= (v[68] - 8) * 1.5;
        part(10, v[66], skin, nose, v[67] * 0.175 + 0.4);
        if (v[75] > 0 && v[75] < 4) part(0, v[75], color(74), pos(2));
        part(2, face, '#ffffff', undefined, 1, false, 'face');
        if (v[79]) {
            const glasses = pos(1);
            glasses[1] += (v[82] - 11) * -1.5 + 5;
            glasses[2] += 2;
            part(9, 0, color(80), glasses, v[81] * 0.15 + 0.4, false, feature(6, v[79]));
        }
        save(join(dest, id + '.bin'), Buffer.concat(buffers));
        return {
            name: v.toString('utf16le', 16, 38).split('\0')[0],
            gender: v[40],
            parts,
            skin,
            wrinkle: v[47] ? feature(4, v[47]) : null,
            makeup: v[48] ? feature(5, v[48]) : null,
            eye: [feature(1, v[52]), color(53), ...v.subarray(54, 59), v[52]],
            brow: [feature(2, v[59]), color(60), ...v.subarray(61, 66), v[59]],
            mouth: [feature(8, v[69]), color(70), ...v.subarray(71, 74)],
            moustache: v[76] ? [feature(9, v[76]), color(74), v[77], v[78]] : null,
            mole: v[83] ? [feature(7, 1), ...v.subarray(84, 87)] : null,
        };
    });
    images.write();
    json(join(dest, 'profiles.json'), profiles);
}

export function miis(ctx: Context, resources?: string) {
    const dest = dir(ctx.assets, 'miis'),
        files = miiFiles(ctx.rom);
    if (resources) temporary(ctx.cache, work => heads(resources, files, dest, new Images(ctx, work)));
    const profiles = read<Params[]>(join(dest, 'profiles.json'));
    if (!files.length || profiles.length !== files.length) throw new Error('Mii profiles do not match ROMFS');
    profiles.forEach((head, i) => {
        if (
            head.gender !== files[i][40] ||
            head.name !== files[i].toString('utf16le', 16, 38).split('\0')[0] ||
            !existsSync(join(dest, i + '.bin'))
        )
            throw new Error('Mismatched or missing Mii ' + i);
        const refs = [
            head.makeup,
            head.wrinkle,
            ...head.parts.map((p: Params) => p.layer),
            ...['eye', 'brow', 'mouth', 'moustache', 'mole'].map(k => head[k]?.[0]),
        ];
        for (const key of refs)
            if (key && key !== 'skin' && key !== 'face' && !existsSync(join(dest, key + '.png')))
                throw new Error('Missing Mii image ' + key);
    });
    temporary(ctx.cache, work => {
        const images = new Images(ctx, work),
            args: string[][] = [];
        for (const gender of ['Female', 'Male'])
            for (const style of [0, 1, 2]) {
                const name = 'Npc_IntegrationMii' + gender + '0' + style,
                    path = join(work, name),
                    output = join(dest, name);
                writeFileSync(path, unpack(ctx.rom, 'Model', name + '.' + name + '.bfres.zs'));
                args.push([path, output, 'rig']);
                images.single(name + '_Alb3', output + '.webp', 'golf', true);
            }
        batch(ctx, work, 'batch', args);
        images.write();
        let skeleton: string[] = [];
        for (const [file, prefix] of args) {
            const rig = read(prefix + '.rig.json'),
                bones = rig.bones.map((b: Params) => b.name);
            if (skeleton.length && skeleton.join() !== bones.join()) throw new Error('Mismatched Mii skeletons');
            skeleton = bones;
            rig.mayaCompensated = compensated(readFileSync(file), bones);
            rig.clips = [];
            json(prefix + '.rig.json', rig);
        }
    });
}
