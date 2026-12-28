import { browser } from '../platform.js';
import type { FetchAsset, Params, Period, Progress, ReadAsset } from '../types.js';
import type { ResortRenderer } from '../gfx/device.js';
import { nativeBlockFormat } from './textures.js';

export async function readFlightCatalog(read: ReadAsset, period: Period = 'day', shared?: Params) {
    if (period === 'day') return shared ?? readBaseCatalog(read);
    if (period !== 'evening' && period !== 'night') throw new Error('Unknown island time ' + period);
    const folder = 'assets/flight/' + period + '/';
    const [base, delta] = await Promise.all([
        shared ?? readBaseCatalog(read),
        read(folder + 'scene.json.gz', 'gzipJson'),
    ]);
    const objects = { ...base.course.objects };
    for (const [model, placements] of Object.entries(delta.objects)) {
        if (placements === null) delete objects[model];
        else objects[model] = placements;
    }
    const course = { ...base.course, ...delta.course, objects };
    return {
        ...base,
        course,
        effectsFile: folder + 'actor-effects-v3.json',
        weatherFile: course.weatherFile ? 'assets/flight/' + course.weatherFile : base.weatherFile,
    };
}

async function readBaseCatalog(read: ReadAsset) {
    const folder = 'assets/flight/';
    const packed = await read(folder + 'flyover-v5.json.gz', 'gzipJson');
    return { ...packed, effectsFile: folder + 'actor-effects-v3.json', weatherFile: folder + 'cloud-weather.bin' };
}

export async function preloadFlight(
    renderer: ResortRenderer,
    manifest: {
        tiers: Params;
        packs: {
            group: string;
            period?: Period;
            bytes: number;
            file: string;
            entries: Record<string, [number, number]>;
        }[];
    },
    fetchAsset: FetchAsset,
    signal: AbortSignal,
    progress: Progress,
    period: Period | null = null
) {
    const files = new Map();
    const supports = (kind: string) => !!nativeBlockFormat(renderer, Number(kind));
    const bptc = renderer.extensions.has('EXT_texture_compression_bptc');
    const includeDetail = (browser?.deviceMemory ?? 8) > 4 && !browser?.connection?.saveData;
    const selected = manifest.packs.filter(({ group, period: owner }) => {
        if ((owner ?? null) !== period) return false;
        if (group.startsWith('detail-')) {
            if (!includeDetail) return false;
            group = group.slice(7);
        }
        if (group === 'common') return true;
        if (group === 'hdr-bc') return bptc;
        if (group === 'hdr-rgb') return !bptc;
        const [type, kind] = group.split('-');
        return type === 'native' ? supports(kind) : type === 'fallback' && !supports(kind);
    });
    const total = selected.reduce((sum, p) => sum + p.bytes, 0);
    let next = 0,
        loaded = 0;
    await Promise.all(
        Array.from({ length: Math.min(5, selected.length) }, async () => {
            while (next < selected.length) {
                signal.throwIfAborted();
                const pack = selected[next++];
                const bytes = await fetchAsset('assets/flight/packs/' + pack.file);
                signal.throwIfAborted();
                if (bytes.byteLength !== pack.bytes) throw new Error('Incomplete flight pack ' + pack.file);
                for (const [path, [offset, size]] of Object.entries(pack.entries)) {
                    if (
                        offset < 0 ||
                        size < 0 ||
                        offset + size > bytes.byteLength ||
                        files.has('assets/flight/' + path)
                    )
                        throw new Error('Invalid flight pack member ' + path);
                    files.set('assets/flight/' + path, new Uint8Array(bytes, offset, size));
                }
                loaded += pack.bytes;
                progress(loaded / total);
            }
        })
    );
    return {
        read(path: string) {
            const part = files.get(path);
            return part && part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength);
        },
        tiers: manifest.tiers,
    };
}
