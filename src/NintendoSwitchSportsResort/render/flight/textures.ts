import { shaderParts } from '../gfx/shaders.js';
import { browser } from '../platform.js';
import type { Own, Params, Progress, ReadAsset, Shader } from '../types.js';
import type { ResortRenderer } from '../gfx/device.js';
import {
    CompressedTexture,
    DataTexture,
    HalfFloatType,
    LinearFilter,
    LinearMipmapLinearFilter,
    LinearMipmapNearestFilter,
    Material,
    NearestFilter,
    NearestMipmapLinearFilter,
    NearestMipmapNearestFilter,
    NoColorSpace,
    RGBA_BPTC_Format,
    RGBA_S3TC_DXT1_Format,
    RGBA_S3TC_DXT5_Format,
    RGFormat,
    RepeatWrapping,
    SRGBColorSpace,
    Source,
    Texture,
} from '../gfx/model.js';
import { loadHalfIrradiance, loadIrradiance } from '../lightmap.js';

const astc = [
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
];
const folder = 'assets/flight/textures/';

export function nativeBlockFormat(renderer: ResortRenderer, kind: number) {
    if (kind === 0x20 && renderer.extensions.has('EXT_texture_compression_bptc')) return [RGBA_BPTC_Format, 4, 4, 16];
    if ((kind === 0x1a || kind === 0x1c) && renderer.extensions.has('WEBGL_compressed_texture_s3tc'))
        return kind === 0x1a ? [RGBA_S3TC_DXT1_Format, 4, 4, 8] : [RGBA_S3TC_DXT5_Format, 4, 4, 16];
    if (kind >= 0x2d && astc[kind - 0x2d] && renderer.extensions.has('WEBGL_compressed_texture_astc')) {
        const [w, h] = astc[kind - 0x2d];
        return ['ASTC_' + w + 'x' + h, w, h, 16];
    }
    return null;
}

export async function flightTextures(
    renderer: ResortRenderer,
    read: ReadAsset,
    own: Own,
    catalog: Record<string, Params>,
    signal: AbortSignal,
    tiers: Params = {},
    shared?: Params | null,
    previewFolder = 'assets/flight/'
) {
    const [images, blocks] = shared
        ? []
        : await Promise.all(
              ['texture-previews.bin', 'texture-native-previews.bin'].map(name =>
                  read(previewFolder + name, 'arrayBuffer')
              )
          );
    const cache = new Map(),
        pending = new Set<Params>(),
        full = new Set<Params>();
    let jobs: Params[] = [];
    const running = new Set<Promise<void>>();
    let used = 0,
        reserved = 0;
    const shadowSizes = new Map();
    for (const { period, shadowRG } of Object.values(catalog))
        if (shadowRG) shadowSizes.set(period, (shadowSizes.get(period) ?? 0) + (shadowRG[0] * shadowRG[1] * 8) / 3);
    const shadowBytes = Math.max(0, ...shadowSizes.values());
    const memoryGiB = browser?.deviceMemory ?? NaN;
    const concurrency = memoryGiB > 4 ? 6 : 4;
    const anticipate = !(memoryGiB <= 4 || browser?.connection?.saveData);
    const retention = !anticipate ? 0 : (memoryGiB >= 16 ? 256 : memoryGiB >= 8 ? 128 : 0) * 1024 * 1024;
    let startsLeft = 0;
    let budget = (memoryGiB > 4 ? 320 : 160) * 1024 * 1024 - shadowBytes;
    function compressedImage(bytes: Uint8Array, fmt: Params) {
        const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let width = input.getUint32(0, true),
            height = input.getUint32(4, true),
            offset = 12;
        const size = { width, height },
            mipmaps = [];
        for (let i = 0; i < input.getUint32(8, true); i++) {
            const length = Math.ceil(width / fmt[1]) * Math.ceil(height / fmt[2]) * fmt[3];
            mipmaps.push({ width, height, data: bytes.subarray(offset, offset + length) });
            offset += length;
            width = Math.max(1, width >> 1);
            height = Math.max(1, height >> 1);
        }
        return { image: size, mipmaps };
    }
    const slice = (bytes: ArrayBuffer, [offset, length]: number[]) => new Uint8Array(bytes, offset, length);
    async function pixels(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>, splitAlpha: boolean, size?: number[] | null) {
        const options: ImageBitmapOptions = { colorSpaceConversion: 'none', premultiplyAlpha: 'none' };
        if (size)
            Object.assign(options, {
                resizeWidth: size[0],
                resizeHeight: size[1] * (splitAlpha ? 2 : 1),
                resizeQuality: 'high',
            });
        const image = await createImageBitmap(new Blob([bytes]), options);
        if (!splitAlpha) return image;
        try {
            const width = image.width,
                height = image.height / 2;
            const data = new Uint8Array(width * height * 4);
            const rows = Math.min(height, 128);
            const context = new OffscreenCanvas(width, rows * 2).getContext('2d', { willReadFrequently: true });
            if (!context) throw new Error('Canvas 2D context unavailable');
            for (let y = 0; y < height; y += rows) {
                const h = Math.min(rows, height - y);
                context.drawImage(image, 0, y, width, h, 0, 0, width, h);
                context.drawImage(image, 0, height + y, width, h, 0, h, width, h);
                const strip = context.getImageData(0, 0, width, h * 2).data;
                const length = width * h * 4;
                for (let i = 0; i < length; i += 4) strip[i + 3] = strip[length + i];
                data.set(strip.subarray(0, length), y * width * 4);
            }
            return { width, height, data };
        } finally {
            image.close();
        }
    }
    async function seaMask(name: string) {
        const {
            size: [width, height],
            splitAlpha,
        } = catalog[name];
        const bytes = await read(folder + name + (splitAlpha ? '.channels.webp' : '.webp'), 'arrayBuffer');
        const image = await createImageBitmap(new Blob([bytes]), 0, 0, width, height, {
            colorSpaceConversion: 'none',
            premultiplyAlpha: 'none',
        });
        try {
            signal.throwIfAborted();
            const data = new Uint8Array(width * height * 2);
            const rows = 128;
            const ctx = new OffscreenCanvas(width, rows).getContext('2d', { willReadFrequently: true });
            if (!ctx) throw new Error('Canvas 2D context unavailable');
            for (let y = 0; y < height; y += rows) {
                const h = Math.min(rows, height - y);
                ctx.drawImage(image, 0, y, width, h, 0, 0, width, h);
                const rgba = ctx.getImageData(0, 0, width, h).data;
                for (let i = 0, dst = y * width * 2; i < h * width; i++) {
                    data[dst++] = rgba[i * 4 + 2];
                    data[dst++] = rgba[i * 4 + 1];
                }
            }
            const mask = own(new DataTexture(data, width, height, RGFormat));
            mask.unpackAlignment = 1;
            mask.minFilter = mask.magFilter = LinearFilter;
            mask.needsUpdate = true;
            budget -= data.byteLength;
            return mask;
        } finally {
            image.close();
        }
    }
    const maxAnisotropy = renderer.capabilities.getMaxAnisotropy();
    function nativeFilters(texture: Texture, state: Params) {
        const linear = state.min === 'Bilinear';
        const mips = state.maxLod > 0 && (texture.generateMipmaps || texture.mipmaps.length > 1);
        texture.minFilter = !mips
            ? linear
                ? LinearFilter
                : NearestFilter
            : state.mip === 'Linear'
              ? linear
                  ? LinearMipmapLinearFilter
                  : NearestMipmapLinearFilter
              : linear
                ? LinearMipmapNearestFilter
                : NearestMipmapNearestFilter;
        texture.magFilter = state.mag === 'Bilinear' ? LinearFilter : NearestFilter;
        texture.anisotropy = Math.min(maxAnisotropy, Number(state.anisotropy.split('_')[1]));
    }
    function syncSampler(original: Texture, sampler: Texture) {
        sampler.dispose();
        sampler.source = original.source;
        sampler.format = original.format;
        sampler.type = original.type;
        sampler.flipY = original.flipY;
        sampler.unpackAlignment = original.unpackAlignment;
        sampler.anisotropy = original.anisotropy;
        sampler.mipmaps = original.mipmaps;
        sampler.minFilter = original.minFilter;
        sampler.magFilter = original.magFilter;
        sampler.generateMipmaps = original.generateMipmaps;
        sampler.colorSpace = original.colorSpace;
        if (sampler.userData.nativeSampler) nativeFilters(sampler, sampler.userData.nativeSampler);
        sampler.needsUpdate = true;
    }
    function assign(entry: Params, image: Params) {
        const tex = entry.tex;
        if (tex.version > 0) {
            tex.dispose();
            tex.source = new Source();
        }
        if (entry.fmt) {
            tex.image = image.image;
            tex.mipmaps = image.mipmaps;
            tex.minFilter = tex.mipmaps.length > 1 ? LinearMipmapLinearFilter : LinearFilter;
        } else tex.image = image;
        tex.needsUpdate = true;
        for (const sampler of entry.samplers.values()) syncSampler(tex, sampler);
    }
    function get(name: string) {
        if (cache.has(name)) return cache.get(name).tex;
        const info = catalog[name];
        if (!info) throw Error('Missing flight texture ' + name);
        if (shared && !info.period) return shared.get(name);
        const fmt = info.native && nativeBlockFormat(renderer, info.format >>> 8);
        const bc = info.hdr && renderer.extensions.has('EXT_texture_compression_bptc');
        const tex = own(
            fmt || bc
                ? new CompressedTexture()
                : info.hdr || info.half || info.splitAlpha || info.shadowRG
                  ? new DataTexture()
                  : new Texture()
        );
        const entry: Params = {
            name,
            tex,
            info,
            fmt,
            pixels: 0,
            priority: 0,
            visible: false,
            cost: 0,
            level: 0,
            low: null,
            samplers: new Map(),
        };
        cache.set(name, entry);
        tex.userData.layers = info.layers;
        tex.wrapS = tex.wrapT = RepeatWrapping;
        tex.userData.flightSampler = (wrapS: string, wrapT: string, state?: Params) => {
            if (!state && wrapS === tex.wrapS && wrapT === tex.wrapT) return tex;
            const key =
                wrapS +
                '/' +
                wrapT +
                (state
                    ? '/' + [state.min, state.mag, state.mip, state.maxLod, state.bias, state.anisotropy].join('/')
                    : '');
            if (!entry.samplers.has(key)) {
                const sampler = own(new (tex.constructor as new () => Texture)());
                sampler.userData.layers = info.layers;
                if (state) sampler.userData.nativeSampler = state;
                sampler.wrapS = wrapS;
                sampler.wrapT = wrapT;
                entry.samplers.set(key, sampler);
                if (tex.version) syncSampler(tex, sampler);
            }
            return entry.samplers.get(key);
        };
        tex.flipY = false;
        tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
        tex.colorSpace = (info.format & 255) === 6 ? SRGBColorSpace : NoColorSpace;
        const start = async () => {
            if (info.shadowRG) {
                const bytes = await read(folder + name + '.rg8.gz', 'arrayBuffer');
                const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
                const data = new Uint8Array(await new Response(stream).arrayBuffer());
                if (signal.aborted) return;
                const [width, height] = info.shadowRG;
                if (data.length !== width * height * 2) throw Error('Invalid shadow atlas ' + name);
                tex.format = RGFormat;
                tex.unpackAlignment = 1;
                tex.minFilter = LinearMipmapLinearFilter;
                tex.magFilter = LinearFilter;
                tex.generateMipmaps = true;
                assign(entry, { width, height, data });
                return;
            }
            if (info.hdr) {
                const data = await read(folder + name + (bc ? '.bc6' : '.rgb16.gz'), 'arrayBuffer');
                if (signal.aborted) return;
                if (bc) loadIrradiance(tex, data);
                else loadHalfIrradiance(tex, data);
                for (const sampler of entry.samplers.values()) syncSampler(tex, sampler);
                return;
            }
            if (info.half) {
                const data = await read(folder + name + '.rgba16f', 'arrayBuffer');
                if (signal.aborted) return;
                tex.type = HalfFloatType;
                tex.image = { data: new Uint16Array(data), width: info.size[0], height: info.size[1] };
                tex.minFilter = tex.magFilter = NearestFilter;
                tex.needsUpdate = true;
                for (const sampler of entry.samplers.values()) syncSampler(tex, sampler);
                return;
            }
            if (signal.aborted) return;
            if (fmt) {
                tex.format = fmt[0];
                tex.magFilter = LinearFilter;
                entry.low = compressedImage(slice(blocks, info.nativePreview), fmt);
            } else {
                if (info.splitAlpha) {
                    tex.magFilter = LinearFilter;
                    tex.minFilter = LinearMipmapLinearFilter;
                    tex.generateMipmaps = true;
                }
                entry.low = await pixels(slice(images, info.preview), info.splitAlpha);
            }
            if (signal.aborted) {
                entry.low.close?.();
                return;
            }
            assign(entry, entry.low);
        };
        tex.userData.ready = start();
        tex.userData.ready.catch(() => {
            if (cache.get(name) === entry) cache.delete(name);
        });
        return tex;
    }
    function mark(names: string[], distance: number, projectedPixels = 2048 / (1 + distance / 4), focus = 1) {
        for (const name of names) {
            const entry = cache.get(name);
            if (!entry || entry.info.small || entry.info.hdr || entry.info.half || entry.info.shadowRG) continue;
            const visible = focus > 0;
            if (!visible && (!anticipate || entry.visible || entry.level || !tiers[name])) continue;
            const pixels = visible ? projectedPixels : Math.min(projectedPixels, tiers[name] / 2);
            if (visible && !entry.visible) entry.pixels = entry.priority = 0;
            entry.visible = visible;
            entry.pixels = Math.max(entry.pixels, pixels);
            entry.priority = Math.max(entry.priority, pixels * (visible ? focus : 1));
            pending.add(entry);
        }
    }
    function dimensions(entry: Params, limit = Infinity) {
        const info = entry.info;
        const side = Math.ceil(Math.sqrt(info.layers));
        const [width, height] = info.size;
        const w = width * side,
            h = height * Math.ceil(info.layers / side);
        const shift = Math.max(0, Math.ceil(Math.log2(Math.max(w, h) / limit)));
        return [Math.max(1, w >> shift), Math.max(1, h >> shift)];
    }
    function cost(entry: Params, level: number) {
        const [w, h] = dimensions(entry, level);
        if (!entry.fmt) return Math.ceil((w * h * 16) / 3);
        const [, bw, bh, bytes] = entry.fmt;
        return Math.ceil((Math.ceil(w / bw) * Math.ceil(h / bh) * bytes * 4) / 3) + 256;
    }
    function promotionSuffix(entry: Params, level: number) {
        const portrait = entry.info.portrait && level <= Math.max(...entry.info.portrait);
        const tier = tiers[entry.name];
        const ext = entry.fmt ? '.blocks' : '.webp';
        if (tier && level <= tier && !portrait) return '.mip' + tier + ext;
        if (!entry.fmt && entry.info.mips?.includes(level)) return '.mip' + level + ext;
        if (portrait) return '.portrait' + ext;
        return !entry.fmt && entry.info.splitAlpha ? '.channels.webp' : ext;
    }
    async function promote(entry: Params, level: number, bytesNeeded: number, suffix: string) {
        const bytes = await read(folder + entry.name + suffix, 'arrayBuffer');
        const size = dimensions(entry, level);
        let image;
        if (entry.fmt) {
            image = compressedImage(new Uint8Array(bytes), entry.fmt);
            while (image.mipmaps.length > 1 && (image.mipmaps[0].width > size[0] || image.mipmaps[0].height > size[1]))
                image.mipmaps.shift();
            image.image = { width: image.mipmaps[0].width, height: image.mipmaps[0].height };
        } else image = await pixels(bytes, entry.info.splitAlpha, suffix === '.mip' + level + '.webp' ? null : size);
        if (signal.aborted) {
            if (image instanceof ImageBitmap) image.close();
            return;
        }
        const current = entry.tex.image;
        if (entry.level) {
            current.close?.();
            used -= entry.cost;
        }
        assign(entry, image);
        full.add(entry);
        entry.level = level;
        entry.cost = bytesNeeded;
        used += bytesNeeded;
    }
    function flush() {
        const choices = [],
            wanted = new Map();
        const now = performance.now();
        for (const e of pending) {
            if (!e.low) continue;
            const preview = e.fmt ? e.low.image : e.low;
            const previewSide = Math.max(preview.width, preview.height);
            const fullSide = Math.max(...dimensions(e));
            if (fullSide <= previewSide) continue;
            for (let level = fullSide; level > previewSide; level = Math.floor(level / 2)) {
                if (level > Math.max(2 * previewSide, 2 * e.pixels)) continue;
                if (level !== e.level && e.failedSources && now < (e.failedSources.get(promotionSuffix(e, level)) ?? 0))
                    continue;
                const bytes = cost(e, level);
                const rank = (Math.sqrt(bytes) / Math.max(1, e.priority)) * (level <= e.level ? 0.82 : 1);
                const face = e.info.portrait && e.name.endsWith('_Alb3') && level <= e.pixels / 2;
                choices.push({ e, level, bytes, rank, face: !!face });
            }
        }
        choices.sort(
            (a, b) => Number(b.e.visible) - Number(a.e.visible) || Number(b.face) - Number(a.face) || a.rank - b.rank
        );
        let remaining = budget;
        for (const choice of choices) {
            const prev = wanted.get(choice.e);
            const extra = choice.bytes - (prev?.bytes ?? 0);
            if (extra <= 0 || extra > remaining) continue;
            remaining -= extra;
            wanted.set(choice.e, choice);
        }
        remaining += retention;
        for (const choice of wanted.values()) {
            const e = choice.e;
            if (!e.level) continue;
            full.delete(e);
            full.add(e);
            if (e.level > choice.level && e.cost - choice.bytes <= remaining) {
                remaining -= e.cost - choice.bytes;
                choice.level = e.level;
                choice.bytes = e.cost;
            }
        }
        for (const e of [...full].reverse())
            if (!e.busy && !wanted.has(e)) {
                if (e.cost <= remaining) {
                    remaining -= e.cost;
                    continue;
                }
                const prev = e.tex.image;
                assign(e, e.low);
                prev?.close?.();
                used -= e.cost;
                e.cost = e.level = 0;
                full.delete(e);
            }
        const deficit = ({ e }: Params) => {
            const preview = e.fmt ? e.low.image : e.low;
            const color = /_Alb\d*$/.test(e.name) ? 2 : 1;
            return (color * e.priority) / (e.level || Math.max(preview.width, preview.height));
        };
        jobs = [...wanted.values()].filter(({ e, level }) => !e.busy && e.level !== level);
        jobs.sort(
            (a, b) =>
                Number(b.e.visible) - Number(a.e.visible) ||
                Number(b.face) - Number(a.face) ||
                deficit(b) - deficit(a) ||
                a.rank - b.rank
        );
        for (const entry of pending) {
            entry.pixels = entry.priority = 0;
            entry.visible = false;
        }
        pending.clear();
        pump();
    }
    async function prepareView(active: AbortSignal, progress: Progress) {
        if (!anticipate) return;
        active.throwIfAborted();
        const total = running.size + jobs.length;
        pump();
        while (running.size) {
            await Promise.race(running);
            active.throwIfAborted();
            pump();
            progress(1 - (running.size + jobs.length) / total);
        }
    }
    async function preparePreviews(active: AbortSignal, progress: Progress) {
        if (!anticipate) return;
        let done = 0,
            start = performance.now();
        for (const entry of cache.values()) {
            active.throwIfAborted();
            done++;
            if (!entry.low) continue;
            if (entry.samplers.size) {
                for (const sampler of entry.samplers.values()) renderer.gpu.texture(sampler);
            } else renderer.gpu.texture(entry.tex);
            if (performance.now() - start > 20) {
                progress(done / cache.size);
                await new Promise(resolve => setTimeout(resolve, 0));
                start = performance.now();
            }
        }
    }
    function pump() {
        startsLeft = concurrency;
        drain();
    }
    function drain() {
        if (signal.aborted) return;
        for (let i = 0; i < jobs.length && running.size < concurrency && startsLeft > 0; ) {
            const { e, level, bytes } = jobs[i];
            if (used + reserved + bytes - e.cost > budget + retention) {
                i++;
                continue;
            }
            jobs.splice(i, 1);
            startsLeft--;
            const extra = Math.max(0, bytes - e.cost);
            reserved += extra;
            e.busy = true;
            const suffix = promotionSuffix(e, level);
            const task = promote(e, level, bytes, suffix)
                .then(() => e.failedSources?.delete(suffix))
                .catch(err => {
                    if (signal.aborted) return;
                    e.failedSources ??= new Map();
                    const retry = !e.failedSources.has(suffix);
                    e.failedSources.set(suffix, retry ? performance.now() + 10000 : Infinity);
                    if (retry) console.warn('Could not load flight texture', folder + e.name + suffix, err);
                })
                .finally(() => {
                    running.delete(task);
                    reserved -= extra;
                    e.busy = false;
                    drain();
                });
            running.add(task);
        }
    }
    own({
        dispose() {
            for (const e of cache.values()) {
                e.low?.close?.();
                if (e.tex.image !== e.low) e.tex.image?.close?.();
            }
        },
    });
    function bindSamplers(material: Material) {
        const slots = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap'] as const;
        type Slot = (typeof slots)[number];
        const sources = new Map<Texture, Slot>(),
            bindings: [Slot, Slot, number][] = [];
        for (const slot of slots) {
            const tex = material[slot];
            if (!tex) continue;
            const source = sources.get(tex) ?? slot;
            sources.set(tex, source);
            if (source !== slot || tex.userData.nativeSampler?.bias)
                bindings.push([slot, source, tex.userData.nativeSampler?.bias ?? 0]);
        }
        if (!bindings.length) return;
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key.call(material) + '/native-samplers/' + JSON.stringify(bindings);
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            let body = shader.fragmentShader,
                header = '';
            const chunks = [
                'map_fragment',
                'normal_fragment_maps',
                'normalmap_pars_fragment',
                'roughnessmap_fragment',
                'metalnessmap_fragment',
                'emissivemap_fragment',
            ];
            for (const chunk of chunks)
                body = body.replace('#include <' + chunk + '>', shaderParts[chunk as keyof typeof shaderParts]);
            for (const [slot, source] of bindings) {
                const pattern = new RegExp('\\btexture2D\\s*\\(\\s*' + slot + '\\s*,', 'g');
                const tex = material[source]!;
                if (!tex.userData.nativeSampler?.bias) {
                    body = body.replace(pattern, 'texture2D(' + source + ',');
                    continue;
                }
                body = body.replace(pattern, 'flightSample_' + source + '(' + source + ',');
            }
            for (const [tex, source] of sources) {
                if (!body.includes('flightSample_' + source + '(')) continue;
                header += `vec4 flightSample_${source}(sampler2D s,vec2 uv,float bias){
                        return texture2D(s,uv,bias+${Number(tex.userData.nativeSampler?.bias ?? 0).toFixed(2)});
                    }
                    vec4 flightSample_${source}(sampler2D s,vec2 uv){return flightSample_${source}(s,uv,0.);}
                `;
            }
            shader.fragmentShader = header + body;
        };
    }
    if (shared) return { ...shared, get } as typeof api;
    const masks = new Map();
    const api = {
        get,
        mark,
        flush,
        pump,
        prepareView,
        preparePreviews,
        bindSamplers,
        seaMask(name: string) {
            if (!masks.has(name))
                masks.set(
                    name,
                    seaMask(name).catch(error => {
                        masks.delete(name);
                        throw error;
                    })
                );
            return masks.get(name);
        },
    };
    return api;
}
