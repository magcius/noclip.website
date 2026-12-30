export const VRAM_IMAGE_X = 512;
export const VRAM_IMAGE_WIDTH = 512;

export enum SpyroBlendMode {
    OPAQUE = -1,
    AVERAGE = 0, // B/2 + F/2
    ADDITIVE = 1, // B + F
    SUBTRACTIVE = 2, // B - F
    QUARTER = 3, // B + F/4
}

export enum SpyroBitDepth {
    BITS_4 = 0,
    BITS_8 = 1,
    BITS_16 = 2,
}

export interface SpyroTexturePage {
    x: number;
    y: number;
    blendMode: SpyroBlendMode;
    bitDepth: SpyroBitDepth;
}

export interface SpyroTextureHeader {
    u0: number;
    v0: number;
    u1: number;
    v1: number;
    clutX: number;
    clutY: number;
    page: SpyroTexturePage;
    size: number;
    turn: number;
    bit15: boolean;
}

export interface SpyroTextureRecord {
    lod: SpyroTextureHeader[];
    mdl: SpyroTextureHeader;
    cor: SpyroTextureHeader[];
    tny: SpyroTextureHeader[];
    blendMode: SpyroBlendMode;
    translucent: boolean;
}

export interface SpyroVRAMImage {
    x: number;
    y: number;
    width: number;
    height: number;
    pixels: Uint16Array;
}

function parseHeaders(data: DataView, offset: number, count: number): SpyroTextureHeader[] {
    const headers: SpyroTextureHeader[] = [];
    for (let i = 0; i < count; i++) {
        const o = offset + i * 8;
        const u0 = data.getUint8(o);
        const u1 = data.getUint8(o + 4);
        const page = data.getUint16(o + 6, true);
        const [clutX, clutY] = unpackCLUT(data.getUint16(o + 2, true));
        headers.push({
            u0, v0: data.getUint8(o + 1),
            u1, v1: data.getUint8(o + 5),
            clutX, clutY,
            page: unpackPage(page),
            size: u1 - u0 + 1,
            turn: (page >> 12) & 7,
            bit15: (page >> 15) !== 0,
        });
    }
    return headers;
}

function buildRecord(lod: SpyroTextureHeader[], mdl: SpyroTextureHeader, cor: SpyroTextureHeader[], tny: SpyroTextureHeader[], gameNumber: number): SpyroTextureRecord {
    return { lod, mdl, cor, tny, blendMode: mdl.page.blendMode, translucent: gameNumber > 1 && mdl.bit15 };
}

function checkRecords(textures: SpyroTextureRecord[], gameNumber: number): void {
    let invalid = 0;
    for (const texture of textures) {
        const all = [...texture.lod, texture.mdl, ...texture.cor, ...texture.tny];
        for (const ref of all) {
            const corner = gameNumber === 1 ? ref.v1 === ref.v0 : ref.v1 === ref.v0 + ref.size - 1;
            if ((ref.size !== 16 && ref.size !== 32) || !corner || ref.page.bitDepth > SpyroBitDepth.BITS_16) {
                invalid++;
            }
        }
        if (gameNumber > 1 && all.some((ref) => ref.bit15 !== texture.mdl.bit15)) {
            invalid++;
        }
    }
    if (invalid > 0) {
        console.warn(`${invalid} texture headers do not match the expected form`);
    }
}

export function unpackPage(page: number): SpyroTexturePage {
    return {
        x: (page & 0xF) * 64,
        y: ((page >> 4) & 1) * 256,
        blendMode: (page >> 5) & 3,
        bitDepth: (page >> 7) & 3,
    };
}

export function unpackCLUT(clut: number): [x: number, y: number] {
    return [(clut & 0x3F) * 16, (clut >> 6) & 0x1FF];
}

export function parseTextureRecords(data: DataView, gameNumber: number): SpyroTextureRecord[] {
    const count = data.getUint32(0, true);
    const textures: SpyroTextureRecord[] = [];
    if (gameNumber === 1) {
        const nearStart = 4 + count * 2 * 8;
        for (let i = 0; i < count; i++) {
            const far = parseHeaders(data, 4 + i * 2 * 8, 2);
            const near = parseHeaders(data, nearStart + i * 21 * 8, 21);
            textures.push(buildRecord(far, far[1], near.slice(1, 5), near.slice(5), gameNumber));
        }
    } else {
        for (let i = 0; i < count; i++) {
            const headers = parseHeaders(data, 4 + i * 48, 6);
            textures.push(buildRecord([headers[0]], headers[1], headers.slice(2), [], gameNumber));
        }
    }
    checkRecords(textures, gameNumber);
    return textures;
}

export function parseVRAMImage(data: DataView, offset: number): SpyroVRAMImage | null {
    if (offset + 20 > data.byteLength) {
        console.warn("VRAM image is outside of its subfile", offset);
        return null;
    }
    const x = data.getUint32(offset, true);
    const y = data.getUint32(offset + 4, true);
    const width = data.getUint32(offset + 8, true);
    const height = data.getUint32(offset + 12, true);
    const pixelsOffset = data.getInt32(offset + 16, true);
    if (width === 0 || height === 0 || pixelsOffset === -1) {
        return null;
    }
    const start = offset + 16 + pixelsOffset;
    if (start < 0 || start + width * height * 2 > data.byteLength) {
        console.warn("VRAM image pixels are outside of their subfile", offset);
        return null;
    }
    const pixels = new Uint16Array(width * height);
    for (let i = 0; i < pixels.length; i++) {
        pixels[i] = data.getUint16(start + i * 2, true);
    }
    return { x, y, width, height, pixels };
}
