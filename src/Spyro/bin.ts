import ArrayBufferSlice from "../ArrayBufferSlice";
import { parseVRAMImage, SpyroBlendMode, SpyroTextureRecord, SpyroVRAMImage } from "./bin_texture";

export const enum SpyroPortalMode {
    SKYBOX, // s1
    SCREEN // s2 and s3
}

interface ClassTableEntry {
    index: number;
    offset: number;
    classId: number;
}

interface LowTriangle {
    vertices: number[];
    colors: number[];
    blendMode: SpyroBlendMode;
}

export interface SpyroModelTable {
    data: ArrayBufferSlice;
    classes: ClassTableEntry[];
}

export interface SpyroReflection {
    page: number;
    clut: number;
}

export interface SpyroLevelRawData {
    vram: ArrayBufferSlice;
    vramImages: SpyroVRAMImage[];
    textureTable: ArrayBufferSlice;
    ground: ArrayBufferSlice;
    sky: ArrayBufferSlice;
    mobyInstances: ArrayBufferSlice;
    portals: ArrayBufferSlice;
    modelTable: SpyroModelTable;
    reflection: SpyroReflection;
}

export interface SpyroSky {
    background: number[];
    positions: Float32Array;
    colors: Uint8Array;
    indices: Uint32Array;
}

export interface SpyroGroundTriangle extends LowTriangle {
    uvs: number[][];
    textureIndex: number | null;
    isWater: boolean;
    corners: number[];
    depthBias: number;
}

export interface SpyroGroundPart {
    vertices: number[][];
    colors: number[][];
    lowVertices: number[][];
    lowColors: number[][];
    triangles: SpyroGroundTriangle[];
    lowTriangles: LowTriangle[];
}

export interface SpyroGround {
    parts: SpyroGroundPart[];
}

export interface SpyroPortal {
    mode: SpyroPortalMode;
    points: number[][];
    depthPoint: number[];
    twoSided: boolean;
    range: number | null;
    farColor: number[] | null;
    sky: SpyroSky;
}

const VRAM_SIZE = 0x80000;
const EMPTY_ARRAYBUFFERSLICE = new ArrayBufferSlice(new Uint8Array().buffer);
const QUAD_UVS = [[0, 0], [1, 0], [1, 1], [0, 1]];
const TRIANGLE_UVS = [
    [[0, 0], [1, 0], [0, 1]],
    [[1, 0], [1, 1], [0, 0]],
    [[1, 1], [0, 1], [1, 0]],
    [[0, 1], [0, 0], [1, 1]]
];
const UNTEXTURED_UVS = [[0, 0], [0, 0], [0, 0], [0, 0]];
export const SPYRO_POSITION_SCALE = 1.0 / 16.0;

function parseModelTable(data: ArrayBufferSlice, baseOffset: number, gameNumber: number): SpyroModelTable {
    const view = data.createDataView();
    const classes = baseOffset + 64 * 4;
    const entries: ClassTableEntry[] = [];
    for (let index = 0; index < 64; index++) {
        const offset = view.getInt32(baseOffset + index * 4, true);
        const classId = view.getUint16(classes + index * 2, true);
        if (index > 0 && (offset <= 0 || (gameNumber !== 1 && classId === 0))) {
            break;
        }
        entries.push({ index, offset, classId });
    }
    return { data, classes: entries };
}

function parseReflection(scene: ArrayBufferSlice, gameNumber: number): SpyroReflection {
    if (scene.byteLength < 0x86 + 2) {
        return { page: 0, clut: 0 };
    }
    const data = scene.createDataView();
    if (gameNumber === 1) {
        return { page: data.getUint16(0x86, true), clut: data.getUint16(0x82, true) };
    }
    const word = data.getUint32([0, 0x10, 0x14][gameNumber - 1], true);
    return { page: word & 0xFFFF, clut: word >>> 16 };
}

function parseProjectedSky(data: DataView, offset: number): [SpyroSky, number] {
    const vertexOffset = offset + data.getUint32(offset + 4, true);
    const colors = parseColors(data, offset + data.getUint32(offset + 12, true), data.getUint32(offset + 8, true));
    const faceOffset = offset + data.getUint32(offset + 20, true);
    const faceCount = data.getUint32(offset + 16, true);
    const mesh = { background: colors[0], positions: new Float32Array(faceCount * 9), colors: new Uint8Array(faceCount * 9), indices: new Uint32Array(faceCount * 3) };
    for (let i = 0; i < faceCount; i++) {
        const v = data.getUint32(faceOffset + i * 8, true);
        const c = data.getUint32(faceOffset + i * 8 + 4, true);
        const vertices = [(v >>> 20) & 1023, (v >>> 10) & 1023, v & 1023];
        const faceColors = (c & 0x80000000) ? [0, 0, 0].fill((c >>> 20) & 1023) : [(c >>> 20) & 1023, (c >>> 10) & 1023, c & 1023];
        for (let j = 0; j < 3; j++) {
            const index = i * 3 + j;
            const w = data.getInt32(vertexOffset + vertices[j] * 4, true);
            const x = w << 16 >> 16;
            mesh.positions[index * 3] = x / 32;
            mesh.positions[index * 3 + 1] = ((w - x) >> 16) / 32;
            mesh.colors.set(colors[faceColors[j]], index * 3);
            mesh.indices[index] = index;
        }
    }
    return [mesh, faceOffset + faceCount * 8];
}

function parseVertices(data: DataView, offset: number, count: number, origin: number[], zScale: number): number[][] {
    const vertices: number[][] = Array(count);
    for (let i = 0; i < count; i++, offset += 4) {
        const w = data.getUint32(offset, true);
        vertices[i] = [(w >>> 21) + origin[0], ((w >>> 10) & 0x7FF) + origin[1], Math.floor((w & 0x3FF) * zScale) + origin[2]];
    }
    return vertices;
}

export function parseColors(data: DataView, offset: number, count: number): number[][] {
    const colors: number[][] = Array(count);
    for (let i = 0; i < count; i++, offset += 4) {
        colors[i] = [data.getUint8(offset), data.getUint8(offset + 1), data.getUint8(offset + 2)];
    }
    return colors;
}

export function parseSubfile(data: ArrayBufferSlice, isStandard: boolean): SpyroLevelRawData {
    const file = new Parser(data);

    let vram;
    if (!isStandard && file.getUint32At(4) === 0) {
        // flyover levels will have smaller vram and no sound data
        // but the subfile 1 size is set to 0 sometimes for some reason (???), use the subfile 2 offset to determine size
        vram = data.subarray(file.getUint32At(0), file.getUint32At(8) - file.getUint32At(0));
    } else {
        const subfile1 = file.getSubfile(0);
        vram = subfile1.subarray(0, Math.min(VRAM_SIZE, subfile1.byteLength));
        // remainder of subfile 1 is sound data (if present)
    }

    const subfile2 = new Parser(file.getSubfile(1));
    const textureTable = subfile2.readSection();
    const ground = subfile2.readSection();
    if (isStandard) {
        subfile2.skipSection(); // visibility
        subfile2.skipSection(); // surface types
        subfile2.skipSection(); // collision data
    }
    const sky = subfile2.readSection();
    let portals = EMPTY_ARRAYBUFFERSLICE;
    if (isStandard) {
        portals = subfile2.buffer.subarray(subfile2.offset);
        // moby class data
        // sound effect section
    }

    // subfile 3 is entirely mobys

    // scene subfile, will replace later with more data parsed
    const subfile4 = new Parser(file.getSubfile(3));
    let mobyInstances;
    if (isStandard) {
        subfile4.skip(136); // header (start pos, angle, some other stuff)
        subfile4.skipSection(); // texture frames
        subfile4.skipSection(); // texture scroll
        subfile4.skipSection(); // animated vertices
        subfile4.skipSection(); // animated low vertices
        subfile4.skipSection(); // collision tirangles
        subfile4.skipSection(); // animated colors
        subfile4.skipSection(); // animated low colors
        mobyInstances = subfile4.readSection();
        // moby data (need to check if same as class data)
        // moby groups
        // "grid" (space reserved for moby lists in memory or something), exactly 0x2004 bytes after size
        // pointers
        // demo controller input (when there)
    } else {
        mobyInstances = EMPTY_ARRAYBUFFERSLICE;
    }

    // any subfiles beyond 4 are related to dragon statues, majority of data is their voice lines

    const modelTable = parseModelTable(data, 0x50, 1);
    const reflection = parseReflection(file.getSubfile(3), 1);
    return { vram, vramImages: [], textureTable, ground, sky, mobyInstances, portals, modelTable, reflection };
}

export function parseSubfile2(data: ArrayBufferSlice, gameNumber: number, levelNumber: number, isFlyover: boolean): SpyroLevelRawData {
    const file = new Parser(data);

    const subfile1 = file.getSubfile(0);
    const vram = subfile1.subarray(0, Math.min(VRAM_SIZE, subfile1.byteLength));
    // remainder of subfile 1 is sound data (if present)
    const vramImages: SpyroVRAMImage[] = [];
    const addVRAMImage = (data: DataView, offset: number) => {
        const image = parseVRAMImage(data, offset);
        if (image !== null) {
            vramImages.push(image);
        }
    };

    if (gameNumber === 3 && !isFlyover) {
        const models = file.getSubfile(2);
        if (models.byteLength >= 4) {
            const modelsData = models.createDataView();
            addVRAMImage(modelsData, modelsData.getUint32(0, true));
        }
    }

    let ground = EMPTY_ARRAYBUFFERSLICE;
    let sky = EMPTY_ARRAYBUFFERSLICE;
    let mobyInstances = EMPTY_ARRAYBUFFERSLICE;
    let modelTable: SpyroModelTable | null = null;

    const subfile2 = new Parser(file.getSubfile(1));
    const textureTable = subfile2.readSection();
    if (levelNumber === 0) {
        ground = subfile2.readSection();
    } else {
        // sublevel is specified, don't bother reading parent ground
        subfile2.skipSection();
    }
    subfile2.skipSection();
    subfile2.skipSection();
    if (!isFlyover) {
        if (gameNumber === 2) {
            subfile2.skipSection();
            subfile2.skipSection();
        }
        subfile2.skip(12);
        subfile2.skipSection(); // collision data
    }
    sky = subfile2.readSection();
    let portals = EMPTY_ARRAYBUFFERSLICE;
    if (levelNumber === 0 && !isFlyover) {
        portals = subfile2.readSection();
    }
    // some other stuff like particle and sound effects, egg names in s3

    // sublevels' first subfile (up to 3)
    if (gameNumber === 3 && levelNumber > 0) {
        const i = [4, 6, 8][levelNumber - 1];
        const sf = file.getSubfile(i);
        if (sf.byteLength > 0) {
            const subfile = new Parser(sf);
            subfile.skipSection();
            modelTable = parseModelTable(sf.subarray(4), subfile.offset - 4, gameNumber);
            subfile.skip(64 * 6);
            ground = subfile.readSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            addVRAMImage(sf.createDataView(), subfile.offset);
        } else {
            console.warn("Could not find first subfile for sublevel", levelNumber);
        }
    }

    const scene = file.getSubfile(gameNumber === 3 && levelNumber > 0 ? [5, 7, 9][levelNumber - 1] : 3);
    const reflection = parseReflection(scene, gameNumber);
    if (scene.byteLength === 0) {
        console.warn("Could not find scene for sublevel", levelNumber);
    } else if (!isFlyover) {
        const subfile4 = new Parser(scene);
        // some sort of header
        if (gameNumber === 3) {
            subfile4.skip(48);
            const sceneSky = subfile4.readSection();
            if (sceneSky.byteLength > 0) {
                sky = sceneSky;
            }
        } else {
            // weird fix for s2
            subfile4.skip(25);
            const unk = subfile4.getUint8();
            if (unk === 0xFF) {
                subfile4.skip(18);
            } else {
                subfile4.skip(-6);
            }
            subfile4.skipSection();
        }
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        if (gameNumber === 3) {
            subfile4.skipSection(); // help text
            subfile4.skipSection();
            subfile4.skipSection();
            subfile4.skipSection();
        }
        mobyInstances = subfile4.readSection();
        // same remaining sections as s1 except there's no grid section
    }

    if (modelTable === null) {
        modelTable = parseModelTable(data, [0x40, 0xA0][gameNumber - 2], gameNumber);
    }
    return { vram, vramImages, textureTable, ground, sky, mobyInstances, portals, modelTable: modelTable, reflection };
}

export function parseSky(section: ArrayBufferSlice, gameNumber: number): SpyroSky {
    const data = section.createDataView();
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const vertexMap = new Map<number, number>();
    const count = data.getUint32(4, true);
    for (let i = 0; i < count; i++) {
        let offset = data.getUint32(8 + i * 4, true);
        const origin = [data.getInt16(offset + 0x0E, true), -data.getInt16(offset + 0x08, true), -data.getInt16(offset + 0x0A, true)];
        let vertexCount: number, colorCount: number, faceCount = 0, startsSize = 0;
        if (gameNumber === 1) {
            vertexCount = data.getUint16(offset + 0x0C, true);
            faceCount = data.getUint16(offset + 0x10, true);
            colorCount = data.getUint16(offset + 0x12, true);
            offset += 0x18;
        } else {
            vertexCount = data.getUint8(offset + 0x0C);
            colorCount = data.getUint8(offset + 0x0D);
            startsSize = data.getUint16(offset + 0x12, true);
            offset += 0x14;
        }

        const vertexOffset = offset;
        const partColors = parseColors(data, offset + vertexCount * 4, colorCount);
        offset += (vertexCount + colorCount) * 4;
        const addFace = (vertices: number[], faceColors: number[]) => {
            for (let j = 0; j < 3; j++) {
                const key = (i * 1024 + vertices[j]) * 1024 + faceColors[j];
                let index = vertexMap.get(key);
                if (index === undefined) {
                    index = positions.length / 3;
                    const w = data.getUint32(vertexOffset + vertices[j] * 4, true);
                    positions.push(origin[0] + (w >>> 21), origin[2] + (w & 0x3FF), -(origin[1] + ((w >>> 10) & 0x7FF)));
                    colors.push(...partColors[faceColors[j]]);
                    vertexMap.set(key, index);
                }
                indices.push(index);
            }
        };

        if (gameNumber === 1) {
            for (let j = 0; j < faceCount; j++, offset += 8) {
                const v = data.getUint32(offset, true);
                const c = data.getUint32(offset + 4, true);
                addFace([v >>> 22, (v >>> 12) & 0xFF, (v >>> 2) & 0xFF], [c >>> 22, (c >>> 12) & 0xFF, (c >>> 2) & 0xFF]);
            }
        } else {
            let item = offset + startsSize;
            for (let start = offset; start < offset + startsSize; start += 4) {
                const w = data.getUint32(start, true);
                const first = data.getUint16(item, true);
                item += 2;
                let a = first >> 8, b = first & 0xFF, c = w >>> 24;
                let colorA = (w >>> 17) & 0x7F, colorB = (w >>> 10) & 0x7F, colorC = (w >>> 3) & 0x7F;
                addFace([a, b, c], [colorA, colorB, colorC]);
                for (let k = 0; k < (w & 7); k++, item += 2) {
                    const next = data.getUint16(item, true);
                    if (next & 0x8000) {
                        [a, b, colorA, colorB] = [b, c, colorB, colorC];
                    } else {
                        [a, colorA] = [c, colorC];
                    }
                    c = next & 0xFF;
                    colorC = (next >> 8) & 0x7F;
                    addFace([a, b, c], [colorA, colorB, colorC]);
                }
            }
        }
    }
    const background = [data.getUint8(0), data.getUint8(1), data.getUint8(2)];
    return { background, positions: new Float32Array(positions), colors: new Uint8Array(colors), indices: new Uint32Array(indices) };
}

export function parsePortals(data: ArrayBufferSlice, gameNumber: number, farColor: number[] | null): SpyroPortal[] {
    const portals: SpyroPortal[] = [];
    if (data.byteLength < 4) {
        return portals;
    }
    const view = data.createDataView();
    const count = view.getUint32(0, true);
    let offset = 4;
    for (let i = 0; i < count; i++) {
        if (gameNumber === 1) {
            const pointCount = view.getUint32(offset + 4, true);
            const points: number[][] = [];
            for (let j = 0; j < pointCount; j++) {
                const p = offset + 0x20 + j * 12;
                points.push([0, 4, 8].map((k) => view.getInt32(p + k, true) * SPYRO_POSITION_SCALE));
            }
            const skyOffset = offset + 0x20 + pointCount * 12 + 20;
            const size = view.getUint32(skyOffset, true);
            const sky = parseSky(data.subarray(skyOffset + 4, size - 4), 1);
            portals.push({ mode: SpyroPortalMode.SKYBOX, points, depthPoint: points[0], twoSided: true, range: null, farColor, sky });
            offset = skyOffset + size;
        } else {
            const points: number[][] = [];
            for (let j = 0; j < 5; j++) {
                const p = offset + j * 12;
                points.push([0, 4, 8].map((k) => view.getInt32(p + k, true)));
            }
            const [{ background }, pictureOffset] = parseProjectedSky(view, view.getUint32(offset + 0x3C, true) - 4);
            const range = view.getUint8(offset + 0x40);
            const twoSided = view.getUint8(offset + 0x41) === 1;
            offset += 0x44;
            if (points.every((p) => p.every((v) => v === 0))) {
                continue;
            }
            const center = [points[2][0], points[2][1], points[2][2] - 0x540];
            portals.push({
                mode: SpyroPortalMode.SCREEN,
                points: points.map((p) => p.map((v, k) => {
                    const d = v - center[k];
                    return (v + Math.sign(d) * (Math.abs(d) >> 6)) * SPYRO_POSITION_SCALE;
                })),
                depthPoint: center.map((v) => v * SPYRO_POSITION_SCALE),
                twoSided,
                range: range * 1024 * SPYRO_POSITION_SCALE,
                farColor: null,
                sky: { ...parseProjectedSky(view, pictureOffset)[0], background }
            });
        }
    }
    return portals;
}

export function parseGround(section: ArrayBufferSlice, textures: SpyroTextureRecord[], gameNumber: number): SpyroGround {
    const data = section.createDataView();
    const listOffset = gameNumber > 1 ? data.getUint32(0, true) : 0;
    const parts: SpyroGroundPart[] = [];
    const count = data.getUint32(listOffset, true);
    for (let i = 0; i < count; i++) {
        const start = data.getUint32(listOffset + 4 + i * 4, true);
        const isWater = gameNumber > 1 && (data.getUint16(start + 0x04, true) & 0x1000) !== 0;
        const origin = [data.getInt16(start + 0x0A, true), data.getInt16(start + 0x08, true), data.getInt16(start + 0x0E, true)];
        const lowVertexCount = data.getUint8(start + 0x10);
        const lowColorCount = data.getUint8(start + 0x11);
        const lowFaceCount = data.getUint8(start + 0x12);
        const vertexCount = data.getUint8(start + 0x14);
        const colorCount = data.getUint8(start + 0x15);
        const faceCount = data.getUint8(start + 0x16);
        let offset = start + 0x1C;

        const lowVertices = parseVertices(data, offset, lowVertexCount, origin, gameNumber === 1 ? 1 : 2);
        offset += lowVertexCount * 4;
        const lowColors = parseColors(data, offset, lowColorCount);
        offset += lowColorCount * 4;
        const lowTriangles: LowTriangle[] = [];
        for (let j = 0; j < lowFaceCount; j++, offset += 8) {
            const w0 = data.getUint32(offset, true);
            const w1 = data.getUint32(offset + 4, true);
            let v: number[], c: number[], blendMode = SpyroBlendMode.OPAQUE;
            if (gameNumber === 1) {
                v = [26, 20, 14, 8].map((shift) => (w0 >>> shift) & 0x3F);
                c = [26, 20, 14, 8].map((shift) => (w1 >>> shift) & 0x3F);
                if (w1 & 0x04) {
                    blendMode = w1 & 3;
                }
            } else {
                v = [24, 17, 10, 3].map((shift) => (w0 >>> shift) & 0x7F);
                c = [25, 18, 11, 4].map((shift) => (w1 >>> shift) & 0x7F);
            }
            lowTriangles.push({ vertices: [v[0], v[1], v[2]], colors: [c[0], c[1], c[2]], blendMode });
            if (v[2] !== v[3]) {
                lowTriangles.push({ vertices: [v[1], v[3], v[2]], colors: [c[1], c[3], c[2]], blendMode });
            }
        }

        const vertices = parseVertices(data, offset, vertexCount, origin, gameNumber === 1 ? 1 : isWater ? 0.25 : 2);
        offset += vertexCount * 4;
        const colors = parseColors(data, offset, colorCount);
        offset += colorCount * 8;
        const triangles: SpyroGroundTriangle[] = [];
        for (let j = 0; j < faceCount; j++, offset += 16) {
            const w08 = data.getUint32(offset + 0x08, true);
            const w0C = data.getUint32(offset + 0x0C, true);
            const v = [3, 2, 1, 0].map((k) => data.getUint8(offset + k));
            const c = [3, 2, 1, 0].map((k) => data.getUint8(offset + 0x04 + k));
            let textureIndex: number | null, rotation: number, sort: number, otherSide: boolean;
            let blendMode = SpyroBlendMode.OPAQUE;
            if (gameNumber === 1) {
                textureIndex = (w08 & 0xFF) === 0xFF ? null : w08 & 0x7F;
                if (textureIndex !== null && (w08 & 0x80) !== 0) {
                    blendMode = textures[textureIndex].blendMode;
                }
                rotation = (w08 >>> 8) & 3;
                sort = (w0C >>> 3) & 7;
                otherSide = false;
            } else {
                textureIndex = w0C & 0x7F;
                if (textures[textureIndex].translucent) {
                    blendMode = textures[textureIndex].blendMode;
                }
                rotation = (w0C >>> 12) & 3;
                sort = (w0C >>> 7) & 7;
                otherSide = (w0C & 0x400) !== 0;
            }
            const isTriangle = v[2] === v[3];
            const uvs = textureIndex === null ? UNTEXTURED_UVS : isTriangle ? TRIANGLE_UVS[rotation] : QUAD_UVS;
            const triangle = (a: number, b: number, d: number) => triangles.push({
                vertices: [v[a], v[b], v[d]], colors: [c[a], c[b], c[d]], uvs: [uvs[a], uvs[b], uvs[d]],
                textureIndex, isWater, blendMode, corners: v, depthBias: 4 * sort
            });
            if (!isTriangle) {
                triangle(3, 2, 1);
                triangle(3, 1, 0);
            } else if (otherSide) {
                triangle(0, 1, 2);
            } else {
                triangle(2, 1, 0);
            }
        }

        parts.push({ vertices, colors, lowVertices, lowColors, triangles, lowTriangles });
    }
    return { parts };
}

class Parser {
    public offset: number = 0;
    private data: DataView;

    constructor(public buffer: ArrayBufferSlice) {
        this.data = buffer.createDataView();
    }

    public getSubfile(i: number): ArrayBufferSlice {
        const ret = this.offset;
        this.offset = i * 8;
        const sf_off = this.getUint32();
        const sf_size = this.getUint32();
        let subfile;
        if (sf_off === 0 || sf_size === 0) {
            subfile = EMPTY_ARRAYBUFFERSLICE;
        } else {
            subfile = this.buffer.subarray(sf_off, sf_size);
        }
        this.offset = ret;
        return subfile;
    }

    public readSection(): ArrayBufferSlice {
        const size = this.getUint32();
        if (size <= 8 && size >= 4) {
            // "empty" sections will be just the size itself or size + 4 padding bytes
            this.offset += size - 4;
            return EMPTY_ARRAYBUFFERSLICE;
        } else if (size > 8) {
            const section = this.buffer.subarray(this.offset, size - 4);
            this.offset += size - 4;
            return section;
        } else {
            console.warn("Section size too small. Hexpat is wrong!", `${size} at 0x${this.offset - 4}`);
            return EMPTY_ARRAYBUFFERSLICE;
        }
    }

    public skipSection() {
        const size = this.getUint32();
        if (size < 4) {
            console.warn("Section size too small. Further problems may occur...", `${size} at 0x${this.offset - 4}`);
        }
        this.offset += size - 4;
    }

    public skip(n: number) {
        this.offset += n;
    }

    public getUint8(): number {
        const n = this.data.getUint8(this.offset);
        this.offset += 1;
        return n;
    }

    public getUint32(): number {
        const n = this.data.getUint32(this.offset, true);
        this.offset += 4;
        return n;
    }

    public getUint32At(offset: number): number {
        return this.data.getUint32(offset, true);
    }

    public getInt32At(offset: number): number {
        return this.data.getInt32(offset, true);
    }
}
