import { mat4, vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { ImageSize } from '../Common/N64/Image.js';
import { Vec3Zero } from '../MathHelpers.js';
import type { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import type { GfxRenderInstManager } from '../gfx/render/GfxRenderInstManager.js';
import type { FakeTextureHolder } from '../TextureHolder.js';
import { assert } from '../util.js';
import type { ViewerRenderInput } from '../viewer.js';
import { GameRandom } from './Emitter.js';
import type { FogSample } from './Fog.js';
import { decodeIndexed, readTLUT, XG2, type LevelMesh, type LevelTexture } from './Level.js';
import { LEVEL_SCALE, LevelRenderer, type AnimatedModel } from './Render.js';
import type { GridStart } from './StartingGrid.js';
import { appendModel } from './Vehicle.js';

const cycleTicks = 480;

function hinge(start: GridStart, mirror: boolean): mat4 {
    const facing = vec3.negate(vec3.create(), start.direction);
    const up = vec3.clone(start.up);
    const position = vec3.scaleAndAdd(vec3.create(), start.position, start.direction, 48);
    vec3.scaleAndAdd(position, position, up, 48);
    if (mirror) {
        facing[0] *= -1;
        up[0] *= -1;
        position[0] *= -1;
    }
    const m = mat4.targetTo(mat4.create(), Vec3Zero, facing, up);
    for (let i = 0; i < 3; i++) {
        m[12 + i] = position[i] * LEVEL_SCALE;
    }
    return mat4.translate(m, m, [
        10.522918 * LEVEL_SCALE,
        186.67252 * LEVEL_SCALE,
        0.097008 * LEVEL_SCALE,
    ]);
}

/** Animates the XG2 starting monitors above the stationary racers. */
export class GridCountdown {
    private housing: LevelRenderer;
    private arm: LevelRenderer;
    private screen: LevelRenderer;
    private hinges: mat4[][];
    private bodyMatrix = mat4.create();
    private centre = vec3.create();
    private actor: AnimatedModel = {
        animation: { frame: 0, lights: new Float32Array(60) },
        slot: { visible: true, kind: 25, scale: 1 },
        matrix: mat4.create(),
        brightness: 1,
        screenSprite: false,
    };

    private noise = new Uint8Array(cycleTicks * 4);

    /**
     * Builds the monitor housing, display frames and transforms for each starting row.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param model Source model used to build the geometry.
     * @param display Countdown monitor artwork including its numeral frames.
     * @param routes Starting slots grouped by route.
     * @throws If the monitor mesh or screen artwork has an unexpected layout.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        model: ArrayBufferSlice,
        display: ArrayBufferSlice,
        routes: GridStart[][],
    ) {
        const meshes: LevelMesh[] = [];
        const textures: LevelTexture[] = [];
        appendModel(model, 'Countdown monitor', meshes, textures, false, false, 0, false, true);
        const panel = meshes.shift()!;
        assert(panel.wipe === true && panel.indices.length === 6 && display.byteLength === 5632);
        this.housing = new LevelRenderer(
            cache,
            meshes,
            textures,
            holder,
            XG2,
            [],
            null,
            'animated',
        );
        const arms: LevelMesh[] = [];
        const armTextures: LevelTexture[] = [];
        appendModel(model, 'Countdown arm', arms, armTextures, false, false, 1, false, true);
        this.arm = new LevelRenderer(cache, arms, armTextures, holder, XG2, [], null, 'animated');

        const size = ImageSize.G_IM_SIZ_8b;
        const palette = readTLUT(display, 5120, size, false);
        this.screen = new LevelRenderer(
            cache,
            [{ ...panel, texture: 0, alphaTexture: 1, wipe: false, translucent: false }],
            [
                {
                    key: 0,
                    name: 'Countdown / 3, 2, 1, GO',
                    width: 32,
                    height: 128,
                    pixels: decodeIndexed(display, 0, 32, 128, size, palette),
                },
                {
                    key: 1,
                    name: 'Countdown / Static',
                    width: 32,
                    height: 32,
                    pixels: decodeIndexed(display, 4096, 32, 32, size, palette),
                },
            ],
            holder,
            XG2,
            [],
            null,
            'countdown',
        );

        this.hinges = [false, true].flatMap((mirror) =>
            routes.map((starts) => starts.map((start) => hinge(start, mirror))),
        );
        const rng = new GameRandom();
        for (let i = 0; i < this.noise.length; i += 4) {
            this.noise.set([rng.next(24), rng.next(5), rng.next(256), rng.next(256)], i);
        }
        const lights = this.actor.animation.lights;
        lights.fill(0.65, 4, 7);
        lights.set([0.3, 0.8, 0.5], 32);
    }

    /**
     * Loops the descent, countdown and retraction on the selected starting grid.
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
        const t = tick % cycleTicks;
        const raceTick = t + 300;
        const swingTick = t < 120 ? 120 - t : Math.max(0, raceTick - 660);
        const u = swingTick / 120;
        const eased = u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) ** 2;
        const swing = (((1 - eased) ** 2 - 1) * 80 * Math.PI) / 180;
        const turn = (-Math.min(swingTick / 60, 1) * 67 * Math.PI) / 180;
        const stage = Math.max(0, Math.min(3, Math.floor((raceTick - 480) / 60)));
        const phase = Math.max(0, (raceTick - 480 - stage * 60) / (stage === 3 ? 120 : 60));
        const fade = phase < 1 / 16 ? 1 - (1 - 16 * phase) ** 2 : (((1 - phase) * 16) / 15) ** 2;
        const flicker =
            raceTick < 480
                ? Math.max(this.noise[t * 4], ((raceTick - 420) * 64) / 60)
                : stage === 0 && phase < 1 / 16
                  ? 64
                  : 0;
        const lights = this.actor.animation.lights;
        lights.fill(0.35 + 0.4 * Math.min(1, Math.max(0, (raceTick - 480) / 180)), 0, 3);
        lights.set([stage, fade, Math.max(flicker / 255, fade), 2 ** -this.noise[t * 4 + 1]], 16);
        lights.set([this.noise[t * 4 + 2] / 128, this.noise[t * 4 + 3] / 128], 20);

        const m = this.actor.matrix;
        for (const pivot of this.hinges[variant]) {
            if (
                !input.camera.frustum.containsSphere(
                    mat4.getTranslation(this.centre, pivot),
                    300 * LEVEL_SCALE,
                )
            ) {
                continue;
            }
            mat4.rotateX(this.bodyMatrix, pivot, swing);
            mat4.copy(m, this.bodyMatrix);
            this.actor.flipWinding = false;
            this.housing.prepareToRender(manager, input, 0, effects, fog, this.actor);
            this.screen.prepareToRender(manager, input, 0, effects, fog, this.actor);
            for (const left of [true, false]) {
                const offset = left
                    ? ([1.907443, -181.46284, -1.91187] as const)
                    : ([-23.92655, -181.14732, -2.664359] as const);
                mat4.translate(m, this.bodyMatrix, vec3.scale(this.centre, offset, LEVEL_SCALE));
                if (left) {
                    mat4.scale(m, m, [-1, 1, 1]);
                }
                mat4.rotateZ(m, m, turn);
                this.actor.flipWinding = left;
                this.arm.prepareToRender(manager, input, 0, effects, fog, this.actor);
            }
        }
    }

    /**
     * Releases the GPU resources owned by this grid countdown instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        this.housing.destroy(device);
        this.arm.destroy(device);
        this.screen.destroy(device);
    }
}
