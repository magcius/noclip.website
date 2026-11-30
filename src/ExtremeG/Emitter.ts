import { vec3, type ReadonlyMat4 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import type { AnimationSlot } from './Animation.js';
import type { Entity } from './Objects.js';

/** An oriented XG2 particle spawning volume decoded from an object record. */
export class TrackEmitterVolume {
    /** Bit mask of routes on which the volume is active. */
    public readonly routes: number;
    /** Native particle behavior selector. */
    public readonly kind: number;
    /** Center of the volume in track coordinates. */
    protected readonly centre: vec3;
    /** Three normalized local axes of the spawning volume. */
    public readonly basis: vec3[];
    /** Spawn extents along the local axes. */
    protected readonly extents: vec3;

    /**
     * Reads the route mask, origin, basis and extents of one volume.
     * @param v Binary view containing the placement record.
     * @param at Byte offset of the record in the source view.
     */
    constructor(v: DataView, at: number) {
        const f = Math.fround;
        this.routes = v.getUint8(at + 1);
        this.kind = v.getUint32(at + 56);
        const vector = (p: number) =>
            vec3.fromValues(v.getInt32(at + p), v.getInt32(at + p + 4), v.getInt32(at + p + 8));
        this.centre = vector(8);
        this.basis = [20, 32, 44].map((p) => {
            const a = vector(p);
            const length = f(Math.sqrt(f(f(f(a[0] * a[0]) + f(a[1] * a[1])) + f(a[2] * a[2]))));
            return vec3.scale(a, a, f(1 / length));
        });
        this.extents = vec3.fromValues(v.getInt16(at + 2), v.getInt16(at + 6), v.getInt16(at + 6));
    }
}

/** Track smoke source with the game's launch, color and drift parameters. */
export interface TrackEmitterPlacement {
    /** Emission origin in native track coordinates. */
    position: vec3;
    /** Initial particle travel vector. */
    velocity: vec3;
    /** Per-axis scaling of the smoke plume. */
    scale: vec3;
    /** Enabled route bits. */
    routes: number;
    /** Optional XG2 start color in RGB byte order. */
    initialColor?: Uint8Array;
    /** Smoke target color in RGB byte order. */
    color: Uint8Array;
    /** Strength of the wind contribution. */
    influence: number;
}

/**
 * Decodes a smoke object for either game's track format.
 * @param region Decompressed track region containing the entity stream.
 * @param offset Byte offset at which to read or write the record.
 * @param xg2 Selects XG2 data layout and simulation rules.
 * @returns Position, motion and color parameters for the emitter.
 */
export function readTrackEmitter(
    region: ArrayBufferSlice,
    offset: number,
    xg2: boolean,
): TrackEmitterPlacement {
    const data = region.createDataView();
    const axis = vec3.fromValues(
        data.getInt16(offset + 2),
        data.getInt16(offset + 4),
        data.getInt16(offset + 6),
    );
    const f = Math.fround;
    const length = f(Math.sqrt(f(vec3.squaredLength(axis))));
    const xySquared = f(f(axis[0] * axis[0]) + f(axis[1] * axis[1]));
    const velocityLength = f(Math.sqrt(f(xySquared + f(axis[2] * axis[2]))));
    const width = Math.trunc(data.getInt32(offset + 20) / 65536) || 1;
    if (xg2) {
        vec3.scale(axis, axis, 2 * f(1 / velocityLength));
    } else {
        for (let k = 0; k < 3; k++) {
            axis[k] = 2 * (axis[k] / velocityLength);
        }
    }
    const drift = data.getUint8(offset + 24);
    return {
        position: vec3.fromValues(
            data.getInt32(offset + 8),
            data.getInt32(offset + 12),
            data.getInt32(offset + 16),
        ),
        scale: vec3.fromValues(width, xg2 ? length * f(1 / 536) : length / 536, width),
        velocity: axis,
        routes: xg2 ? data.getUint8(offset + 1) : 7,
        initialColor: xg2 ? region.createTypedArray(Uint8Array, offset + 25, 3) : undefined,
        color: region.createTypedArray(Uint8Array, offset + (xg2 ? 28 : 25), 3),
        influence: f(xg2 ? drift * f(1 / 255) : Math.max(0, drift - 5) * 0.1),
    };
}

/**
 * Finds XG1 smoke emitters in the entity list.
 * @param entities Decoded track entity records to examine.
 * @param region Decompressed track region containing the entity stream.
 * @returns Decoded emitters in entity order.
 */
export function readTrackEmitters(
    entities: Entity[],
    region: ArrayBufferSlice,
): TrackEmitterPlacement[] {
    return entities
        .filter((e) => e.type === 3)
        .map((e) => readTrackEmitter(region, e.offset, false));
}

const quarterWave = Int16Array.from({ length: 1024 }, (_, i) =>
    Math.floor(32767 * Math.sin((i * Math.PI) / 2046)),
);
/**
 * Samples the cartridge's fixed-point sine lookup table.
 * @param angle Rotation in native angle units, with 65536 units per turn.
 * @returns Signed amplitude in the range -32767 through 32767.
 */
export function sins(angle: number): number {
    const index = (angle >>> 4) & 1023;
    return quarterWave[angle & 0x4000 ? 1023 - index : index] * (angle & 0x8000 ? -1 : 1);
}

/**
 * Converts a particle coordinate to the game's signed 16-bit representation.
 * @param value Floating-point coordinate to round and truncate.
 * @returns Truncated coordinate after single-precision rounding and signed wrapping.
 */
export function emitterCoordinate(value: number): number {
    return (Math.fround(value) << 16) >> 16;
}

const first = vec3.create();
const second = vec3.create();
/**
 * Writes the rotated billboard corners and their individual depths into caller-owned arrays.
 * @param corners Four packed corner records in winding order.
 * @param depths Per-corner depth values in the same order as the corners.
 * @param camera Camera used to project the scene.
 * @param center Center of the particle in track coordinates.
 * @param sine Fixed-point sine of the billboard rotation.
 * @param cosine Fixed-point cosine of the billboard rotation.
 * @param radius Particle radius in game units.
 */
export function writeXG2EmitterCorners(
    corners: Float32Array,
    depths: Float32Array,
    camera: ReadonlyMat4,
    center: vec3,
    sine: number,
    cosine: number,
    radius: number,
): void {
    const f = Math.fround;
    const scale = radius / 32768;
    for (let k = 0; k < 3; k++) {
        const side = -camera[k];
        const up = camera[4 + k];
        first[k] = f(f(side * sine) + f(up * cosine)) * scale;
        second[k] = f(f(side * cosine) - f(up * sine)) * scale;
    }
    for (let i = 0; i < 4; i++) {
        const offset = i % 2 ? second : first;
        const sign = i < 2 ? 1 : -1;
        corners[4 * i] = emitterCoordinate(center[0] + sign * offset[0]);
        corners[4 * i + 1] = emitterCoordinate(center[1] + sign * offset[1]);
        depths[i] = emitterCoordinate(center[2] + sign * offset[2]);
    }
}

/** Maintains eight smoke particles for a track or cinematic source. */
export class Emitter {
    /** Smoke records containing age, rotation, radius, position, weight and opacity. */
    public readonly particles = Array.from({ length: 8 }, (_, i) => ({
        /** Current stage of the particle cycle. */
        phase: 0,
        /** Counter within the current smoke stage. */
        ticks: 320 - 33 * i,
        /** Billboard rotation in native angle units. */
        angle: 0,
        /** Rotation increment per tick. */
        speed: 1820,
        /** Current billboard radius in native units. */
        radius: 100,
        /** Current particle position in native coordinates. */
        position: vec3.create(),
        /** Fixed-point blend from the initial to the target smoke color. */
        weight: 0,
        /** Particle opacity in byte units. */
        alpha: 0,
    }));
    private tick = -513;
    private lastSeen = -1;

    /**
     * Initializes staggered particle lifetimes and the random source.
     * @param random Random source used for the game's deterministic simulation.
     * @param xg2 Selects XG2 data layout and simulation rules.
     * @param origin Optional initial position of the particle source.
     */
    constructor(
        private random: (limit: number) => number,
        private xg2: boolean,
        origin?: vec3,
    ) {
        if (origin) {
            for (const p of this.particles) {
                vec3.copy(p.position, origin);
            }
        }
        if (xg2) {
            for (const p of this.particles) {
                p.ticks--;
                p.speed = 200;
            }
        }
    }

    /**
     * Advances particle motion, color weights and respawn by one simulation tick.
     * @param placement Decoded position and behavior for this effect source.
     * @param wind Optional wind vector applied during this tick.
     */
    public advance(placement?: TrackEmitterPlacement, wind?: vec3): void {
        for (const p of this.particles) {
            if (p.phase === 0) {
                if (--p.ticks === 0) {
                    p.alpha = p.weight = 0;
                    if (!this.xg2) {
                        p.angle = 0;
                    }
                    p.speed = this.random(100) + 100;
                    if (this.random(2)) {
                        p.speed = -p.speed;
                    }
                    p.phase = 1;
                }
            } else {
                if (placement) {
                    vec3.add(p.position, p.position, placement.velocity);
                    if (p.phase !== 1 && placement.influence > 0) {
                        for (let k = 0; k < 3; k++) {
                            p.position[k] += Math.fround(wind![k] * placement.influence);
                        }
                    }
                } else {
                    p.position[1] += 2;
                }
                if (p.phase === 1) {
                    p.alpha = (255 * p.ticks) >> 12;
                    p.ticks += 128;
                    if (p.ticks === 4096) {
                        p.alpha = 255;
                        p.phase = 2;
                        p.ticks = 32;
                    }
                } else {
                    p.radius++;
                    if (p.phase === 2) {
                        if (--p.ticks === 0) {
                            p.phase = 3;
                        }
                    } else {
                        if (p.ticks > 3072) {
                            p.alpha = ((4096 - p.ticks) * 4 * 255) >> 12;
                        }
                        p.weight += 20;
                        p.ticks += 20;
                        if (p.ticks >= 4096) {
                            p.ticks = 1;
                            p.phase = 0;
                            vec3.zero(p.position);
                            p.radius = 100;
                        }
                    }
                }
            }
            p.angle = (p.angle - p.speed) & 0xffff;
        }
    }

    /** Warms up a cinematic emitter before its first visible frame. */
    public primeBound(): void {
        while (this.tick < -1) {
            this.advance();
            this.tick++;
        }
    }

    /**
     * Advances a bound emitter to the requested time.
     * @param time Position on the animation timeline in native frame units.
     * @returns Number of simulated ticks including the warm-up.
     */
    public updateBound(time: number): number {
        const elapsed = time - this.lastSeen;
        const target = this.lastSeen < 0 ? 0 : this.tick + (elapsed > 6 ? 1 : Math.max(0, elapsed));
        this.lastSeen = time;
        while (this.tick < target) {
            this.tick++;
            this.advance();
        }
        return this.tick + 513;
    }

    /**
     * Writes bound particle geometry and colors using the sampled cinematic slot.
     * @param time Position on the animation timeline in native frame units.
     * @param data Destination array for particle positions, colors and opacity.
     * @param slot Sampled animation slot driving the effect.
     */
    public prepare(time: number, data: Float32Array, slot: AnimationSlot): void {
        const scroll = this.updateBound(time);
        const whitening =
            this.xg2 && slot.kind === 72
                ? Math.min(Math.fround(Math.abs(slot.roll) * Math.fround(1 / 90)), 1)
                : 0;
        const opacity = Math.trunc((1 - whitening) * 255);
        for (const [i, p] of this.particles.entries()) {
            const at = 32 + i * 4;
            const dx = (sins(p.angle) * p.radius) / 32768;
            const dy = (sins(p.angle + 16384) * p.radius) / 32768;
            data[at] = this.xg2 ? dx : Math.floor(dx);
            data[at + 1] = this.xg2 ? dy : Math.floor(dy);
            data[at + 2] = p.position[1];
            for (let c = 0; c < 3; c++) {
                const target = Math.trunc(slot.color[c] * (1 - whitening) + whitening * 255);
                data[at + 32 + c] = (255 + (((target - 255) * p.weight) >> 12)) / 255;
            }
            data[at + 35] = p.phase ? Math.trunc((p.alpha * opacity) / 255) / 255 : 0;
        }
        data[96] = 1;
        data[97] = (scroll & 0x3fff) / 128;
        data[98] = ((scroll * 2) & 0x3fff) / 128;
    }
}

/** Simulates the smoke emitters active on a track route with shared wind. */
export class TrackEmitters {
    /** Particle simulations paired with the filtered placements. */
    public readonly states: Emitter[];
    private tick = 0;
    private wind = vec3.create();
    private target = vec3.fromValues(5, 0, 0);
    private targetTicks = 500;

    /** Route-filtered placements in simulation order. */
    public readonly placements: TrackEmitterPlacement[];

    /**
     * Filters and mirrors placements for the chosen route and creates their simulations.
     * @param source Unfiltered smoke placements for the track.
     * @param random Random source used for the game's deterministic simulation.
     * @param variant Route index from zero through five, including the mirrored routes.
     * @param xg2 Selects XG2 data layout and simulation rules.
     */
    constructor(
        /** Unfiltered smoke placements for the track. */
        public readonly source: TrackEmitterPlacement[],
        private random: (limit: number) => number,

        /** Route index from zero through five, including the mirrored routes. */
        public readonly variant = 0,
        xg2 = false,
    ) {
        this.placements = source
            .filter((p) => p.routes & (1 << variant % 3))
            .map((p) => {
                if (variant < 3) {
                    return p;
                }
                const position = vec3.clone(p.position);
                const velocity = vec3.clone(p.velocity);
                position[0] = 0 - position[0];
                velocity[0] = 0 - velocity[0];
                return { ...p, position, velocity };
            });
        this.states = this.placements.map(
            (p) => new Emitter(random, xg2, xg2 ? undefined : p.position),
        );
    }

    /**
     * Advances the emitters and shared wind to the requested tick.
     * @param tick Current simulation time in native ticks.
     * @param frameTicks Number of simulation ticks in one graphics update.
     */
    public advanceTo(tick: number, frameTicks = 1): void {
        while (this.tick < tick) {
            const steps = Math.min(frameTicks, tick - this.tick);
            for (let i = 0; i < this.states.length; i++) {
                for (let j = 0; j < steps; j++) {
                    this.states[i].advance(this.placements[i], this.wind);
                }
            }
            this.tick += steps;
            if (this.targetTicks > 0) {
                this.targetTicks--;
            } else {
                this.target[0] = ((this.random(400) - 200) / 40) | 0;
                this.target[2] = ((this.random(400) - 200) / 40) | 0;
                this.targetTicks = this.random(400) + 100;
            }
            for (const k of [0, 2]) {
                const difference = Math.trunc(this.wind[k] - this.target[k]);
                this.wind[k] -= Math.sign(difference) * Math.fround(0.2);
            }
        }
    }
}

/** Reproduces the games' deterministic additive and XOR random sequence. */
export class GameRandom {
    private xorState = 0xf676;
    private addState = 0x8770;

    /**
     * Restores both generator words, defaulting to the cartridge seeds.
     * @param xorState Initial state of the XOR generator word.
     * @param addState Initial state of the additive generator word.
     */
    public reset(xorState = 0xf676, addState = 0x8770): void {
        this.xorState = xorState;
        this.addState = addState;
    }

    /**
     * Advances the generator once.
     * @param limit Exclusive upper bound on the generated value.
     * @returns Nonnegative integer below the supplied upper bound.
     */
    public next(limit: number): number {
        const mixed = ((this.xorState ^ this.addState) + 7) & 0xffff;
        this.xorState = ((mixed << 1) | (mixed >>> 15)) & 0xffff;
        const value = ((this.addState - 0x5347) ^ 0x7c9f) & 0xffff;
        this.addState = ((value >>> 1) | (value << 15)) & 0xffff;
        return (this.xorState & 0x7fff) % limit;
    }
}
