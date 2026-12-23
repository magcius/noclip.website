import { mat4, vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import type { GfxDevice, GfxProgram } from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import type { GfxRenderInst, GfxRenderInstManager } from '../gfx/render/GfxRenderInstManager.js';
import type { FakeTextureHolder } from '../TextureHolder.js';
import type { ViewerRenderInput } from '../viewer.js';
import { DampedMotion } from './DampedMotion.js';
import { readIntensityQuad } from './MenuSprite.js';
import { GameRandom, TrackEmitterVolume } from './Emitter.js';
import { WanderingMotion } from './WanderingMotion.js';
import type { FogSample } from './Fog.js';
import { XG2, type LevelMesh, type LevelTexture } from './Level.js';
import { LEVEL_SCALE, LevelRenderer, LitParticleProgram, type AnimatedModel } from './Render.js';
import { setDirectionUpBasis } from './TwoColorEffect.js';
import { wave } from './TrackFlocks.js';
import { appendModel } from './Vehicle.js';

const f = Math.fround;
const fixed = (v: number) => Math.trunc(f(v) * 65536) / 65536;

const canousPhases = [
    [0x71f0, 0x9010],
    [0x3040, 0x4e60, 0x4ed0],
    [0xd9a0, 0xf7c0, 0xf830, 0xf8a0],
];

const modelScales = [0.75, f(0.15), f(0.035), f(0.65)];

/** Placed XG2 scenery model with optional simulated motion. */
export class TrackModelPlacement extends TrackEmitterVolume {
    /** Spring-like motion state for damped models. */
    public readonly damped?: DampedMotion;
    /** Motion state for freely wandering models. */
    public readonly wander?: WanderingMotion;

    /**
     * Decodes the model placement and selects the appropriate motion behavior.
     * @param v Binary view containing the placement record.
     * @param at Byte offset of the record in the source view.
     */
    constructor(v: DataView, at: number) {
        super(v, at);
        if (this.kind === 8) {
            this.damped = new DampedMotion(this.centre, this.basis, this.extents);
        } else if (this.kind >= 2) {
            this.wander = new WanderingMotion(this.centre, this.basis, this.extents);
        }
    }

    /**
     * Writes the animated and optionally mirrored track position.
     * @param out Destination position vector updated in place.
     * @param tick Current simulation time in native ticks.
     * @param phase Phase offset in the native animation cycle.
     * @param mirror Reflection of the track across its X axis.
     */
    public position(out: vec3, tick: number, phase: number, mirror: boolean): void {
        if (tick <= 0) {
            vec3.copy(out, this.centre);
            if (mirror) {
                out[0] *= -1;
            }
            return;
        }
        let x: number;
        let y: number;
        let z: number;
        if (this.kind === 1) {
            const time = tick + phase;
            const angle = f(time * f(1 / 56));
            const extent = (i: number, a: number, b: number) =>
                f(f(this.extents[i] * f(f(a * 2 + b) + 3)) * f(1 / 6));
            x = extent(0, wave(angle), wave(f(time * f(1 / 61))));
            y = extent(1, wave(angle, true), wave(f(time * f(1 / 73)), true));
            z = f(this.extents[2] * f(wave(f(time * f(1 / 38))) + 1)) * 0.5;
        } else {
            const angle = f(tick * f(1 / 80));
            x = f(this.extents[0] * f(wave(angle) * 0.5 + 0.5));
            y = f(this.extents[1] * f(wave(angle, true) * 0.5 + 0.5));
            z = f(this.extents[2] * f(wave(f(tick * f(1 / 250))) * 0.5 + 0.5));
        }
        for (let k = 0; k < 3; k++) {
            out[k] =
                f(f(this.centre[k] + f(this.basis[0][k] * x)) + f(this.basis[1][k] * y)) +
                f(this.basis[2][k] * z);
        }
        if (mirror) {
            out[0] *= -1;
        }
    }
}

/** Simulates and draws the track's placed 3D scenery models. */
export class TrackModels {
    private models = new Map<number, LevelRenderer[]>();
    private rng = new GameRandom();
    private moving: TrackModelPlacement[];
    private glow?: LevelRenderer;
    private glowProgram?: GfxProgram;
    private fadeProgram?: GfxProgram;
    private bodyProgram: GfxProgram;
    private side = vec3.create();
    private tick = 0;
    private variant = -1;
    private base = mat4.create();
    private readonly framebufferDraws: GfxRenderInst[] = [];
    private up = vec3.create();
    private forward = vec3.create();
    private position = vec3.create();
    private actor: AnimatedModel = {
        animation: { frame: 0, lights: new Float32Array(60) },
        slot: { kind: 25, visible: true, scale: 1 },
        matrix: mat4.create(),
        brightness: 1,
        screenSprite: false,
    };

    /**
     * Decodes the model resources referenced by the placements.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param placements Decoded placements that instantiate this effect.
     * @param resources Model resource data indexed by the placement resource identifier.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        private placements: TrackModelPlacement[],
        resources: Map<number, ArrayBufferSlice>,
    ) {
        this.moving = placements.filter((e) => e.wander || e.damped);
        const names = [
            'Canous 2 / Oscillating model',
            'Canous 2',
            'Farron 1 / Wandering model',
            'Farron 1 / Alternate wandering model',
        ];
        for (const [kind, art] of resources) {
            const parts =
                kind === 0 || kind === 8 ? [''] : [' / Body', ' / Right wing', ' / Left wing'];
            this.models.set(
                kind,
                parts.map((part, index) => {
                    const meshes: LevelMesh[] = [];
                    const textures: LevelTexture[] = [];
                    appendModel(
                        art,
                        (kind === 8 ? 'Tart 2 / Flyby' : names[kind]) + part,
                        meshes,
                        textures,
                        false,
                        false,
                        index,
                        false,
                        true,
                    );
                    if (kind >= 2 && index > 0) {
                        for (const mesh of meshes) {
                            mesh.translucent = true;
                            mesh.primitiveColor = mesh.texture !== null ? 0xffffff80 : 0xffffffff;
                            mesh.rdpWing = kind === 3 && mesh.texture === null;
                        }
                    }
                    return new LevelRenderer(
                        cache,
                        meshes,
                        textures,
                        holder,
                        XG2,
                        [],
                        null,
                        'animated',
                    );
                }),
            );
            if (kind === 8) {
                const fade = new LitParticleProgram(true);
                fade.setDefineBool('TRACK_MODEL_FADE', true);
                this.fadeProgram = cache.createProgram(fade);
                const quad = art.byteLength - 1088;
                const { meshes, textures } = readIntensityQuad(
                    art.slice(quad, quad + 64),
                    [art.createDataView(quad + 64, 512), art.createDataView(quad + 576, 512)],
                    ['Tart 2 / Engine glow', 'Tart 2 / Engine highlight'],
                    false,
                );
                this.glow = new LevelRenderer(
                    cache,
                    meshes,
                    textures,
                    holder,
                    XG2,
                    [],
                    null,
                    'animated',
                );
                const program = new LitParticleProgram(true);
                program.setDefineBool('TRACK_ENGINE_GLOW', true);
                this.glowProgram = cache.createProgram(program);
            }
        }
        this.bodyProgram = cache.createProgram(new LitParticleProgram(true));
        const lights = this.actor.animation.lights;
        lights.fill(96 / 255, 0, 3);
        lights.fill(1, 4, 7);
        lights.set([-32, -100, -32], 32);
    }

    /**
     * Advances the motion simulations for the selected route.
     * @param tick Current simulation time in native ticks.
     * @param variant Route index, including mirrored variants where supported.
     */
    public update(tick: number, variant: number): void {
        if (!this.moving.length) {
            return;
        }
        if (tick < this.tick || variant !== this.variant) {
            this.rng.reset();
            for (const e of this.moving) {
                e.wander?.reset();
                e.damped?.reset(variant >= 3);
            }
            this.tick = 0;
            this.variant = variant;
        }
        for (let t = this.tick ? this.tick + 2 : 1; t <= tick; t += 2) {
            for (const e of this.moving) {
                if (!(e.routes & (1 << variant % 3))) {
                    continue;
                }
                e.wander?.advance(t, 2, this.rng);
                e.damped?.advance(2, this.rng, variant >= 3);
            }
            this.tick = t;
        }
    }

    /**
     * Submits the visible scenery models with their sampled poses.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param effects Active render options for this pass.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param tick Current simulation time in native ticks.
     * @param variant Route index, including mirrored variants where supported.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        effects: {
            /** Enables backface culling on geometry that requests it. */
            culling: boolean;
        },
        fog: FogSample | undefined,
        tick: number,
        variant: number,
    ): void {
        this.framebufferDraws.length = 0;
        const route = variant % 3;
        const mirror = variant >= 3;
        tick = tick > 0 && !(tick & 1) ? tick - 1 : tick;
        const lights = this.actor.animation.lights;
        lights[7] = input.camera.aspect * 120;
        lights[11] = 240 / input.backbufferHeight;
        const camera = input.camera.worldMatrix;
        let index = 0;
        let glowIndex = 0;
        for (const e of this.placements) {
            if (!(e.routes & (1 << route))) {
                continue;
            }
            const phase = e.kind === 1 ? canousPhases[route][index++] : 0;
            if (e.damped) {
                vec3.copy(this.position, e.damped.position);
            } else if (e.wander) {
                vec3.copy(this.position, e.wander.position);
                if (mirror) {
                    this.position[0] *= -1;
                }
            } else {
                e.position(this.position, tick, phase, mirror);
            }
            if (fog) {
                const dx = this.position[0] - camera[12] / LEVEL_SCALE;
                const dy = this.position[1] - camera[13] / LEVEL_SCALE;
                const dz = this.position[2] - camera[14] / LEVEL_SCALE;
                if (
                    dx * dx + dy * dy + dz * dz > (fog.far + 500) ** 2 ||
                    dx * camera[8] + dy * camera[9] + dz * camera[10] >= 0
                ) {
                    continue;
                }
            }
            if (e.damped) {
                vec3.negate(this.forward, e.damped.heading);
            } else if (e.wander || (!tick && e.kind === 0)) {
                vec3.copy(this.forward, e.wander?.heading ?? e.basis[0]);
                if (mirror) {
                    this.forward[0] *= -1;
                }
            } else {
                e.position(this.forward, tick - 2, phase, mirror);
                vec3.subtract(this.forward, this.position, this.forward);
            }
            vec3.negate(this.up, e.damped?.up ?? e.basis[2]);
            if (mirror && !e.damped) {
                this.up[0] *= -1;
            }
            this.orient(e.damped ? 0.75 : modelScales[e.kind]);
            const fading = e.damped !== undefined && e.damped.opacity < 255;
            this.actor.framebufferDraws = fading ? this.framebufferDraws : undefined;
            this.actor.program = fading ? this.fadeProgram : this.bodyProgram;
            this.actor.trackModelOpacity = e.damped?.opacity;
            const degrees = e.wander ? f(wave(tick) * 25) : f(wave(f(tick * f(1 / 19))) * 15);
            const angle = f(degrees * f(f(1 / 180) * f(Math.PI)));
            const parts = this.models.get(e.kind)!;
            for (let i = 0; i < parts.length; i++) {
                const m = this.actor.matrix;
                mat4.copy(m, this.base);
                if (i) {
                    const sine = fixed(wave(i === 1 ? angle : -angle));
                    const cosine = fixed(wave(angle, true));
                    for (let k = 0; k < 3; k++) {
                        m[k] = fixed(cosine * this.base[k] + sine * this.base[k + 4]);
                        m[k + 4] = fixed(cosine * this.base[k + 4] - sine * this.base[k]);
                    }
                }
                parts[i].prepareToRender(manager, input, 0, effects, fog, this.actor);
            }
            if (e.damped) {
                const { heading, up, position, opacity } = e.damped;
                this.actor.trackModelOpacity = opacity >> 1;
                this.actor.program = this.glowProgram;
                this.actor.framebufferDraws = this.framebufferDraws;
                vec3.cross(this.side, up, heading);
                if (!vec3.squaredLength(this.side)) {
                    this.side[0] = 1;
                }
                for (const offset of [-192, 192]) {
                    for (let k = 0; k < 3; k++) {
                        this.position[k] =
                            f(f(position[k] - f(heading[k] * 768)) - f(up[k] * 48)) +
                            f(this.side[k] * offset);
                        this.forward[k] = -camera[8 + k];
                        this.up[k] = camera[12 + k] / LEVEL_SCALE - this.position[k];
                    }
                    lights[15] = tick + glowIndex++;
                    this.orient(36);
                    mat4.copy(this.actor.matrix, this.base);
                    this.glow!.prepareToRender(manager, input, 0, effects, fog, this.actor);
                }
            }
        }
    }

    private orient(scale: number): void {
        const [dx, dy, dz] = this.forward;
        const [ux, uy, uz] = this.up;
        setDirectionUpBasis(this.base, dx, dy, dz, ux, uy, uz);
        for (let k = 0; k < 12; k++) {
            this.base[k] = fixed(this.base[k] * scale);
        }
        for (let k = 0; k < 3; k++) {
            this.base[k + 12] = this.position[k] * LEVEL_SCALE;
        }
    }

    /**
     * Releases the GPU resources owned by this track models instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        this.glow?.destroy(device);
        for (const parts of this.models.values()) {
            for (const part of parts) {
                part.destroy(device);
            }
        }
    }
}
