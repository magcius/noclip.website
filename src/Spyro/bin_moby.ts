import ArrayBufferSlice from "../ArrayBufferSlice";
import { readSpyroColors } from "./bin";
import { getSpyroCLUT, getSpyroTexelClasses, SpyroBlendMode, SpyroTextureData, SpyroVRAM } from "./texture";

// Credit to https://github.com/TheMobyCollective/spyro-1 for most of the moby data structures

export interface SpyroMobyInstance {
    x: number;
    y: number;
    z: number;
    yaw: number;
    classId: number;
    animation: number; // animation index to default to
    frame: number; // frame of animation to start at
    specMetalType: number;
    shiny: boolean;
    specMetalColor: number;
}

export interface SpyroMobyFrame {
    positionIndex: number;
    attributeIndex: number;
}

export interface SpyroMobyAnimation {
    meshIndex: number;
    scale: number;
    progressPerTick: number;
    frames: SpyroMobyFrame[];
}

export interface SpyroMobyDrawGroup {
    textured: boolean;
    sprite: boolean;
    shiny: boolean;
    back: boolean;
    blendMode: SpyroBlendMode;
    offset: number;
    count: number;
}

export interface SpyroMobyVariant {
    attributes: Uint8Array;
    groups: SpyroMobyDrawGroup[];
}

export interface SpyroMobyMesh {
    cornerCount: number;
    indices: number[];
    positions: Float32Array[];
    variants: SpyroMobyVariant[];
}

export interface SpyroMobyModel {
    classId: number;
    meshes: SpyroMobyMesh[];
    animations: (SpyroMobyAnimation | null)[];
    texture: SpyroTextureData | null;
}

interface AnimationHeader {
    frameCount: number;
    colorCount: number;
    isSpyroAnimation: boolean;
    scale: number;
    shortShift: number;
    vertexCount: number;
    progressPerTick: number;
    faces: number;
    colors: number;
}

interface AnimationFrame {
    vertexOffset: number;
    patchOffset: number;
    longCount: number;
}

interface Face {
    isSprite: boolean;
    shiny: boolean;
    flags: number;
    vertices: number[];
    colors: number[];
    spriteSize: number[];
    texWords: number[] | null;
    semiTransparent: boolean;
}

interface FaceTexture {
    tpage: number;
    clut: number;
    uvs: number[][];
    blendMode: SpyroBlendMode;
}

interface TextureAtlasRegion {
    tpage: number;
    clut: number;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    atlasX: number;
    atlasY: number;
}

interface TextureAtlas {
    width: number;
    height: number;
    regions: Map<number, TextureAtlasRegion>;
}

interface DrawGroup {
    textured: boolean;
    sprite: boolean;
    shiny: boolean;
    back: boolean;
    blendMode: SpyroBlendMode;
    indices: number[];
}

export const SPYRO_MOBY_ATTR_STRIDE = 12;

const MOBY_INSTANCE_SIZE = 88;
const METAL_TILE_SIZE = 128;
const MODEL_SLOT_COUNT = 64;
const ATLAS_MIN_WIDTH = 256;
const FACE_HIDDEN = 8;
const ANIM_TRIANGLES = [[0, 2, 1]];
const ANIM_QUADS = [[0, 1, 2], [3, 2, 1]];
const SPRITE_QUADS = [[0, 2, 3], [0, 3, 1]];
const SPRITE_CORNERS = [[-1, 1], [1, 1], [-1, -1], [1, -1]];
const SIMPLE_TRIANGLES = [[0, 2, 1]];
const SIMPLE_QUADS = [[0, 2, 1], [1, 2, 3]];
const SIMPLE_LIGHT = [0.35, -0.8, -0.5];
const SIMPLE_LIGHT_LENGTH = getLength(SIMPLE_LIGHT);
const SIMPLE_GREY = [128, 128, 128];
const GEM_COLORS: Record<number, number[][]> = {
    83: [[80, 0, 0], [255, 0, 0]],
    84: [[0, 80, 0], [0, 255, 0]],
    85: [[0, 0, 80], [0, 0, 255]],
    86: [[80, 80, 0], [255, 255, 0]],
    87: [[80, 0, 80], [255, 0, 255]]
};

function signExtend(value: number, bits: number): number {
    const shift = 32 - bits;
    return (value << shift) >> shift;
}

function getLength(v: number[]): number {
    return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
}

function getLightFactor(normal: number[]): number {
    const dot = normal[0] * SIMPLE_LIGHT[0] + normal[1] * SIMPLE_LIGHT[1] + normal[2] * SIMPLE_LIGHT[2];
    return Math.max(0, dot / (getLength(normal) || 1) / SIMPLE_LIGHT_LENGTH);
}

function parseAnimationHeader(data: DataView, offset: number): AnimationHeader {
    return {
        frameCount: data.getUint16(offset, true),
        colorCount: data.getUint16(offset + 2, true),
        isSpyroAnimation: data.getUint8(offset + 4) !== 0,
        scale: data.getUint8(offset + 5),
        shortShift: data.getUint8(offset + 6) + 1,
        vertexCount: data.getUint8(offset + 8),
        progressPerTick: data.getUint8(offset + 12),
        faces: data.getUint32(offset + 20, true),
        colors: data.getUint32(offset + 24, true)
    };
}

function parseAnimationFrames(data: DataView, offset: number, count: number): AnimationFrame[] {
    const frames: AnimationFrame[] = Array(count);
    for (let i = 0; i < count; i++, offset += 8) {
        frames[i] = {
            vertexOffset: data.getUint32(offset, true) & 0x1FFFFF,
            patchOffset: data.getUint16(offset + 4, true),
            longCount: data.getUint8(offset + 7)
        };
    }
    return frames;
}

function decodeVertices(data: DataView, base: number, header: AnimationHeader, frame: AnimationFrame): number[][] {
    let longOffset = base + frame.vertexOffset;
    let shortOffset = longOffset + frame.longCount * 4;
    const vertices: number[][] = Array(header.vertexCount);
    let useShort = false;
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < header.vertexCount; i++) {
        if (useShort) {
            const h = data.getUint16(shortOffset, true);
            shortOffset += 2;
            z += signExtend(h >> 11, 5) << header.shortShift;
            x -= signExtend(h >> 6, 5) << header.shortShift;
            y -= signExtend(h >> 1, 5) << header.shortShift;
            useShort = (h & 1) !== 0;
        } else {
            const w = data.getUint32(longOffset, true);
            longOffset += 4;
            z = signExtend(w >>> 21, 11);
            x = signExtend(w >>> 11, 11);
            y = signExtend(w, 12) * 2;
            useShort = (w & 1) !== 0;
        }
        vertices[i] = [x, -y, -z];
    }
    return vertices;
}

function parseFaceList(data: DataView, offset: number): Uint8Array {
    const size = data.getUint32(offset, true) + 4;
    return new Uint8Array(data.buffer, data.byteOffset + offset, size).slice();
}

function applyPatches(faceList: Uint8Array, data: DataView, offset: number): Uint8Array {
    const patched = faceList.slice();
    while (true) {
        const header = data.getUint32(offset, true);
        const size = ((header >>> 24) & 0x7F) * 4;
        patched.set(new Uint8Array(data.buffer, data.byteOffset + offset + 4, size), header & 0xFFFF);
        offset += 4 + size;
        if (header === 0 || header >= 0x80000000) {
            return patched;
        }
    }
}

function walkFaces(faceList: Uint8Array): Face[] {
    const data = new DataView(faceList.buffer, faceList.byteOffset, faceList.byteLength);
    const faces: Face[] = [];
    let offset = 4;
    while (offset < faceList.byteLength) {
        const w0 = data.getUint32(offset, true);
        const w1 = data.getUint32(offset + 4, true);
        const isQuad = (w0 >>> 31) !== 0;
        const vertices = [(w0 >>> 22) & 0x1FF, (w0 >>> 13) & 0x1FF, (w0 >>> 4) & 0x1FF];
        const colors = [(w1 >>> 19) & 0x1FF, (w1 >>> 10) & 0x1FF, (w1 >>> 1) & 0x1FF];
        const isSprite = isQuad && (w0 & 4) !== 0;
        let spriteSize: number[] = [];
        if (isSprite) {
            vertices.length = 1;
            colors.length = 1;
            spriteSize = [(w1 >>> 10) & 0x1FF, (w1 >>> 1) & 0x1FF];
            offset += 8;
        } else if (isQuad) {
            const w2 = data.getUint32(offset + 8, true);
            vertices.push((w2 >>> 2) & 0x1FF);
            colors.push((w2 >>> 11) & 0x1FF);
            offset += 12;
        } else {
            offset += 8;
        }
        let texWords: number[] | null = null;
        if (isSprite || (w0 & 2) !== 0) {
            texWords = [data.getUint32(offset, true), data.getUint32(offset + 4, true), data.getUint32(offset + 8, true)];
            offset += 12;
        }
        faces.push({ isSprite, shiny: !isQuad && (w0 & 4) !== 0, flags: w0 & 15, vertices, colors, spriteSize, texWords, semiTransparent: (w1 & 1) !== 0 });
    }
    return faces;
}

function getCornerCount(face: Face): number {
    return face.isSprite ? 4 : face.vertices.length;
}

function getFaceTexture(face: Face): FaceTexture | null {
    if (face.texWords === null) {
        return null;
    }
    const [t0, t1, t2] = face.texWords;
    const tpage = t1 >>> 16;
    if ((tpage & 15) * 64 < 512 || ((tpage >> 7) & 3) !== 0) {
        return null;
    }
    const uvs = [t0 & 65535, t1 & 65535, t2 & 65535, t2 >>> 16].slice(0, getCornerCount(face)).map((uv) => [uv & 255, uv >> 8]);
    const blendMode = face.semiTransparent ? (tpage >> 5) & 3 : SpyroBlendMode.OPAQUE;
    return { tpage, clut: t0 >>> 16, uvs, blendMode };
}

function getRegionKey(texture: FaceTexture): number {
    return texture.tpage * 65536 + texture.clut;
}

function buildAtlas(textures: FaceTexture[]): TextureAtlas | null {
    const regions = new Map<number, TextureAtlasRegion>();
    for (const texture of textures) {
        const key = getRegionKey(texture);
        let region = regions.get(key);
        if (region === undefined) {
            region = { tpage: texture.tpage, clut: texture.clut, x0: 255, y0: 255, x1: 0, y1: 0, atlasX: 0, atlasY: 0 };
            regions.set(key, region);
        }
        for (const [u, v] of texture.uvs) {
            region.x0 = Math.min(region.x0, u);
            region.y0 = Math.min(region.y0, v);
            region.x1 = Math.max(region.x1, u);
            region.y1 = Math.max(region.y1, v);
        }
    }
    if (regions.size === 0) {
        return null;
    }

    const sorted = [...regions.values()].sort((a, b) => (b.y1 - b.y0) - (a.y1 - a.y0));
    const width = Math.max(ATLAS_MIN_WIDTH, ...sorted.map((r) => r.x1 - r.x0 + 1));
    let x = 0, y = 0, rowHeight = 0;
    for (const region of sorted) {
        const regionWidth = region.x1 - region.x0 + 1;
        if (x + regionWidth > width) {
            x = 0;
            y += rowHeight;
            rowHeight = 0;
        }
        region.atlasX = x;
        region.atlasY = y;
        x += regionWidth;
        rowHeight = Math.max(rowHeight, region.y1 - region.y0 + 1);
    }
    return { width, height: y + rowHeight, regions };
}

function decodeAtlasRegion(vram: SpyroVRAM, region: TextureAtlasRegion): Uint32Array {
    const pageX = (region.tpage & 15) * 64 - 512;
    const pageY = ((region.tpage >> 4) & 1) * 256;
    const clut = getSpyroCLUT(vram, (region.clut & 31) * 16, region.clut >> 6, 16);
    const width = region.x1 - region.x0 + 1;
    const height = region.y1 - region.y0 + 1;
    const texels = new Uint32Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const u = region.x0 + x;
            const word = vram.getWord(pageX + (u >> 2), pageY + region.y0 + y);
            texels[y * width + x] = clut[(word >> ((u & 3) * 4)) & 15];
        }
    }
    return texels;
}

function decodeAtlas(vram: SpyroVRAM, atlas: TextureAtlas): SpyroTextureData {
    const texels = new Uint32Array(atlas.width * atlas.height);
    const regionTexels: Uint32Array[] = [];
    for (const region of atlas.regions.values()) {
        const decoded = decodeAtlasRegion(vram, region);
        const regionWidth = region.x1 - region.x0 + 1;
        for (let y = 0; y <= region.y1 - region.y0; y++) {
            texels.set(decoded.subarray(y * regionWidth, (y + 1) * regionWidth), (region.atlasY + y) * atlas.width + region.atlasX);
        }
        regionTexels.push(decoded);
    }
    return { width: atlas.width, height: atlas.height, mips: [new Uint8Array(texels.buffer)], texelClasses: getSpyroTexelClasses(regionTexels) };
}

function addTriangles(group: DrawGroup, start: number, triangles: number[][], reversed: boolean): void {
    for (const [a, b, c] of triangles) {
        if (reversed) {
            group.indices.push(start + a, start + c, start + b);
        } else {
            group.indices.push(start + a, start + b, start + c);
        }
    }
}

function flattenGroups(indices: number[], groups: Map<string, DrawGroup>): SpyroMobyDrawGroup[] {
    return [...groups.values()].map(({ textured, sprite, shiny, back, blendMode, indices: groupIndices }) => {
        const offset = indices.length;
        for (const index of groupIndices) {
            indices.push(index);
        }
        return { textured, sprite, shiny, back, blendMode, offset, count: groupIndices.length };
    });
}

function getGroup(groups: Map<string, DrawGroup>, textured: boolean, sprite: boolean, shiny: boolean, back: boolean, blendMode: SpyroBlendMode): DrawGroup {
    const key = `${textured}_${sprite}_${shiny}_${back}_${blendMode}`;
    let group = groups.get(key);
    if (group === undefined) {
        group = { textured, sprite, shiny, back, blendMode, indices: [] };
        groups.set(key, group);
    }
    return group;
}

class MeshBuilder {
    private colors: number[][];
    private faces: Face[];
    private faceList: Uint8Array;
    private cornerStarts: number[] = [];
    private cornerCount = 0;
    private positionKeys = new Map<string, number>();
    private positions: Float32Array[] = [];
    private variantKeys = new Map<number, number>();
    public variantFaces: Face[][] = [];

    constructor(private data: DataView, private base: number, header: AnimationHeader) {
        this.colors = readSpyroColors(data, base + header.colors, header.colorCount);
        this.faceList = parseFaceList(data, base + header.faces);
        this.faces = walkFaces(this.faceList);
        for (const face of this.faces) {
            this.cornerStarts.push(this.cornerCount);
            this.cornerCount += getCornerCount(face);
        }
    }

    public addFrame(header: AnimationHeader, frame: AnimationFrame): SpyroMobyFrame {
        const positionKey = `${frame.vertexOffset}_${header.shortShift}`;
        let positionIndex = this.positionKeys.get(positionKey);
        if (positionIndex === undefined) {
            positionIndex = this.positions.length;
            this.positions.push(this.buildPositions(decodeVertices(this.data, this.base, header, frame)));
            this.positionKeys.set(positionKey, positionIndex);
        }

        let attributeIndex = this.variantKeys.get(frame.patchOffset);
        if (attributeIndex === undefined) {
            attributeIndex = this.variantFaces.length;
            const faceList = frame.patchOffset === 0 ? this.faceList : applyPatches(this.faceList, this.data, this.base + frame.patchOffset * 4);
            this.variantFaces.push(walkFaces(faceList));
            this.variantKeys.set(frame.patchOffset, attributeIndex);
        }

        return { positionIndex, attributeIndex };
    }

    private buildPositions(vertices: number[][]): Float32Array {
        const positions = new Float32Array(this.cornerCount * 3);
        for (let i = 0; i < this.faces.length; i++) {
            const face = this.faces[i];
            for (let k = 0; k < getCornerCount(face); k++) {
                positions.set(vertices[face.vertices[face.isSprite ? 0 : k]], (this.cornerStarts[i] + k) * 3);
            }
        }
        return positions;
    }

    public build(atlas: TextureAtlas | null): SpyroMobyMesh {
        const atlasWidth = atlas?.width ?? 1;
        const atlasHeight = atlas?.height ?? 1;
        const indices: number[] = [];
        const variants = this.variantFaces.map((faces) => {
            const attributes = new Uint8Array(this.cornerCount * SPYRO_MOBY_ATTR_STRIDE);
            const uvs = new Uint16Array(attributes.buffer);
            const offsets = new Int16Array(attributes.buffer);
            const groups = new Map<string, DrawGroup>();
            for (let i = 0; i < faces.length; i++) {
                const face = faces[i];
                const start = this.cornerStarts[i];
                const texture = getFaceTexture(face);
                const region = texture !== null ? atlas?.regions.get(getRegionKey(texture)) : undefined;
                for (let k = 0; k < getCornerCount(face); k++) {
                    const corner = start + k;
                    attributes.set(this.colors[face.colors[face.isSprite ? 0 : k]], corner * SPYRO_MOBY_ATTR_STRIDE);
                    attributes[corner * SPYRO_MOBY_ATTR_STRIDE + 3] = 255;
                    if (texture !== null && region !== undefined) {
                        const [u, v] = texture.uvs[k];
                        uvs[corner * 6 + 2] = Math.round((u - region.x0 + region.atlasX + 0.5) / atlasWidth * 65535);
                        uvs[corner * 6 + 3] = Math.round((v - region.y0 + region.atlasY + 0.5) / atlasHeight * 65535);
                    }
                    if (face.isSprite) {
                        offsets[corner * 6 + 4] = SPRITE_CORNERS[k][0] * face.spriteSize[0];
                        offsets[corner * 6 + 5] = SPRITE_CORNERS[k][1] * face.spriteSize[1];
                    }
                }
                const blendMode = texture?.blendMode ?? SpyroBlendMode.OPAQUE;
                if (face.isSprite) {
                    addTriangles(getGroup(groups, texture !== null, true, false, false, blendMode), start, SPRITE_QUADS, false);
                } else if ((face.flags & FACE_HIDDEN) === 0) {
                    const triangles = face.vertices.length === 4 ? ANIM_QUADS : ANIM_TRIANGLES;
                    addTriangles(getGroup(groups, texture !== null, false, face.shiny, false, blendMode), start, triangles, false);
                    if ((face.flags & 1) !== 0) {
                        addTriangles(getGroup(groups, texture !== null, false, face.shiny, face.shiny, blendMode), start, triangles, true);
                    }
                }
            }
            return { attributes, groups: flattenGroups(indices, groups) };
        });
        return { cornerCount: this.cornerCount, indices, positions: this.positions, variants };
    }
}

function parseAnimatedModel(data: DataView, offset: number, classId: number, vram: SpyroVRAM): SpyroMobyModel {
    const animCount = data.getInt32(offset, true);
    const base = offset + data.getUint32(offset + 52, true);
    const meshKeys = new Map<string, number>();
    const builders: MeshBuilder[] = [];
    const anims: (SpyroMobyAnimation | null)[] = [];
    for (let i = 0; i < animCount; i++) {
        const animOffset = data.getUint32(offset + 56 + i * 4, true);
        if (animOffset === 0xFFFFFFFF) {
            anims.push(null);
            continue;
        }
        const header = parseAnimationHeader(data, offset + animOffset);
        if (header.isSpyroAnimation) {
            anims.push(null);
            continue;
        }
        const meshKey = `${header.faces}_${header.colors}_${header.vertexCount}`;
        let meshIndex = meshKeys.get(meshKey);
        if (meshIndex === undefined) {
            meshIndex = builders.length;
            builders.push(new MeshBuilder(data, base, header));
            meshKeys.set(meshKey, meshIndex);
        }
        const builder = builders[meshIndex];
        const frames = parseAnimationFrames(data, offset + animOffset + 36, header.frameCount).map((frame) => builder.addFrame(header, frame));
        anims.push({ meshIndex, scale: (1 << header.scale) / 16, progressPerTick: header.progressPerTick || 32, frames });
    }

    const textures: FaceTexture[] = [];
    for (const builder of builders) {
        for (const faces of builder.variantFaces) {
            for (const face of faces) {
                const texture = getFaceTexture(face);
                if (texture !== null) {
                    textures.push(texture);
                }
            }
        }
    }
    const atlas = buildAtlas(textures);

    return {
        classId,
        meshes: builders.map((builder) => builder.build(atlas)),
        animations: anims,
        texture: atlas !== null ? decodeAtlas(vram, atlas) : null
    };
}

function getSimpleFaceColor(normal: number[], gemColors: number[][] | undefined, specular: boolean): number[] {
    const light = getLightFactor(normal);
    if (specular && gemColors !== undefined) {
        const [dark, bright] = gemColors;
        return [0, 1, 2].map((i) => Math.min(255, Math.floor(dark[i] + bright[i] * light)));
    }
    return SIMPLE_GREY.map((c) => Math.min(255, Math.floor(c * (0.45 + 0.9 * light))));
}

function parseSimpleModel(data: DataView, offset: number, classId: number): SpyroMobyModel {
    const vertexCount = data.getUint8(offset);
    const faceCount = data.getUint8(offset + 1);
    const vertexOffset = offset + (data.getUint32(offset + 4, true) & 0x7FFFFFFF);
    const colorOffset = offset + (data.getUint32(offset + 8, true) & 0x7FFFFFFF);
    let faceOffset = offset + (data.getUint32(offset + 12, true) & 0x7FFFFFFF);
    const isVertexLit = vertexOffset !== offset + 16;
    const colors = readSpyroColors(data, colorOffset, (faceOffset - colorOffset) / 4);
    const gemColors = GEM_COLORS[classId];

    // vertices (3)
    const vertices: number[][] = Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) {
        const o = vertexOffset + i * 3;
        const w = data.getUint8(o) | (data.getUint8(o + 1) << 8) | (data.getUint8(o + 2) << 16);
        vertices[i] = [signExtend(w >> 7, 9), -signExtend(w >> 15, 9), -signExtend(w, 8) * 2];
    }

    // faces (8)
    const positions: number[] = [];
    const attributes: number[] = [];
    const group: DrawGroup = { textured: false, sprite: false, shiny: false, back: false, blendMode: SpyroBlendMode.OPAQUE, indices: [] };
    for (let i = 0; i < faceCount; i++, faceOffset += 8) {
        const w0 = data.getUint32(faceOffset, true);
        const w1 = data.getUint32(faceOffset + 4, true);
        const v = [23, 16, 9, 2].map((s) => (w0 >>> s) & 0x7F);
        let c: number[][];
        if ((w0 & 1) !== 0) {
            const normal = [signExtend(w1 >>> 16, 8), signExtend(w1 >>> 8, 8), signExtend(w1 >>> 24, 8)];
            c = Array(4).fill(getSimpleFaceColor(normal, gemColors, (w0 & 2) !== 0));
        } else if (isVertexLit) {
            c = Array(4).fill(SIMPLE_GREY);
        } else {
            c = [23, 16, 9, 2].map((s) => colors[(w1 >>> s) & 0x7F]);
        }
        const isTriangle = v[2] === v[3];
        const start = positions.length / 3;
        for (let k = 0; k < (isTriangle ? 3 : 4); k++) {
            positions.push(...vertices[v[k]]);
            attributes.push(c[k][0], c[k][1], c[k][2], 255, 0, 0, 0, 0, 0, 0, 0, 0);
        }
        addTriangles(group, start, isTriangle ? SIMPLE_TRIANGLES : SIMPLE_QUADS, false);
    }

    const indices: number[] = [];
    const groups = flattenGroups(indices, new Map([["", group]]));
    const mesh = { cornerCount: positions.length / 3, indices, positions: [new Float32Array(positions)], variants: [{ attributes: new Uint8Array(attributes), groups }] };
    const anim = { meshIndex: 0, scale: 2 / 16, progressPerTick: 32, frames: [{ positionIndex: 0, attributeIndex: 0 }] };
    return { classId, meshes: [mesh], animations: [anim], texture: null };
}

export function parseSpyroMobyModels(file: ArrayBufferSlice, vram: SpyroVRAM): Map<number, SpyroMobyModel> {
    const data = file.createDataView();
    const models = new Map<number, SpyroMobyModel>();
    for (let i = 0; i < MODEL_SLOT_COUNT; i++) {
        const offset = data.getInt32(80 + i * 4, true);
        if (offset <= 0) {
            break;
        }
        if (i === 0) {
            continue;
        }
        const classId = data.getUint16(336 + i * 2, true);
        if (data.getInt32(offset, true) < 0) {
            models.set(classId, parseSimpleModel(data, offset, classId));
        } else {
            models.set(classId, parseAnimatedModel(data, offset, classId, vram));
        }
    }
    return models;
}

export function parseSpyroSharedMobyModels(file: ArrayBufferSlice): Map<number, SpyroMobyModel> {
    const data = file.createDataView();
    const models = new Map<number, SpyroMobyModel>();
    for (let i = 0; i < MODEL_SLOT_COUNT; i++) {
        const offset = data.getUint32(4 + i * 8, true);
        if (offset === 0) {
            break;
        }
        const classId = data.getUint32(8 + i * 8, true);
        if (data.getInt32(offset, true) < 0) {
            models.set(classId, parseSimpleModel(data, offset, classId));
        }
    }
    return models;
}

export function parseSpyroMetalTexture(file: ArrayBufferSlice, vram: SpyroVRAM): SpyroTextureData | null {
    const data = file.createDataView();
    const offset = data.getUint32(24, true) + 128;
    const clutWord = data.getUint16(offset + 2, true);
    const tpage = data.getUint16(offset + 6, true);
    if (tpage === 0) {
        return null;
    }
    const pageX = (tpage & 15) * 64 - 512;
    const pageY = ((tpage >> 4) & 1) * 256;
    const clut = getSpyroCLUT(vram, (clutWord & 31) * 16, clutWord >> 6, 256);
    const texels = new Uint32Array(METAL_TILE_SIZE * METAL_TILE_SIZE);
    for (let v = 0; v < METAL_TILE_SIZE; v++) {
        for (let u = 0; u < METAL_TILE_SIZE; u++) {
            texels[v * METAL_TILE_SIZE + u] = clut[(vram.getWord(pageX + (u >> 1), pageY + v) >> ((u & 1) * 8)) & 255];
        }
    }
    return { width: METAL_TILE_SIZE, height: METAL_TILE_SIZE, mips: [new Uint8Array(texels.buffer)], texelClasses: getSpyroTexelClasses([texels]) };
}

export function parseSpyroMobyInstances(data: ArrayBufferSlice, gameNumber: number): SpyroMobyInstance[] {
    if (data.byteLength < 92) {
        return [];
    }

    const view = data.createDataView();
    const count = view.getUint32(0, true);
    const instances: SpyroMobyInstance[] = Array(count);
    for (let i = 0, offs = 4; i < count; i++, offs += MOBY_INSTANCE_SIZE) {
        instances[i] = {
            x: view.getUint32(offs + 12, true),
            y: view.getUint32(offs + 16, true),
            z: view.getUint32(offs + 20, true),
            yaw: view.getInt8(offs + 70),
            classId: gameNumber === 1 ? view.getInt16(offs + 54, true) : view.getUint8(offs + 54),
            animation: view.getUint8(offs + 60),
            frame: view.getUint8(offs + 62),
            specMetalType: view.getUint8(offs + 79),
            shiny: gameNumber === 1 && (view.getUint8(offs + 75) & 0x80) !== 0,
            specMetalColor: view.getUint32(offs + 76, true) & 0xFFFFFF
        };
    }

    return instances;
}
