import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { vec3 } from 'gl-matrix';
import { decodeTex_I4 } from '../Common/N64/Image.js';
import type { LevelMesh, LevelTexture, Vertex } from './Level.js';
import type { PathFog } from './Fog.js';
import type { TrackHeat, TrackPlane } from './TrackObjects.js';
import { GameRandom } from './Emitter.js';
import type { TrackCollision } from './TrackCollision.js';

const SEGMENT_BASE = 0x80106418;

const SUBTYPE_LISTS = 0x80106994;
const MODEL_TABLE = 0x80106b04;
const MODEL_RECORD = 12;
const SUBTYPE_COUNT = (MODEL_TABLE - SUBTYPE_LISTS) / 4;

const ENTITY_POINTER = 0x40;
const ENTITY_RECORD = 32;
const ENTITY_POSITION = 8;
const ENTITY_MAX = 1024;
const OBJECT_TYPE = 0;

const G_VTX = 0x04;
const G_TRI1 = 0xbf;
const G_TRI2 = 0xb1;
const G_SETPRIMCOLOR = 0xfa;
const G_ENDDL = 0xb8;
const G_DL = 0x06;
const DL_DEPTH = 4;
const VERTEX_SIZE = 16;
const VERTEX_SLOTS = 32;
const COMMAND_MAX = 512;

/** One typed record in the XG1 track entity stream. */
export interface Entity {
    /** Byte offset of the entity within the track region. */
    offset: number;
    /** Object handler selected by the record. */
    type: number;
    /** Handler-specific subtype or model list selector. */
    subtype: number;
    /** Native track X coordinate. */
    x: number;
    /** Native track Y coordinate. */
    y: number;
    /** Native track Z coordinate. */
    z: number;
}

/** Indexed pickup or decorative model decoded from an F3DEX display list. */
export interface ObjectModel {
    /** Native model identifier controlling icon and glow behavior. */
    id: number;
    /** Local XYZ vertex coordinates. */
    positions: [number, number, number][];
    /** Per-vertex S and T coordinates in 10.5 fixed point. */
    coords: [number, number][];
    /** Signed vertex normals in model space. */
    normals: [number, number, number][];
    /** Triangle vertex indices in draw order. */
    indices: number[];
    /** Red component of the primitive color. */
    r: number;
    /** Green component of the primitive color. */
    g: number;
    /** Blue component of the primitive color. */
    b: number;
}

const AMBIENT = 0x80;
const LIGHTS: { colour: [number, number, number]; direction: [number, number, number] }[] = [
    { colour: [0x00, 0xff, 0x00], direction: [0, 0, 1] },
    { colour: [0xff, 0xff, 0xff], direction: [0, 0, -1] },
];

/** Distance in native units between a pickup and its contact point along local up. */
export const PICKUP_LIFT = 100;

/** A track entity positioned and animated as a pickup. */
type PickupPlacement = Entity & {
    /** Local up direction at the pickup. */
    up: vec3;
    /** Per-placement timing and icon selection. */
    animation: PickupAnimation;
};

/**
 * Resolves pickups against the track surface and seeds their animation.
 * @param entities Decoded track entity records to examine.
 * @param region Decompressed track region containing the entity stream.
 * @param collision Track surface collision data for placing objects.
 * @param path Racing-line sampler providing placement and orientation.
 * @param arena Selects multiplayer arena placement and timing.
 * @returns Surface-aligned pickup placements.
 */
export function placePickups(
    entities: Entity[],
    region: ArrayBufferSlice,
    collision: TrackCollision,
    path: PathFog,
    arena = false,
): PickupPlacement[] {
    const view = region.createDataView();
    const race = new PickupAnimation(1);
    const random = new GameRandom();
    random.reset(0x06ac, 0xb9db);
    return entities
        .filter((e) => e.type === OBJECT_TYPE)
        .map((e) => {
            const center = vec3.fromValues(e.x, e.y, e.z);
            const offset = vec3.fromValues(
                view.getInt16(e.offset + 2),
                view.getInt16(e.offset + 4),
                view.getInt16(e.offset + 6),
            );
            const start = vec3.add(vec3.create(), center, offset);
            const end = vec3.sub(center, center, offset);
            collision.sweep(start, end, 0);
            const up = path.pickupFrame(end, 0)?.up ?? vec3.fromValues(0, 1, 0);
            const animation = arena
                ? new PickupAnimation(random.next(200), random.next(0x8000) + 1)
                : race;
            return { ...e, x: end[0], y: end[1], z: end[2], up, animation };
        });
}

/**
 * Reads the typed object stream in a decompressed XG1 track region.
 * @param region Decompressed track region containing the entity stream.
 * @returns Track entities in source order.
 */
export function readEntities(region: ArrayBufferSlice): Entity[] {
    const view = region.createDataView();
    const at = view.getUint32(ENTITY_POINTER);
    if (at === 0 || at >= region.byteLength) {
        return [];
    }

    const out: Entity[] = [];
    for (
        let record = at;
        record + ENTITY_RECORD <= region.byteLength && out.length < ENTITY_MAX;
        record += ENTITY_RECORD
    ) {
        const type = view.getUint8(record);
        if (type > 19 || type === 4) {
            break;
        }
        out.push({
            offset: record,
            type,
            subtype: view.getUint8(record + 1),
            x: view.getInt32(record + ENTITY_POSITION + 0),
            y: view.getInt32(record + ENTITY_POSITION + 4),
            z: view.getInt32(record + ENTITY_POSITION + 8),
        });
    }
    return out;
}

/**
 * Finds heat distortion sources and their local road frames.
 * @param entities Decoded track entity records to examine.
 * @param region Decompressed track region containing the entity stream.
 * @param path Racing-line sampler providing placement and orientation.
 * @returns Track-aligned heat placements.
 */
export function readTrackHeat(
    entities: Entity[],
    region: ArrayBufferSlice,
    path: PathFog,
): TrackHeat[] {
    const view = region.createDataView();
    const heat: TrackHeat[] = [];
    for (const { type, offset, x, y, z } of entities) {
        if (type !== 1) {
            continue;
        }
        const position = vec3.fromValues(x, y, z);
        const selector = view.getUint8(offset + 24) - 5;
        const extent = Math.hypot(
            view.getInt16(offset + 2),
            view.getInt16(offset + 4),
            view.getInt16(offset + 6),
        );
        heat.push({
            position,
            width: view.getInt32(offset + 20) / 65536 || 1,
            height: Math.fround(Math.fround(extent) * 0.005),
            color: region.createTypedArray(Uint8Array, offset + 25, 3),
            up: [path.placementUp(position, 0)],
            routes: 7,
            style: 0,
            palette: selector >= 0 && selector < 7 ? selector : 0,
        });
    }
    return heat;
}

/**
 * Decodes rotating two-color planes from track entities.
 * @param entities Decoded track entity records to examine.
 * @param region Decompressed track region containing the entity stream.
 * @returns Spinning plane placements.
 */
export function readSpinningPlanes(entities: Entity[], region: ArrayBufferSlice): TrackPlane[] {
    const view = region.createDataView();
    const planes: TrackPlane[] = [];
    for (const { type, offset, x, y, z } of entities) {
        if (type !== 16) {
            continue;
        }
        const direction = vec3.fromValues(
            view.getInt16(offset + 2),
            view.getInt16(offset + 4),
            view.getInt16(offset + 6),
        );
        const scale = Math.fround(Math.fround(vec3.length(direction)) * 0.02);
        vec3.normalize(direction, direction);
        planes.push({
            position: vec3.fromValues(x, y, z),
            direction,
            scale,
            routes: 7,
            roll: 0,
            rollRate: view.getInt32(offset + 20) / 65536 - 5,
            primitive: region.createTypedArray(Uint8Array, offset + 25, 3),
        });
    }
    return planes;
}

/**
 * Reconstructs the addressable XG1 object artwork segment.
 * @param file Source resource containing the encoded data.
 * @returns Unpacked segment with the original resource offsets.
 */
export function unpackObjectArt(file: ArrayBufferSlice): ArrayBufferSlice {
    const view = file.createDataView();
    const art = new Uint8Array(view.getUint32(0));
    for (let at = 4; at < file.byteLength; ) {
        const offset = view.getUint32(at) - SEGMENT_BASE;
        const size = view.getUint32(at + 4);
        art.set(file.createTypedArray(Uint8Array, at + 8, size), offset);
        at += 8 + size;
    }
    return new ArrayBufferSlice(art.buffer);
}

const GLOW_LIST = 0x801064f0;
const GLOW_MASK_SOURCE = 0x80146160;
const GLOW_CLOUD_SOURCE = 0x80146360;

function readI4Texture(segment: DataView, address: number, name: string, size = 32): LevelTexture {
    const pixels = new Uint8Array(size * size * 4);
    decodeTex_I4(pixels, segment, address - SEGMENT_BASE, size, size);
    return { key: -address, width: size, height: size, pixels, name };
}

function decodeModel(
    segment: DataView,
    length: number,
    vram: number,
    depth = 0,
): ObjectModel | null {
    if (depth > DL_DEPTH) {
        return null;
    }
    const buffer: ([number, number, number] | null)[] = new Array(VERTEX_SLOTS).fill(null);
    const texel: [number, number][] = new Array(VERTEX_SLOTS).fill([0, 0]);
    const normal: [number, number, number][] = new Array(VERTEX_SLOTS).fill([0, 1, 0]);
    const positions: [number, number, number][] = [];
    const coords: [number, number][] = [];
    const normals: [number, number, number][] = [];
    const indices: number[] = [];
    let r = 0xff;
    let g = 0xff;
    let b = 0xff;

    for (let step = 0; step < COMMAND_MAX; step++) {
        const at = vram - SEGMENT_BASE + step * 8;
        if (at < 0 || at + 8 > length) {
            break;
        }
        const word0 = segment.getUint32(at + 0, false);
        const word1 = segment.getUint32(at + 4, false);
        const command = word0 >>> 24;
        if (command === G_ENDDL) {
            break;
        }
        if (command === G_VTX) {
            const count = ((word0 & 0x3ff) + 1) / VERTEX_SIZE;
            const end = (word0 >>> 10) & 0x3f;
            const first = end - count;
            const source = word1 - SEGMENT_BASE;
            if (
                first < 0 ||
                end > VERTEX_SLOTS ||
                source < 0 ||
                source + count * VERTEX_SIZE > length
            ) {
                continue;
            }
            for (let i = 0; i < count; i++) {
                const vertex = source + i * VERTEX_SIZE;
                buffer[first + i] = [
                    segment.getInt16(vertex + 0, false),
                    segment.getInt16(vertex + 2, false),
                    segment.getInt16(vertex + 4, false),
                ];
                texel[first + i] = [
                    segment.getInt16(vertex + 8, false),
                    segment.getInt16(vertex + 10, false),
                ];
                const nx = segment.getInt8(vertex + 12);
                const ny = segment.getInt8(vertex + 13);
                const nz = segment.getInt8(vertex + 14);
                const length = Math.hypot(nx, ny, nz) || 1;
                normal[first + i] = [nx / length, ny / length, nz / length];
            }
        } else if (command === G_TRI2 || command === G_TRI1) {
            const packed = command === G_TRI2 ? [word0, word1] : [word1];
            for (const word of packed) {
                const slots = [(word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff].map(
                    (v) => v >>> 1,
                );
                if (slots.some((slot) => !buffer[slot])) {
                    continue;
                }
                indices.push(positions.length, positions.length + 1, positions.length + 2);
                for (const slot of slots) {
                    positions.push(buffer[slot]!);
                    coords.push(texel[slot]);
                    normals.push(normal[slot]);
                }
            }
        } else if (command === G_DL) {
            const nested = decodeModel(segment, length, word1, depth + 1);
            if (nested !== null) {
                const first = positions.length;
                positions.push(...nested.positions);
                coords.push(...nested.coords);
                normals.push(...nested.normals);
                for (const index of nested.indices) {
                    indices.push(first + index);
                }
            }
        } else if (command === G_SETPRIMCOLOR) {
            r = (word1 >>> 24) & 0xff;
            g = (word1 >>> 16) & 0xff;
            b = (word1 >>> 8) & 0xff;
        }
    }

    return positions.length > 0 ? { id: 0, positions, coords, normals, indices, r, g, b } : null;
}

function scrollingMesh(
    view: DataView,
    list: number,
    color: number,
    texture: LevelTexture,
    scroll: NonNullable<LevelMesh['trackScroll']>,
): LevelMesh {
    const model = decodeModel(view, view.byteLength, list)!;
    const [x, y, z] = scroll.origin;
    const vertices = model.positions.map(([dx, dy, dz], i) => ({
        x: x + dx,
        y: y + dy,
        z: z + dz,
        s: model.coords[i][0],
        t: model.coords[i][1],
        r: color >>> 24,
        g: (color >>> 16) & 255,
        b: (color >>> 8) & 255,
    }));
    return {
        vertices,
        indices: model.indices,
        texture: texture.key,
        doubleSided: true,
        translucent: true,
        trackScroll: scroll,
    };
}

/**
 * Adds meshes and textures for scrolling decorative track objects.
 * @param entities Decoded track entity records to examine.
 * @param art Decoded artwork used by the renderer.
 * @param meshes Decoded geometry grouped by material.
 * @param textures Decoded textures referenced by the geometry.
 */
export function appendScrollingDecoration(
    entities: Entity[],
    art: ArrayBufferSlice,
    meshes: LevelMesh[],
    textures: LevelTexture[],
): void {
    const view = art.createDataView();
    const base = readI4Texture(view, 0x8014c210, 'Scrolling decoration / Color');
    const detail = readI4Texture(view, 0x8014c410, 'Scrolling decoration / Opacity');
    textures.push(base, detail);
    for (const entity of entities) {
        if (entity.type !== 17) {
            continue;
        }
        for (const [list, layer] of [
            [0x8014bcb8, 'decal'],
            [0x8014c018, 'translucent'],
        ] as const) {
            const mesh = scrollingMesh(view, list, 0x0080ff80, base, {
                environment: 0xffffffff,
                origin: [entity.x, entity.y, entity.z],
                decorationLayer: layer,
            });
            mesh.alphaTexture = detail.key;
            meshes.push(mesh);
        }
    }
}

/**
 * Adds scrolling surface geometry and its textures to the destination arrays.
 * @param entities Decoded track entity records to examine.
 * @param art Decoded artwork used by the renderer.
 * @param meshes Decoded geometry grouped by material.
 * @param textures Decoded textures referenced by the geometry.
 */
export function appendScrollingSurfaces(
    entities: Entity[],
    art: ArrayBufferSlice,
    meshes: LevelMesh[],
    textures: LevelTexture[],
): void {
    const view = art.createDataView();
    const texture = readI4Texture(view, 0x80110550, 'Scrolling surface / Intensity', 64);
    textures.push(texture);
    for (const entity of entities) {
        const { subtype } = entity;
        if (entity.type !== 19 || subtype < 1 || subtype > 6) {
            continue;
        }
        const list = view.getUint32(0x80110e24 - SEGMENT_BASE + subtype * 4);
        const colors = 0x80110e40 - SEGMENT_BASE + (subtype - 1) * 8;
        meshes.push(
            scrollingMesh(view, list, view.getUint32(colors), texture, {
                environment: view.getUint32(colors + 4),
                origin: [entity.x, entity.y, entity.z],
            }),
        );
    }
}

/**
 * Decodes the lists of models used by pickup subtypes.
 * @param segment Unpacked XG1 object artwork with native segment offsets.
 * @returns Model variants grouped by subtype.
 */
export function readObjectModels(segment: ArrayBufferSlice): ObjectModel[][] {
    const view = segment.createDataView();
    const length = segment.byteLength;
    const cache = new Map<number, ObjectModel | null>();
    const out: ObjectModel[][] = [];

    for (let subtype = 0; subtype < SUBTYPE_COUNT; subtype++) {
        const frames: ObjectModel[] = [];
        out.push(frames);
        const listAt = SUBTYPE_LISTS + subtype * 4 - SEGMENT_BASE;
        if (listAt < 0 || listAt + 4 > length) {
            continue;
        }
        const list = view.getUint32(listAt, false) - SEGMENT_BASE;
        if (list < 0 || list + 2 > length) {
            continue;
        }

        for (let p = list; p + 2 <= Math.min(length, SUBTYPE_LISTS - SEGMENT_BASE); p += 2) {
            const identifier = view.getInt16(p, false);
            if (identifier < 0) {
                break;
            }
            const record = MODEL_TABLE + identifier * MODEL_RECORD - SEGMENT_BASE;
            if (record < 0 || record + 4 > length) {
                break;
            }
            const vram = view.getUint32(record, false);
            if (!cache.has(vram)) {
                cache.set(vram, decodeModel(view, length, vram));
            }
            const model = cache.get(vram)!;
            if (model !== null) {
                frames.push({ ...model, id: identifier });
            }
        }
    }
    return out;
}

/** Reconstructs the 60 Hz pickup animation at a given tick. */
export class PickupAnimation {
    /** Current icon scale during appearance. */
    public scale = 0;
    /** Selected model within the pickup's variant list. */
    public variant = 0;
    /** Animated texture offset for the glow. */
    public scroll = 5;
    /** First swinging angle of the icon. */
    public angleX = 20;
    /** Second swinging angle of the icon. */
    public angleZ = 20;
    private velocityX = 0;
    private velocityZ = 0;
    private steps = 0;

    /**
     * Stores the spawn delay and optional initial model selection.
     * @param delay Spawn delay in simulation ticks.
     * @param firstVariant Optional starting model in the subtype's sequence.
     */
    constructor(
        private delay: number,
        /** Optional starting model in the subtype's sequence. */
        public readonly firstVariant?: number,
    ) {}

    /**
     * Updates the icon scale, variant, scroll and rocking angles.
     * @param tick Current simulation time in native ticks.
     */
    public seek(tick: number): void {
        const elapsed = Math.max(0, tick - this.delay - 1);
        const arena = this.firstVariant !== undefined;
        const cycle = arena ? Math.floor(elapsed / 163) : 0;
        const age = elapsed - cycle * 163;
        this.variant = (this.firstVariant ?? 0) + cycle;
        this.scale = Math.max(0, Math.min(1, age / 20, arena ? (161 - age) / 20 : 1));
        const active = Math.max(0, Math.min(age - 20, arena ? 141 : Infinity));
        this.scroll = (5 + 4 * (cycle * 141 + active)) & 0x3fff;
        if (active < this.steps) {
            this.angleX = this.angleZ = 20;
            this.velocityX = this.velocityZ = this.steps = 0;
        }
        while (this.steps < active) {
            this.steps++;
            this.velocityX = Math.fround(this.velocityX - Math.sign(this.angleX) * 0.02);
            this.velocityZ = Math.fround(this.velocityZ - Math.sign(this.angleZ) * 0.05);
            this.angleX = Math.fround(this.angleX + this.velocityX);
            this.angleZ = Math.fround(this.angleZ + this.velocityZ);
            if (arena && this.steps > 121) {
                this.angleZ = Math.fround(this.angleZ + 10);
            }
        }
    }
}

const MODE_ICON_LIMIT = 0x36;
const MODE_FLAME_ID = 0x37;

function isFlame(model: ObjectModel | undefined): boolean {
    return model !== undefined && model.id >= MODE_ICON_LIMIT && model.id === MODE_FLAME_ID;
}

function pushModel(
    vertices: Vertex[],
    indices: number[],
    model: ObjectModel,
    entity: PickupPlacement,
): void {
    for (let i = 0; i < model.indices.length; i += 3) {
        const corners = [
            model.positions[model.indices[i]],
            model.positions[model.indices[i + 1]],
            model.positions[model.indices[i + 2]],
        ];
        const ax = corners[1][0] - corners[0][0];
        const ay = corners[1][1] - corners[0][1];
        const az = corners[1][2] - corners[0][2];
        const bx = corners[2][0] - corners[0][0];
        const by = corners[2][1] - corners[0][1];
        const bz = corners[2][2] - corners[0][2];
        let nx = ay * bz - az * by;
        let ny = az * bx - ax * bz;
        let nz = ax * by - ay * bx;
        const length = Math.hypot(nx, ny, nz) || 1;
        nx /= length;
        ny /= length;
        nz /= length;

        let red = AMBIENT;
        let green = AMBIENT;
        let blue = AMBIENT;
        for (const light of LIGHTS) {
            const lit = Math.max(
                nx * light.direction[0] + ny * light.direction[1] + nz * light.direction[2],
                0,
            );
            red += light.colour[0] * lit;
            green += light.colour[1] * lit;
            blue += light.colour[2] * lit;
        }
        const r = Math.round((model.r * Math.min(red, 0xff)) / 0xff);
        const g = Math.round((model.g * Math.min(green, 0xff)) / 0xff);
        const b = Math.round((model.b * Math.min(blue, 0xff)) / 0xff);

        const first = vertices.length;
        for (const [x, y, z] of corners) {
            vertices.push({
                x: entity.x + x,
                y: entity.y + y,
                z: entity.z + z,
                s: 0,
                t: 0,
                r,
                g,
                b,
                ox: entity.x,
                oy: entity.y,
                oz: entity.z,
                pickupUp: entity.up,
            });
        }
        indices.push(first + 0, first + 1, first + 2);
        indices.push(first + 2, first + 1, first + 0);
    }
}

/**
 * Builds animated icon geometry for the placed pickups.
 * @param placements Decoded placements that instantiate this effect.
 * @param models Decoded model variants grouped by object subtype.
 * @returns Meshes grouped by animation frame.
 */
export function objectFrames(
    placements: PickupPlacement[],
    models: ObjectModel[][],
): LevelMesh[][] {
    const cycles = new Map<PickupAnimation, LevelMesh[]>();
    for (const placement of placements) {
        const { animation } = placement;
        const sequence = models[placement.subtype];
        if (!sequence?.length || sequence.every(isFlame)) {
            continue;
        }
        let frames = cycles.get(animation);
        if (!frames) {
            const length = animation.firstVariant === undefined ? 1 : sequence.length;
            frames = Array.from({ length }, () => ({
                texture: null,
                vertices: [],
                indices: [],
                turns: true,
                swings: true,
                pickupAnimation: animation,
            }));
            cycles.set(animation, frames);
        }
        frames.forEach((mesh, i) => {
            if (!isFlame(sequence[i])) {
                pushModel(mesh.vertices, mesh.indices, sequence[i], placement);
            }
        });
    }
    return [...cycles.values()];
}

/**
 * Appends the upright glow around each placed pickup.
 * @param entities Decoded track entity records to examine.
 * @param segment Unpacked XG1 object artwork with native segment offsets.
 * @param models Decoded model variants grouped by object subtype.
 * @param meshes Decoded geometry grouped by material.
 * @param textures Decoded textures referenced by the geometry.
 */
export function appendPickupGlow(
    entities: PickupPlacement[],
    segment: ArrayBufferSlice,
    models: ObjectModel[][],
    meshes: LevelMesh[],
    textures: LevelTexture[],
): void {
    const view = segment.createDataView();
    const model = decodeModel(view, segment.byteLength, GLOW_LIST);
    if (model === null) {
        return;
    }

    const batches = new Map<PickupAnimation, LevelMesh>();
    for (const entity of entities) {
        const cycle = models[entity.subtype];
        if (!cycle || cycle.length === 0) {
            continue;
        }
        const boost = isFlame(cycle[0]);
        let mesh = batches.get(entity.animation);
        if (!mesh) {
            mesh = {
                texture: -GLOW_MASK_SOURCE,
                alphaTexture: -GLOW_CLOUD_SOURCE,
                vertices: [],
                indices: [],
                translucent: true,
                turns: true,
                pickupGlow: true,
                pickupAnimation: entity.animation,
            };
            batches.set(entity.animation, mesh);
        }
        const { vertices, indices } = mesh;
        const first = vertices.length;
        model.positions.forEach(([x, y, z], index) => {
            const [s, t] = model.coords[index] ?? [0, 0];
            vertices.push({
                x: entity.x + x,
                y: entity.y + y,
                z: entity.z + z,
                s,
                t,
                r: boost ? 255 : 0,
                g: boost ? 0 : 255,
                b: 0,
                ox: entity.x,
                oy: entity.y,
                oz: entity.z,
                pickupUp: entity.up,
            });
        });
        for (const index of model.indices) {
            indices.push(first + index);
        }
    }
    if (batches.size === 0) {
        return;
    }
    textures.push(
        readI4Texture(view, GLOW_MASK_SOURCE, 'Pickup glow / Mask'),
        readI4Texture(view, GLOW_CLOUD_SOURCE, 'Pickup glow / Scrolling cloud'),
    );
    meshes.push(...batches.values());
}

/**
 * Appends camera-facing two-texture billboards for XG1 track objects.
 * @param entities Decoded track entity records to examine.
 * @param region Decompressed track region containing the entity stream.
 * @param segment Unpacked XG1 object artwork with native segment offsets.
 * @param meshes Decoded geometry grouped by material.
 * @param textures Decoded textures referenced by the geometry.
 * @throws If the object artwork is missing the billboard geometry.
 */
export function appendBillboards(
    entities: Entity[],
    region: ArrayBufferSlice,
    segment: ArrayBufferSlice,
    meshes: LevelMesh[],
    textures: LevelTexture[],
): void {
    const billboards = entities.filter((e) => e.type === 9);
    if (billboards.length === 0) {
        return;
    }
    const data = segment.createDataView();
    const quad = decodeModel(data, segment.byteLength, 0x8010b360);
    if (quad === null) {
        throw new Error('Missing Extreme-G billboard geometry');
    }
    const masks = 0x8013f6d8;
    const detail = 0x8013fcd8;
    function addTexture(address: number): void {
        textures.push(readI4Texture(data, address, `Billboard / I4 @ 0x${address.toString(16)}`));
    }
    addTexture(detail);
    const record = region.createDataView();
    for (const e of billboards) {
        const at = e.offset;
        const selector = record.getUint8(at + 24) - 5;
        const address = masks + (selector >= 0 && selector < 3 ? selector * 512 : 0);
        let mesh = meshes.find((m) => m.texture === -address);
        if (!mesh) {
            addTexture(address);
            mesh = {
                texture: -address,
                alphaTexture: -detail,
                translucent: true,
                turns: true,
                billboard: true,
                vertices: [],
                indices: [],
            };
            meshes.push(mesh);
        }
        const scale =
            0.02 *
            Math.hypot(record.getInt16(at + 2), record.getInt16(at + 4), record.getInt16(at + 6));
        const r = record.getUint8(at + 25);
        const g = record.getUint8(at + 26);
        const b = record.getUint8(at + 27);
        const first = mesh.vertices.length;
        for (let i = 0; i < quad.positions.length; i++) {
            const [x, y] = quad.positions[i];
            const [s, t] = quad.coords[i];
            mesh.vertices.push({
                x: e.x + scale * x,
                y: e.y + scale * y,
                z: e.z,
                ox: e.x,
                oy: e.y,
                oz: e.z,
                s,
                t,
                r,
                g,
                b,
            });
        }
        mesh.indices.push(...quad.indices.map((i) => first + i));
    }
}
