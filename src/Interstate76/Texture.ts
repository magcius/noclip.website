import ArrayBufferSlice from '../ArrayBufferSlice.js';
import {
    GfxDevice,
    GfxFormat,
    GfxTexture,
    GfxTextureDimension,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';

/**
 * Reads an ACT color palette.
 * @param buf Palette file bytes.
 * @returns A view of 256 consecutive RGB triples.
 */
export function parseACT(buf: ArrayBufferSlice): Uint8Array {
    return buf.createTypedArray(Uint8Array, 0, 768);
}

/**
 * Calculates palette brightness at each light level.
 * @param palette Mission palette as RGB triples.
 * @param lum Optional table of palette indices by light level.
 * @returns 32 brightness factors, all equal to one without a light table.
 */
export function paletteLightLevels(
    palette: Uint8Array,
    lum: ArrayBufferSlice | undefined,
): Float32Array {
    if (!lum) {
        return new Float32Array(32).fill(1);
    }
    const table = lum.createTypedArray(Uint8Array, 0, 32 * 256);
    const luminance = (i: number): number =>
        0.3 * palette[3 * i] + 0.59 * palette[3 * i + 1] + 0.11 * palette[3 * i + 2];
    let brightest = 0;
    for (let i = 1; i < 255; i++) {
        if (luminance(i) > luminance(brightest)) {
            brightest = i;
        }
    }
    const peak = luminance(brightest);
    return Float32Array.from({ length: 32 }, (_, level) => {
        const luma = luminance(table[(31 - level) * 256 + brightest]);
        return peak > 0 ? Math.trunc(peak * (luma / peak) ** 1.4) / 255 : 0;
    });
}

/** Decoded texture pixels for an Interstate '76 surface. */
export interface I76Texture {
    /** Number of texels in a row. */
    width: number;
    /** Number of texel rows. */
    height: number;
    /** Red, green, blue and alpha bytes for each texel in row order. */
    rgba: Uint8Array;
    /** Original palette index per texel when available. */
    idx?: Uint8Array;
}

/**
 * Expands RGB565 palette colors to RGBA.
 * @param buf M16 texture bytes.
 * @returns Decoded image with transparent pixels at index 255.
 * @throws If the dimensions, palette size or a pixel index is invalid.
 */
export function decodeM16(buf: ArrayBufferSlice): I76Texture {
    const view = buf.createDataView();
    const width = view.getUint32(0, true),
        header = view.getUint32(4, true);
    const height = header & 0x7fffffff;
    const end = 8 + width * height;
    if (!(header >>> 31) || !width || !height || end + 4 > buf.byteLength) {
        throw new Error('Invalid M16 dimensions');
    }
    const count = view.getUint32(end, true);
    if (count > 255 || end + 4 + count * 2 !== buf.byteLength) {
        throw new Error('Invalid M16 palette');
    }

    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const index = view.getUint8(8 + i);
        if (index === 0xff) {
            continue;
        }
        if (index >= count) {
            throw new Error('M16 palette index out of range');
        }
        const color = view.getUint16(end + 4 + index * 2, true);
        const r = color >>> 11,
            g = (color >>> 5) & 63,
            b = color & 31;
        rgba[4 * i] = (r << 3) | (r >>> 2);
        rgba[4 * i + 1] = (g << 2) | (g >>> 4);
        rgba[4 * i + 2] = (b << 3) | (b >>> 2);
        rgba[4 * i + 3] = 255;
    }
    return { width, height, rgba };
}

/**
 * Expands an indexed MAP texture to opaque RGBA.
 * @param buf MAP texture bytes.
 * @param pal Mission palette as RGB triples.
 * @returns Image dimensions and opaque RGBA pixels.
 */
export function decodeMAP(buf: ArrayBufferSlice, pal: Uint8Array): I76Texture {
    const view = buf.createDataView();
    const width = view.getUint32(0, true);
    const height = view.getUint32(4, true);
    const idx = buf.createTypedArray(Uint8Array, 8, width * height);
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const p = idx[i];
        rgba[i * 4 + 0] = pal[p * 3 + 0];
        rgba[i * 4 + 1] = pal[p * 3 + 1];
        rgba[i * 4 + 2] = pal[p * 3 + 2];
        rgba[i * 4 + 3] = 0xff;
    }
    return { width, height, rgba };
}

/**
 * Reads palette indices and zero-fills missing trailing texels.
 * @param buf MAP texture bytes.
 * @returns Dimensions and indices, or `undefined` for invalid dimensions or insufficient pixel
 * data.
 */
export function decodeMAPIndices(
    buf: ArrayBufferSlice,
): { width: number; height: number; idx: Uint8Array } | undefined {
    const view = buf.createDataView();
    const width = view.getUint32(0, true);
    const height = view.getUint32(4, true) & 0x7fffffff;
    const need = width * height;
    const avail = buf.byteLength - 8;
    if (width <= 0 || height <= 0 || width > 4096 || height > 4096 || avail < need * 0.5) {
        return undefined;
    }
    const idx = new Uint8Array(need);
    idx.set(buf.createTypedArray(Uint8Array, 8, Math.min(need, Math.max(0, avail))));
    return { width, height, idx };
}

/**
 * Reads a vector-quantization codebook.
 * @param buf CBK file bytes.
 * @returns Block count and 16 palette indices per block.
 */
export function parseCBK(buf: ArrayBufferSlice): { count: number; data: Uint8Array } {
    const count = buf.createDataView().getUint32(0, true);
    return { count, data: buf.createTypedArray(Uint8Array, 4, count * 16) };
}

/**
 * Expands solid and codebook blocks into palette indices.
 * @param buf VQM texture bytes.
 * @param cbk Codebook for the texture.
 * @returns Dimensions and indices, or `undefined` for invalid dimensions or incomplete block data.
 */
export function decodeVQMIndices(
    buf: ArrayBufferSlice,
    cbk: { count: number; data: Uint8Array },
): { width: number; height: number; idx: Uint8Array } | undefined {
    const view = buf.createDataView();
    const width = view.getUint32(0, true);
    const height = view.getUint32(4, true) & 0x7fffffff;
    const bw = width >> 2,
        bh = height >> 2;
    if (
        width <= 0 ||
        height <= 0 ||
        width > 4096 ||
        height > 4096 ||
        0x18 + bw * bh * 2 > buf.byteLength
    ) {
        return undefined;
    }
    const blocks = buf.createTypedArray(Uint16Array, 0x18, bw * bh);
    const out = new Uint8Array(width * height);
    const cd = cbk.data;
    for (let by = 0; by < bh; by++) {
        for (let bx = 0; bx < bw; bx++) {
            const v = blocks[by * bw + bx];
            for (let ry = 0; ry < 4; ry++) {
                for (let rx = 0; rx < 4; rx++) {
                    const px = (by * 4 + ry) * width + (bx * 4 + rx);
                    out[px] = v & 0x8000 ? v & 0xff : cd[(v & 0x7fff) * 16 + ry * 4 + rx];
                }
            }
        }
    }
    return { width, height, idx: out };
}

/**
 * Reads the codebook reference in a texture header.
 * @param buf VQM texture bytes.
 * @returns Codebook filename.
 */
export function vqmCodebookName(buf: ArrayBufferSlice): string {
    const u8 = buf.createTypedArray(Uint8Array, 8, Math.min(64, buf.byteLength - 8));
    let s = '';
    for (let i = 0; i < u8.length && u8[i] !== 0; i++) {
        s += String.fromCharCode(u8[i]);
    }
    return s;
}

/**
 * Expands an indexed texture with transparency at index 255.
 * @param width Image width in texels.
 * @param height Image height in texels.
 * @param idx One palette index per texel in row order.
 * @param pal Mission palette as RGB triples.
 * @returns RGBA pixels and original indices.
 */
export function indicesToTexture(
    width: number,
    height: number,
    idx: Uint8Array,
    pal: Uint8Array,
): I76Texture {
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const p = idx[i];
        rgba[i * 4 + 0] = pal[p * 3 + 0];
        rgba[i * 4 + 1] = pal[p * 3 + 1];
        rgba[i * 4 + 2] = pal[p * 3 + 2];
        rgba[i * 4 + 3] = p === 0xff ? 0 : 0xff;
    }
    return { width, height, rgba, idx };
}

/**
 * Uploads RGBA pixels to the graphics device.
 * @param device Graphics device for the upload.
 * @param tex Source image dimensions and pixels.
 * @returns Single-level 2D texture.
 */
export function makeTexture(device: GfxDevice, tex: I76Texture): GfxTexture {
    const gfxTex = device.createTexture(
        makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, tex.width, tex.height, 1),
    );
    device.uploadTextureData(gfxTex, 0, [tex.rgba]);
    return gfxTex;
}

/**
 * Uploads terrain colors for all 32 light levels.
 * @param device Graphics device for the upload.
 * @param tex Terrain tile dimensions and palette indices.
 * @param palette Mission palette as RGB triples.
 * @param lum Table of 256 palette indices per light level.
 * @returns Texture array with one layer per light-table row.
 */
export function makeShadedTerrain(
    device: GfxDevice,
    tex: { width: number; height: number; idx: Uint8Array },
    palette: Uint8Array,
    lum: ArrayBufferSlice,
): GfxTexture {
    const table = lum.createTypedArray(Uint8Array, 0, 32 * 256);
    const colors = new Uint32Array(256);
    const bytes = new Uint8Array(colors.buffer);
    for (let i = 0; i < 256; i++) {
        bytes.set(palette.subarray(3 * i, 3 * i + 3), 4 * i);
        bytes[4 * i + 3] = 255;
    }
    const pixels = new Uint32Array(32 * tex.idx.length);
    for (let row = 0; row < 32; row++) {
        for (let i = 0; i < tex.idx.length; i++) {
            pixels[row * tex.idx.length + i] = colors[table[row * 256 + tex.idx[i]]];
        }
    }
    const texture = device.createTexture({
        ...makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, tex.width, tex.height, 1),
        dimension: GfxTextureDimension.n2DArray,
        depthOrArrayLayers: 32,
    });
    device.uploadTextureData(texture, 0, [new Uint8Array(pixels.buffer)]);
    return texture;
}
