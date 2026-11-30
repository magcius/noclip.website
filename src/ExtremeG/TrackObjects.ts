import type { PathFog } from './Fog.js';
import { type GridStart, readGridStart } from './StartingGrid.js';
import type { FlashPlacement } from './TrackFlash.js';
import { TrackParticleCluster } from './TrackFish.js';
import { JumpingFish } from './JumpingFish.js';
import { TrackModelPlacement } from './TrackModel.js';
import type { TrackFlockPlacement } from './TrackFlocks.js';
import { vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { decompress } from '../Common/Compression/LZSS.js';
import { readTrackEmitter, type TrackEmitterPlacement } from './Emitter.js';

/**
 * Unpacks the PC track scene bank and caches slices on first access.
 * @param bank Little-endian XG2 archive containing one LZSS-compressed entry table.
 * @returns An accessor taking a zero-based entry index and returning its unpacked bytes.
 * @throws If the bank header or compression signature is invalid.
 */
export function readTrackBank(bank: ArrayBufferSlice): (index: number) => ArrayBufferSlice {
    const header = bank.createDataView();
    if (header.getUint32(0, true) !== 1 || header.getUint32(12) !== 0x53535a4c) {
        throw new Error('Invalid XG2 LZSS scene bank');
    }
    const data = decompress(
        bank.createDataView(header.getUint32(8, true), header.getUint32(20, true)),
        header.getUint32(16, true),
    );
    const table = data.createDataView();
    const entries = new Map<number, ArrayBufferSlice>();
    return (index) => {
        if (!entries.has(index)) {
            entries.set(
                index,
                data.subarray(
                    table.getUint32(index * 12, true),
                    table.getUint32(index * 12 + 4, true),
                ),
            );
        }
        return entries.get(index)!;
    };
}

/** Placement and appearance schedule for a pickup on a track or arena. */
export interface PickupPlacement {
    /** Authored XYZ position in track units, before projection onto the road. */
    position: vec3;
    /** Bit mask enabling the pickup on each of the three layouts. */
    routes: number;
    /** Index of the weapon-selection script in the pickup table. */
    script: number;
    /** First race lap on which the pickup appears, starting at one. */
    lap: number;
    /** Ticks to wait before the pickup's initial arena appearance. */
    initialDelay: number;
    /** Additional arena ticks to hold the pickup between its entrance and exit fades. */
    duration: number;
    /** Arena ticks to wait between disappearance and the next appearance. */
    repeatDelay: number;
}

/** Authored transform, two-color material and animation state of a rotating track plane. */
export interface TrackPlane {
    /** Bit mask selecting the course layouts that contain this plane. */
    routes: number;
    /** Authored orientation vector used to construct the plane's basis. */
    direction: vec3;
    /** Plane origin in track coordinates. */
    position: vec3;
    /** Uniform size multiplier decoded from the placement record. */
    scale: number;
    /** Increment to the authored roll angle per simulation tick. */
    rollRate: number;
    /** Current accumulated roll about the plane's normal. */
    roll: number;
    /** Primitive-color channels used by the plane's combiner, in byte units. */
    primitive: Uint8Array;
    /** Optional second color used by the XG2 two-color combiner, in byte units. */
    environment?: Uint8Array;
}

/** Track-space placement and color of a lens-flare source. */
export interface TrackFlarePlacement {
    /** Bit mask selecting the course layouts where the flare can appear. */
    routes: number;
    /** Authored position in track coordinates. */
    position: vec3;
    /** Optional facing vector for a directional flare. */
    direction?: vec3;
    /** Art and visibility variant selected by the source record. */
    kind: number;
    /** Red, green and blue channel bytes tinting the flare. */
    color: Uint8Array;
    /** Whether the source record disables this flare. */
    disabled: boolean;
}

/** Placement and appearance of an animated track flame. */
export interface TrackHeat {
    /** Bit mask selecting the course layouts that contain this flame. */
    routes: number;
    /** Flame origin in track coordinates. */
    position: vec3;
    /** Authored horizontal scale of the flame billboard. */
    width: number;
    /** Authored vertical scale of the flame billboard. */
    height: number;
    /** Tint applied to the flame's texture, in RGB byte order. */
    color: Uint8Array;
    /** Course-surface up vector for each of the three routes. */
    up: vec3[];
    /** Index of the heat simulation supplying the animated texture. */
    style: number;
    /** Optional alternate flame palette index. */
    palette?: number;
}

/** Animated light sprite with optional cycling and bound artwork. */
export interface TrackLight {
    /** Bit mask selecting the layouts that display the light. */
    routes: number;
    /** Light origin in track coordinates. */
    position: vec3;
    /** Size multiplier for the light quad. */
    scale: number;
    /** RGB tint in unsigned byte channels. */
    color: Uint8Array;
    /** Index selecting the light's texture variant. */
    artwork: number;
    /** Initial timing offset for the light cycle in game ticks. */
    delay: number;
    /** Duration of the lit interval in ticks. */
    onTicks: number;
    /** Duration of the dark interval in ticks. */
    offTicks: number;
    /** Enables alternating lit and dark intervals. */
    cycles: boolean;
    /** Selects the bound-light material from the shared light bank. */
    bound: boolean;
    /** Current vertical multiplier applied to the sprite scale. */
    stretch: number;
    /** Tick of the last stretch update, initially −1. */
    lastUpdate: number;
}

const recordSizes: Record<number, number> = {
    0: 40,
    1: 32,
    2: 24,
    3: 32,
    6: 32,
    7: 32,
    8: 24,
    9: 32,
    10: 24,
    14: 24,
    16: 40,
    21: 56,
    22: 24,
    23: 40,
    24: 40,
    25: 64,
    26: 64,
};

/**
 * Decodes tagged XG2 scene records into their placement lists.
 * @param stream Unpacked object stream ending with tag 0xFF.
 * @param path Racing path used to resolve grid positions and route-specific surface directions.
 * @returns Placements in stream order, grouped into planes, heat, lights, emitters, flashes,
 *     flares, flocks, models, fish, starts and pickups.
 * @throws If a record is truncated, its tag or light artwork is unsupported, or the stream has no
 *     terminator.
 */
export function readTrackObjects(
    stream: ArrayBufferSlice,
    path: PathFog,
): {
    /** Rotating two-color effect planes. */
    planes: TrackPlane[];
    /** Heat distortion sources. */
    heat: TrackHeat[];
    /** Fixed light sprites. */
    lights: TrackLight[];
    /** Smoke plume sources. */
    emitters: TrackEmitterPlacement[];
    /** Track lightning sources. */
    flashes: FlashPlacement[];
    /** Depth-tested lens flare sources. */
    flares: TrackFlarePlacement[];
    /** Flying sprite groups. */
    flocks: TrackFlockPlacement[];
    /** Placed three-dimensional scenery models. */
    models: TrackModelPlacement[];
    /** Animated fish and moving model clusters. */
    fish: (JumpingFish | TrackParticleCluster)[];
    /** Starting slots for parked racers. */
    starts: GridStart[];
    /** Collectible objects including their lap and route restrictions. */
    pickups: PickupPlacement[];
} {
    const view = stream.createDataView();
    const planes: TrackPlane[] = [];
    const heat: TrackHeat[] = [];
    const lights: TrackLight[] = [];
    const emitters: TrackEmitterPlacement[] = [];
    const flashes: FlashPlacement[] = [];
    const flares: TrackFlarePlacement[] = [];
    const flocks: TrackFlockPlacement[] = [];
    const models: TrackModelPlacement[] = [];
    const fish: (JumpingFish | TrackParticleCluster)[] = [];
    const starts: GridStart[] = [];
    const pickups: PickupPlacement[] = [];
    for (let at = 0; at < view.byteLength; ) {
        const tag = view.getUint8(at);
        if (tag === 0xff) {
            return {
                planes,
                heat,
                lights,
                emitters,
                flashes,
                flares,
                flocks,
                models,
                fish,
                starts,
                pickups,
            };
        }
        const size = recordSizes[tag];
        if (!size || at + size > view.byteLength) {
            throw new Error(`Invalid XG2 scene record ${tag} at ${at}`);
        }
        if (tag === 0) {
            pickups.push({
                position: vec3.fromValues(
                    view.getInt32(at + 8),
                    view.getInt32(at + 12),
                    view.getInt32(at + 16),
                ),
                lap: view.getInt16(at + 28) + 1,
                routes: view.getUint8(at + 1),
                script: view.getUint8(at + 27),
                initialDelay: view.getInt16(at + 30),
                duration: view.getInt16(at + 32),
                repeatDelay: view.getInt16(at + 34),
            });
        } else if (tag === 1) {
            const position = vec3.fromValues(
                view.getInt32(at + 8),
                view.getInt32(at + 12),
                view.getInt32(at + 16),
            );
            heat.push({
                routes: view.getUint8(at + 1),
                position,
                up: [0, 1, 2].map((route) => path.placementUp(position, route)),
                width: view.getInt32(at + 20) / 65536,
                height: view.getInt32(at + 24) / 65536,
                color: stream.createTypedArray(Uint8Array, at + 29, 3),
                style: 0,
            });
        } else if (tag === 2) {
            starts.push(readGridStart(view, at, view.getInt32(at + 20), path));
        } else if (tag === 3) {
            emitters.push(readTrackEmitter(stream, at, true));
        } else if (tag === 6 || tag === 7) {
            const kind = tag === 7 ? view.getUint8(at + 21) + 1 : 0;
            flares.push({
                routes: view.getUint8(at + 1),
                kind,
                disabled: !!view.getUint8(at + 27),
                position: vec3.fromValues(
                    view.getInt32(at + 8),
                    view.getInt32(at + 12),
                    view.getInt32(at + 16),
                ),
                direction: kind
                    ? vec3.fromValues(
                          view.getInt16(at + 2),
                          view.getInt16(at + 4),
                          view.getInt16(at + 6),
                      )
                    : undefined,
                color: stream.createTypedArray(Uint8Array, at + 24, 3),
            });
        } else if (tag === 8) {
            const up = vec3.fromValues(
                0 - view.getInt16(at + 2),
                0 - view.getInt16(at + 4),
                0 - view.getInt16(at + 6),
            );
            vec3.scale(up, up, Math.fround(1 / Math.fround(vec3.length(up))));
            flashes.push({
                routes: view.getUint8(at + 1),
                up,
                position: vec3.fromValues(
                    view.getInt32(at + 8),
                    view.getInt32(at + 12),
                    view.getInt32(at + 16),
                ),
            });
        } else if (tag === 9) {
            const artwork = view.getUint16(at + 2);
            if (artwork > 3) {
                throw new Error(`Invalid XG2 track light artwork ${artwork} at ${at}`);
            }
            lights.push({
                routes: view.getUint8(at + 1),
                artwork,
                position: vec3.fromValues(
                    view.getInt32(at + 4),
                    view.getInt32(at + 8),
                    view.getInt32(at + 12),
                ),
                scale: view.getInt32(at + 16) / 65536,
                color: stream.createTypedArray(Uint8Array, at + 20, 3),
                delay: view.getInt16(at + 24),
                onTicks: view.getInt16(at + 26),
                offTicks: view.getInt16(at + 28),
                cycles: !!view.getUint8(at + 30),
                bound: !!view.getUint8(at + 31),
                stretch: 1,
                lastUpdate: -1,
            });
        } else if (tag === 10 || tag === 14) {
            flocks.push({
                routes: view.getUint8(at + 1),
                kind: view.getInt32(at + 20),
                position: vec3.fromValues(
                    view.getInt32(at + 8),
                    view.getInt32(at + 12),
                    view.getInt32(at + 16),
                ),
            });
        } else if (tag === 25) {
            const kind = view.getUint32(at + 56);
            if (kind === 4) {
                fish.push(new JumpingFish(view, at));
            } else if (kind >= 5 && kind <= 7) {
                fish.push(new TrackParticleCluster(view, at));
            } else if (kind <= 3 || kind === 8) {
                models.push(new TrackModelPlacement(view, at));
            }
        } else if (tag === 16) {
            planes.push({
                routes: view.getUint8(at + 1),
                direction: vec3.fromValues(
                    view.getInt16(at + 2),
                    view.getInt16(at + 4),
                    view.getInt16(at + 6),
                ),
                position: vec3.fromValues(
                    view.getInt32(at + 8),
                    view.getInt32(at + 12),
                    view.getInt32(at + 16),
                ),
                scale: view.getInt32(at + 20) / 65536,
                rollRate: view.getInt32(at + 24) / 65536,
                roll: 0,
                environment: stream.createTypedArray(Uint8Array, at + 28, 3),
                primitive: stream.createTypedArray(Uint8Array, at + 31, 3),
            });
        }
        at += size;
    }
    throw new Error('Unterminated XG2 scene object stream');
}
