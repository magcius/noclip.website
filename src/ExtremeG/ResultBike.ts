import { mat4, vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { Camera } from '../Camera.js';
import type { FakeTextureHolder } from '../TextureHolder.js';
import type { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import type {
    GfxRenderInst,
    GfxRenderInstList,
    GfxRenderInstManager,
} from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { XG1, type LevelMesh, type LevelTexture } from './Level.js';
import { setMenuCameraMatrix } from './MenuGraphics.js';
import { LEVEL_SCALE, LevelRenderer, type AnimatedModel } from './Render.js';
import { appendModel, readMenuBike } from './Vehicle.js';

/** Draws the winning bike on its animated results platform. */
export class ResultBike {
    /** Names of the available results bikes in selection order. */
    public readonly names: string[];
    /** Color draw instructions collected for the results bike. */
    public readonly colorDraws: GfxRenderInst[] = [];
    /** Selected bike index. */
    public index = 0;
    /** Selected results field configuration. */
    public field = 1;
    /**
     * Tests who won the current result.
     * @returns True for a computer-controlled winner.
     */
    public get cpuWinner(): boolean {
        return this.field === 9;
    }
    /**
     * Identifies the championship presentation.
     * @returns True when the field is a championship result.
     */
    public get championship(): boolean {
        return this.field === 10;
    }
    /**
     * Looks up the field size.
     * @returns Number of racers for the selected result.
     */
    public get racers(): number {
        return this.cpuWinner ? 1 : this.championship ? 8 : this.field;
    }
    private readonly camera = new Camera();
    private readonly menuFromWorld = mat4.create();
    private readonly models: { model: LevelRenderer; pivot: vec3 }[];
    private readonly actor: AnimatedModel = {
        slot: { visible: true, kind: 0, scale: 1 },
        animation: { frame: 0, lights: new Float32Array(60) },
        matrix: mat4.create(),
        brightness: 1,
        screenSprite: false,
    };

    /**
     * Loads bike models and their roller platform.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param names Display names in the same order as the resources.
     * @param bikes Bike model banks in selection order.
     * @param roller Model of the platform under the results bike.
     * @param backdropCamera World transform of the results backdrop camera.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        names: string[],
        bikes: ArrayBufferSlice[],
        roller: ArrayBufferSlice,
        backdropCamera: mat4,
    ) {
        const inverse = mat4.invert(mat4.create(), backdropCamera);
        setMenuCameraMatrix(this.menuFromWorld);
        mat4.mul(this.menuFromWorld, this.menuFromWorld, inverse);
        this.models = bikes.map((bike, i) => {
            const { meshes, textures, pivot } = readMenuBike(bike, names[i], true);
            return {
                model: new LevelRenderer(
                    cache,
                    meshes,
                    textures,
                    holder,
                    XG1,
                    [],
                    null,
                    'resultBike',
                ),
                pivot,
            };
        });
        const meshes: LevelMesh[] = [];
        const textures: LevelTexture[] = [];
        appendModel(roller, 'Roller', meshes, textures, false, false, 0);
        this.models.push({
            model: new LevelRenderer(cache, meshes, textures, holder, XG1, [], null, 'resultBike'),
            pivot: vec3.create(),
        });
        this.names = [...names, 'Roller'];
        const lights = this.actor.animation.lights;
        lights.fill(128 / 255, 0, 3);
        lights.fill(1, 4, 7);
        lights.fill(1 / Math.sqrt(3), 32, 35);
    }

    /**
     * Draws the selected bike and platform in the depth and color passes.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param tick Current simulation time in native ticks.
     * @param effects Active render options for this pass.
     * @param depthList Destination for the depth prepass instructions.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        tick: number,
        effects: {
            /** Enables backface culling on geometry that requests it. */
            culling: boolean;
            /** Uses the authored scene camera when enabled. */
            camera: boolean;
        },
        depthList: GfxRenderInstList,
    ): void {
        this.colorDraws.length = 0;
        if (tick <= 0 || this.racers > 4 || this.cpuWinner) {
            return;
        }
        const camera = this.camera;
        camera.clipSpaceNearZ = input.camera.clipSpaceNearZ;
        if (effects.camera) {
            setMenuCameraMatrix(camera.worldMatrix);
        } else {
            mat4.mul(camera.worldMatrix, this.menuFromWorld, input.camera.worldMatrix);
        }
        camera.worldMatrixUpdated();
        const zoom = effects.camera
            ? 1
            : Math.tan(input.camera.fovY / 2) / Math.tan(Camera.DefaultFovY / 2);
        camera.setPerspective(
            2 * Math.atan(Math.tan((16.5 * Math.PI) / 180) * zoom),
            input.camera.aspect,
            160 * LEVEL_SCALE,
            2000 * LEVEL_SCALE,
        );

        const bikeInput = { ...input, camera };
        const { model, pivot } = this.models[this.index];
        const { matrix } = this.actor;
        const scale = 1.5 - 0.1 * this.racers;
        const lights = this.actor.animation.lights;
        lights[7] = input.camera.aspect * 120;
        this.actor.framebufferDraws = undefined;
        this.actor.animation.frame = tick;
        if (this.index === this.models.length - 1) {
            mat4.fromTranslation(matrix, [
                160 * LEVEL_SCALE,
                (136 + this.racers * 8) * LEVEL_SCALE,
                0,
            ]);
            mat4.rotateZ(matrix, matrix, ((tick % 1800) * Math.PI) / 900);
            mat4.rotateY(matrix, matrix, ((tick % 720) * Math.PI) / 360);
            mat4.rotateX(matrix, matrix, ((tick % 1080) * Math.PI) / 540);
            const size = scale * 0.05;
            mat4.scale(matrix, matrix, [size, size, size]);
            this.actor.bikeOpacity = 255;
            this.actor.depthOnly = false;
            model.prepareToRender(manager, bikeInput, 0, effects, undefined, this.actor);
            return;
        }
        mat4.fromTranslation(matrix, [
            (160 + pivot[0]) * LEVEL_SCALE,
            (160 + this.racers * 8 + pivot[1]) * LEVEL_SCALE,
            0,
        ]);
        mat4.rotateY(matrix, matrix, ((tick % 1440) * Math.PI) / 720);
        mat4.rotateX(matrix, matrix, Math.PI);
        mat4.scale(matrix, matrix, [scale, scale, scale]);
        const rise = 40 + this.racers * 8;
        const length = Math.hypot(rise, 406);
        const upY = Math.trunc((-406 / length) * 128);
        const upZ = Math.trunc((rise / length) * 128);
        const upLength = Math.hypot(upY, upZ);
        this.actor.animation.lights.set([0, upY / upLength, upZ / upLength], 36);
        this.actor.bikeOpacity = Math.min(64, tick);
        this.actor.depthOnly = true;
        const main = manager.currentList;
        manager.setCurrentList(depthList);
        model.prepareToRender(manager, bikeInput, 0, effects, undefined, this.actor);
        manager.setCurrentList(main);
        this.actor.framebufferDraws = this.colorDraws;
        this.actor.depthOnly = false;
        model.prepareToRender(manager, bikeInput, 0, effects, undefined, this.actor);
    }

    /**
     * Releases the GPU resources owned by this result bike instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const { model } of this.models) {
            model.destroy(device);
        }
    }
}
