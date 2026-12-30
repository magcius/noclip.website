import ArrayBufferSlice from "../ArrayBufferSlice";
import { parseVRAMImage, SpyroBlendMode, SpyroTextureRecord, SpyroVRAMImage } from "./bin/texture";

export const SPYRO_POSITION_SCALE = 1.0 / 16.0;
const PORTAL_DEPTH_OFFSET = 1344;
const VRAM_SIZE = 0x80000;
const EMPTY_ARRAYBUFFERSLICE = new ArrayBufferSlice(new Uint8Array().buffer);
const UV_CORNERS = [[0, 1], [1, 1], [1, 0], [0, 0]]; // TL, TR, BR, BL
const UV_ROTATIONS = [0, 1, 2, 3].map((r) => [0, 1, 2, 3].map((j) => UV_CORNERS[(j + r) & 3]));
const UV_UNTEXTURED = [[0, 0], [0, 0], [0, 0], [0, 0]];

interface Polygon {
    vertices: number[];
    colors: number[];
}

interface SkyPart {
    vlut: number[][];
    clut: number[][];
    polygons: Polygon[];
}

export interface SpyroGround {
    id: number;
    gameNumber: number;
    parts: SpyroGroundPart[];
}

export interface SpyroGroundPart {
    vlut: number[][];
    clut: number[][];
    vlutLOD: number[][];
    clutLOD: number[][];
    polygons: SpyroMDLPolygon[];
    polygonsLOD: Polygon[];
}

export interface SpyroMDLPolygon extends Polygon {
    uvs: number[][];
    textureIndex: number | null;
    isWater: boolean;
    blendMode: SpyroBlendMode;
    corners: number[];
    depthBias: number;
}

interface ClassTableEntry {
    index: number;
    offset: number;
    classId: number;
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
    portals: SpyroPortal[];
    modelTable: SpyroModelTable;
    reflection: SpyroReflection;
}

export const enum SpyroPortalMode {
    SKYBOX, // s1
    SCREEN // s2 and s3
}

export interface SpyroPortal {
    mode: SpyroPortalMode;
    points: number[][]; // absolute positions for stencil outline
    sky: SpyroSky;
    depthPoint: number[];
    doubleSided: boolean;
}

export interface SpyroSky {
    backgroundColor: number[];
    parts: SkyPart[];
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

function buildPolygon(v: number[], c: number[], i: number, j: number, k: number): Polygon {
    return { vertices: [v[i], v[j], v[k]], colors: [c[i], c[j], c[k]] };
}

function isWaterPolygon(data: DataView, polyOffset: number): boolean {
    // heuristic for water, needs further confirmation, seems about right for now
    return data.getUint32(polyOffset + 8, true) === 0;
}

function unpackVertices(data: DataView, offset: number, count: number, origin: number[], zScale = 1): number[][] {
    const vertices: number[][] = Array(count);
    for (let i = 0; i < count; i++, offset += 4) {
        const b1 = data.getUint8(offset);
        const b2 = data.getUint8(offset + 1);
        const b3 = data.getUint8(offset + 2);
        const b4 = data.getUint8(offset + 3);
        vertices[i] = [
            ((b3 >> 5) | (b4 << 3)) + origin[0],
            ((b2 >> 2) | ((b3 & 31) << 6)) + origin[1],
            Math.floor((b1 | ((b2 & 3) << 8)) * zScale) + origin[2]
        ];
    }
    return vertices;
}

function unpackSkyIndices(b1: number, b2: number, b3: number, b4: number): number[] {
    return [(b1 >> 2) | ((b2 & 15) << 6), (b2 >> 4) | ((b3 & 63) << 4), (b3 >> 6) | (b4 << 2)];
}

function unpackGroundLODIndices(data: DataView, offset: number, gameNumber: number): { v: number[], c: number[] } {
    if (gameNumber === 1) {
        const unpack = (b0: number, b1: number, b2: number) => [b0 & 63, (b0 >> 6) | ((b1 & 15) << 2), (b1 >> 4) | ((b2 & 3) << 4), b2 >> 2];
        return {
            v: unpack(data.getUint8(offset + 1), data.getUint8(offset + 2), data.getUint8(offset + 3)),
            c: unpack(data.getUint8(offset + 5), data.getUint8(offset + 6), data.getUint8(offset + 7))
        };
    }
    const v = [data.getUint8(offset), data.getUint8(offset + 1), data.getUint8(offset + 2), data.getUint8(offset + 3)];
    const c = [data.getUint8(offset + 4), data.getUint8(offset + 5), data.getUint8(offset + 6), data.getUint8(offset + 7)];
    return {
        v: [(v[0] >> 3) | ((v[1] & 3) << 5), (v[1] >> 2) | ((v[2] & 1) << 6), v[2] >> 1, v[3] & 127],
        c: [(c[0] >> 4) | ((c[1] & 7) << 4), (c[1] >> 3) | ((c[2] & 3) << 5), (c[2] >> 2) | ((c[3] & 1) << 6), c[3] >> 1]
    };
}

function buildSkyPart(data: DataView, offset: number, gameNumber: number): SkyPart {
    const globalY = data.getInt16(offset + 8, true);
    const globalZ = data.getInt16(offset + 10, true);
    const globalX = data.getInt16(offset + 14, true);
    let vertexCount: number, colorCount: number, polyCount: number;
    if (gameNumber === 1) {
        // header (24)
        vertexCount = data.getUint16(offset + 12, true);
        polyCount = data.getUint16(offset + 16, true);
        colorCount = data.getUint16(offset + 18, true);
        offset += 24;
    } else {
        // header (20)
        vertexCount = data.getUint8(offset + 12);
        colorCount = data.getUint8(offset + 13);
        polyCount = data.getUint16(offset + 18, true);
        offset += 20;
    }

    // vertices (4)
    const vlut = unpackVertices(data, offset, vertexCount, [globalX, -globalY, -globalZ]);
    offset += vertexCount * 4;

    // colors (4)
    const clut = parseColors(data, offset, colorCount);
    offset += colorCount * 4;

    // polygons (8 for s1, s2/s3 is variable size)
    let polygons: Polygon[];
    if (gameNumber === 1) {
        polygons = Array(polyCount);
        for (let i = 0; i < polyCount; i++, offset += 8) {
            const vertices = unpackSkyIndices(data.getUint8(offset), data.getUint8(offset + 1), data.getUint8(offset + 2), data.getUint8(offset + 3));
            const colors = unpackSkyIndices(data.getUint8(offset + 4), data.getUint8(offset + 5), data.getUint8(offset + 6), data.getUint8(offset + 7));
            polygons[i] = { vertices, colors };
        }
    } else {
        polygons = [];
        let pointer = offset;
        let seeker = offset + polyCount;
        for (let i = polyCount; i > 3; i -= 4) {
            const b1 = data.getUint8(pointer);
            const b2 = data.getUint8(pointer + 1);
            const b3 = data.getUint8(pointer + 2);
            let c0 = (b1 >> 3) | ((b2 & 3) << 5);
            let c1 = (b2 >> 2) | ((b3 & 1) << 6);
            const c2 = b3 >> 1;
            let v0 = data.getUint8(pointer + 3);
            pointer += 4;

            let v1 = data.getUint8(seeker);
            const v2 = data.getUint8(seeker + 1);
            seeker += 2;

            polygons.push({ vertices: [v0, v1, v2], colors: [c0, c1, c2] });

            let v3Base = v0;
            let c3Base = c0;
            for (let j = 0; j < (b1 & 7); j++) {
                const v2New = data.getUint8(seeker);
                const cm = data.getUint8(seeker + 1);
                const c2New = cm & 127;

                polygons.push({ vertices: [v0, v1, v2New], colors: [c0, c1, c2New] });

                if ((cm & 128) > 0) {
                    v1 = v3Base;
                    c1 = c3Base;
                }
                v3Base = v2New;
                c3Base = c2New;
                v0 = v2New;
                c0 = c2New;
                seeker += 2;
            }
        }
    }

    return { vlut, clut, polygons };
}

function parsePortals(subfile2: Parser): SpyroPortal[] {
    const portals: SpyroPortal[] = [];
    const portalCount = subfile2.getUint32();
    for (let i = 0; i < portalCount; i++) {
        const offs = subfile2.offset;
        const pointCount = subfile2.getInt32At(offs + 4);
        const points: number[][] = [];
        for (let j = 0; j < pointCount; j++) {
            const p = offs + 32 + j * 12;
            points.push([subfile2.getInt32At(p) * SPYRO_POSITION_SCALE, subfile2.getInt32At(p + 4) * SPYRO_POSITION_SCALE, subfile2.getInt32At(p + 8) * SPYRO_POSITION_SCALE]);
        }
        subfile2.skip(32 + pointCount * 12 + 20);
        const sky = buildSky(subfile2.readSection().createDataView(), 1);
        portals.push({ mode: SpyroPortalMode.SKYBOX, points, sky, depthPoint: points[0], doubleSided: true });
    }
    return portals;
}

function parsePortals2(data: ArrayBufferSlice): SpyroPortal[] {
    const portals: SpyroPortal[] = [];
    if (data.byteLength < 4) {
        return portals;
    }
    const view = data.createDataView();
    const portalCount = view.getUint32(0, true);
    for (let i = 0; i < portalCount; i++) {
        const offs = 4 + i * 0x44;
        const raw: number[][] = [];
        for (let j = 0; j < 5; j++) {
            raw.push([view.getInt32(offs + j * 12, true), view.getInt32(offs + j * 12 + 4, true), view.getInt32(offs + j * 12 + 8, true)]);
        }
        if (raw.every((p) => p.every((v) => v === 0))) {
            continue;
        }
        const center = [raw[2][0], raw[2][1], raw[2][2] - PORTAL_DEPTH_OFFSET];
        const points = raw.map((p) => p.map((v, k) => {
            const d = v - center[k];
            return (v + Math.sign(d) * (Math.abs(d) >> 6)) * SPYRO_POSITION_SCALE;
        }));
        const sky = parsePortalSky2(view, view.getUint32(offs + 0x3C, true) - 4);
        const depthPoint = center.map((v) => v * SPYRO_POSITION_SCALE);
        portals.push({ mode: SpyroPortalMode.SCREEN, points, sky, depthPoint, doubleSided: view.getUint8(offs + 0x41) === 1 });
    }
    return portals;
}

function parsePortalSky2(view: DataView, offset: number): SpyroSky {
    const backgroundColor = parseColors(view, offset + view.getUint32(offset + 12, true), 1)[0];
    offset += 0x3C;
    const vertexCount = view.getUint32(offset, true);
    const vertexOffset = offset + view.getUint32(offset + 4, true);
    const vlut: number[][] = Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) {
        const w = view.getInt32(vertexOffset + i * 4, true);
        const x = view.getInt16(vertexOffset + i * 4, true);
        vlut[i] = [x / 32, 0, ((w - x) >> 16) / 32];
    }
    const clut = parseColors(view, offset + view.getUint32(offset + 12, true), view.getUint32(offset + 8, true));
    const polyCount = view.getUint32(offset + 16, true);
    const polyOffset = offset + view.getUint32(offset + 20, true);
    const polygons: Polygon[] = Array(polyCount);
    for (let i = 0; i < polyCount; i++) {
        const v = view.getUint32(polyOffset + i * 8, true);
        const c = view.getUint32(polyOffset + i * 8 + 4, true);
        const vertices = [(v >>> 20) & 1023, (v >>> 10) & 1023, v & 1023];
        const colors = (c & 0x80000000) ? [(c >>> 20) & 1023, (c >>> 20) & 1023, (c >>> 20) & 1023] : [(c >>> 20) & 1023, (c >>> 10) & 1023, c & 1023];
        polygons[i] = { vertices, colors };
    }
    return { backgroundColor, parts: [{ vlut, clut, polygons }] };
}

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

export function parseColors(data: DataView, offset: number, count: number): number[][] {
    const colors: number[][] = Array(count);
    for (let i = 0; i < count; i++, offset += 4) {
        colors[i] = [data.getUint8(offset), data.getUint8(offset + 1), data.getUint8(offset + 2)];
    }
    return colors;
}

export function buildSky(data: DataView, gameNumber: number): SpyroSky {
    const backgroundColor = [data.getUint8(0), data.getUint8(1), data.getUint8(2)];
    const partCount = data.getUint32(4, true);
    let pointer = 8;
    const parts: SkyPart[] = [];
    for (let i = 0; i < partCount; i++) {
        const offset = data.getUint32(pointer, true);
        pointer += 4;
        if (offset === 0 || offset >= data.byteLength) {
            break;
        }
        parts.push(buildSkyPart(data, offset, gameNumber));
    }
    return { backgroundColor, parts };
}

export function buildGround(data: DataView, textures: SpyroTextureRecord[], gameNumber: number, id: number): SpyroGround {
    let partCount = data.getUint32(0, true);
    let offset = 4;
    const partOffsets: number[] = [];
    if (gameNumber > 1) {
        const skip = data.getUint32(0, true);
        partCount = data.getUint32(skip, true);
        offset = skip + 4;
    }
    for (let i = 0; i < partCount; i++) {
        partOffsets.push(data.getUint32(offset, true));
        offset += 4;
    }

    const parts: SpyroGroundPart[] = [];
    for (let i = 0; i < partCount; i++) {
        offset = partOffsets[i];

        // header (28)
        offset += 8;
        const header = {
            y: data.getInt16(offset, true),
            x: data.getInt16(offset + 2, true),
            z: data.getInt16(offset + 6, true),
            lodVertexCount: data.getUint8(offset + 8),
            lodColorCount: data.getUint8(offset + 9),
            lodPolyCount: data.getUint8(offset + 10),
            mdlVertexCount: data.getUint8(offset + 12),
            mdlColorCount: data.getUint8(offset + 13),
            mdlPolyCount: data.getUint8(offset + 14),
            water: data.getUint8(offset + 15),
            flags: data.getUint32(offset + 16, true) // presumably flags, usually is just the max u32 value
        };
        offset += 20;
        const origin = [header.x, header.y, header.z];

        // LOD vertices (4)
        const vlutLOD = unpackVertices(data, offset, header.lodVertexCount, origin, gameNumber > 1 ? 2 : 1);
        offset += header.lodVertexCount * 4;

        // LOD colors (4)
        const clutLOD = parseColors(data, offset, header.lodColorCount);
        offset += header.lodColorCount * 4;

        // LOD polys (8)
        const polygonsLOD: Polygon[] = [];
        for (let j = 0; j < header.lodPolyCount; j++, offset += 8) {
            const { v, c } = unpackGroundLODIndices(data, offset, gameNumber);
            const lod = (a: number, b: number, d: number) => polygonsLOD.push(buildPolygon(v, c, a, b, d));
            if (v[0] === v[1]) {
                lod(1, 2, 3);
            } else if (v[1] === v[2]) {
                lod(0, 2, 3);
            } else if (v[2] === v[3]) {
                lod(0, 1, 3);
            } else if (v[3] === v[0]) {
                lod(0, 1, 2);
            } else {
                lod(1, 0, 2);
                lod(1, 2, 3);
            }
        }

        const polyOffset = offset + header.mdlVertexCount * 4 + header.mdlColorCount * 8;
        let zScale = 1;
        if (gameNumber > 1) {
            const far = header.lodVertexCount === 0 && header.flags === 0xFFFFFFFF;
            const hasWater = () => {
                for (let j = 0; j < header.mdlPolyCount; j++) {
                    if (isWaterPolygon(data, polyOffset + j * 16)) {
                        return true;
                    }
                }
                return false;
            };
            // weird z-scaling for shady oasis and mystic marsh in s2
            zScale = (header.water > 0 || (far && !hasWater())) ? 2 : 0.25;
        }

        // MDL vertices (4)
        const vlut = unpackVertices(data, offset, header.mdlVertexCount, origin, zScale);
        offset += header.mdlVertexCount * 4;

        // MDL colors (4)
        const clut = parseColors(data, offset, header.mdlColorCount);
        offset += header.mdlColorCount * 4;

        // MID colors (4)
        // unused here, but used in game for blending between lod and mdl parts (basically an approx of the texture at distance)
        offset += header.mdlColorCount * 4;

        // MDL polys (16)
        const polygons: SpyroMDLPolygon[] = [];
        for (let j = 0; j < header.mdlPolyCount; j++) {
            const v = [data.getUint8(offset), data.getUint8(offset + 1), data.getUint8(offset + 2), data.getUint8(offset + 3)];
            const c = [data.getUint8(offset + 4), data.getUint8(offset + 5), data.getUint8(offset + 6), data.getUint8(offset + 7)];
            const isTriangle = v[0] === v[1];
            const textureByte = data.getUint8(offset + (gameNumber === 1 ? 8 : 12));
            const uvFlags = data.getUint8(offset + (gameNumber === 1 ? 9 : 13));
            const isWater = gameNumber > 1 && header.water === 0 && isWaterPolygon(data, offset);
            const depthBias = gameNumber === 1 ? 4 * ((data.getUint8(offset + 12) >> 3) & 7) : 0;
            offset += 16;

            let textureIndex: number | null = textureByte & 127;
            let blendMode = SpyroBlendMode.OPAQUE;
            if (gameNumber === 1 && textureByte === 0xFF) {
                textureIndex = null;
            } else if (textureIndex >= textures.length) {
                continue;
            } else {
                const texture = textures[textureIndex];
                const translucent = gameNumber === 1 ? (textureByte & 128) !== 0 : texture.translucent;
                blendMode = translucent ? texture.blendMode : SpyroBlendMode.OPAQUE;
            }
            const rot = isTriangle ? -(gameNumber === 1 ? uvFlags & 3 : (uvFlags >> 4) & 3) : 0;
            const [A, B, C, D] = textureIndex !== null ? UV_ROTATIONS[rot & 3] : UV_UNTEXTURED;
            const inverse = gameNumber > 1 && (uvFlags & 4) !== 0;

            const tex = { textureIndex, isWater, blendMode, corners: v, depthBias };
            if (!isTriangle) {
                polygons.push(
                    { ...buildPolygon(v, c, 0, 1, 2), uvs: [A, B, C], ...tex },
                    { ...buildPolygon(v, c, 0, 2, 3), uvs: [A, C, D], ...tex }
                );
            } else if (!inverse) {
                polygons.push({ ...buildPolygon(v, c, 1, 2, 3), uvs: [A, C, D], ...tex });
            } else {
                polygons.push({ ...buildPolygon(v, c, 3, 2, 1), uvs: [D, C, A], ...tex });
            }
        }

        parts[i] = { vlut, clut, vlutLOD, clutLOD, polygons, polygonsLOD };
    }

    return { gameNumber, id, parts };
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
        subfile2.skipSection(); // unknown, has two sub-sections with lists of relative offsets
        subfile2.skipSection(); // unknown, can make portals in homeworlds non-enterable
        subfile2.skipSection(); // collision data
    }
    const sky = subfile2.readSection();
    let portals: SpyroPortal[] = [];
    if (isStandard) {
        portals = parsePortals(subfile2);
        // particle effect section
        // sound effect section
    }

    // subfile 3 is entirely mobys

    const subfile4 = new Parser(file.getSubfile(3));
    let mobyInstances;
    if (isStandard) {
        subfile4.skip(136); // some sort of header
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection(); // possible moby sound data?
        subfile4.skipSection(); // possible moby sound data?
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        mobyInstances = subfile4.readSection();
        // padding of 10240
        // three more unknown sections
        // another unknown section with pointers that can mess up portal text and make dragons non-replayable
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
    let reflection: SpyroReflection | null = null;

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
    let portals: SpyroPortal[] = [];
    if (levelNumber === 0 && !isFlyover) {
        portals = parsePortals2(subfile2.readSection());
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

    // sublevels' second subfile (up to 3)
    if (gameNumber === 3 && levelNumber > 0) {
        const i = [5, 7, 9][levelNumber - 1];
        const sf = file.getSubfile(i);
        if (sf.byteLength > 0) {
            reflection = parseReflection(sf, gameNumber);
            const subfile = new Parser(sf);
            subfile.skip(48);
            const skySection = subfile.readSection();
            if (skySection.byteLength > 8) {
                sky = skySection;
            } else {
                // most sublevels use will their parent's sky
            }
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection(); // help text
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            mobyInstances = subfile.readSection();
        } else {
            console.warn("Could not find second subfile for sublevel", levelNumber);
        }
    }

    // always read for s2 and only for s3 if not a sublevel
    if (gameNumber === 2 || (gameNumber === 3 && levelNumber === 0)) {
        const subfile4 = new Parser(file.getSubfile(3));
        if (!isFlyover) {
            // some sort of header
            if (gameNumber === 3) {
                subfile4.skip(48);
            } else {
                // weird fix for s2
                subfile4.skip(25);
                const unk = subfile4.getUint8();
                if (unk === 0xFF) {
                    subfile4.skip(18);
                } else {
                    subfile4.skip(-6);
                }
            }
            subfile4.skipSection();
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
            // a bunch of padding then the dialogue section
        }
    }

    if (modelTable === null) {
        modelTable = parseModelTable(data, [0x40, 0xA0][gameNumber - 2], gameNumber);
    }
    if (reflection === null) {
        reflection = parseReflection(file.getSubfile(3), gameNumber);
    }
    return { vram, vramImages, textureTable, ground, sky, mobyInstances, portals, modelTable: modelTable, reflection };
}
