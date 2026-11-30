import { mat4, vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { ImageSize } from '../Common/N64/Image.js';
import type { FakeTextureHolder } from '../TextureHolder.js';
import type { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import type { GfxRenderInstManager } from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { GameRandom, TrackEmitterVolume } from './Emitter.js';
import type { FogSample } from './Fog.js';
import { decodeIndexed, readTLUT, XG2 } from './Level.js';
import { JumpingFish } from './JumpingFish.js';
import { readQuadVertices } from './MenuSprite.js';
import { LEVEL_SCALE, LevelRenderer, LitParticleProgram, type AnimatedModel } from './Render.js';
import { setDirectionUpBasis } from './TwoColorEffect.js';
import { normalizeMotionVector } from './WanderingMotion.js';

const f = Math.fround;
const eye = vec3.create();
const relative = vec3.create();
const push = vec3.create();
const direction = vec3.create();
const dot = (a: vec3, b: vec3) => f(f(f(a[0] * b[0]) + f(a[1] * b[1])) + f(a[2] * b[2]));
const colors = [
    [256, 256, 256],
    [192, 192, 192],
    [96, 96, 255],
    [192, 128, 192],
];

/** Simulates a group of XG2 track particles inside an authored volume. */
export class TrackParticleCluster extends TrackEmitterVolume {
    /** Individual particles with positions and motion state. */
    public readonly particles = Array.from({ length: 8 }, () => ({
        /** Current particle position in native coordinates. */
        position: vec3.create(),
        /** Current displacement per simulation tick. */
        velocity: vec3.create(),
        /** Desired travel vector toward which the particle turns. */
        steering: vec3.create(),
    }));

    /**
     * Reinitializes the cluster using the supplied random sequence.
     * @param rng Deterministic game random generator.
     */
    public reset(rng: GameRandom): void {
        for (const p of this.particles) {
            vec3.copy(p.position, this.centre);
            vec3.copy(p.velocity, this.basis[0]);
            vec3.copy(p.steering, this.basis[0]);
            for (let axis = 0; axis < 3; axis++) {
                const offset = f(this.extents[axis] * (rng.next(256) / 512 + 0.25));
                for (let k = 0; k < 3; k++) {
                    p.position[k] += f(this.basis[axis][k] * offset);
                }
            }
        }
    }

    /**
     * Advances the cluster by the requested simulation steps.
     * @param steps Number of simulation ticks to advance.
     * @param rng Deterministic game random generator.
     */
    public advance(steps: number, rng: GameRandom): void {
        const blend = f(steps * f(0.025));
        for (const [i, p] of this.particles.entries()) {
            for (let k = 0; k < 3; k++) {
                p.position[k] += f(p.velocity[k] * steps);
            }
            vec3.zero(push);
            let blocked = false;
            for (let axis = 0; axis < 3; axis++) {
                const basis = this.basis[axis];
                const extent = this.extents[axis];
                vec3.subtract(relative, p.position, this.centre);
                const distance = dot(relative, basis);
                if (distance < 0 || distance > extent) {
                    const excess = distance < 0 ? distance : f(distance - extent);
                    for (let k = 0; k < 3; k++) {
                        p.position[k] -= f(basis[k] * excess);
                    }
                }
                if (distance > extent) {
                    push[axis] = -1;
                } else if (distance < 64) {
                    push[axis] = 1;
                } else if (distance > extent - 64) {
                    push[axis] = -1;
                }
                blocked ||= push[axis] !== 0;
            }
            if (blocked || rng.next(256) < steps * 8) {
                if (rng.next(256) < 32) {
                    vec3.zero(p.steering);
                    for (let axis = 0; axis < 3; axis++) {
                        if (!push[axis]) {
                            push[axis] = rng.next(256) / 128 - 1;
                        }
                        if (axis === 2) {
                            push[axis] *= f(0.15);
                        }
                        for (let k = 0; k < 3; k++) {
                            p.steering[k] += f(this.basis[axis][k] * push[axis]);
                        }
                    }
                } else {
                    const target = rng.next(4);
                    vec3.subtract(
                        p.steering,
                        this.particles[target === i ? (i + 1) % 8 : target].position,
                        p.position,
                    );
                }
                normalizeMotionVector(p.steering);
                const lift = f(dot(p.steering, this.basis[2]) * 0.25);
                for (let k = 0; k < 3; k++) {
                    p.steering[k] = f(p.steering[k] - f(this.basis[2][k] * lift)) * 12;
                }
            }
            for (let k = 0; k < 3; k++) {
                p.velocity[k] = f(p.velocity[k] * f(1 - blend)) + f(p.steering[k] * blend);
            }
        }
    }
}

/** Draws animated fish and particle clusters using shared model artwork. */
export class TrackFish {
    private model: LevelRenderer;
    private actor: AnimatedModel = {
        animation: { frame: 0, lights: new Float32Array(60) },
        slot: { kind: 25, visible: true, scale: 1 },
        matrix: mat4.create(),
        brightness: 1,
        screenSprite: false,
    };
    private active: (TrackParticleCluster | JumpingFish)[] = [];
    private rng = new GameRandom();
    private variant = -1;
    private tick = 0;

    /**
     * Creates model resources for the track's fish placements.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param placements Decoded placements that instantiate this effect.
     * @param art Decoded artwork used by the renderer.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        private placements: (TrackParticleCluster | JumpingFish)[],
        art: ArrayBufferSlice,
    ) {
        const size = ImageSize.G_IM_SIZ_8b;
        const palette = readTLUT(art, 64 + 1024, size, false);
        const vertices = readQuadVertices(art);
        for (const v of vertices) {
            v.s /= 2;
            v.t /= 2;
        }
        const pixels = decodeIndexed(art, 64, 32, 32, size, palette);
        this.model = new LevelRenderer(
            cache,
            [{ vertices, indices: [0, 1, 2, 0, 2, 3], texture: 0, doubleSided: true }],
            [
                {
                    key: 0,
                    name:
                        placements[0] instanceof JumpingFish
                            ? 'Earth 2 / Jumping fish'
                            : 'Aqua 2 / Fish',
                    width: 32,
                    height: 32,
                    pixels,
                },
            ],
            holder,
            XG2,
            [],
            null,
            'animated',
        );
        const program = new LitParticleProgram(true);
        program.setDefineBool('TRACK_FISH', true);
        this.actor.program = cache.createProgram(program);
    }

    /**
     * Advances visible fish for the selected route.
     * @param tick Current simulation time in native ticks.
     * @param variant Route index, including mirrored variants where supported.
     * @param camera Camera used to project the scene.
     */
    public update(tick: number, variant: number, camera: mat4): void {
        vec3.set(
            eye,
            ((variant >= 3 ? -1 : 1) * camera[12]) / LEVEL_SCALE,
            camera[13] / LEVEL_SCALE,
            camera[14] / LEVEL_SCALE,
        );
        if (this.variant !== variant || this.tick > tick) {
            this.active = this.placements.filter((e) => e.routes & (1 << variant % 3));
            this.rng.reset();
            for (const e of this.active) {
                e.reset(this.rng);
            }
            this.variant = variant;
            this.tick = 0;
        }
        for (let t = this.tick ? this.tick + 2 : 1; t <= tick; t += 2) {
            for (const e of this.active) {
                e.advance(2, this.rng, eye);
            }
            this.tick = t;
        }
    }

    /**
     * Draws the visible fish and their animated models.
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
        const camera = input.camera.worldMatrix;
        const mirror = this.variant >= 3 ? -1 : 1;
        const lights = this.actor.animation.lights;
        const m = this.actor.matrix;
        lights[7] = input.camera.aspect * 120;
        lights[11] = 240 / input.backbufferHeight;
        for (const e of this.active) {
            lights.set(colors[e.kind - 4], 16);
            for (const [i, p] of e.particles.entries()) {
                const jumping = 'phase' in p;
                if (jumping && p.phase < 0) {
                    continue;
                }
                const x = p.position[0] * mirror;
                const y = p.position[1];
                const z = p.position[2];
                vec3.set(
                    relative,
                    x - camera[12] / LEVEL_SCALE,
                    y - camera[13] / LEVEL_SCALE,
                    z - camera[14] / LEVEL_SCALE,
                );
                if (
                    (fog && dot(relative, relative) >= fog.far * fog.far) ||
                    relative[0] * camera[8] + relative[1] * camera[9] + relative[2] * camera[10] >=
                        0
                ) {
                    continue;
                }
                vec3.copy(direction, p.velocity);
                direction[0] *= mirror;
                normalizeMotionVector(direction);
                const up = e.basis[2];
                const ux = jumping ? relative[0] : up[0] * mirror;
                const uy = jumping ? relative[1] : up[1];
                const uz = jumping ? relative[2] : up[2];
                setDirectionUpBasis(m, -direction[0], -direction[1], -direction[2], -ux, -uy, -uz);
                const scale = jumping ? 1 : f(f(0.85) + f(f(0.0375) * i));
                for (let k = 0; k < 12; k++) {
                    m[k] = Math.trunc(f(m[k] * scale) * 65536) / 65536;
                }
                m[12] = x * LEVEL_SCALE;
                m[13] = y * LEVEL_SCALE;
                m[14] = z * LEVEL_SCALE;
                let highlight: number;
                if (jumping) {
                    direction[0] *= mirror;
                    const alignment = f(1 - Math.abs(dot(direction, up)));
                    highlight = f(alignment * f(alignment * 0.75));
                } else {
                    normalizeMotionVector(relative);
                    const alignment = Math.abs(dot(direction, relative));
                    highlight = f(alignment * 0.75);
                    for (let j = 1; j < 6; j++) {
                        highlight = f(highlight * alignment);
                    }
                }
                lights[19] = Math.trunc(f(highlight * 255));
                this.model.prepareToRender(manager, input, 0, effects, fog, this.actor);
            }
        }
    }

    /**
     * Releases the GPU resources owned by this track fish instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        this.model.destroy(device);
    }
}
