import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Course, dir, Params, save } from './common.js';
import type { TextureSet } from './textures.js';

const MiB = 1024 * 1024;
type EntryMap = Record<string, [number, number]>;

interface Group {
    group: string;
    period?: string;
    chunks: Buffer[];
    bytes: number;
    entries: EntryMap;
}

function sharedTextures(day: Course, models: Params) {
    const usage = new Map<string, { regions: Set<string>; models: number }>();
    for (const [model, placements] of Object.entries(day.objects)) {
        const cells = new Set(placements.map(([p]) => Math.floor(p[0] / 128) + ',' + Math.floor(p[2] / 128)));
        for (const name of models[model].textures) {
            const item = usage.get(name) ?? { regions: new Set<string>(), models: 0 };
            item.models++;
            for (const key of cells) item.regions.add(key);
            usage.set(name, item);
        }
    }
    return [...usage]
        .filter(([, v]) => v.regions.size >= 4 || v.models >= 4)
        .sort(
            ([x, a], [y, b]) => b.regions.size - a.regions.size || b.models - a.models || (x < y ? -1 : x > y ? 1 : 0)
        )
        .map(([name]) => name);
}

export function packs(
    ctx: Context,
    dest: string,
    models: Params,
    { catalog, tiers }: TextureSet,
    levels: Record<string, Course>
) {
    const folder = dir(dest, 'packs'),
        groups = new Map<string, Group>();
    const manifest = { version: 1, packs: [] as Params[], tiers };
    function flush(g: Group) {
        if (!g.bytes) return;
        const data = Buffer.concat(g.chunks, g.bytes);
        const file = g.group + '-' + createHash('sha256').update(data).digest('hex').slice(0, 20) + '.bin';
        if (!existsSync(join(folder, file))) save(join(folder, file), data);
        manifest.packs.push({ group: g.group, file, bytes: g.bytes, entries: g.entries, period: g.period });
        g.chunks = [];
        g.bytes = 0;
        g.entries = {};
    }
    function add(group: string, path: string, data = readFileSync(join(dest, path)), period?: string) {
        const key = group + '/' + (period ?? '');
        let g = groups.get(key);
        if (!g) {
            g = { group, period, chunks: [], bytes: 0, entries: {} };
            groups.set(key, g);
        }
        if (g.bytes + data.length > 8 * MiB) flush(g);
        g.entries[path] = [g.bytes, data.length];
        g.chunks.push(data);
        g.bytes += data.length;
    }
    for (const name of Object.keys(models).sort()) add('common', 'models/' + name + '.mesh.gz');
    const people = new Set(['visibility.json']);
    for (const level of Object.values(levels))
        for (const actor of level.spectators)
            for (const motion of [actor, actor.idle, ...(actor.sequence ?? [])])
                if (motion?.clip) people.add(motion.clip + '.json.gz');
    for (const file of [...people].sort()) add('common', 'people/' + file);
    for (const name of Object.keys(catalog).sort()) {
        const info = catalog[name],
            path = 'textures/' + name;
        const file = (group: string, suffix: string) => add(group, path + suffix, undefined, info.period);
        if (info.shadowRG) file('common', '.rg8.gz');
        else if (info.half) file('common', '.rgba16f');
        else if (info.hdr) {
            file('hdr-bc', '.bc6');
            file('hdr-rgb', '.rgb16.gz');
        } else if (!info.small && info.layers === 1) {
            const fmt = info.format >> 8,
                gpu = 'native-' + fmt,
                cpu = info.native ? 'fallback-' + fmt : 'common';
            if (Math.max(...info.size) <= 256) {
                file(cpu, info.splitAlpha ? '.channels.webp' : '.webp');
                if (info.native) file(gpu, '.blocks');
                continue;
            }
            const side = tiers[name];
            if (!side) continue;
            const suffix = '.mip' + side;
            if (info.mips?.includes(side)) file(cpu, suffix + '.webp');
            else add(cpu, path + suffix + '.webp', readFileSync(join(ctx.cache, 'tiers', name + suffix + '.webp')));
            if (info.native)
                add(gpu, path + suffix + '.blocks', readFileSync(join(ctx.cache, 'tiers', name + suffix + '.blocks')));
        }
    }
    let remaining = 32 * MiB;
    for (const name of sharedTextures(levels.day, models)) {
        const info = catalog[name];
        if (
            !info ||
            info.small ||
            info.hdr ||
            info.half ||
            info.shadowRG ||
            info.layers !== 1 ||
            Math.max(...info.size) <= 256
        )
            continue;
        const path = 'textures/' + name,
            fmt = info.format >> 8;
        const cpu = [path + (info.splitAlpha ? '.channels.webp' : '.webp')],
            gpu = info.native ? [path + '.blocks'] : [];
        for (const side of info.mips ?? []) if (side > 256) cpu.push(path + '.mip' + side + '.webp');
        if (info.portrait) {
            cpu.push(path + '.portrait.webp');
            if (info.native) gpu.push(path + '.portrait.blocks');
        }
        const size = (paths: string[]) => paths.reduce((sum, p) => sum + statSync(join(dest, p)).size, 0);
        const bytes = Math.max(size(cpu), size(gpu));
        if (bytes > remaining) continue;
        remaining -= bytes;
        for (const p of cpu) add(info.native ? 'detail-fallback-' + fmt : 'detail-common', p);
        for (const p of gpu) add('detail-native-' + fmt, p);
        if (!remaining) break;
    }
    for (const group of groups.values()) flush(group);
    return manifest;
}
