import ArrayBufferSlice from "../ArrayBufferSlice";
import { readSpyroColors, SPYRO_POSITION_SCALE } from "./bin";
import { getSpyroCLUT, getSpyroTexelClass, SpyroBlendMode, SpyroTextureData, SpyroVRAM } from "./texture";

export const SPYRO_MOBY_ATTR_STRIDE = 12;
const MOBY_INSTANCE_SIZE = 88;
const METAL_TILE_SIZE = 128;
const MODEL_SLOT_COUNT = 64;
const FRAME_PROGRESS = 64;
const ATLAS_MIN_WIDTH = 256;
const FACE_HIDDEN = 8;
const ANIM_TRIANGLES = [[0, 2, 1]];
const ANIM_QUADS = [[0, 1, 2], [3, 2, 1]];
const SPRITE_QUADS = [[0, 2, 3], [0, 3, 1]];
const SPRITE_CORNERS = [[-1, 1], [1, 1], [-1, -1], [1, -1]];
const SIMPLE_TRIANGLES = [[0, 2, 1]];
const SIMPLE_QUADS = [[0, 2, 1], [1, 2, 3]];
const SIMPLE_LIGHT = [0.35, -0.8, -0.5];
const SIMPLE_LIGHT_LENGTH = 1.0062305898749055;
const SIMPLE_GREY = [128, 128, 128];
const DELTA_TABLE = buildDeltaTable();
const GEM_COLORS: Record<number, number[][]> = {
    83: [[80, 0, 0], [255, 0, 0]], // red
    84: [[0, 80, 0], [0, 255, 0]], // green
    85: [[0, 0, 80], [0, 0, 255]], // blue
    86: [[80, 80, 0], [255, 255, 0]], // yellow
    87: [[80, 0, 80], [255, 0, 255]] // magenta
};
const GEM_CLASS = 1;
const GEM_PARTS: Record<number, number> = { 1: 0, 2: 1, 5: 2, 10: 3, 25: 4 };
const GEM_SHINY_COLORS = [
    [0x000040, 0x2000FF], // red
    [0x104808, 0x20FF00], // green
    [0x480020, 0xFF0080], // purple
    [0x005066, 0x00C0FF], // yellow
    [0x240034, 0x8000C0] // magenta
];
const GEM_HIGH_SCALE = 2032 / 4096;
const GEM_KNEE_STRENGTH = 2032 / 2;
const FLAT_LIT_SCALE = 2 * 127 / 16;
const FLAT_LIT_COLORED_CLASS = 118;
const RENDER_MODE_ENV_MAP = 1;
const RENDER_MODE_FLAT_LIT = 2;
const SHINY_LIGHT_FLAT_LIT = 1;
const SHINY_LIGHT_GEM = 2;

export const enum SpyroShinyMode {
    NONE = -1,
    SPECULAR = 0,
    METAL = 1,
    METAL_POLAR = 2,
    ENV_MAP = 3
}

export interface SpyroMobyShiny {
    mode: SpyroShinyMode;
    light: number;
    base: number[];
    high: number[];
    phase: number;
}

export interface SpyroMobyInstance {
    x: number;
    y: number;
    z: number;
    rotation: number[];
    classId: number;
    animation: number; // animation index to default to
    frame: number; // frame of animation to start at
    shiny: SpyroMobyShiny;
}

export interface SpyroMobyFrame {
    positionIndex: number;
    variantIndex: number;
    start: number;
}

export interface SpyroMobyAnimation {
    meshIndex: number;
    scale: number;
    duration: number;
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

export interface SpyroMobyMesh {
    cornerCount: number;
    indices: number[];
    positions: Float32Array[];
    variants: MobyVariant[];
}

export interface SpyroMobyModel {
    classId: number;
    meshes: SpyroMobyMesh[];
    animations: (SpyroMobyAnimation | null)[];
    texture: SpyroTextureData | null;
}

interface MobyVariant {
    attributes: Uint8Array;
    groups: SpyroMobyDrawGroup[];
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

interface AnimationHeader3 {
    vertexCount: number;
    verts: number;
    streams: number;
}

interface AnimationFrame {
    vertexOffset: number;
    patchOffset: number;
    longCount: number;
}

interface Face {
    isSprite: boolean;
    shiny: boolean;
    doubleSided: boolean;
    hidden: boolean;
    vertices: number[];
    colors: number[];
    spriteSize: number[];
    texture: FaceTexture | null;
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

interface ModelTexture {
    atlas: TextureAtlas | null;
    texture: SpyroTextureData | null;
}

interface DrawGroup {
    textured: boolean;
    sprite: boolean;
    shiny: boolean;
    back: boolean;
    blendMode: SpyroBlendMode;
    indices: number[];
}

class MeshBuilder {
    private cornerStarts: number[] = [];
    private cornerCount = 0;
    private positionKeys = new Map<string, number>();
    private positions: Float32Array[] = [];
    private variantKeys = new Map<number, number>();
    public variantFaces: Face[][] = [];

    constructor(private colors: number[][], private faces: Face[]) {
        for (const face of faces) {
            this.cornerStarts.push(this.cornerCount);
            this.cornerCount += getCornerCount(face);
        }
    }

    public addPositions(key: string, decode: () => number[][]): number {
        let index = this.positionKeys.get(key);
        if (index === undefined) {
            index = this.positions.length;
            this.positions.push(this.buildPositions(decode()));
            this.positionKeys.set(key, index);
        }
        return index;
    }

    public addVariant(key: number, walk: () => Face[]): number {
        let index = this.variantKeys.get(key);
        if (index === undefined) {
            index = this.variantFaces.length;
            this.variantFaces.push(walk());
            this.variantKeys.set(key, index);
        }
        return index;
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
                const texture = face.texture;
                const region = texture !== null ? atlas?.regions.get(getRegionKey(texture)) : undefined;
                for (let k = 0; k < getCornerCount(face); k++) {
                    const corner = start + k;
                    attributes.set(this.colors[face.colors[face.isSprite ? 0 : k]] ?? SIMPLE_GREY, corner * SPYRO_MOBY_ATTR_STRIDE);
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
                } else if (!face.hidden) {
                    const triangles = face.vertices.length === 4 ? ANIM_QUADS : ANIM_TRIANGLES;
                    addTriangles(getGroup(groups, texture !== null, false, face.shiny, false, blendMode), start, triangles, false);
                    if (face.doubleSided) {
                        addTriangles(getGroup(groups, texture !== null, false, face.shiny, face.shiny, blendMode), start, triangles, true);
                    }
                }
            }
            return { attributes, groups: flattenGroups(indices, groups) };
        });
        return { cornerCount: this.cornerCount, indices, positions: this.positions, variants };
    }
}

function signExtend32(value: number, bits: number): number {
    const shift = 32 - bits;
    return (value << shift) >> shift;
}

function buildDeltaTable(): number[] {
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

function readFaceTexture(t0: number, t1: number, t2: number, cornerCount: number, semiTransparent: boolean, maxDepth: number): FaceTexture | null {
    const tpage = t1 >>> 16;
    const depth = (tpage >> 7) & 3;
    if ((tpage & 15) * 64 < 512 || depth > maxDepth) {
        return null;
    }
    const uvs = [t0 & 65535, t1 & 65535, t2 & 65535, t2 >>> 16].slice(0, cornerCount).map((uv) => [uv & 255, uv >> 8]);
    const blendMode = semiTransparent ? (tpage >> 5) & 3 : SpyroBlendMode.OPAQUE;
    return { tpage, clut: t0 >>> 16, uvs, blendMode };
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
        let texture: FaceTexture | null = null;
        if (isSprite || (w0 & 2) !== 0) {
            const cornerCount = isSprite ? 4 : vertices.length;
            texture = readFaceTexture(data.getUint32(offset, true), data.getUint32(offset + 4, true), data.getUint32(offset + 8, true), cornerCount, (w1 & 1) !== 0, 0);
            offset += 12;
        }
        faces.push({ isSprite, shiny: !isQuad && (w0 & 4) !== 0, doubleSided: (w0 & 1) !== 0, hidden: (w0 & FACE_HIDDEN) !== 0, vertices, colors, spriteSize, texture });
    }
    return faces;
}

function walkFaces3(faceList: Uint8Array, isStatic: boolean): Face[] {
    const data = new DataView(faceList.buffer, faceList.byteOffset, faceList.byteLength);
    const faces: Face[] = [];
    const shifts = isStatic ? [21, 14, 7, 0] : [24, 16, 8, 0];
    const mask = isStatic ? 0x7F : 0xFF;
    let offset = 4;
    while (offset < faceList.byteLength) {
        const w0 = data.getUint32(offset, true);
        const w1 = data.getUint32(offset + 4, true);
        offset += 8;
        const vertices = shifts.map((s) => (w0 >>> s) & mask);
        const colors = [24, 17, 10, 3].map((s) => (w1 >>> s) & 0x7F);
        const isTriangle = vertices[2] === vertices[3];
        if (isTriangle) {
            vertices.length = 3;
            colors.length = 3;
        }
        let texture: FaceTexture | null = null;
        if ((w1 >>> 31) !== 0) {
            const t1 = data.getUint32(offset + 4, true);
            texture = readFaceTexture(data.getUint32(offset, true), t1 & 0x7FFFFFFF, data.getUint32(offset + 8, true), vertices.length, (t1 >>> 31) !== 0, 1);
            offset += 12;
        }
        const shiny = isStatic ? (w1 & 2) !== 0 : isTriangle && (w1 & 0x20) !== 0;
        const doubleSided = !isStatic && isTriangle && (w1 & 0x08) !== 0;
        faces.push({ isSprite: false, shiny, doubleSided, hidden: false, vertices, colors, spriteSize: [], texture });
    }
    return faces;
}

function getCornerCount(face: Face): number {
    return face.isSprite ? 4 : face.vertices.length;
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

function decodeTexels(vram: SpyroVRAM, tpage: number, clutWord: number, x0: number, y0: number, width: number, height: number): Uint32Array {
    const depth = (tpage >> 7) & 3;
    const texelsPerWord = 4 >> depth;
    const bits = 4 << depth;
    const pageX = (tpage & 15) * 64 - 512;
    const pageY = ((tpage >> 4) & 1) * 256;
    const clut = getSpyroCLUT(vram, (clutWord & 31) * 16, clutWord >> 6, 1 << bits);
    const texels = new Uint32Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const u = x0 + x;
            const word = vram.getWord(pageX + Math.floor(u / texelsPerWord), pageY + y0 + y);
            texels[y * width + x] = clut[(word >> ((u % texelsPerWord) * bits)) & ((1 << bits) - 1)];
        }
    }
    return texels;
}

function buildModelTexture(faces: Face[], vram: SpyroVRAM): ModelTexture {
    const textures: FaceTexture[] = [];
    for (const face of faces) {
        if (face.texture !== null) {
            textures.push(face.texture);
        }
    }
    const atlas = buildAtlas(textures);
    if (atlas === null) {
        return { atlas, texture: null };
    }
    const texels = new Uint32Array(atlas.width * atlas.height);
    const regionTexels: Uint32Array[] = [];
    for (const region of atlas.regions.values()) {
        const width = region.x1 - region.x0 + 1;
        const height = region.y1 - region.y0 + 1;
        const decoded = decodeTexels(vram, region.tpage, region.clut, region.x0, region.y0, width, height);
        for (let y = 0; y < height; y++) {
            texels.set(decoded.subarray(y * width, (y + 1) * width), (region.atlasY + y) * atlas.width + region.atlasX);
        }
        regionTexels.push(decoded);
    }
    const texture = { width: atlas.width, height: atlas.height, mips: [new Uint8Array(texels.buffer)], texelClasses: getSpyroTexelClass(regionTexels) };
    return { atlas, texture };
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
            z += signExtend32(h >> 11, 5) << header.shortShift;
            x -= signExtend32(h >> 6, 5) << header.shortShift;
            y -= signExtend32(h >> 1, 5) << header.shortShift;
            useShort = (h & 1) !== 0;
        } else {
            const w = data.getUint32(longOffset, true);
            longOffset += 4;
            z = signExtend32(w >>> 21, 11);
            x = signExtend32(w >>> 11, 11);
            y = signExtend32(w, 12) * 2;
            useShort = (w & 1) !== 0;
        }
        vertices[i] = [x, -y, -z];
    }
    return vertices;
}

function patchFaceList(data: DataView, base: number, faceList: Uint8Array, patchOffset: number): Uint8Array {
    if (patchOffset === 0) {
        return faceList;
    }
    const patched = faceList.slice();
    let offset = base + patchOffset * 4;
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

function readAnimatedModel(data: DataView, offset: number, classId: number, vram: SpyroVRAM): SpyroMobyModel {
    const animationCount = data.getInt32(offset, true);
    const base = offset + data.getUint32(offset + 52, true);
    const meshKeys = new Map<string, number>();
    const builders: MeshBuilder[] = [];
    const faceLists: Uint8Array[] = [];
    const animations: (SpyroMobyAnimation | null)[] = [];
    for (let i = 0; i < animationCount; i++) {
        const animationOffset = data.getUint32(offset + 56 + i * 4, true);
        if (animationOffset === 4294967295) {
            animations.push(null);
            continue;
        }
        const header = {
            frameCount: data.getUint16(offset + animationOffset, true),
            colorCount: data.getUint16(offset + animationOffset + 2, true),
            isSpyroAnimation: data.getUint8(offset + animationOffset + 4) !== 0,
            scale: data.getUint8(offset + animationOffset + 5),
            shortShift: data.getUint8(offset + animationOffset + 6) + 1,
            vertexCount: data.getUint8(offset + animationOffset + 8),
            progressPerTick: data.getUint8(offset + animationOffset + 12),
            faces: data.getUint32(offset + animationOffset + 20, true),
            colors: data.getUint32(offset + animationOffset + 24, true)
        };
        if (header.isSpyroAnimation) {
            animations.push(null);
            continue;
        }
        const meshKey = `${header.faces}_${header.colors}_${header.vertexCount}`;
        let meshIndex = meshKeys.get(meshKey);
        if (meshIndex === undefined) {
            meshIndex = builders.length;
            const faceList = new Uint8Array(data.buffer, data.byteOffset + base + header.faces, data.getUint32(base + header.faces, true) + 4).slice();
            builders.push(new MeshBuilder(readSpyroColors(data, base + header.colors, header.colorCount), walkFaces(faceList)));
            faceLists.push(faceList);
            meshKeys.set(meshKey, meshIndex);
        }
        const builder = builders[meshIndex];
        const faceList = faceLists[meshIndex];
        const frameDuration = FRAME_PROGRESS / (header.progressPerTick || 32);
        const frames: SpyroMobyFrame[] = Array(header.frameCount);
        let frameOffset = offset + animationOffset + 36;
        for (let j = 0; j < header.frameCount; j++, frameOffset += 8) {
            const frame = {
                vertexOffset: data.getUint32(frameOffset, true) & 2097151,
                patchOffset: data.getUint16(frameOffset + 4, true),
                longCount: data.getUint8(frameOffset + 7)
            };
            frames[j] = {
                positionIndex: builder.addPositions(`${frame.vertexOffset}_${header.shortShift}`, () => decodeVertices(data, base, header, frame)),
                variantIndex: builder.addVariant(frame.patchOffset, () => walkFaces(patchFaceList(data, base, faceList, frame.patchOffset))),
                start: j * frameDuration
            };
        }
        animations.push({ meshIndex, scale: (1 << header.scale) / 16, duration: header.frameCount * frameDuration, frames });
    }

    const { atlas, texture } = buildModelTexture(builders.flatMap((builder) => builder.variantFaces.flat()), vram);
    return { classId, meshes: builders.map((builder) => builder.build(atlas)), animations, texture };
}

function decodeVertices3(data: DataView, base: number, header: AnimationHeader3, w0: number): number[][] {
    let longOffset = base + header.verts;
    let shortOffset = base + header.streams + (w0 & 0xFFFF) * 2;
    let byteOffset = shortOffset + ((w0 >>> 16) & 0x1FF) * 2;
    let useShort = ((w0 >>> 25) & 1) !== 0;
    const vertices: number[][] = Array(header.vertexCount);
    let x = 0, y = 0, z = 0;
    for (let i = 0; i < header.vertexCount; i++, longOffset += 4) {
        const w = data.getUint32(longOffset, true);
        if (!useShort) {
            const b = data.getUint8(byteOffset++);
            useShort = (b & 1) !== 0;
            const t = (w + DELTA_TABLE[b >> 1]) >>> 0;
            z += signExtend32(t >>> 21, 11);
            x -= signExtend32(t >>> 10, 11);
            y -= signExtend32(t, 10) * 2;
        } else {
            const h = data.getInt16(shortOffset, true);
            shortOffset += 2;
            useShort = (h & 1) !== 0;
            if ((h & 2) === 0) {
                z += (h >> 9) + signExtend32(w >>> 21, 11);
                x -= signExtend32(h >> 4, 7) + signExtend32(w >>> 10, 11);
                y -= signExtend32(h >> 1, 5) * 4 + signExtend32(w, 10) * 2;
            } else {
                const h2 = data.getInt16(shortOffset, true);
                shortOffset += 2;
                y = signExtend32(h & 0xFFC, 12);
                z = h2 >> 5;
                x = (signExtend32(h2, 6) << 5) | ((h & 0xF000) >> 11);
            }
        }
        vertices[i] = [x, -y, -z];
    }
    return vertices;
}

function readAnimatedModel3(data: DataView, offset: number, classId: number, vram: SpyroVRAM): SpyroMobyModel {
    const animationCount = data.getInt32(offset, true);
    const base = offset + data.getUint32(offset + 56, true);
    const meshKeys = new Map<string, number>();
    const builders: MeshBuilder[] = [];
    const meshFaces: Face[][] = [];
    const animations: (SpyroMobyAnimation | null)[] = [];
    for (let i = 0; i < animationCount; i++) {
        const animationOffset = data.getUint32(offset + 60 + i * 4, true);
        if (animationOffset === 4294967295) {
            animations.push(null);
            continue;
        }
        const header = {
            frameCount: data.getUint8(offset + animationOffset),
            colorCount: data.getUint8(offset + animationOffset + 1),
            vertexShift: data.getUint8(offset + animationOffset + 2),
            vertexCount: data.getUint8(offset + animationOffset + 4),
            verts: data.getUint32(offset + animationOffset + 12, true),
            faces: data.getUint32(offset + animationOffset + 16, true),
            colors: data.getUint32(offset + animationOffset + 20, true),
            streams: data.getUint32(offset + animationOffset + 32, true)
        };
        const meshKey = `${header.faces}_${header.colors}_${header.vertexCount}`;
        let meshIndex = meshKeys.get(meshKey);
        if (meshIndex === undefined) {
            meshIndex = builders.length;
            const faceList = new Uint8Array(data.buffer, data.byteOffset + base + header.faces, data.getUint32(base + header.faces, true) + 4);
            const faces = walkFaces3(faceList, false);
            builders.push(new MeshBuilder(readSpyroColors(data, base + header.colors, header.colorCount), faces));
            meshFaces.push(faces);
            meshKeys.set(meshKey, meshIndex);
        }
        const builder = builders[meshIndex];
        const faces = meshFaces[meshIndex];
        const variantIndex = builder.addVariant(0, () => faces);
        const frames: SpyroMobyFrame[] = Array(header.frameCount);
        let frameOffset = offset + animationOffset + 36;
        let start = 0;
        for (let j = 0; j < header.frameCount; j++, frameOffset += 8) {
            const w0 = data.getUint32(frameOffset, true);
            const w1 = data.getUint32(frameOffset + 4, true);
            const positionIndex = builder.addPositions(`${header.verts}_${header.streams}_${w0 & 0x3FFFFFF}`, () => decodeVertices3(data, base, header, w0));
            frames[j] = { positionIndex, variantIndex, start };
            start += (((w1 >>> 9) & 15) + 1) / 2;
        }
        animations.push({ meshIndex, scale: (1 << header.vertexShift) / 16, duration: start, frames });
    }

    const { atlas, texture } = buildModelTexture(builders.flatMap((builder) => builder.variantFaces.flat()), vram);
    return { classId, meshes: builders.map((builder) => builder.build(atlas)), animations, texture };
}

function readStaticModel(data: DataView, offset: number, classId: number, vram: SpyroVRAM): SpyroMobyModel {
    const partCount = -data.getInt32(offset, true);
    const base = offset + data.getUint32(offset + 16, true);
    const builders: MeshBuilder[] = [];
    const animations: SpyroMobyAnimation[] = [];
    for (let i = 0; i < partCount; i++) {
        const part = offset + data.getUint32(offset + 20 + i * 4, true);
        const faceOffset = base + data.getUint16(part + 8, true);
        const faceList = new Uint8Array(data.buffer, data.byteOffset + faceOffset, data.getUint32(faceOffset, true) + 4);
        const faces = walkFaces3(faceList, true);
        const builder = new MeshBuilder(readSpyroColors(data, base + data.getUint16(part + 10, true), data.getUint8(part)), faces);

        // vertices (4)
        const vertices: number[][] = Array(data.getUint8(part + 1));
        for (let j = 0; j < vertices.length; j++) {
            const w = data.getUint32(part + 16 + j * 4, true);
            vertices[j] = [signExtend32(w >>> 10, 11), -signExtend32(w, 10) * 2, -signExtend32(w >>> 21, 11) * 2];
        }

        const frame = { positionIndex: builder.addPositions("", () => vertices), variantIndex: builder.addVariant(0, () => faces), start: 0 };
        animations.push({ meshIndex: i, scale: 1 / 16, duration: 1, frames: [frame] });
        builders.push(builder);
    }

    const { atlas, texture } = buildModelTexture(builders.flatMap((builder) => builder.variantFaces.flat()), vram);
    return { classId, meshes: builders.map((builder) => builder.build(atlas)), animations, texture };
}

function computeSimpleFaceColor(normal: number[], gemColors: number[][] | undefined, specular: boolean): number[] {
    const dot = normal[0] * SIMPLE_LIGHT[0] + normal[1] * SIMPLE_LIGHT[1] + normal[2] * SIMPLE_LIGHT[2];
    const length = Math.sqrt(normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]);
    const light = Math.max(0, dot / (length || 1) / SIMPLE_LIGHT_LENGTH);
    if (specular && gemColors !== undefined) {
        const [dark, bright] = gemColors;
        return [0, 1, 2].map((i) => Math.min(255, Math.floor(dark[i] + bright[i] * light)));
    }
    return SIMPLE_GREY.map((c) => Math.min(255, Math.floor(c * (0.45 + 0.9 * light))));
}

function readSimpleModel(data: DataView, offset: number, classId: number): SpyroMobyModel {
    const vertexCount = data.getUint8(offset);
    const faceCount = data.getUint8(offset + 1);
    const vertexOffset = offset + (data.getUint32(offset + 4, true) & 2147483647);
    const colorOffset = offset + (data.getUint32(offset + 8, true) & 2147483647);
    let faceOffset = offset + (data.getUint32(offset + 12, true) & 2147483647);
    const isVertexLit = vertexOffset !== offset + 16;
    const colors = readSpyroColors(data, colorOffset, (faceOffset - colorOffset) / 4);
    const gemColors = GEM_COLORS[classId];

    // vertices (3)
    const vertices: number[][] = Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) {
        const o = vertexOffset + i * 3;
        const w = data.getUint8(o) | (data.getUint8(o + 1) << 8) | (data.getUint8(o + 2) << 16);
        vertices[i] = [signExtend32(w >> 7, 9), -signExtend32(w >> 15, 9), -signExtend32(w, 8) * 2];
    }

    // faces (8)
    const positions: number[] = [];
    const attributes: number[] = [];
    const group: DrawGroup = { textured: false, sprite: false, shiny: false, back: false, blendMode: SpyroBlendMode.OPAQUE, indices: [] };
    for (let i = 0; i < faceCount; i++, faceOffset += 8) {
        const w0 = data.getUint32(faceOffset, true);
        const w1 = data.getUint32(faceOffset + 4, true);
        const v = [23, 16, 9, 2].map((s) => (w0 >>> s) & 127);
        let c: number[][];
        if ((w0 & 1) !== 0) {
            const normal = [signExtend32(w1 >>> 16, 8), signExtend32(w1 >>> 8, 8), signExtend32(w1 >>> 24, 8)];
            c = Array(4).fill(computeSimpleFaceColor(normal, gemColors, (w0 & 2) !== 0));
        } else if (isVertexLit) {
            c = [SIMPLE_GREY, SIMPLE_GREY, SIMPLE_GREY, SIMPLE_GREY];
        } else {
            c = [23, 16, 9, 2].map((s) => colors[(w1 >>> s) & 127]);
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
    const animation = { meshIndex: 0, scale: 2 / 16, duration: FRAME_PROGRESS / 32, frames: [{ positionIndex: 0, variantIndex: 0, start: 0 }] };
    return { classId, meshes: [mesh], animations: [animation], texture: null };
}

function getDefaultShiny(): SpyroMobyShiny {
    return { mode: SpyroShinyMode.NONE, light: 0, base: [0, 0, 0], high: [0, 0, 0, 0], phase: 0 };
}

function splitColor(color: number): number[] {
    return [color & 0xFF, (color >> 8) & 0xFF, (color >> 16) & 0xFF];
}

function readShiny(view: DataView, offs: number): SpyroMobyShiny {
    const shiny = getDefaultShiny();
    if ((view.getUint8(offs + 75) & 0x80) === 0) {
        return shiny;
    }
    const type = view.getUint8(offs + 79);
    const w = view.getUint32(offs + 76, true) & 0xFFFFFF;
    if (type === SpyroShinyMode.SPECULAR) {
        const high = 4 * ((w >> 18) & 63);
        shiny.mode = type;
        shiny.base = [(w >> 10) & 0xFF, (w >> 4) & 0xFF, (w << 2) & 0xFC];
        shiny.high = [high, high, high, 0];
    } else if (type <= SpyroShinyMode.METAL_POLAR) {
        shiny.mode = type;
        shiny.phase = w & 0x1FF;
    }
    return shiny;
}

function createGemShiny(part: number): SpyroMobyShiny {
    const [base, high] = GEM_SHINY_COLORS[part];
    const shiny = getDefaultShiny();
    shiny.mode = SpyroShinyMode.SPECULAR;
    shiny.light = SHINY_LIGHT_GEM;
    shiny.base = splitColor(base);
    shiny.high = [...splitColor(high).map((c) => c * GEM_HIGH_SCALE), GEM_KNEE_STRENGTH];
    return shiny;
}

function readShiny3(view: DataView, offs: number, classId: number): SpyroMobyShiny {
    const shiny = getDefaultShiny();
    const w = view.getUint32(offs + 84, true);
    const mode = (w >>> 28) & 7;
    if (mode === RENDER_MODE_ENV_MAP) {
        shiny.mode = SpyroShinyMode.ENV_MAP;
    } else if (mode === RENDER_MODE_FLAT_LIT && classId !== FLAT_LIT_COLORED_CLASS) {
        const high = ((w >>> 24) & 15) * FLAT_LIT_SCALE;
        shiny.mode = SpyroShinyMode.SPECULAR;
        shiny.light = SHINY_LIGHT_FLAT_LIT;
        shiny.base = splitColor(w);
        shiny.high = [high, high, high, 0];
    }
    return shiny;
}

export function buildSpyroMobyModels(file: ArrayBufferSlice, vram: SpyroVRAM, gameNumber: number): Map<number, SpyroMobyModel> {
    const data = file.createDataView();
    const models = new Map<number, SpyroMobyModel>();
    const isGame1 = gameNumber === 1;
    const tableOffset = isGame1 ? 80 : 160;
    const classOffset = isGame1 ? 336 : 416;
    for (let i = 0; i < MODEL_SLOT_COUNT; i++) {
        const offset = data.getInt32(tableOffset + i * 4, true);
        const classId = data.getUint16(classOffset + i * 2, true);
        if (offset <= 0 || (!isGame1 && i > 0 && classId === 0)) {
            break;
        }
        if (i === 0) {
            continue;
        }
        const isStatic = data.getInt32(offset, true) < 0;
        if (isGame1) {
            models.set(classId, isStatic ? readSimpleModel(data, offset, classId) : readAnimatedModel(data, offset, classId, vram));
        } else {
            models.set(classId, isStatic ? readStaticModel(data, offset, classId, vram) : readAnimatedModel3(data, offset, classId, vram));
        }
    }
    return models;
}

export function buildSpyroSharedMobyModels(sharedFile: ArrayBufferSlice): Map<number, SpyroMobyModel> {
    const data = sharedFile.createDataView();
    const models = new Map<number, SpyroMobyModel>();
    for (let i = 0; i < MODEL_SLOT_COUNT; i++) {
        const offset = data.getUint32(4 + i * 8, true);
        if (offset === 0) {
            break;
        }
        const classId = data.getUint32(8 + i * 8, true);
        if (data.getInt32(offset, true) < 0) {
            models.set(classId, readSimpleModel(data, offset, classId));
        }
    }
    return models;
}

export function parseSpyroMetalTexture(file: ArrayBufferSlice, vram: SpyroVRAM, gameNumber: number): SpyroTextureData | null {
    const data = file.createDataView();
    const scene = data.getUint32(24, true);
    let tpage, clutWord;
    if (gameNumber === 1) {
        clutWord = data.getUint16(scene + 130, true);
        tpage = data.getUint16(scene + 134, true);
    } else {
        const word = data.getUint32(scene + 20, true);
        tpage = word & 0xFFFF;
        clutWord = word >>> 16;
    }
    if (tpage === 0) {
        return null;
    }
    const texels = decodeTexels(vram, tpage, clutWord, 0, 0, METAL_TILE_SIZE, METAL_TILE_SIZE);
    return { width: METAL_TILE_SIZE, height: METAL_TILE_SIZE, mips: [new Uint8Array(texels.buffer)], texelClasses: getSpyroTexelClass([texels]) };
}

export function buildSpyroMobyInstances(data: ArrayBufferSlice, gameNumber: number): SpyroMobyInstance[] {
    if (data.byteLength < 92) {
        return [];
    }

    const view = data.createDataView();
    const count = view.getUint32(0, true);
    const instances: SpyroMobyInstance[] = Array(count);
    for (let i = 0, offs = 4; i < count; i++, offs += MOBY_INSTANCE_SIZE) {
        const classId = gameNumber === 2 ? view.getUint8(offs + 54) : view.getInt16(offs + 54, true);
        const instance: SpyroMobyInstance = {
            x: view.getInt32(offs + 12, true) * SPYRO_POSITION_SCALE,
            y: view.getInt32(offs + 16, true) * SPYRO_POSITION_SCALE,
            z: view.getInt32(offs + 20, true) * SPYRO_POSITION_SCALE,
            rotation: [0, 0, view.getInt8(offs + 70)],
            classId,
            animation: view.getUint8(offs + 60),
            frame: view.getUint8(offs + 62),
            shiny: getDefaultShiny()
        };
        if (gameNumber === 1) {
            instance.shiny = readShiny(view, offs);
        } else if (gameNumber === 3) {
            instance.rotation = [view.getInt8(offs + 68), view.getInt8(offs + 69), view.getUint8(offs + 70)];
            if (classId === GEM_CLASS) {
                instance.animation = GEM_PARTS[view.getUint8(offs + 80)] ?? 0;
                instance.shiny = createGemShiny(instance.animation);
            } else {
                instance.shiny = readShiny3(view, offs, classId);
            }
        }
        instances[i] = instance;
    }

    return instances;
}
