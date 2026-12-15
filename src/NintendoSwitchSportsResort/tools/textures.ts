import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import { readByml } from './byml.js';
import {
    archive,
    Context,
    Course,
    dir,
    json,
    Params,
    range,
    read,
    save,
    sceneName,
    stem,
    temporary,
} from './common.js';
import { batch } from './models.js';
import { Surface } from './surface.js';

export function half(x: number) {
    if (x === 0) return 0;
    const sign = x < 0 ? 32768 : 0;
    const v = Math.abs(x),
        exp = Math.max(-14, Math.floor(Math.log2(v)));
    const n = v * 2 ** (10 - exp),
        rounded = n % 2 === 0.5 ? Math.floor(n) : Math.round(n);
    return sign | Math.min(31744, (exp + 14) * 1024 + rounded);
}

export function fromHalf(bits: number) {
    const exponent = (bits >> 10) & 31;
    return (bits & 32768 ? -1 : 1) * ((bits & 1023) + (exponent ? 1024 : 0)) * 2 ** (Math.max(1, exponent) - 25);
}

export function cube(rom: string, name: string, path: string, cave = false) {
    const s = new Surface(rom, name);
    if (s.layers % 6 || (s.kind !== 11 && s.fmt !== 0xf05)) throw new Error('Unsupported environment cube ' + name);
    const mip = Math.max(0, Math.floor(Math.log2(s.w)) - 7);
    const table = Uint16Array.from(range(256, i => half(i / 255)));
    const data = Buffer.concat(
        range(6, face => {
            const pixels = s.linear(mip, face),
                out = new Uint16Array(pixels.length);
            if (s.kind === 11) for (let i = 0; i < pixels.length; i++) out[i] = table[pixels[i]];
            else
                for (let i = 0; i < pixels.length; i += 4) {
                    const v = pixels.readUInt32LE(i);
                    out[i] = (v & 2047) << 4;
                    out[i + 1] = ((v >>> 11) & 2047) << 4;
                    out[i + 2] = (v >>> 22) << 5;
                    out[i + 3] = 0x3c00;
                }
            return Buffer.from(out.buffer);
        })
    );
    save(path, cave ? gzipSync(data) : data);
}

export class Images {
    private jobs: Params[] = [];
    constructor(
        private ctx: Context,
        private work: string
    ) {}
    raw(name: string, bytes: Buffer, width: number, height: number, format: number, file: string, mode = 'rgb') {
        const input = join(this.work, 'raw-' + this.jobs.length);
        writeFileSync(input, bytes);
        this.jobs.push({
            name,
            format,
            layout: [4, 4],
            channels: [2, 3, 4, 5],
            layers: 1,
            mode,
            levels: [{ input, width, height, outputs: [file] }],
        });
    }
    queue(name: string, s: Surface, mode: string, targets: Map<number, string[]>, result?: string) {
        const levels = [...targets]
            .sort(([a], [b]) => a - b)
            .map(([mip, outputs]) => {
                const input = join(this.work, 'texture-' + this.jobs.length + '-' + mip);
                writeFileSync(input, Buffer.concat(range(s.layers, i => s.linear(mip, i))));
                return { input, width: Math.max(1, s.w >> mip), height: Math.max(1, s.h >> mip), outputs };
            });
        this.jobs.push({
            name,
            mode,
            format: s.fmt,
            layout: s.layout,
            channels: s.channels,
            layers: s.layers,
            levels,
            result,
        });
    }
    single(name: string, file: string, mode: string, golf = false) {
        const s = new Surface(this.ctx.rom, name);
        const mip =
            !golf || /^(Fld_Glf_Field_|Fld_Glf_Kiwa_|Fld_Cmn_Water)/.test(name)
                ? 0
                : s.mip(name.startsWith('RBake_') ? 2048 : 512);
        this.queue(name, s, mode, new Map([[mip, [file]]]));
    }
    write() {
        batch(this.ctx, this.work, 'images', this.jobs);
    }
}

export function golfTextures(ctx: Context, names: string[]) {
    const dest = dir(ctx.assets, 'textures');
    for (let i = 0; i < names.length; i += 32)
        temporary(ctx.cache, work => {
            const images = new Images(ctx, work),
                hdr = [];
            for (const name of names.slice(i, i + 32)) {
                const path = join(dest, name);
                if (name.startsWith('RBake_') && name.includes('_d1_')) {
                    const s = new Surface(ctx.rom, name);
                    if (s.fmt !== 0x1f0a) throw new Error('Expected BC6H for ' + name);
                    writeFileSync(path + '.bc6', s.blocks(s.mip(2048)));
                    hdr.push(['--irradiance', path + '.bc6', path + '.rgb16.gz']);
                } else images.single(name, path + '.webp', 'golf', true);
            }
            images.write();
            batch(ctx, work, 'batch', hdr);
        });
}

function bake(rom: string, source: string) {
    const layers: Params[] = readByml(archive(rom, 'Bake/Scene', source + '.bkres.zs').get('bkdat.byaml')).DataElements;
    const rects: Params = {};
    for (const [i, layer] of layers.slice(0, 2).entries()) {
        for (const entry of layer.ModelElements) {
            const key = entry.Guid.split('_')[0],
                materials = (rects[key] ??= {});
            for (const m of entry.MaterialElements) {
                if (m.TextureIndex < 0) continue;
                const rect = [
                    m.TexcoordOffset.X,
                    m.TexcoordOffset.Y,
                    m.TexcoordScale.X,
                    m.TexcoordScale.Y,
                    m.TextureIndex,
                ];
                const current = materials[m.MaterialName];
                if (i === 0) materials[m.MaterialName] = rect;
                else if (current && !isDeepStrictEqual(rect, current)) current.push(...rect);
            }
        }
    }
    const atlases = Object.fromEntries(
        range(layers[0].TextureNames.length, i => [i, layers.map(l => l.TextureNames[i])])
    );
    return { rects, atlases };
}

export function effectTextures(effects: Params, names: Set<string>) {
    for (const group of Object.values(effects.sets) as Params[][])
        for (const item of group)
            for (const k of ['texture', 'detail', 'mask', 'mask3']) if (item[k]) names.add(item[k]);
}

export function golfPeopleTextures(dest: string, catalog: Params, colors: Params) {
    const folder = dir(dest, 'people');
    const entries = Object.entries(catalog).filter(([name]) => /^Npc_(Integration|FarModel)/.test(name));
    const textures: Params = Object.fromEntries(entries.map(([name, info]) => [name, { ...info }]));
    for (const [field, file] of [
        ['preview', 'texture-previews.bin'],
        ['nativePreview', 'texture-native-previews.bin'],
    ]) {
        const source = readFileSync(join(dest, file)),
            chunks: Buffer[] = [];
        let offset = 0;
        for (const [name, info] of entries) {
            if (!info[field]) continue;
            const [start, length] = info[field];
            chunks.push(source.subarray(start, start + length));
            textures[name][field] = [offset, length];
            offset += length;
        }
        save(join(folder, file), Buffer.concat(chunks));
    }
    json(join(folder, 'golf.json'), { textures, colors });
}

export interface TextureSet {
    catalog: Params;
    tiers: Record<string, number>;
}

export function islandTextures(ctx: Context, levels: Record<string, Course>, models: Params, dest: string): TextureSet {
    const names = new Set<string>(Object.values(models).flatMap(m => m.textures));
    const shadows = new Set<string>(),
        periods = new Map<string, string | null>();
    let shared: Params | undefined;
    for (const [period, level] of Object.entries(levels)) {
        const env = level.lighting,
            folder = period === 'day' ? dest : join(dest, period);
        const data = bake(ctx.rom, sceneName(level));
        if (period === 'day') {
            shared = data.rects;
            json(join(dest, 'bake.json'), data);
        } else if (isDeepStrictEqual(data.rects, shared)) level.bakeAtlases = data.atlases;
        else {
            level.bakeFile = period + '/bake.json';
            json(join(folder, 'bake.json'), data);
        }
        for (const pair of Object.values(data.atlases) as string[][]) {
            shadows.add(pair[0]);
            for (const n of pair) {
                names.add(n);
                periods.set(n, periods.has(n) && periods.get(n) !== period ? null : period);
            }
        }
        names.add(stem(env.ProjShadowResName)).add(stem(env.GeneralTexResName00));
        for (const k in env.sea) if (k.endsWith('TexturePath')) names.add(stem(env.sea[k]));
        effectTextures(read(join(folder, 'actor-effects-v3.json')), names);
    }
    const folder = dir(dest, 'textures'),
        tiers = dir(ctx.cache, 'tiers');
    const ordered = [...names].filter(n => existsSync(join(ctx.rom, 'Tex', n + '.bntx.zs'))).sort();
    const tierSizes: Record<string, number> = {};
    const catalog: Params = {},
        previews: Buffer[] = [],
        nativePreviews: Buffer[] = [];
    let size = 0,
        nativeSize = 0;
    for (let start = 0; start < ordered.length; start += 16)
        temporary(ctx.cache, work => {
            const images = new Images(ctx, work),
                hdr: string[][] = [],
                finish = [];
            for (const name of ordered.slice(start, start + 16)) {
                const s = new Surface(ctx.rom, name),
                    path = join(folder, name);
                const info: Params = { size: [s.w, s.h], format: s.fmt, layers: s.layers };
                catalog[name] = info;
                if (periods.get(name)) info.period = periods.get(name);
                const dims = (mip: number) => [Math.max(1, s.w >> mip), Math.max(1, s.h >> mip)];
                if (shadows.has(name)) {
                    const mip = s.mip(2048);
                    info.shadowRG = dims(mip);
                    images.queue(name, s, 'shadow', new Map([[mip, [path + '.rg8.gz']]]));
                    continue;
                }
                if (s.fmt === 0x1505) {
                    save(path + '.rgba16f', s.linear());
                    info.half = true;
                    continue;
                }
                if (s.kind === 0x1f) {
                    save(path + '.bc6', s.blocks(s.mip(2048)));
                    hdr.push(['--irradiance', path + '.bc6', path + '.rgb16.gz']);
                    info.hdr = true;
                    continue;
                }
                const max = Math.max(s.w, s.h),
                    targets = new Map<number, string[]>();
                const add = (i: number, file: string) => targets.set(i, [...(targets.get(i) ?? []), file]);
                const preview = join(work, name + '.preview.webp'),
                    result = join(work, name + '.json'),
                    full = join(work, name + '.webp');
                const portrait = /^Npc_Integration.*_(Alb3|Ext3)$/.test(name)
                    ? s.mip(name.endsWith('_Alb3') ? 512 : 256)
                    : -1;
                add(s.mip(64), preview);
                if (max <= 64 && s.layers === 1) info.small = true;
                else add(0, full);
                if (portrait >= 0) {
                    add(portrait, path + '.portrait.webp');
                    info.portrait = dims(portrait);
                }
                if (s.layers === 1 && max >= 2048) {
                    info.mips = [];
                    for (let i = 1; i < s.levels && max >> i >= 128; i++) {
                        info.mips.push(max >> i);
                        add(i, path + '.mip' + (max >> i) + '.webp');
                    }
                }
                const tier = s.mip(256),
                    side = max >> tier;
                if (s.layers === 1 && tier && side > 64) {
                    tierSizes[name] = side;
                    if (!info.mips?.includes(side)) add(tier, join(tiers, name + '.mip' + side + '.webp'));
                }
                const channels = s.channels.join(''),
                    [bw, bh] = s.layout;
                const native =
                    !info.small &&
                    s.layers === 1 &&
                    ['2345', '2341'].includes(channels) &&
                    !name.endsWith('_Nrm') &&
                    (s.kind >= 0x2d || (!(s.w % bw) && !(s.h % bh) && [0x1a, 0x1c, 0x20].includes(s.kind)));
                if (native && channels === '2341')
                    for (let i = 0; i < s.levels; i++) if (!targets.has(i)) targets.set(i, []);
                images.queue(name, s, 'flight', targets, result);
                finish.push(() => {
                    const { opaque, split } = read(result);
                    info.splitAlpha = split;
                    if (!info.small) renameSync(full, path + (split ? '.channels.webp' : '.webp'));
                    const bytes = readFileSync(preview);
                    info.preview = [size, bytes.length];
                    size += bytes.length;
                    previews.push(bytes);
                    if (!native || (channels === '2341' && !opaque)) return;
                    info.native = info.nativeComponentsVerified = true;
                    save(path + '.blocks', s.blocks(0));
                    if (tierSizes[name]) save(join(tiers, name + '.mip' + side + '.blocks'), s.blocks(tier));
                    if (portrait >= 0) save(path + '.portrait.blocks', s.blocks(portrait));
                    const blocks = s.blocks(s.mip(64));
                    info.nativePreview = [nativeSize, blocks.length];
                    nativeSize += blocks.length;
                    nativePreviews.push(blocks);
                });
            }
            batch(ctx, work, 'batch', hdr);
            images.write();
            for (const complete of finish) complete();
            if (start % 256 === 0) console.log('Textures', start, '/', ordered.length);
        });
    save(join(dest, 'texture-previews.bin'), Buffer.concat(previews));
    save(join(dest, 'texture-native-previews.bin'), Buffer.concat(nativePreviews));
    json(join(dest, 'texture-catalog.json'), catalog);
    return { catalog, tiers: tierSizes };
}
