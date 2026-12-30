import ArrayBufferSlice from "../../ArrayBufferSlice";
import { parseColors, SPYRO_POSITION_SCALE, SpyroModelTable, SpyroReflection } from "../bin";
import { decodeAtlas, SpyroTextureData, SpyroVRAM, SpyroTextureAtlasRegion } from "../texture";
import { unpackPage, SpyroBlendMode, VRAM_IMAGE_X } from "./texture";

export const enum SpyroShinyMode {
    NONE = -1,
    SPECULAR = 0,
    METAL = 1,
    METAL_POLAR = 2,
    ENV_MAP = 3
}

export interface SpyroMobyInstance {
    x: number;
    y: number;
    z: number;
    rotation: number[];
    scale: number;
    classId: number;
    animation: number;
    frame: number;
    hidden: boolean;
    difficulties: number;
    shiny: Shiny;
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
    secondPair: boolean;
    material: boolean;
    blendMode: SpyroBlendMode;
    offset: number;
    count: number;
}

interface MobyVariant {
    colors: Uint8Array;
    uvs: Float32Array;
    spriteOffsets: Int16Array;
    groups: SpyroMobyDrawGroup[];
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
    colorPairs: boolean;
}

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

enum RenderMode {
    ENV_MAP = 1,
    FLAT_LIT = 2
}

interface Shiny {
    mode: SpyroShinyMode;
    light: number;
    base: number[];
    high: number[];
    base2: number[];
    high2: number[];
    material: number[];
}

interface FaceTexture {
    tpage: number;
    clut: number;
    uvs: number[][];
    blendMode: SpyroBlendMode;
}

interface Face {
    face: ModelFace;
    texture: FaceTexture | null;
}

interface TextureAtlas {
    width: number;
    height: number;
    regions: Map<number, SpyroTextureAtlasRegion>;
}

interface DrawGroup {
    textured: boolean;
    sprite: boolean;
    shiny: boolean;
    back: boolean;
    secondPair: boolean;
    material: boolean;
    blendMode: SpyroBlendMode;
    indices: number[];
}

type DrawGroupKey = Omit<DrawGroup, "indices">;

interface TextureWords {
    clut: number;
    page: number;
    uvs: number[][];
}

interface ModelFace {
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

interface Frame {
    vertices: number[][];
    faces: ModelFace[];
    duration: number;
}

interface Animation {
    meshKey: string;
    shift: number;
    speed: number;
    colors: number[][];
    faceList: ModelFace[];
    frames: Frame[];
}

const S2_STATIC_FLAG_FIRST_PAIR = 1;
const S2_STATIC_FLAG_NORMAL = 2;
const S1_STATIC_FLAG_NORMAL = 1;
const S1_STATIC_FLAG_PAIR = 2;
const S1_STATIC_VERTICES = 0x10;
const FRAME_PROGRESS = 64;
const DEFAULT_SPEED = 32;
const PAIR_HIGH_SCALE = 2032 / 4096;
const PAIR_KNEE_STRENGTH = 2032 / 2;
const ANIM_TRIANGLES = [[0, 2, 1]];
const ANIM_QUADS = [[0, 1, 2], [3, 2, 1]];
const SPRITE_QUADS = [[0, 2, 3], [0, 3, 1]];
const SPRITE_CORNERS = [[-1, 1], [1, 1], [-1, -1], [1, -1]];
const STATIC_TRIANGLES = [[0, 2, 1]];
const STATIC_QUADS = [[0, 2, 1], [1, 2, 3]];
const GREY = [128, 128, 128];
const GEM_PARTS: Record<number, number> = { 1: 0, 2: 1, 5: 2, 10: 3, 25: 4 };
const COLOR_PAIRS = [
    [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]],
    [[64, 0, 0], [255, 0, 32], [64, 64, 80], [128, 128, 160]],
    [[8, 72, 16], [0, 255, 32], [64, 64, 0], [160, 160, 0]],
    [[32, 0, 72], [128, 0, 255], [0, 192, 64], [0, 255, 128]],
    [[102, 80, 0], [255, 192, 0], [80, 64, 0], [192, 160, 0]],
    [[52, 0, 36], [192, 0, 128], [80, 64, 0], [192, 160, 0]],
    [[72, 56, 0], [255, 96, 32], [80, 64, 0], [192, 160, 0]],
    [[224, 224, 224], [16, 16, 16], [16, 16, 16], [16, 16, 16]],
    [[0, 0, 80], [32, 32, 255], [80, 64, 0], [192, 160, 0]]
];
const COLOR_PAIRS_S1 = [
    [[0, 0, 0], [0, 0, 0]],
    [[80, 0, 0], [255, 0, 0]],
    [[0, 80, 0], [0, 255, 0]],
    [[0, 0, 80], [0, 0, 255]],
    [[80, 80, 0], [255, 255, 0]],
    [[80, 0, 80], [255, 0, 255]]
];
const MATERIALS_S1 = [
    [128, 128, 128, 0, 0], [96, 96, 96, 10, 0], [96, 96, 0, 10, 0], [0, 0, 0, 0, 0], [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0], [0, 0, 0, 0, 0], [96, 96, 96, 0, 4], [96, 0, 0, 10, 0], [0, 96, 0, 10, 0],
    [0, 0, 96, 10, 0], [96, 96, 0, 10, 0], [80, 80, 96, 10, 0], [96, 0, 0, 10, 12], [32, 96, 32, 10, 0],
    [0, 0, 96, 10, 12], [96, 96, 0, 10, 12], [80, 80, 96, 10, 12], [96, 0, 0, 10, 10], [0, 96, 0, 10, 10],
    [0, 0, 96, 10, 10], [96, 96, 0, 10, 10], [80, 80, 96, 10, 10], [64, 0, 96, 10, 0]
];
const CORRECTION_TABLE: number[] = []; // need to check this again
for (let a = 0; a < 5; a++) {
    for (let b = 0; b < 5; b++) {
        for (let c = 0; c < 5; c++) {
            CORRECTION_TABLE.push(((((c - 2) * 6) & 0x7FF) << 21 | (((b - 2) * 6) & 0x7FF) << 10 | (((a - 2) * 3) & 0x3FF)) >>> 0);
        }
    }
}

class MeshBuilder {
    private cornerStarts: number[] = [];
    private cornerCount = 0;
    private positionIndices = new Map<number[][], number>();
    private positions: Float32Array[] = [];
    private variantIndices = new Map<ModelFace[], number>();
    public variantFaces: Face[][] = [];

    constructor(private colors: number[][], private faces: ModelFace[], private maxDepth: number) {
        for (const face of faces) {
            this.cornerStarts.push(this.cornerCount);
            this.cornerCount += getCornerCount(face);
        }
    }

    public addPositions(vertices: number[][]): number {
        let index = this.positionIndices.get(vertices);
        if (index === undefined) {
            index = this.positions.length;
            this.positions.push(this.buildPositions(vertices));
            this.positionIndices.set(vertices, index);
        }
        return index;
    }

    public addVariant(faces: ModelFace[]): number {
        let index = this.variantIndices.get(faces);
        if (index === undefined) {
            index = this.variantFaces.length;
            this.variantFaces.push(faces.map((face) => ({ face, texture: this.getFaceTexture(face, this.maxDepth) })));
            this.variantIndices.set(faces, index);
        }
        return index;
    }

    private getFaceTexture(face: ModelFace, maxDepth: number): FaceTexture | null {
        const words = face.texture;
        if (words === null) {
            return null;
        }
        const page = unpackPage(words.page);
        if (page.x < VRAM_IMAGE_X || page.bitDepth > maxDepth) {
            return null;
        }
        const blendMode = face.translucent ? page.blendMode : SpyroBlendMode.OPAQUE;
        return { tpage: words.page, clut: words.clut, uvs: words.uvs, blendMode };
    }

    private buildPositions(vertices: number[][]): Float32Array {
        const positions = new Float32Array(this.cornerCount * 3);
        for (let i = 0; i < this.faces.length; i++) {
            const face = this.faces[i];
            for (let k = 0; k < getCornerCount(face); k++) {
                const [x, y, z] = vertices[face.vertices[face.sprite ? 0 : k]];
                positions.set([x, -y, -z], (this.cornerStarts[i] + k) * 3);
            }
        }
        return positions;
    }

    public build(atlas: TextureAtlas | null): SpyroMobyMesh {
        const cornerCount = this.cornerCount;
        const indices: number[] = [];
        const variants = this.variantFaces.map((faces): MobyVariant => {
            const colors = new Uint8Array(cornerCount * 3);
            const uvs = new Float32Array(cornerCount * 2);
            const spriteOffsets = new Int16Array(cornerCount * 2);
            const groups = new Map<string, DrawGroup>();
            for (let i = 0; i < faces.length; i++) {
                const { face, texture } = faces[i];
                const start = this.cornerStarts[i];
                const region = texture !== null ? atlas?.regions.get(getRegionKey(texture)) : undefined;
                for (let k = 0; k < getCornerCount(face); k++) {
                    const corner = start + k;
                    colors.set(this.colors[face.colors[face.sprite ? 0 : k]] ?? GREY, corner * 3);
                    if (texture !== null && region !== undefined) {
                        const [u, v] = texture.uvs[k];
                        uvs[corner * 2] = u - region.x0 + region.atlasX + 0.5;
                        uvs[corner * 2 + 1] = v - region.y0 + region.atlasY + 0.5;
                    }
                    if (face.sprite) {
                        spriteOffsets[corner * 2] = SPRITE_CORNERS[k][0] * face.spriteSize[0];
                        spriteOffsets[corner * 2 + 1] = SPRITE_CORNERS[k][1] * face.spriteSize[1];
                    }
                }
                const blendMode = texture?.blendMode ?? SpyroBlendMode.OPAQUE;
                const key = { textured: texture !== null, sprite: face.sprite, shiny: face.shine, back: false, secondPair: face.secondPair, material: false, blendMode };
                if (face.sprite) {
                    addTriangles(getGroup(groups, { ...key, shiny: false }), start, SPRITE_QUADS, false);
                } else if (!face.hidden) {
                    const triangles = face.vertices.length === 4 ? ANIM_QUADS : ANIM_TRIANGLES;
                    addTriangles(getGroup(groups, key), start, triangles, false);
                    if (face.doubleSided) {
                        addTriangles(getGroup(groups, { ...key, back: face.shine }), start, triangles, true);
                    }
                }
            }
            return { colors, uvs, spriteOffsets, groups: flattenGroups(indices, groups) };
        });
        return { cornerCount, indices, positions: this.positions, variants };
    }
}

function signExtend32(value: number, bits: number): number {
    return (value << (32 - bits)) >> (32 - bits);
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

function parseFaces1(faceList: Uint8Array): ModelFace[] {
    const data = new DataView(faceList.buffer, faceList.byteOffset, faceList.byteLength);
    const faces: ModelFace[] = [];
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

function parseFaces2(faceList: Uint8Array, isStatic: boolean): ModelFace[] {
    const data = new DataView(faceList.buffer, faceList.byteOffset, faceList.byteLength);
    const faces: ModelFace[] = [];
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

function getRegionKey(texture: FaceTexture): number {
    return texture.tpage * 65536 + texture.clut;
}

function getCornerCount(face: ModelFace): number {
    return face.sprite ? 4 : face.vertices.length;
}

function flattenGroups(indices: number[], groups: Map<string, DrawGroup>): SpyroMobyDrawGroup[] {
    return [...groups.values()].map(({ textured, sprite, shiny, back, secondPair, material, blendMode, indices: groupIndices }) => {
        const offset = indices.length;
        for (const index of groupIndices) {
            indices.push(index);
        }
        return { textured, sprite, shiny, back, secondPair, material, blendMode, offset, count: groupIndices.length };
    });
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

function getGroup(groups: Map<string, DrawGroup>, key: DrawGroupKey): DrawGroup {
    const { textured, sprite, shiny, back, secondPair, material, blendMode } = key;
    const id = `${textured}_${sprite}_${shiny}_${back}_${secondPair}_${material}_${blendMode}`;
    let group = groups.get(id);
    if (group === undefined) {
        group = { ...key, indices: [] };
        groups.set(id, group);
    }
    return group;
}

function getDefaultShiny(): Shiny {
    return { mode: SpyroShinyMode.NONE, light: 0, base: [0, 0, 0], high: [0, 0, 0, 0], base2: [0, 0, 0], high2: [0, 0, 0, 0], material: [0, 0, 0, 0, 0] };
}

function getPairShiny(index: number): Shiny {
    const shiny = getDefaultShiny();
    if (index >= COLOR_PAIRS.length) {
        return shiny;
    }
    const [base, high, base2, high2] = COLOR_PAIRS[index];
    shiny.mode = SpyroShinyMode.SPECULAR;
    shiny.light = 2;
    shiny.base = base;
    shiny.high = [...high.map((c) => c * PAIR_HIGH_SCALE), PAIR_KNEE_STRENGTH];
    shiny.base2 = base2;
    shiny.high2 = [...high2.map((c) => c * PAIR_HIGH_SCALE), PAIR_KNEE_STRENGTH];
    return shiny;
}

function buildAtlas(textures: FaceTexture[]): TextureAtlas | null {
    const regions = new Map<number, SpyroTextureAtlasRegion>();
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
    const width = Math.max(256, ...sorted.map((r) => r.x1 - r.x0 + 1));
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

function buildMeshes(classId: number, builders: MeshBuilder[], animations: (SpyroMobyAnimation | null)[], vram: SpyroVRAM | null, colorPairs: boolean): SpyroMobyModel {
    const textures: FaceTexture[] = [];
    for (const builder of builders) {
        for (const faces of builder.variantFaces) {
            for (const face of faces) {
                if (face.texture !== null) {
                    textures.push(face.texture);
                }
            }
        }
    }
    const atlas = buildAtlas(textures);
    const texture = atlas !== null && vram !== null ? decodeAtlas(vram, atlas.width, atlas.height, atlas.regions.values()) : null;
    return { classId, meshes: builders.map((builder) => builder.build(atlas)), animations, texture, colorPairs };
}

function buildAnimatedModel(classId: number, animations: (Animation | null)[], vram: SpyroVRAM | null, gameNumber: number): SpyroMobyModel {
    const meshIndices = new Map<string, number>();
    const builders: MeshBuilder[] = [];
    const maxDepth = gameNumber === 1 ? 0 : 1;
    const mobyAnimations = animations.map((animation): SpyroMobyAnimation | null => {
        if (animation === null) {
            return null;
        }
        let meshIndex = meshIndices.get(animation.meshKey);
        if (meshIndex === undefined) {
            meshIndex = builders.length;
            builders.push(new MeshBuilder(animation.colors, animation.faceList, maxDepth));
            meshIndices.set(animation.meshKey, meshIndex);
        }
        const builder = builders[meshIndex];
        const frameDuration = FRAME_PROGRESS / (animation.speed || DEFAULT_SPEED);
        let start = 0;
        const frames = animation.frames.map((frame, j): SpyroMobyFrame => {
            const positionIndex = builder.addPositions(frame.vertices);
            const variantIndex = builder.addVariant(frame.faces);
            if (gameNumber === 1) {
                return { positionIndex, variantIndex, start: j * frameDuration };
            }
            const result = { positionIndex, variantIndex, start };
            start += (frame.duration + 1) / 2;
            return result;
        });
        const duration = gameNumber === 1 ? frames.length * frameDuration : start;
        return { meshIndex, scale: (1 << animation.shift) / 16, duration, frames };
    });
    return buildMeshes(classId, builders, mobyAnimations, vram, false);
}

function parseAnimations1(data: DataView, offset: number): (Animation | null)[] {
    const count = data.getInt32(offset, true);
    const base = offset + data.getUint32(offset + 0x34, true);
    const faceLists = new Map<string, ModelFace[]>();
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
        animations.push({ meshKey: `${faces}_${colorTable}_${high}`, shift, speed, colors: parseColors(data, base + colorTable, colorCount), faceList: readPatched(0), frames });
    }
    return animations;
}

function parseAnimations2(data: DataView, offset: number): (Animation | null)[] {
    const count = data.getInt32(offset, true);
    const patchTable = offset + data.getUint32(offset + 0x34, true);
    const base = offset + data.getUint32(offset + 0x38, true);
    const faceLists = new Map<string, ModelFace[]>();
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
        animations.push({ meshKey: `${faces}_${colorTable}_${high}`, shift, speed: 0, colors: parseColors(data, base + colorTable, colorCount), faceList, frames });
    }
    return animations;
}

function parseStaticModel1(data: DataView, offset: number, classId: number): SpyroMobyModel {
    const vertexCount = data.getUint8(offset);
    const faceCount = data.getUint8(offset + 0x01);
    const vertexOffset = offset + (data.getUint32(offset + 0x04, true) & 0x7FFFFFFF);
    const colorOffset = offset + (data.getUint32(offset + 0x08, true) & 0x7FFFFFFF);
    let faceOffset = offset + (data.getUint32(offset + 0x0C, true) & 0x7FFFFFFF);
    const hasNormals = vertexOffset !== offset + S1_STATIC_VERTICES;
    const modelColors = parseColors(data, colorOffset, (faceOffset - colorOffset) / 4);
    const vertices: number[][] = Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) {
        const o = vertexOffset + i * 3;
        const w = data.getUint8(o) | (data.getUint8(o + 1) << 8) | (data.getUint8(o + 2) << 16);
        vertices[i] = [signExtend32(w >> 7, 9) * 2, signExtend32(w >> 15, 9) * 2, signExtend32(w, 8) * 4];
    }

    const positions: number[] = [];
    const colors: number[] = [];
    const groups = new Map<string, DrawGroup>();
    const key = { textured: false, sprite: false, shiny: false, back: false, secondPair: false, material: false, blendMode: SpyroBlendMode.OPAQUE };
    let colorPairs = hasNormals;
    for (let i = 0; i < faceCount; i++, faceOffset += 8) {
        const w0 = data.getUint32(faceOffset, true);
        const w1 = data.getUint32(faceOffset + 4, true);
        const hasNormal = (w0 & S1_STATIC_FLAG_NORMAL) !== 0;
        colorPairs ||= hasNormal;
        const pair = hasNormal && (w0 & S1_STATIC_FLAG_PAIR) !== 0;
        const material = !pair && (hasNormal || hasNormals);
        const faceVertices = [23, 16, 9, 2].map((s) => (w0 >>> s) & 0x7F);
        const c = pair || material ? [GREY, GREY, GREY, GREY] : [23, 16, 9, 2].map((s) => modelColors[(w1 >>> s) & 0x7F]);
        const triangle = faceVertices[2] === faceVertices[3];
        const start = positions.length / 3;
        for (let k = 0; k < (triangle ? 3 : 4); k++) {
            const [x, y, z] = vertices[faceVertices[k]];
            positions.push(x, -y, -z);
            colors.push(c[k][0], c[k][1], c[k][2]);
        }
        addTriangles(getGroup(groups, { ...key, shiny: pair, material }), start, triangle ? STATIC_TRIANGLES : STATIC_QUADS, false);
    }

    const cornerCount = positions.length / 3;
    const indices: number[] = [];
    const variant = { colors: new Uint8Array(colors), uvs: new Float32Array(cornerCount * 2), spriteOffsets: new Int16Array(cornerCount * 2), groups: flattenGroups(indices, groups) };
    const mesh = { cornerCount, indices, positions: [new Float32Array(positions)], variants: [variant] };
    const animation = { meshIndex: 0, scale: 1 / 16, duration: FRAME_PROGRESS / DEFAULT_SPEED, frames: [{ positionIndex: 0, variantIndex: 0, start: 0 }] };
    return { classId, meshes: [mesh], animations: [animation], texture: null, colorPairs };
}

function parseStaticModel2(data: DataView, offset: number, classId: number, vram: SpyroVRAM | null): SpyroMobyModel {
    const partCount = -data.getInt32(offset, true);
    const base = offset + data.getUint32(offset + 0x10, true);
    const builders: MeshBuilder[] = [];
    const animations: SpyroMobyAnimation[] = [];
    let colorPairs = false;
    for (let i = 0; i < partCount; i++) {
        const part = offset + data.getUint32(offset + 0x14 + i * 4, true);
        const faces = parseFaces2(getFaceListBytes(data, base + data.getUint16(part + 0x08, true)), true);
        const colors = parseColors(data, base + data.getUint16(part + 0x0A, true), data.getUint8(part));
        const vertices: number[][] = Array(data.getUint8(part + 0x01));
        for (let j = 0; j < vertices.length; j++) {
            const w = data.getUint32(part + 0x10 + j * 4, true);
            vertices[j] = [signExtend32(w >>> 11, 11) * 2, signExtend32(w, 12) * 2, signExtend32(w >>> 21, 11) * 2];
        }
        colorPairs ||= faces.some((face) => face.shine);
        const builder = new MeshBuilder(colors, faces, 1);
        builders.push(builder);
        const frame = { positionIndex: builder.addPositions(vertices), variantIndex: builder.addVariant(faces), start: 0 };
        animations.push({ meshIndex: i, scale: 1 / 16, duration: 1, frames: [frame] });
    }
    return buildMeshes(classId, builders, animations, vram, colorPairs);
}

export function parseMobyModels(table: SpyroModelTable, vram: SpyroVRAM | null, gameNumber: number): Map<number, SpyroMobyModel> {
    const data = table.data.createDataView();
    const models = new Map<number, SpyroMobyModel>();
    for (const { index, offset, classId } of table.classes) {
        if (index === 0) {
            continue;
        }
        const isStatic = data.getInt32(offset, true) < 0;
        if (gameNumber === 1) {
            models.set(classId, isStatic ? parseStaticModel1(data, offset, classId) : buildAnimatedModel(classId, parseAnimations1(data, offset), vram, gameNumber));
        } else {
            models.set(classId, isStatic ? parseStaticModel2(data, offset, classId, vram) : buildAnimatedModel(classId, parseAnimations2(data, offset), vram, gameNumber));
        }
    }
    return models;
}

export function parseSharedMobyModels(file: ArrayBufferSlice): Map<number, SpyroMobyModel> {
    const data = file.createDataView();
    const models = new Map<number, SpyroMobyModel>();
    for (let i = 0; i < 64; i++) {
        const offset = data.getUint32(0x04 + i * 8, true);
        if (offset === 0) {
            break;
        }
        if (data.getInt32(offset, true) < 0) {
            const classId = data.getUint32(0x08 + i * 8, true);
            models.set(classId, parseStaticModel1(data, offset, classId));
        }
    }
    return models;
}

export function parseMobyInstances(section: ArrayBufferSlice, models: Map<number, SpyroMobyModel>, gameNumber: number): SpyroMobyInstance[] {
    if (section.byteLength < 92) {
        return [];
    }
    const data = section.createDataView();
    const count = data.getUint32(0, true);
    const s1 = gameNumber === 1;
    const instances: SpyroMobyInstance[] = Array(count);
    for (let i = 0, o = 4; i < count; i++, o += 88) {
        const classId = data.getInt16(o + 0x36, true);
        const colorPairs = models.get(classId)?.colorPairs ?? false;
        const scale = data.getUint8(o + (s1 ? 0x57 : 0x4F));
        let animation = data.getUint8(o + 0x3C);
        let shiny = getDefaultShiny();
        if (s1) {
            const shine = data.getUint8(o + 0x4F);
            if (colorPairs) {
                shiny.light = 3;
                if (shine < COLOR_PAIRS_S1.length) {
                    const [base, high] = COLOR_PAIRS_S1[shine];
                    shiny.mode = SpyroShinyMode.SPECULAR;
                    shiny.base = base;
                    shiny.high = [...high.map((c) => c * PAIR_HIGH_SCALE), PAIR_KNEE_STRENGTH];
                }
                if (shine < MATERIALS_S1.length) {
                    shiny.material = MATERIALS_S1[shine];
                }
            } else if ((data.getUint8(o + 0x4B) & 0x80) !== 0) {
                const w = data.getUint32(o + 0x4C, true) & 0xFFFFFF;
                if (shine === SpyroShinyMode.SPECULAR) {
                    const high = 4 * ((w >> 18) & 63);
                    shiny.mode = SpyroShinyMode.SPECULAR;
                    shiny.base = [((w >> 12) & 63) * 4, ((w >> 6) & 63) * 4, (w & 63) * 4];
                    shiny.high = [high, high, high, 0];
                } else if (shine <= SpyroShinyMode.METAL_POLAR) {
                    shiny.mode = shine;
                }
            }
        } else {
            const w = data.getUint32(o + 0x54, true);
            const mode = (w >>> 28) & 7;
            if (classId === 1) {
                animation = GEM_PARTS[data.getUint8(o + 0x50)] ?? 0;
                shiny = getPairShiny(animation + 1);
            } else if (w !== 0 && colorPairs) {
                shiny = getPairShiny(w);
            } else if (mode === RenderMode.ENV_MAP) {
                shiny.mode = SpyroShinyMode.ENV_MAP;
            } else if (mode === RenderMode.FLAT_LIT && classId !== 118) {
                const high = ((w >>> 24) & 15) * (2 * 127 / 16);
                shiny.mode = SpyroShinyMode.SPECULAR;
                shiny.light = 1;
                shiny.base = [w & 0xFF, (w >> 8) & 0xFF, (w >> 16) & 0xFF];
                shiny.high = [high, high, high, 0];
            }
        }
        instances[i] = {
            x: data.getInt32(o + 0x0C, true) * SPYRO_POSITION_SCALE,
            y: data.getInt32(o + 0x10, true) * SPYRO_POSITION_SCALE,
            z: data.getInt32(o + 0x14, true) * SPYRO_POSITION_SCALE,
            rotation: [0x44, 0x45, 0x46].map((k, j) => !s1 && j === 2 ? data.getUint8(o + k) : data.getInt8(o + k)),
            scale: scale === 0 ? 1 : scale / 32,
            classId,
            animation,
            frame: data.getUint8(o + 0x3E),
            hidden: data.getUint8(o + (s1 ? 0x50 : 0x4C)) === 0,
            difficulties: gameNumber === 3 ? data.getUint8(o + 0x53) & 7 : 7,
            shiny
        };
    }
    return instances;
}

export function decodeReflection(vram: SpyroVRAM, reflection: SpyroReflection): SpyroTextureData | null {
    if (reflection.page === 0) {
        return null;
    }
    const region = { tpage: reflection.page, clut: reflection.clut, x0: 0, y0: 0, x1: 127, y1: 127, atlasX: 0, atlasY: 0 };
    return decodeAtlas(vram, 128, 128, [region]);
}
