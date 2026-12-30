import ArrayBufferSlice from "../../ArrayBufferSlice";
import { parseColors, SpyroModelTable } from "../bin";

enum S1Flags {
    DOUBLE_SIDED = 1,
    TEXTURED = 2,
    SHINE = 4,
    HIDDEN = 8
}

enum S2Flags {
    DOUBLE_SIDED = 8,
    SHINE = 32
}

interface Frame {
    vertices: number[][];
    faces: SpyroModelFace[];
    duration: number;
}

interface Animation {
    faces: number;
    colorTable: number;
    high: number;
    shift: number;
    speed: number;
    colors: number[][];
    faceList: SpyroModelFace[];
    frames: Frame[];
}

interface StaticPart {
    colors: number[][];
    vertices: number[][];
    faces: SpyroModelFace[];
}

interface TextureWords {
    clut: number;
    page: number;
    uvs: number[][];
}

export enum SpyroModelType {
    ANIMATED,
    STATIC,
    STATIC2
}

export interface SpyroModelFace {
    vertices: number[];
    colors: number[];
    sprite: boolean;
    spriteSize: number[];
    doubleSided: boolean;
    hidden: boolean;
    shine: boolean;
    secondPair: boolean;
    translucent: boolean;
    texture: TextureWords | null;
}

export interface SpyroAnimatedModel {
    type: SpyroModelType.ANIMATED;
    classId: number;
    animations: (Animation | null)[];
}

export interface SpyroStaticModel2 {
    type: SpyroModelType.STATIC2;
    classId: number;
    parts: StaticPart[];
}

export interface SpyroStaticFace1 {
    vertices: number[];
    colors: number[];
    normal: number[] | null;
    pair: boolean;
}

export interface SpyroStaticModel1 {
    type: SpyroModelType.STATIC;
    classId: number;
    vertices: number[][];
    colors: number[][];
    hasNormals: boolean;
    faces: SpyroStaticFace1[];
}

export interface SpyroMobyRecord {
    x: number;
    y: number;
    z: number;
    classId: number;
    animation: number;
    frame: number;
    angles: number[];
    render: number;
    color: number;
    shine: number;
    drawRange: number;
    scale: number;
    content: number;
    difficulty: number;
    mode: number;
}

export type SpyroModelRecord = SpyroAnimatedModel | SpyroStaticModel1 | SpyroStaticModel2;

const S2_STATIC_FLAG_FIRST_PAIR = 1;
const S2_STATIC_FLAG_NORMAL = 2;
const S1_STATIC_FLAG_NORMAL = 1;
const S1_STATIC_FLAG_PAIR = 2;
const S1_STATIC_VERTICES = 0x10;
const CORRECTION_TABLE = buildCorrectionTable();

function signExtend32(value: number, bits: number): number {
    return (value << (32 - bits)) >> (32 - bits);
}

function buildCorrectionTable(): number[] {
    const table: number[] = [];
    for (let a = 0; a < 5; a++) {
        for (let b = 0; b < 5; b++) {
            for (let c = 0; c < 5; c++) {
                table.push(((((c - 2) * 6) & 0x7FF) << 21 | (((b - 2) * 6) & 0x7FF) << 10 | (((a - 2) * 3) & 0x3FF)) >>> 0);
            }
        }
    }
    return table;
}

function getCached<T>(cache: Map<string, T>, key: string, read: () => T): T {
    let value = cache.get(key);
    if (value === undefined) {
        value = read();
        cache.set(key, value);
    }
    return value;
}

function parseTextureWords(data: DataView, offset: number, cornerCount: number, pageMask: number): TextureWords {
    const t0 = data.getUint32(offset, true);
    const t1 = data.getUint32(offset + 4, true);
    const t2 = data.getUint32(offset + 8, true);
    const uvs = [t0 & 0xFFFF, t1 & 0xFFFF, t2 & 0xFFFF, t2 >>> 16].slice(0, cornerCount).map((uv) => [uv & 0xFF, uv >> 8]);
    return { clut: t0 >>> 16, page: (t1 >>> 16) & pageMask, uvs };
}

function getFaceListBytes(data: DataView, offset: number): Uint8Array {
    return new Uint8Array(data.buffer, data.byteOffset + offset, data.getUint32(offset, true) + 4);
}

function parseFaces1(faceList: Uint8Array): SpyroModelFace[] {
    const data = new DataView(faceList.buffer, faceList.byteOffset, faceList.byteLength);
    const faces: SpyroModelFace[] = [];
    let offset = 4;
    while (offset < faceList.byteLength) {
        const w0 = data.getUint32(offset, true);
        const w1 = data.getUint32(offset + 4, true);
        const quad = (w0 >>> 31) !== 0;
        const vertices = [(w0 >>> 22) & 0x1FF, (w0 >>> 13) & 0x1FF, (w0 >>> 4) & 0x1FF];
        const colors = [(w1 >>> 19) & 0x1FF, (w1 >>> 10) & 0x1FF, (w1 >>> 1) & 0x1FF];
        const sprite = quad && (w0 & S1Flags.SHINE) !== 0;
        let spriteSize: number[] = [];
        if (sprite) {
            vertices.length = 1;
            colors.length = 1;
            spriteSize = [(w1 >>> 10) & 0x1FF, (w1 >>> 1) & 0x1FF];
            offset += 8;
        } else if (quad) {
            const w2 = data.getUint32(offset + 8, true);
            vertices.push((w2 >>> 2) & 0x1FF);
            colors.push((w2 >>> 11) & 0x1FF);
            offset += 12;
        } else {
            offset += 8;
        }
        let texture: TextureWords | null = null;
        if (sprite || (w0 & S1Flags.TEXTURED) !== 0) {
            texture = parseTextureWords(data, offset, sprite ? 4 : vertices.length, 0xFFFF);
            offset += 12;
        }
        faces.push({
            vertices, colors, sprite, spriteSize, texture,
            doubleSided: (w0 & S1Flags.DOUBLE_SIDED) !== 0,
            hidden: (w0 & S1Flags.HIDDEN) !== 0,
            shine: !quad && (w0 & S1Flags.SHINE) !== 0,
            secondPair: false,
            translucent: (w1 & 1) !== 0
        });
    }
    return faces;
}

function parseFaces2(faceList: Uint8Array, isStatic: boolean): SpyroModelFace[] {
    const data = new DataView(faceList.buffer, faceList.byteOffset, faceList.byteLength);
    const faces: SpyroModelFace[] = [];
    const shifts = isStatic ? [21, 14, 7, 0] : [24, 16, 8, 0];
    const mask = isStatic ? 0x7F : 0xFF;
    let offset = 4;
    while (offset < faceList.byteLength) {
        const w0 = data.getUint32(offset, true);
        const w1 = data.getUint32(offset + 4, true);
        offset += 8;
        const vertices = shifts.map((s) => (w0 >>> s) & mask);
        const colors = [24, 17, 10, 3].map((s) => (w1 >>> s) & 0x7F);
        const triangle = vertices[2] === vertices[3];
        if (triangle) {
            vertices.length = 3;
            colors.length = 3;
        }
        let texture: TextureWords | null = null;
        let translucent = false;
        if ((w1 >>> 31) !== 0) {
            texture = parseTextureWords(data, offset, vertices.length, 0x7FFF);
            translucent = (data.getUint32(offset + 4, true) >>> 31) !== 0;
            offset += 12;
        }
        const normal = isStatic && (w1 & S2_STATIC_FLAG_NORMAL) !== 0;
        faces.push({
            vertices, colors, texture, translucent,
            sprite: false,
            spriteSize: [],
            doubleSided: !isStatic && triangle && (w1 & S2Flags.DOUBLE_SIDED) !== 0,
            hidden: false,
            shine: isStatic ? normal : triangle && (w1 & S2Flags.SHINE) !== 0,
            secondPair: normal && (w1 & S2_STATIC_FLAG_FIRST_PAIR) === 0
        });
    }
    return faces;
}

function applyPatches(data: DataView, offset: number, faceList: Uint8Array): Uint8Array {
    const patched = faceList.slice();
    while (true) {
        const head = data.getUint32(offset, true);
        const size = ((head >>> 24) & 0x7F) * 4;
        patched.set(new Uint8Array(data.buffer, data.byteOffset + offset + 4, size), head & 0xFFFF);
        offset += 4 + size;
        if (head === 0 || head >= 0x80000000) {
            return patched;
        }
    }
}

function decodeVertices1(data: DataView, offset: number, words: number, count: number, stepShift: number): number[][] {
    let wordOffset = offset;
    let stepOffset = offset + words * 4;
    const vertices: number[][] = Array(count);
    let step = false;
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < count; i++) {
        if (step) {
            const h = data.getUint16(stepOffset, true);
            stepOffset += 2;
            z += signExtend32(h >> 11, 5) << stepShift;
            x -= signExtend32(h >> 6, 5) << stepShift;
            y -= signExtend32(h >> 1, 5) << stepShift;
            step = (h & 1) !== 0;
        } else {
            const w = data.getUint32(wordOffset, true);
            wordOffset += 4;
            z = signExtend32(w >>> 21, 11);
            x = signExtend32(w >>> 11, 11);
            y = signExtend32(w, 12) * 2;
            step = (w & 1) !== 0;
        }
        vertices[i] = [x, y, z];
    }
    return vertices;
}

function decodeVertices2(data: DataView, steps: number, streams: number, frame: number, count: number): number[][] {
    let stepOffset = steps;
    let valueOffset = streams + (frame & 0xFFFF) * 2;
    let byteOffset = valueOffset + ((frame >>> 16) & 0x1FF) * 2;
    let value = ((frame >>> 25) & 1) !== 0;
    const vertices: number[][] = Array(count);
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < count; i++, stepOffset += 4) {
        const w = data.getUint32(stepOffset, true);
        if (!value) {
            const b = data.getUint8(byteOffset++);
            value = (b & 1) !== 0;
            const t = (w + CORRECTION_TABLE[b >> 1]) >>> 0;
            z += signExtend32(t >>> 21, 11);
            x -= signExtend32(t >>> 10, 11);
            y -= signExtend32(t, 10) * 2;
        } else {
            const h = data.getInt16(valueOffset, true);
            valueOffset += 2;
            value = (h & 1) !== 0;
            if ((h & 2) === 0) {
                z += (h >> 9) + signExtend32(w >>> 21, 11);
                x -= signExtend32(h >> 4, 7) + signExtend32(w >>> 10, 11);
                y -= signExtend32(h >> 1, 5) * 4 + signExtend32(w, 10) * 2;
            } else {
                const h2 = data.getInt16(valueOffset, true);
                valueOffset += 2;
                y = signExtend32(h & 0xFFC, 12);
                z = h2 >> 5;
                x = (signExtend32(h2, 6) << 5) | ((h & 0xF000) >> 11);
            }
        }
        vertices[i] = [x, y, z];
    }
    return vertices;
}

function parseAnimatedModel1(data: DataView, offset: number, classId: number): SpyroAnimatedModel {
    const count = data.getInt32(offset, true);
    const base = offset + data.getUint32(offset + 0x34, true);
    const faceLists = new Map<string, SpyroModelFace[]>();
    const vertexLists = new Map<string, number[][]>();
    const animations: (Animation | null)[] = [];
    for (let i = 0; i < count; i++) {
        const animationOffset = data.getUint32(offset + 0x38 + i * 4, true);
        if (animationOffset === 0xFFFFFFFF) {
            animations.push(null);
            continue;
        }
        const a = offset + animationOffset;
        if (data.getUint8(a + 0x04) !== 0) {
            animations.push(null);
            continue;
        }
        const frameCount = data.getUint16(a, true);
        const colorCount = data.getUint16(a + 0x02, true);
        const shift = data.getUint8(a + 0x05);
        const stepShift = data.getUint8(a + 0x06) + 1;
        const high = data.getUint8(a + 0x08);
        const speed = data.getUint8(a + 0x0C);
        const faces = data.getUint32(a + 0x14, true);
        const colorTable = data.getUint32(a + 0x18, true);
        const faceBytes = getFaceListBytes(data, base + faces);
        const readPatched = (patches: number) => getCached(faceLists, `${faces}_${patches}`, () => parseFaces1(patches === 0 ? faceBytes : applyPatches(data, base + patches * 4, faceBytes)));
        const frames: Frame[] = Array(frameCount);
        for (let j = 0, f = a + 0x24; j < frameCount; j++, f += 8) {
            const vertexOffset = data.getUint32(f, true) & 0x1FFFFF;
            const patches = data.getUint16(f + 4, true);
            const words = data.getUint8(f + 7);
            frames[j] = {
                vertices: getCached(vertexLists, `${vertexOffset}_${stepShift}_${high}`, () => decodeVertices1(data, base + vertexOffset, words, high, stepShift)),
                faces: readPatched(patches),
                duration: 0
            };
        }
        animations.push({ faces, colorTable, high, shift, speed, colors: parseColors(data, base + colorTable, colorCount), faceList: readPatched(0), frames });
    }
    return { type: SpyroModelType.ANIMATED, classId, animations };
}

function parseAnimatedModel2(data: DataView, offset: number, classId: number): SpyroAnimatedModel {
    const count = data.getInt32(offset, true);
    const patchTable = offset + data.getUint32(offset + 0x34, true);
    const base = offset + data.getUint32(offset + 0x38, true);
    const faceLists = new Map<string, SpyroModelFace[]>();
    const vertexLists = new Map<string, number[][]>();
    const animations: (Animation | null)[] = [];
    for (let i = 0; i < count; i++) {
        const animationOffset = data.getUint32(offset + 0x3C + i * 4, true);
        if (animationOffset === 0xFFFFFFFF) {
            animations.push(null);
            continue;
        }
        const a = offset + animationOffset;
        const frameCount = data.getUint8(a);
        const colorCount = data.getUint8(a + 0x01);
        const shift = data.getUint8(a + 0x02);
        const high = data.getUint8(a + 0x04);
        const steps = data.getUint32(a + 0x0C, true);
        const faces = data.getUint32(a + 0x10, true);
        const colorTable = data.getUint32(a + 0x14, true);
        const streams = data.getUint32(a + 0x20, true);
        const faceBytes = getFaceListBytes(data, base + faces);
        const readPatched = (patches: number) => getCached(faceLists, `${faces}_${patches}`, () => parseFaces2(patches < 0 ? faceBytes : applyPatches(data, patchTable + data.getUint32(patchTable + patches * 4, true), faceBytes), false));
        const faceList = readPatched(-1);
        const frames: Frame[] = Array(frameCount);
        for (let j = 0, f = a + 0x24; j < frameCount; j++, f += 8) {
            const w0 = data.getUint32(f, true);
            const w1 = data.getUint32(f + 4, true);
            frames[j] = {
                vertices: getCached(vertexLists, `${steps}_${streams}_${w0 & 0x3FFFFFF}_${high}`, () => decodeVertices2(data, base + steps, base + streams, w0, high)),
                faces: readPatched((w0 >>> 31) !== 0 ? -1 : (w0 >>> 26) & 0x1F),
                duration: (w1 >>> 9) & 15
            };
        }
        animations.push({ faces, colorTable, high, shift, speed: 0, colors: parseColors(data, base + colorTable, colorCount), faceList, frames });
    }
    return { type: SpyroModelType.ANIMATED, classId, animations };
}

function parseStaticModel(data: DataView, offset: number, classId: number): SpyroStaticModel1 {
    const vertexCount = data.getUint8(offset);
    const faceCount = data.getUint8(offset + 0x01);
    const vertexOffset = offset + (data.getUint32(offset + 0x04, true) & 0x7FFFFFFF);
    const colorOffset = offset + (data.getUint32(offset + 0x08, true) & 0x7FFFFFFF);
    let faceOffset = offset + (data.getUint32(offset + 0x0C, true) & 0x7FFFFFFF);
    const hasNormals = vertexOffset !== offset + S1_STATIC_VERTICES;
    const colors = parseColors(data, colorOffset, (faceOffset - colorOffset) / 4);
    const vertices: number[][] = Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) {
        const o = vertexOffset + i * 3;
        const w = data.getUint8(o) | (data.getUint8(o + 1) << 8) | (data.getUint8(o + 2) << 16);
        vertices[i] = [signExtend32(w >> 7, 9) * 2, signExtend32(w >> 15, 9) * 2, signExtend32(w, 8) * 4];
    }
    const faces: SpyroStaticFace1[] = [];
    for (let i = 0; i < faceCount; i++, faceOffset += 8) {
        const w0 = data.getUint32(faceOffset, true);
        const w1 = data.getUint32(faceOffset + 4, true);
        const hasNormal = (w0 & S1_STATIC_FLAG_NORMAL) !== 0;
        faces.push({
            vertices: [23, 16, 9, 2].map((s) => (w0 >>> s) & 0x7F),
            colors: [23, 16, 9, 2].map((s) => (w1 >>> s) & 0x7F),
            normal: hasNormal ? [signExtend32(w1 >>> 16, 8), signExtend32(w1 >>> 8, 8), signExtend32(w1 >>> 24, 8)] : null,
            pair: (w0 & S1_STATIC_FLAG_PAIR) !== 0
        });
    }
    return { type: SpyroModelType.STATIC, classId, vertices, colors, hasNormals, faces };
}

function parseStaticModel2(data: DataView, offset: number, classId: number): SpyroStaticModel2 {
    const partCount = -data.getInt32(offset, true);
    const base = offset + data.getUint32(offset + 0x10, true);
    const parts: StaticPart[] = [];
    for (let i = 0; i < partCount; i++) {
        const part = offset + data.getUint32(offset + 0x14 + i * 4, true);
        const faces = parseFaces2(getFaceListBytes(data, base + data.getUint16(part + 0x08, true)), true);
        const colors = parseColors(data, base + data.getUint16(part + 0x0A, true), data.getUint8(part));
        const vertices: number[][] = Array(data.getUint8(part + 0x01));
        for (let j = 0; j < vertices.length; j++) {
            const w = data.getUint32(part + 0x10 + j * 4, true);
            vertices[j] = [signExtend32(w >>> 11, 11) * 2, signExtend32(w, 12) * 2, signExtend32(w >>> 21, 11) * 2];
        }
        parts.push({ colors, vertices, faces });
    }
    return { type: SpyroModelType.STATIC2, classId, parts };
}

function parseModelRecord(data: DataView, offset: number, classId: number, gameNumber: number): SpyroModelRecord {
    const isStatic = data.getInt32(offset, true) < 0;
    if (gameNumber === 1) {
        return isStatic ? parseStaticModel(data, offset, classId) : parseAnimatedModel1(data, offset, classId);
    }
    return isStatic ? parseStaticModel2(data, offset, classId) : parseAnimatedModel2(data, offset, classId);
}

export function parseModelRecords(table: SpyroModelTable, gameNumber: number): SpyroModelRecord[] {
    const data = table.data.createDataView();
    return table.classes.filter((entry) => entry.index > 0).map((entry) => parseModelRecord(data, entry.offset, entry.classId, gameNumber));
}

export function parseSharedModelRecords(file: ArrayBufferSlice): SpyroModelRecord[] {
    const data = file.createDataView();
    const models: SpyroModelRecord[] = [];
    for (let i = 0; i < 64; i++) {
        const offset = data.getUint32(0x04 + i * 8, true);
        if (offset === 0) {
            break;
        }
        if (data.getInt32(offset, true) < 0) {
            models.push(parseStaticModel(data, offset, data.getUint32(0x08 + i * 8, true)));
        }
    }
    return models;
}

export function parseMobyRecords(section: ArrayBufferSlice, gameNumber: number): SpyroMobyRecord[] {
    if (section.byteLength < 92) {
        return [];
    }
    const data = section.createDataView();
    const count = data.getUint32(0, true);
    const mobys: SpyroMobyRecord[] = Array(count);
    const s1 = gameNumber === 1;
    for (let i = 0, o = 4; i < count; i++, o += 88) {
        mobys[i] = {
            x: data.getInt32(o + 0x0C, true),
            y: data.getInt32(o + 0x10, true),
            z: data.getInt32(o + 0x14, true),
            classId: data.getInt16(o + 0x36, true),
            animation: data.getUint8(o + 0x3C),
            frame: data.getUint8(o + 0x3E),
            angles: [data.getUint8(o + 0x44), data.getUint8(o + 0x45), data.getUint8(o + 0x46)],
            render: s1 ? data.getUint8(o + 0x4B) : 0,
            color: s1 ? data.getUint32(o + 0x4C, true) & 0xFFFFFF : 0,
            shine: s1 ? data.getUint8(o + 0x4F) : 0,
            drawRange: data.getUint8(o + (s1 ? 0x50 : 0x4C)),
            scale: data.getUint8(o + (s1 ? 0x57 : 0x4F)),
            content: data.getUint8(o + (s1 ? 0x53 : 0x50)),
            difficulty: s1 ? 0 : data.getUint8(o + 0x53),
            mode: s1 ? 0 : data.getUint32(o + 0x54, true)
        };
    }
    return mobys;
}
