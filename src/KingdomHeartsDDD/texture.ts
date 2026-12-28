import ArrayBufferSlice from "../ArrayBufferSlice";
import { decodeTexture, TextureFormat } from "../Common/CTR/pica_texture";
import { GfxDevice } from "../gfx/platform/GfxPlatform";
import { DreamDropCTRT } from "./bin";
import { BBSParser, BBSTIM2Format } from "./bin_bbs";
import { LuxTexture } from "./lux";

// Credit for CTRT formats: https://github.com/OpenKH/OpenKh/blob/master/OpenKh.Ddd/Ctrt.cs

export enum DreamDropCTRTFormat {
    RGBA8,
    RGB8,
    RGBA5551,
    RGB565,
    RGBA4444,
    LA8,
    HILO8, // unused
    L8,
    A8,
    LA4, // unused
    L4, // unused
    A4, // unused
    ETC1,
    ETC1A4
}

export class DreamDropCTRTexture extends LuxTexture {
    constructor(device: GfxDevice, name: string, width: number, height: number, data: Uint8Array, public format: DreamDropCTRTFormat) {
        super(device, name, width, height, data);
    }
}

export function decodeDreamDropCTRT(ctrt: DreamDropCTRT): Uint8Array {
    switch (ctrt.format) {
        case DreamDropCTRTFormat.RGBA8:
            return decodeTexture(TextureFormat.RGBA8, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.RGB8:
            return decodeTexture(TextureFormat.RGB8, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.RGBA5551:
            return decodeTexture(TextureFormat.RGBA5551, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.RGB565:
            return decodeTexture(TextureFormat.RGB565, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.RGBA4444:
            return decodeTexture(TextureFormat.RGBA4444, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.LA8:
            return decodeTexture(TextureFormat.LA8, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.L8:
            return decodeTexture(TextureFormat.L8, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.A8:
            return decodeTexture(TextureFormat.A8, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.ETC1:
            return decodeTexture(TextureFormat.ETC1, ctrt.width, ctrt.height, ctrt.data);
        case DreamDropCTRTFormat.ETC1A4:
            return decodeTexture(TextureFormat.ETC1A4, ctrt.width, ctrt.height, ctrt.data);
        default:
            console.warn("Unimplemented texture format", ctrt.format);
            return new Uint8Array(0);
    }
}

// Credit for TIM2 decoding: https://github.com/OpenKH/OpenKh/blob/master/OpenKh.Imaging/Tm2.cs

function fromIndexed4(image: Uint8Array, clut: Uint8Array): Uint8Array {
    let rgba = new Uint8Array(image.length * 8);
    for (let i = 0; i < image.length; i++) {
        let ci1 = image[i] & 0x0F;
        let ci2 = image[i] >> 4;
        rgba[i * 8] = clut[ci1 * 4];
        rgba[i * 8 + 1] = clut[ci1 * 4 + 1];
        rgba[i * 8 + 2] = clut[ci1 * 4 + 2];
        rgba[i * 8 + 3] = clut[ci1 * 4 + 3];
        rgba[i * 8 + 4] = clut[ci2 * 4];
        rgba[i * 8 + 5] = clut[ci2 * 4 + 1];
        rgba[i * 8 + 6] = clut[ci2 * 4 + 2];
        rgba[i * 8 + 7] = clut[ci2 * 4 + 3];
    }
    return rgba;
}

function fromIndexed8(image: Uint8Array, clut: Uint8Array): Uint8Array {
    let rgba = new Uint8Array(image.length * 4);
    for (let i = 0; i < image.length; i++) {
        rgba[i * 4] = clut[image[i] * 4];
        rgba[i * 4 + 1] = clut[image[i] * 4 + 1];
        rgba[i * 4 + 2] = clut[image[i] * 4 + 2];
        rgba[i * 4 + 3] = clut[image[i] * 4 + 3];
    }
    return rgba;
}

function fromRGB888(image: Uint8Array): Uint8Array {
    let rgba = new Uint8Array(image.length / 3 * 4);
    let dst = 0;
    for (let i = 0; i < image.length; i += 3) {
        rgba[dst++] = image[i];
        rgba[dst++] = image[i + 1];
        rgba[dst++] = image[i + 2];
        rgba[dst++] = 255;
    }
    return rgba;
}

function toNumberArray(a: Uint8Array): number[] {
    const b = Array(a.length / 4);
    for (let i = 0; i < b.length; i++) {
        b[i] = a[i * 4] | (a[i * 4 + 1] << 8) | (a[i * 4 + 2] << 16) | (a[i * 4 + 3] << 24);
    }
    return b;
}

function toByteArray(src: number[]): Uint8Array {
    const dst = new Uint8Array(src.length * 4);
    for (let i = 0; i < src.length; i++) {
        dst[i * 4] = src[i];
        dst[i * 4 + 1] = src[i] >> 8;
        dst[i * 4 + 2] = src[i] >> 16;
        dst[i * 4 + 3] = src[i] >> 24;
    }
    return dst;
}

function sortClut(clut: Uint8Array, format: BBSTIM2Format): Uint8Array {
    let index = 0;
    const dst = toNumberArray(clut);
    switch (format) {
        case BBSTIM2Format.RGBA_1555:
            for (let i = 0; i < 8; i++) {
                for (let j = 0; j < 4; j++) {
                    const tmp = dst[index + 4 + j];
                    dst[index + 4 + j] = dst[index + 8 + j];
                    dst[index + 8 + j] = tmp;
                }
                index += 16;
            }
            break;
        case BBSTIM2Format.RGBA_8888:
            for (let i = 0; i < 8; i++) {
                for (let j = 0; j < 8; j++) {
                    const tmp = dst[index + 8 + j];
                    dst[index + 8 + j] = dst[index + 16 + j];
                    dst[index + 16 + j] = tmp;
                }
                index += 32;
            }
            break;
    }
    return toByteArray(dst);
}

function invertRedBlue(data: Uint8Array, format: BBSTIM2Format, length: number) {
    switch (format) {
        case BBSTIM2Format.RGB_888:
            for (var i = 0; i < length; i++) {
                let tmp = data[i * 3 + 0];
                data[i * 3 + 0] = data[i * 3 + 2];
                data[i * 3 + 2] = tmp;
            }
            break;
        case BBSTIM2Format.RGBA_8888:
            for (let i = 0; i < length; i++) {
                let tmp = data[i * 4 + 0];
                data[i * 4 + 0] = data[i * 4 + 2];
                data[i * 4 + 2] = tmp;
            }
            break;
    }
}

export class BBSTIM2Texture extends LuxTexture {
    constructor(device: GfxDevice, name: string, width: number, height: number, data: Uint8Array, public format: BBSTIM2Format) {
        super(device, name, width, height, data);
    }
}

export function decodeBBSTIM2(data: ArrayBufferSlice): { rgba: Uint8Array, width: number, height: number, format: BBSTIM2Format } {
    const tim2 = new BBSParser(data).parseTIM2();
    const imageOffset = tim2.dataOffset;
    const clutOffset = imageOffset + tim2.imageSize;
    const imageBuffer = data.slice(imageOffset, imageOffset + tim2.imageSize);
    const clutBuffer = data.slice(clutOffset, clutOffset + (tim2.clutColorCount * 4));
    const image = imageBuffer.createTypedArray(Uint8Array);
    invertRedBlue(image, tim2.pixelFormat, tim2.width * tim2.height);
    let clut: Uint8Array;
    if ((tim2.clutType & 0x80) === 0 && tim2.clutColorCount === 256) {
        clut = sortClut(clutBuffer.createTypedArray(Uint8Array), tim2.clutFormat);
    } else {
        clut = clutBuffer.createTypedArray(Uint8Array);
    }
    let rgba: Uint8Array;
    switch (tim2.pixelFormat) {
        case BBSTIM2Format.INDEXED_4:
            rgba = fromIndexed4(image, clut);
            break;
        case BBSTIM2Format.INDEXED_8:
            rgba = fromIndexed8(image, clut);
            break;
        case BBSTIM2Format.RGB_888:
            rgba = fromRGB888(image);
            break;
        default:
            rgba = imageBuffer.createTypedArray(Uint8Array);
            break;
    }
    return { rgba, width: tim2.width, height: tim2.height, format: tim2.pixelFormat };
}

function nextPower2(n: number): number {
    return 1 << (32 - Math.clz32(n - 1));
}

export function padBBSTIM2(rgba: Uint8Array, width: number, height: number): { rgba: Uint8Array, width: number, height: number } {
    // pad decoded tim2 for uvs to be scaled right
    // "edge" pixels will be repeated in padded space
    const paddedWidth = nextPower2(width);
    const paddedHeight = nextPower2(height);
    if (paddedWidth === width && paddedHeight === height) {
        return { rgba, width, height };
    }
    const padded = new Uint8Array(paddedWidth * paddedHeight * 4);
    for (let y = 0; y < paddedHeight; y++) {
        const row = Math.min(y, height - 1) * width;
        for (let x = 0; x < paddedWidth; x++) {
            const src = (row + Math.min(x, width - 1)) * 4;
            const dst = (y * paddedWidth + x) * 4;
            padded[dst] = rgba[src];
            padded[dst + 1] = rgba[src + 1];
            padded[dst + 2] = rgba[src + 2];
            padded[dst + 3] = rgba[src + 3];
        }
    }
    return { rgba: padded, width: paddedWidth, height: paddedHeight };
}
