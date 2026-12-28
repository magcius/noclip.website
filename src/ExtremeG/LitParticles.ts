import { mat4, vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import type { GfxRenderInstManager } from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { GameRandom } from './Emitter.js';
import type { FogSample, PathFog } from './Fog.js';
import type { Entity } from './Objects.js';
import {
    LEVEL_SCALE,
    type AnimatedModel,
    type LevelRenderer,
    LitParticleProgram,
} from './Render.js';
import type { TrackAnimation } from './TrackAnimation.js';

const f = Math.fround;
const radians = f(0.017453292);

/** One source of lit model particles with an optional animation schedule. */
export class LitParticleEmitter {
    /** Eight particle records with age, position, velocity and visibility. */
    public readonly particles = Array.from({ length: 8 }, () => ({
        /** Elapsed particle lifetime in simulation ticks. */
        age: 0,
        /** Current particle position in native coordinates. */
        position: vec3.create(),
        /** Current displacement per simulation tick. */
        velocity: vec3.create(),
        /** Whether the particle passed the camera visibility test. */
        visible: true,
    }));
    /** Packed scene light colors and directions used to shade each model. */
    public readonly lights = new Float32Array(60);
    /** Target point used to aim particle motion. */
    public readonly target: vec3;
    /** Ticks at which a scheduled emitter starts emitting. */
    public readonly triggers = new Set<number>();
    /** Remaining emission time for a triggered burst. */
    public emission: number;
    private speed: number;

    /**
     * Builds the emitter's launch direction, target and lighting.
     * @param position Point in native track coordinates.
     * @param launch Initial launch vector of emitted particles.
     * @param size Base scale of each emitted particle model.
     * @param up Local up vector at the placement.
     * @param color Color components in source order.
     * @param scheduled Whether emission is driven by explicit animation triggers.
     */
    constructor(
        /** Point in native track coordinates. */
        public position: vec3,
        /** Initial launch vector of emitted particles. */
        public launch: vec3,
        /** Base scale of each emitted particle model. */
        public size: number,
        up: vec3,
        color: ArrayLike<number>,
        /** Whether emission is driven by explicit animation triggers. */
        public scheduled: boolean,
    ) {
        this.emission = scheduled ? -1 : 0;
        this.target = vec3.scale(vec3.create(), up, -64);
        this.speed = f(Math.sqrt(f(f(f(launch[0] ** 2) + f(launch[1] ** 2)) + f(launch[2] ** 2))));
        for (let k = 0; k < 3; k++) {
            this.lights[k] = ((3 * color[k]) >> 3) / 255;
            this.lights[4 + k] = color[k] / 255;
            this.lights[32 + k] = (Math.trunc(f(up[k] * 127)) << 24) >> 24;
        }
    }

    /**
     * Advances one simulation tick and recycles expired particles.
     * @param random Random source used for the game's deterministic simulation.
     * @param broad Selects the broad particle dispersion pattern.
     */
    public advance(random: GameRandom, broad: boolean): void {
        for (const p of this.particles) {
            if (p.age > 0) {
                vec3.add(p.position, p.position, p.velocity);
                if (!broad) {
                    for (let k = 0; k < 3; k++) {
                        p.velocity[k] = f(f(p.velocity[k] * 15) + this.target[k]) / 16;
                    }
                }
                if (++p.age > 96 && !p.visible) {
                    p.age = 0;
                }
            } else if (this.emission >= 0 && random.next(256) < 16) {
                for (let k = 0; k < 3; k++) {
                    p.velocity[k] =
                        this.launch[k] + f((random.next(256) - 128) * this.speed) / 1024;
                }
                for (let k = 0; k < 3; k++) {
                    p.position[k] =
                        this.position[k] +
                        f((random.next(256) - 128) * this.speed) * (broad ? 0.25 : 0.03125);
                }
                p.age = 1;
                p.visible = true;
            }
        }
        if (this.emission > 0 && --this.emission === 0) {
            this.emission = -1;
        }
    }
}

/**
 * Decodes XG1 lit particle objects and their road-aligned launch parameters.
 * @param entities Decoded track entity records to examine.
 * @param region Decompressed track region containing the entity stream.
 * @param path Racing-line sampler providing placement and orientation.
 * @returns Lit emitters in track entity order.
 */
export function readLitEmitters(
    entities: Entity[],
    region: ArrayBufferSlice,
    path: PathFog,
): LitParticleEmitter[] {
    const v = region.createDataView();
    return entities
        .filter((e) => e.type === 13)
        .map((e) => {
            const at = e.offset;
            const pos = vec3.fromValues(e.x, e.y, e.z);
            const launch = vec3.fromValues(
                v.getInt16(at + 2) / 32,
                v.getInt16(at + 4) / 32,
                v.getInt16(at + 6) / 32,
            );
            return new LitParticleEmitter(
                pos,
                launch,
                v.getInt32(at + 20) / 1024,
                path.placementUp(pos, 0),
                region.createTypedArray(Uint8Array, at + 25, 3),
                false,
            );
        });
}

/**
 * Adds emitters and trigger ticks referenced by animated track objects.
 * @param emitters Collection of particle sources for this track.
 * @param schedules Authored track animation schedules containing emission triggers.
 * @param path Racing-line sampler providing placement and orientation.
 */
export function addScheduledEmitters(
    emitters: LitParticleEmitter[],
    schedules: TrackAnimation[],
    path: PathFog,
): void {
    for (const s of schedules.slice(0, 2)) {
        const index = s.animation.slots.findIndex((slot) => slot.kind === 28);
        const slot = s.animation.slots[index];
        const origin = schedules[index].origin;
        const forward = slot.initialForward();
        const axis = [forward[0], -forward[2], forward[1]];
        const pos = vec3.fromValues(slot.position[0], -slot.position[2], slot.position[1]);
        const launch = vec3.create();
        for (let k = 0; k < 3; k++) {
            pos[k] = Math.trunc(Math.trunc(pos[k] - origin[k]) + axis[k] * 24);
            launch[k] = Math.trunc(axis[k] * 96) / 32;
        }
        const e = new LitParticleEmitter(
            pos,
            launch,
            1,
            path.placementUp(pos, 0),
            [255, 210, 180],
            true,
        );
        s.onEmission = (tick) => e.triggers.add(tick);
        emitters.push(e);
    }
}

/** Simulates and draws lit particles as repeated instances of one mesh. */
export class LitTrackParticles {
    private tick = 0;
    private random = new GameRandom();
    private actor: AnimatedModel = {
        slot: { visible: true, kind: 13, scale: 1 },
        animation: { frame: 0, lights: new Float32Array(60) },
        brightness: 1,
        screenSprite: false,
        matrix: mat4.create(),
    };

    /**
     * Associates the shared model with the track's emitters.
     * @param emitters Collection of particle sources for this track.
     * @param model Shared model instanced for each visible particle.
     * @param broad Selects the broad particle dispersion pattern.
     */
    constructor(
        /** Collection of particle sources for this track. */
        public emitters: LitParticleEmitter[],
        private model: LevelRenderer,
        private broad: boolean,
    ) {}

    /**
     * Advances visible emitters and handles seeks and scheduled bursts.
     * @param tick Current simulation time in native ticks.
     * @param eye Camera world matrix used to determine visible emitters.
     * @param far Far clipping distance in native track units.
     */
    public update(tick: number, eye: mat4, far: number): void {
        const eyeX = eye[12] / LEVEL_SCALE;
        const eyeY = eye[13] / LEVEL_SCALE;
        const eyeZ = eye[14] / LEVEL_SCALE;
        if (tick < this.tick) {
            this.tick = 0;
            this.random.reset();
            for (const e of this.emitters) {
                e.emission = e.scheduled ? -1 : 0;
                for (const p of e.particles) {
                    p.age = 0;
                    p.visible = true;
                }
            }
        }
        do {
            const advance = this.tick < tick;
            if (advance) {
                this.tick++;
            }
            for (const e of this.emitters) {
                if (advance) {
                    e.advance(this.random, this.broad);
                    if (e.triggers.delete(this.tick)) {
                        e.emission = 120;
                    }
                }
                for (const p of e.particles) {
                    if (!p.age) {
                        continue;
                    }
                    const x = p.position[0] - eyeX;
                    const y = p.position[1] - eyeY;
                    const z = p.position[2] - eyeZ;
                    p.visible =
                        x * x + y * y + z * z < far * far &&
                        x * eye[8] + y * eye[9] + z * eye[10] < 0;
                }
            }
        } while (this.tick < tick);
    }

    /**
     * Draws the currently visible particles using their emitter's lighting.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param effects Active render options for this pass.
     * @param fog Camera environment used for clipping, color and distance fog.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        effects: {
            /** Enables backface culling on geometry that requests it. */
            culling: boolean;
        },
        fog?: FogSample,
    ): void {
        this.actor.program ??= manager.gfxRenderCache.createProgram(new LitParticleProgram());
        const matrix = this.actor.matrix;
        for (const e of this.emitters) {
            e.lights[7] = input.camera.aspect * 120;
            e.lights[11] = 240 / input.backbufferHeight;
            this.actor.animation.lights.set(e.lights);
            for (const [i, p] of e.particles.entries()) {
                if (!p.age || !p.visible) {
                    continue;
                }
                const phase = p.age * i;
                mat4.fromZRotation(matrix, f(f(phase * 0.7625) * radians));
                mat4.rotateY(matrix, matrix, f(f(phase * 1.05) * radians));
                mat4.rotateX(matrix, matrix, f(f(phase * 0.7375) * radians));
                const scale = f(f(i * 0.0125 + 0.05) * e.size);
                for (let k = 0; k < 12; k++) {
                    matrix[k] = Math.trunc(f(matrix[k] * scale) * 65536) / 65536;
                }
                for (let k = 0; k < 3; k++) {
                    matrix[12 + k] = p.position[k] * LEVEL_SCALE;
                }
                this.model.prepareToRender(manager, input, 0, effects, fog, this.actor);
            }
        }
    }
}
