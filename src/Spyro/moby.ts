import { SPYRO_POSITION_SCALE, SpyroReflection } from "./bin";
import { SpyroAnimatedModel, SpyroModelFace, SpyroModelType, SpyroModelRecord, SpyroMobyRecord, SpyroStaticModel1, SpyroStaticModel2 } from "./bin/moby";
import { unpackPage, SpyroBlendMode, VRAM_IMAGE_X } from "./bin/texture";
import { decodeAtlas, SpyroTextureData, SpyroVRAM, SpyroTextureAtlasRegion } from "./texture";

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

export interface SpyroMobyVariant {
    colors: Uint8Array;
    uvs: Float32Array;
    spriteOffsets: Int16Array;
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
    colorPairs: boolean;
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
    face: SpyroModelFace;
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

class MeshBuilder {
    private cornerStarts: number[] = [];
    private cornerCount = 0;
    private positionIndices = new Map<number[][], number>();
    private positions: Float32Array[] = [];
    private variantIndices = new Map<SpyroModelFace[], number>();
    public variantFaces: Face[][] = [];

    constructor(private colors: number[][], private faces: SpyroModelFace[], private maxDepth: number) {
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

    public addVariant(faces: SpyroModelFace[]): number {
        let index = this.variantIndices.get(faces);
        if (index === undefined) {
            index = this.variantFaces.length;
            this.variantFaces.push(faces.map((face) => ({ face, texture: this.getFaceTexture(face, this.maxDepth) })));
            this.variantIndices.set(faces, index);
        }
        return index;
    }

    private getFaceTexture(face: SpyroModelFace, maxDepth: number): FaceTexture | null {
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
        const variants = this.variantFaces.map((faces): SpyroMobyVariant => {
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

function signExtend8(value: number): number {
    return (value << 24) >> 24;
}

function getRegionKey(texture: FaceTexture): number {
    return texture.tpage * 65536 + texture.clut;
}

function getCornerCount(face: SpyroModelFace): number {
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

function getStaticShiny(index: number): Shiny {
    const shiny = getDefaultShiny();
    shiny.light = 3;
    if (index < COLOR_PAIRS_S1.length) {
        const [base, high] = COLOR_PAIRS_S1[index];
        shiny.mode = SpyroShinyMode.SPECULAR;
        shiny.base = base;
        shiny.high = [...high.map((c) => c * PAIR_HIGH_SCALE), PAIR_KNEE_STRENGTH];
    }
    if (index < MATERIALS_S1.length) {
        shiny.material = MATERIALS_S1[index];
    }
    return shiny;
}

function getShiny(moby: SpyroMobyRecord): Shiny {
    const shiny = getDefaultShiny();
    if ((moby.render & 0x80) === 0) {
        return shiny;
    }
    const w = moby.color;
    if (moby.shine === SpyroShinyMode.SPECULAR) {
        const high = 4 * ((w >> 18) & 63);
        shiny.mode = SpyroShinyMode.SPECULAR;
        shiny.base = [((w >> 12) & 63) * 4, ((w >> 6) & 63) * 4, (w & 63) * 4];
        shiny.high = [high, high, high, 0];
    } else if (moby.shine <= SpyroShinyMode.METAL_POLAR) {
        shiny.mode = moby.shine;
    }
    return shiny;
}

function getShiny2(moby: SpyroMobyRecord): Shiny {
    const shiny = getDefaultShiny();
    const w = moby.mode;
    const mode = (w >>> 28) & 7;
    if (mode === RenderMode.ENV_MAP) {
        shiny.mode = SpyroShinyMode.ENV_MAP;
    } else if (mode === RenderMode.FLAT_LIT && moby.classId !== 118) {
        const high = ((w >>> 24) & 15) * (2 * 127 / 16);
        shiny.mode = SpyroShinyMode.SPECULAR;
        shiny.light = 1;
        shiny.base = [w & 0xFF, (w >> 8) & 0xFF, (w >> 16) & 0xFF];
        shiny.high = [high, high, high, 0];
    }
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

function buildAnimatedModel(model: SpyroAnimatedModel, vram: SpyroVRAM | null, gameNumber: number): SpyroMobyModel {
    const meshIndices = new Map<string, number>();
    const builders: MeshBuilder[] = [];
    const maxDepth = gameNumber === 1 ? 0 : 1;
    const animations = model.animations.map((animation): SpyroMobyAnimation | null => {
        if (animation === null) {
            return null;
        }
        const meshKey = `${animation.faces}_${animation.colorTable}_${animation.high}`;
        let meshIndex = meshIndices.get(meshKey);
        if (meshIndex === undefined) {
            meshIndex = builders.length;
            builders.push(new MeshBuilder(animation.colors, animation.faceList, maxDepth));
            meshIndices.set(meshKey, meshIndex);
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
    return buildMeshes(model.classId, builders, animations, vram, false);
}

function buildStaticModel2(model: SpyroStaticModel2, vram: SpyroVRAM | null): SpyroMobyModel {
    const builders: MeshBuilder[] = [];
    const animations = model.parts.map((part, i): SpyroMobyAnimation => {
        const builder = new MeshBuilder(part.colors, part.faces, 1);
        builders.push(builder);
        const frame = { positionIndex: builder.addPositions(part.vertices), variantIndex: builder.addVariant(part.faces), start: 0 };
        return { meshIndex: i, scale: 1 / 16, duration: 1, frames: [frame] };
    });
    const colorPairs = model.parts.some((part) => part.faces.some((face) => face.shine));
    return buildMeshes(model.classId, builders, animations, vram, colorPairs);
}

function buildStaticModel1(model: SpyroStaticModel1): SpyroMobyModel {
    const positions: number[] = [];
    const colors: number[] = [];
    const groups = new Map<string, DrawGroup>();
    const key = { textured: false, sprite: false, shiny: false, back: false, secondPair: false, material: false, blendMode: SpyroBlendMode.OPAQUE };
    for (const face of model.faces) {
        const pair = face.normal !== null && face.pair;
        const material = !pair && (face.normal !== null || model.hasNormals);
        const c = pair || material ? [GREY, GREY, GREY, GREY] : face.colors.map((i) => model.colors[i]);
        const triangle = face.vertices[2] === face.vertices[3];
        const start = positions.length / 3;
        for (let k = 0; k < (triangle ? 3 : 4); k++) {
            const [x, y, z] = model.vertices[face.vertices[k]];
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
    const colorPairs = model.hasNormals || model.faces.some((face) => face.normal !== null);
    return { classId: model.classId, meshes: [mesh], animations: [animation], texture: null, colorPairs };
}

export function buildMobyModels(records: SpyroModelRecord[], vram: SpyroVRAM | null, gameNumber: number): Map<number, SpyroMobyModel> {
    const models = new Map<number, SpyroMobyModel>();
    for (const record of records) {
        switch (record.type) {
            case SpyroModelType.ANIMATED:
                models.set(record.classId, buildAnimatedModel(record, vram, gameNumber));
                break;
            case SpyroModelType.STATIC:
                models.set(record.classId, buildStaticModel1(record));
                break;
            case SpyroModelType.STATIC2:
                models.set(record.classId, buildStaticModel2(record, vram));
                break;
        }
    }
    return models;
}

export function buildMobyInstances(records: SpyroMobyRecord[], models: Map<number, SpyroMobyModel>, gameNumber: number): SpyroMobyInstance[] {
    return records.map((moby): SpyroMobyInstance => {
        const instance: SpyroMobyInstance = {
            x: moby.x * SPYRO_POSITION_SCALE,
            y: moby.y * SPYRO_POSITION_SCALE,
            z: moby.z * SPYRO_POSITION_SCALE,
            rotation: [signExtend8(moby.angles[0]), signExtend8(moby.angles[1]), signExtend8(moby.angles[2])],
            scale: moby.scale === 0 ? 1 : moby.scale / 32,
            classId: moby.classId,
            animation: moby.animation,
            frame: moby.frame,
            hidden: moby.drawRange === 0,
            difficulties: gameNumber === 3 ? moby.difficulty & 7 : 7,
            shiny: getDefaultShiny()
        };
        if (gameNumber === 1) {
            instance.shiny = models.get(moby.classId)?.colorPairs ? getStaticShiny(moby.shine) : getShiny(moby);
        } else {
            instance.rotation[2] = moby.angles[2];
            if (moby.classId === 1) {
                instance.animation = GEM_PARTS[moby.content] ?? 0;
                instance.shiny = getPairShiny(instance.animation + 1);
            } else if (moby.mode !== 0 && models.get(moby.classId)?.colorPairs) {
                instance.shiny = getPairShiny(moby.mode);
            } else {
                instance.shiny = getShiny2(moby);
            }
        }
        return instance;
    });
}

export function decodeReflection(vram: SpyroVRAM, reflection: SpyroReflection): SpyroTextureData | null {
    if (reflection.page === 0) {
        return null;
    }
    const region = { tpage: reflection.page, clut: reflection.clut, x0: 0, y0: 0, x1: 127, y1: 127, atlasX: 0, atlasY: 0 };
    return decodeAtlas(vram, 128, 128, [region]);
}
