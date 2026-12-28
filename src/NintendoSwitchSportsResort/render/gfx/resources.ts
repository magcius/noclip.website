import {
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxCompareMode,
    GfxFormat as F,
    GfxMipFilterMode,
    GfxTexFilterMode,
    GfxTextureDimension as Dim,
    GfxTextureUsage,
    GfxVertexBufferFrequency as Rate,
    GfxWrapMode,
} from '../../../gfx/platform/GfxPlatform.js';
import type {
    GfxDevice,
    GfxSamplerBinding,
    GfxTexture,
    GfxVertexAttributeDescriptor,
} from '../../../gfx/platform/GfxPlatform.js';
import type { Params } from '../types.js';
import type { GfxRenderCache } from '../../../gfx/render/GfxRenderCache.js';
import type { BufferGeometry, RenderTarget, Texture } from './model.js';
import { Mipmaps } from './mipmaps.js';
import { BufferAttribute } from './geometry.js';
import { DepthTexture, FloatType, LinearFilter, NearestFilter, SRGBColorSpace } from './surfaces.js';

const wrap: Record<string, GfxWrapMode> = {
    clamp: GfxWrapMode.Clamp,
    repeat: GfxWrapMode.Repeat,
    mirror: GfxWrapMode.Mirror,
};
const formats = [null, F.F32_R, F.F32_RG, F.F32_RGB, F.F32_RGBA];

function pixelFormat(t: Texture) {
    if (t.isDepthTexture) return t.type === FloatType ? F.D32F : F.D24;
    if (t.format === 'BC6') return F.BC6H_UNORM;
    const srgb = t.colorSpace === SRGBColorSpace;
    if (t.isCompressedTexture) return F[(t.format + (srgb ? '_SRGB' : '')) as keyof typeof F];
    if (t.format === 'R_UINT') return F[(t.type + '_R') as keyof typeof F];
    if (t.type === 'U8') return F[('U8_' + t.format + (srgb ? '_SRGB' : '_NORM')) as keyof typeof F];
    return F[(t.type + '_' + t.format) as keyof typeof F];
}

const bytes = (a: Params) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

function vertexData(attr: BufferAttribute, index: boolean) {
    const array = attr.array;
    if (
        index ||
        array instanceof Float32Array ||
        (array instanceof Uint8Array && attr.normalized && formats[attr.itemSize] && attr.itemSize !== 3)
    )
        return array;
    return Float32Array.from(array, v => v / attr.divisor);
}

function wireIndices(geometry: BufferGeometry, previous: Params) {
    const src = geometry.index?.array;
    const length = src?.length ?? geometry.attributes.position.count;
    const lines = previous?.count === 2 * length ? previous : new BufferAttribute(new Uint32Array(2 * length), 1);
    const data = lines.array;
    for (let i = 0; i < length; i += 3) {
        const a = src?.[i] ?? i,
            b = src?.[i + 1] ?? i + 1,
            c = src?.[i + 2] ?? i + 2;
        data[i * 2] = data[i * 2 + 5] = a;
        data[i * 2 + 1] = data[i * 2 + 2] = b;
        data[i * 2 + 3] = data[i * 2 + 4] = c;
    }
    lines.needsUpdate = true;
    return lines;
}

function reduceImage(data: Params, w: number, h: number, components: number, levels: number) {
    const chain = [data];
    while (chain.length < levels) {
        const x2 = Math.max(1, w >> 1),
            y2 = Math.max(1, h >> 1);
        const mip = new Uint8Array(x2 * y2 * components);
        const dx = w > 1 ? components : 0,
            dy = h > 1 ? w * components : 0;
        for (let y = 0, dst = 0; y < y2; y++)
            for (let x = 0; x < x2; x++) {
                let i = (2 * y * w + 2 * x) * components;
                for (let c = 0; c < components; c++, i++)
                    mip[dst++] = (data[i] + data[i + dx] + data[i + dy] + data[i + dx + dy] + 2) >> 2;
            }
        chain.push(mip);
        data = mip;
        w = x2;
        h = y2;
    }
    return chain;
}

export class CourseResources {
    readonly device: GfxDevice;
    readonly cache: GfxRenderCache;
    constants: Params;
    mipmaps: Mipmaps;
    blank: GfxSamplerBinding;

    allocations = new Map();
    edges = new WeakMap();
    meshes = new WeakMap();
    targets = new WeakMap();
    textures = new WeakMap();
    buffers = new WeakMap();
    packedBytes = 0;
    pixels?: OffscreenCanvasRenderingContext2D | null;
    defaults: Record<string, number[]> = {
        normal: [0, 0, 1],
        color: [1, 1, 1, 1],
        instanceColor: [1, 1, 1],
        uv: [0, 0],
    };
    constructor(device: GfxDevice, cache: GfxRenderCache) {
        this.device = device;
        this.cache = cache;
        this.constants = {};
        this.mipmaps = new Mipmaps(device, cache);
        this.blank = { gfxSampler: null, gfxTexture: null };
    }
    track(owner: Params, dispose: () => void) {
        let actions = this.allocations.get(owner);
        if (!actions) {
            this.allocations.set(owner, (actions = []));
            owner.release = () => {
                for (const fn of actions) fn();
                this.allocations.delete(owner);
                owner.release = undefined;
            };
        }
        actions.push(dispose);
    }
    preloadBuffers(entries: Iterable<[Params, BufferAttribute | null, boolean]>, budget: number) {
        budget -= this.packedBytes;
        if (budget <= 0) return;
        const pages: (Params | null)[] = [null, null],
            slices = new WeakMap();
        const flush = (page: Params | null) => {
            if (!page) return;
            this.device.uploadBufferData(page.buffer, 0, page.data.subarray(0, page.end));
            page.data = null;
        };
        for (const [owner, attr, index] of entries) {
            if (!attr?.array?.length || attr.data || attr.usage || this.buffers.has(attr)) continue;
            const source = attr.array;
            let ranges = slices.get(source.buffer);
            if (!ranges) slices.set(source.buffer, (ranges = new Map()));
            const key = [
                index,
                source.byteOffset,
                source.length,
                source.constructor.name,
                attr.divisor,
                attr.itemSize,
            ].join('/');
            let slice = ranges.get(key);
            if (!slice) {
                const array = vertexData(attr, index);
                const size = Math.ceil(array.byteLength / 4) * 4;
                const slot = index ? 1 : 0;
                let page = pages[slot];
                if (!page || page.end + size > page.data.length) {
                    if (size > budget) continue;
                    flush(page);
                    const capacity = Math.min(budget, Math.max(4 * 1024 * 1024, size));
                    budget -= capacity;
                    const usage = index ? GfxBufferUsage.Index : GfxBufferUsage.Vertex;
                    const buffer = this.device.createBuffer(capacity, usage, GfxBufferFrequencyHint.Static);
                    this.packedBytes += capacity;
                    pages[slot] = page = { buffer, capacity, data: new Uint8Array(capacity), end: 0, users: 0 };
                }
                slice = { page, byteOffset: page.end, stride: array.BYTES_PER_ELEMENT };
                ranges.set(key, slice);
                page.data.set(bytes(array), page.end);
                page.end += size;
            }
            const { page, byteOffset, stride } = slice;
            const input = {
                buffer: page.buffer,
                source: attr as BufferAttribute | null,
                array: source,
                version: attr.version,
                byteOffset,
                stride,
                packed: true,
            };
            this.buffers.set(attr, input);
            page.users++;
            this.track(owner, () => {
                if (input.source) this.buffers.delete(attr);
                input.source = null;
                if (--page.users === 0) {
                    this.device.destroyBuffer(page.buffer);
                    this.packedBytes -= page.capacity;
                }
            });
        }
        for (const page of pages) flush(page);
    }
    buffer(owner: Params, attr: BufferAttribute, index = false) {
        const source = attr.data ?? attr;
        let current = this.buffers.get(source);
        if (!current || current.version !== source.version || current.array !== attr.array) {
            if (current?.packed) {
                current.source = null;
                current = undefined;
            }
            const array = vertexData(attr, index);
            const data = bytes(array);
            if (!current) {
                const usage = index ? GfxBufferUsage.Index : GfxBufferUsage.Vertex;
                const hint = source.usage ? GfxBufferFrequencyHint.Dynamic : GfxBufferFrequencyHint.Static;
                const buffer = this.device.createBuffer(Math.max(4, data.byteLength), usage, hint);
                current = { buffer, source, byteOffset: 0, stride: array.BYTES_PER_ELEMENT };
                this.buffers.set(source, current);
                this.track(owner, () => {
                    current.source = null;
                    this.buffers.delete(source);
                    this.device.destroyBuffer(buffer);
                });
            }
            if (source.updateRanges.length && current.version !== undefined) {
                for (const { start, count } of source.updateRanges) {
                    const offset = start * current.stride;
                    if (count)
                        this.device.uploadBufferData(current.buffer, offset, data, offset, count * current.stride);
                }
                source.clearUpdateRanges();
            } else if (data.length) this.device.uploadBufferData(current.buffer, 0, data);
            current.version = source.version;
            current.array = attr.array;
        }
        return current;
    }
    mesh(obj: Params, spec: Params, wire: boolean) {
        const g = obj.geometry;
        let variants = this.meshes.get(obj);
        if (!variants) this.meshes.set(obj, (variants = new Map()));
        const mesh = variants.get(spec);
        if (
            mesh &&
            mesh.g === g &&
            mesh.version === g.layoutVersion &&
            mesh.wire === wire &&
            mesh.instanceMatrix === obj.instanceMatrix &&
            mesh.instanceColor === obj.instanceColor &&
            (!wire || mesh.indexVersion === g.index?.version)
        ) {
            let valid = true;
            for (const input of mesh.inputs) {
                const source = input.source;
                if (!source || input.array !== source.array || (input.packed && source.version !== input.version)) {
                    valid = false;
                    break;
                }
                if (source.version !== input.version) this.buffer(g, source, input === mesh.index);
            }
            if (valid) return mesh;
        }

        let index = g.index;
        if (wire) {
            let edges = this.edges.get(g);
            if (!edges || edges.index !== index || edges.version !== index?.version) {
                edges = { index, version: index?.version, lines: wireIndices(g, edges?.lines) };
                this.edges.set(g, edges);
            }
            index = edges.lines;
        }
        const attrs = [],
            descs = [],
            buffers = [];
        for (const { name, location, type } of spec.attrs) {
            let a = g.attributes[name] ?? obj[name];
            let owner = a === g.attributes[name] ? g : obj;
            let frequency = a?.isInstancedBufferAttribute ? Rate.PerInstance : Rate.PerVertex;
            if (!a?.array) {
                const values = obj.material.defaultAttributeValues?.[name] ?? this.defaults[name] ?? [0, 0, 0, 1];
                a = this.constants[name] ??= new BufferAttribute(new Float32Array(values), values.length);
                frequency = Rate.Constant;
                owner = this.constants;
            }
            const input = this.buffer(owner, a);
            const bufferIndex = buffers.length;
            buffers.push(input);
            descs.push({ byteStride: a.stride * input.stride, frequency });
            const size = type === 'mat4' ? 4 : a.itemSize;
            const format =
                input.stride === 4 ? formats[size] : [null, F.U8_R_NORM, F.U8_RG_NORM, null, F.U8_RGBA_NORM][size];
            for (let i = 0; i < (type === 'mat4' ? 4 : 1); i++)
                attrs.push({
                    bufferIndex,
                    format,
                    location: location + i,
                    bufferByteOffset: (a.offset + i * 4) * input.stride,
                });
        }
        const layout = this.cache.createInputLayout({
            vertexBufferDescriptors: descs,
            vertexAttributeDescriptors: attrs as GfxVertexAttributeDescriptor[],
            indexBufferFormat: !index ? null : index.array.BYTES_PER_ELEMENT === 2 ? F.U16_R : F.U32_R,
        });
        const indices = index ? this.buffer(g, index, true) : null;
        const result = {
            g,
            version: g.layoutVersion,
            wire,
            indexVersion: g.index?.version,
            instanceMatrix: obj.instanceMatrix,
            instanceColor: obj.instanceColor,
            layout,
            buffers,
            index: indices,
            inputs: indices ? buffers.concat(indices) : buffers,
        };
        variants.set(spec, result);
        return result;
    }
    upload(t: Texture, gpu: GfxTexture, img: Texture['image'], w: number, h: number, levels: number) {
        if (t.isCubeTexture) {
            const data = img[0].image.data;
            const cube = new data.constructor(data.length * 6);
            img.forEach((face: Texture, i: number) => cube.set(face.image.data, i * data.length));
            this.device.uploadTextureData(gpu, 0, [cube]);
        } else if (t.mipmaps.length) {
            this.device.uploadTextureData(
                gpu,
                0,
                t.mipmaps.map(level => level.data)
            );
        } else if (img.data) {
            const data = img.data;
            this.device.uploadTextureData(
                gpu,
                0,
                levels > 1 ? reduceImage(data, w, h, t.format.length, levels) : [data]
            );
        } else if (t.isVideoTexture || (!t.flipY && levels === 1)) {
            this.device.uploadTextureData(gpu, 0, []);
            this.device.copyExternalImageToTexture(gpu, 0, img);
        } else {
            const ctx = (this.pixels ??= new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true }));
            if (!ctx) throw new Error('Canvas 2D context unavailable');
            ctx.canvas.width = w;
            ctx.canvas.height = h;
            if (t.flipY) ctx.setTransform(1, 0, 0, -1, 0, h);
            const chain = [];
            for (let i = 0; i < levels; i++) {
                const x = Math.max(1, w >> i),
                    y = Math.max(1, h >> i);
                ctx.clearRect(0, 0, x, y);
                ctx.drawImage(img, 0, 0, x, y);
                chain.push(new Uint8Array(ctx.getImageData(0, t.flipY ? h - y : 0, x, y).data.buffer));
            }
            this.device.uploadTextureData(gpu, 0, chain);
        }
    }
    texture(t: Texture) {
        if (!t) return null;
        let entry = this.textures.get(t);
        if (entry && !t.isVideoTexture && entry.version === t.version) return entry;
        const img = t.image;
        if (!img) return null;
        if (t.isVideoTexture) {
            if (img.readyState < 2) return this.textures.get(t) ?? null;
            if (img.width !== img.videoWidth || img.height !== img.videoHeight) {
                t.dispose();
                entry = undefined;
                img.width = img.videoWidth;
                img.height = img.videoHeight;
            }
        }
        const { width: w, height: h } = Array.isArray(img) ? img[0].image : img;
        if (!w || !h) return null;
        if (
            !t.isRenderTargetTexture &&
            ((t.isCompressedTexture && !t.mipmaps.length) || (t.isDataTexture && !img.data))
        )
            return null;
        const version = t.isVideoTexture ? img.currentTime : t.version;
        if (entry && entry.version === version) return entry;
        const render = t.isRenderTargetTexture || t.isDepthTexture;
        const bitmap = !render && !t.flipY && !img.data && !t.mipmaps.length && !t.isCubeTexture;
        if (!entry) {
            const dimension = t.isCubeTexture
                ? Dim.Cube
                : t.isDataArrayTexture
                  ? Dim.n2DArray
                  : t.isData3DTexture
                    ? Dim.n3D
                    : Dim.n2D;
            const needsMips = render ? t.minFilter.includes('-') : t.generateMipmaps;
            const levels = t.mipmaps.length || (needsMips ? 1 + Math.floor(Math.log2(Math.max(w, h))) : 1);
            const downsample =
                levels > 1 && !t.mipmaps.length && (render || bitmap || dimension !== Dim.n2D || t.type !== 'U8');
            const layers = t.isCubeTexture ? 6 : (img.depth ?? 1);
            const pixel = pixelFormat(t);
            if (pixel === undefined) throw Error('Missing GfxFormat for ' + t.format + ' ' + t.type);
            const gpu = this.device.createTexture({
                dimension,
                pixelFormat: pixel,
                width: w,
                height: h,
                numLevels: levels,
                depthOrArrayLayers: layers,
                usage: GfxTextureUsage.Sampled | (render || downsample ? GfxTextureUsage.RenderTarget : 0),
            });
            this.track(t, () => {
                this.textures.delete(t);
                this.device.destroyTexture(gpu);
            });
            entry = { gpu, levels, pixel, dimension };
            if (downsample && !bitmap) {
                entry.mips = this.mipmaps.create(entry, w, h, layers);
                this.track(t, entry.mips.destroy);
            }
            this.textures.set(t, entry);
        }
        if (!render) {
            this.upload(t, entry.gpu, img, w, h, bitmap || entry.mips ? 1 : entry.levels);
            if (bitmap && entry.levels > 1) {
                const mips = this.mipmaps.create(entry, w, h, 1);
                try {
                    mips.generate();
                } finally {
                    mips.destroy();
                }
            } else entry.mips?.generate();
        }
        entry.version = version;
        return entry;
    }
    binding(t: Texture, comparison = false) {
        const tex = this.texture(t);
        if (!tex) return this.blank;
        const key = comparison ? 'shadowBinding' : 'binding';
        if (tex[key]) return tex[key];
        const mip = t.minFilter.includes('-') && tex.levels > 1;
        const filter = (s: string) =>
            s.startsWith(NearestFilter) ? GfxTexFilterMode.Point : GfxTexFilterMode.Bilinear;
        const anisotropy = mip && t.minFilter === 'linear-linear' && t.magFilter === LinearFilter ? t.anisotropy : 1;
        const sampler = this.cache.createSampler({
            wrapS: wrap[t.wrapS],
            wrapT: wrap[t.wrapT],
            wrapQ: wrap[t.wrapR],
            minFilter: comparison ? GfxTexFilterMode.Bilinear : filter(t.minFilter),
            magFilter: comparison ? GfxTexFilterMode.Bilinear : filter(t.magFilter),
            compareMode: comparison ? GfxCompareMode.LessEqual : undefined,
            mipFilter: t.minFilter.endsWith('-linear') ? GfxMipFilterMode.Linear : GfxMipFilterMode.Nearest,
            minLOD: 0,
            maxLOD: mip ? tex.levels - 1 : 0,
            maxAnisotropy: anisotropy,
        });
        return (tex[key] = { gfxTexture: tex.gpu, gfxSampler: sampler });
    }
    target(rt: RenderTarget) {
        let dest = this.targets.get(rt);
        if (dest) return dest;
        const sampleCount = this.device.queryLimits().supportedSampleCounts.find(n => n >= rt.samples) ?? 1;
        const make = (t: Texture) => {
            const { gpu, pixel, mips } = this.texture(t);
            const target =
                sampleCount === 1
                    ? this.device.createRenderTargetFromTexture(gpu)
                    : this.device.createRenderTarget({
                          pixelFormat: pixel,
                          width: rt.width,
                          height: rt.height,
                          sampleCount,
                      });
            this.track(rt, () => this.device.destroyRenderTarget(target));
            return { target, pixel, gpu, mips, sampleCount };
        };
        const color = make(rt.texture);
        if (rt.depthBuffer && !rt.depthTexture) rt.depthTexture = new DepthTexture(rt.width, rt.height, FloatType);
        const depth = rt.depthBuffer ? make(rt.depthTexture!) : null;
        dest = { color, depth };
        this.targets.set(rt, dest);
        this.track(rt, () => this.targets.delete(rt));
        return dest;
    }
    destroy() {
        for (const owner of this.allocations.keys()) owner.release();
    }
}
