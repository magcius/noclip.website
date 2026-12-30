import ArrayBufferSlice from "../ArrayBufferSlice";
import { unpackCLUT, unpackPage, SpyroTextureRecord, SpyroBitDepth, SpyroTexturePage, SpyroTextureHeader, VRAM_IMAGE_WIDTH, VRAM_IMAGE_X, SpyroVRAMImage } from "./bin/texture";

const TEXEL_ALPHA_TRANSPARENT = 0;
const TEXEL_ALPHA_STP = 128;
const TEXEL_ALPHA_OPAQUE = 255;

export enum SpyroTexelClass {
    TRANSPARENT = 1 << 0,
    STP = 1 << 1,
    OPAQUE = 1 << 2,
}

const enum Corner {
    TOP_LEFT,
    TOP_RIGHT,
    BOTTOM_LEFT,
    BOTTOM_RIGHT,
}

const CORNER_POSITIONS: [number, number][] = [[0, 0], [1, 0], [0, 1], [1, 1]];
const TURNED_PARTS: Corner[][] = [
    [Corner.TOP_LEFT, Corner.TOP_RIGHT, Corner.BOTTOM_LEFT, Corner.BOTTOM_RIGHT],
    [Corner.TOP_RIGHT, Corner.BOTTOM_RIGHT, Corner.TOP_LEFT, Corner.BOTTOM_LEFT],
    [Corner.BOTTOM_RIGHT, Corner.BOTTOM_LEFT, Corner.TOP_RIGHT, Corner.TOP_LEFT],
    [Corner.BOTTOM_LEFT, Corner.TOP_LEFT, Corner.BOTTOM_RIGHT, Corner.TOP_RIGHT],
    [Corner.TOP_LEFT, Corner.BOTTOM_LEFT, Corner.TOP_RIGHT, Corner.BOTTOM_RIGHT],
    [Corner.TOP_RIGHT, Corner.TOP_LEFT, Corner.BOTTOM_RIGHT, Corner.BOTTOM_LEFT],
    [Corner.BOTTOM_RIGHT, Corner.TOP_RIGHT, Corner.BOTTOM_LEFT, Corner.TOP_LEFT],
    [Corner.BOTTOM_LEFT, Corner.BOTTOM_RIGHT, Corner.TOP_LEFT, Corner.TOP_RIGHT]
];

export interface SpyroTextureData {
    width: number;
    height: number;
    mips: Uint8Array[];
    texelClass: SpyroTexelClass;
}

export interface SpyroTextureAtlasRegion {
    tpage: number;
    clut: number;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    atlasX: number;
    atlasY: number;
}

export class SpyroVRAM {
    private data: Uint16Array;
    private height: number;

    constructor(data: ArrayBufferSlice) {
        this.data = new Uint16Array(data.copyToBuffer(0, data.byteLength & ~1));
        this.height = Math.floor(this.data.length / VRAM_IMAGE_WIDTH);
    }

    public getWord(x: number, y: number): number {
        const imageX = x - VRAM_IMAGE_X;
        if (imageX < 0 || imageX >= VRAM_IMAGE_WIDTH || y < 0 || y >= this.height) {
            return 0;
        }
        return this.data[y * VRAM_IMAGE_WIDTH + imageX];
    }

    public applyImage(image: SpyroVRAMImage): void {
        // patches vram with new texture data that wasn't there initially (usually for a sublevel in s3, can happen for mobys too?)
        for (let row = 0; row < image.height; row++) {
            const y = image.y + row;
            for (let col = 0; col < image.width; col++) {
                const imageX = image.x + col - VRAM_IMAGE_X;
                if (imageX >= 0 && imageX < VRAM_IMAGE_WIDTH && y >= 0 && y < this.height) {
                    this.data[y * VRAM_IMAGE_WIDTH + imageX] = image.pixels[row * image.width + col];
                }
            }
        }
    }

    public applyFontStripFix() {
        for (let x = 512; x <= 575; x++) {
            this.data[130560 + x] = this.data[130048 + x - 512];
        }
    }
}

export function buildVRAM(base: ArrayBufferSlice, images: SpyroVRAMImage[]): SpyroVRAM {
    const vram = new SpyroVRAM(base);
    for (const image of images) {
        vram.applyImage(image);
    }
    return vram;
}

function colorToRGBA(word: number): number {
    const r = ((word & 31) * 255 / 31) | 0;
    const g = (((word >> 5) & 31) * 255 / 31) | 0;
    const b = (((word >> 10) & 31) * 255 / 31) | 0;
    const a = word === 0x0000 ? TEXEL_ALPHA_TRANSPARENT : ((word >> 15) & 1) ? TEXEL_ALPHA_STP : TEXEL_ALPHA_OPAQUE;
    return (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
}

function decodeTexels(vram: SpyroVRAM, page: SpyroTexturePage, clutX: number, clutY: number, u0: number, v0: number, width: number, height: number): Uint32Array {
    const texels = new Uint32Array(width * height);
    if (page.bitDepth === SpyroBitDepth.BITS_16) {
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                texels[y * width + x] = colorToRGBA(vram.getWord(page.x + ((u0 + x) & 0xFF), page.y + ((v0 + y) & 0xFF)));
            }
        }
        return texels;
    }
    const bits = 4 << page.bitDepth;
    const texelsPerWord = 16 / bits;
    const mask = (1 << bits) - 1;
    const n = 1 << bits;
    const clut = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
        clut[i] = colorToRGBA(vram.getWord(clutX + i, clutY,));
    }
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const u = (u0 + x) & 0xFF;
            const word = vram.getWord(page.x + Math.floor(u / texelsPerWord), page.y + ((v0 + y) & 0xFF));
            texels[y * width + x] = clut[(word >> ((u % texelsPerWord) * bits)) & mask];
        }
    }
    return texels;
}

function decodePixels(vram: SpyroVRAM, header: SpyroTextureHeader): Uint32Array {
    const texels = decodeTexels(vram, header.page, header.clutX, header.clutY, header.u0, header.v0, header.size, header.size);
    if (header.turn === 0) {
        return texels;
    }
    const [a, b, c] = TURNED_PARTS[header.turn].map((corner) => CORNER_POSITIONS[corner]);
    const n = header.size - 1;
    const dest = new Uint32Array(texels.length);
    for (let y = 0; y < header.size; y++) {
        for (let x = 0; x < header.size; x++) {
            const sx = a[0] * n + (b[0] - a[0]) * x + (c[0] - a[0]) * y;
            const sy = a[1] * n + (b[1] - a[1]) * x + (c[1] - a[1]) * y;
            dest[y * header.size + x] = texels[sy * header.size + sx];
        }
    }
    return dest;
}

function decodeCOR(vram: SpyroVRAM, cor: SpyroTextureHeader[]): Uint32Array | null {
    const size = cor[0].size;
    if (cor.some((q) => q.size !== size)) {
        console.warn("Quarters of a texture have different sizes");
        return null;
    }
    const width = size * 2;
    const combined = new Uint32Array(width * width);
    cor.forEach((quarter, i) => {
        const pixels = decodePixels(vram, quarter);
        const x = (i & 1) * size, y = (i >> 1) * size;
        for (let row = 0; row < size; row++) {
            combined.set(pixels.subarray(row * size, (row + 1) * size), (y + row) * width + x);
        }
    });
    return combined;
}

function getTexelClass(levels: Uint32Array[]): SpyroTexelClass {
    let texelClass = 0;
    for (const level of levels) {
        for (let i = 0; i < level.length; i++) {
            const alpha = level[i] >>> 24;
            texelClass |= alpha === TEXEL_ALPHA_TRANSPARENT ? SpyroTexelClass.TRANSPARENT : alpha === TEXEL_ALPHA_STP ? SpyroTexelClass.STP : SpyroTexelClass.OPAQUE;
        }
    }
    return texelClass;
}

export function decodeTextures(vram: SpyroVRAM, records: SpyroTextureRecord[]): SpyroTextureData[] {
    return records.map((record) => {
        const mips: Uint32Array[] = [];
        const cor = decodeCOR(vram, record.cor);
        if (cor !== null && Math.sqrt(cor.length) === record.mdl.size * 2) {
            mips.push(cor);
        }
        mips.push(decodePixels(vram, record.mdl));
        const size = Math.sqrt(mips[0].length);
        return {
            width: size, height: size,
            mips: mips.map((mip) => new Uint8Array(mip.buffer)),
            texelClass: getTexelClass(mips),
        };
    });
}

export function decodeAtlas(vram: SpyroVRAM, width: number, height: number, regions: Iterable<SpyroTextureAtlasRegion>): SpyroTextureData {
    const texels = new Uint32Array(width * height);
    const regionTexels: Uint32Array[] = [];
    for (const region of regions) {
        const regionWidth = region.x1 - region.x0 + 1;
        const regionHeight = region.y1 - region.y0 + 1;
        const [clutX, clutY] = unpackCLUT(region.clut);
        const decoded = decodeTexels(vram, unpackPage(region.tpage), clutX, clutY, region.x0, region.y0, regionWidth, regionHeight);
        for (let y = 0; y < regionHeight; y++) {
            texels.set(decoded.subarray(y * regionWidth, (y + 1) * regionWidth), (region.atlasY + y) * width + region.atlasX);
        }
        regionTexels.push(decoded);
    }
    return { width, height, mips: [new Uint8Array(texels.buffer)], texelClass: getTexelClass(regionTexels) };
}
