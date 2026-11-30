import { mat4 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { FakeTextureHolder } from '../TextureHolder.js';
import type { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import type { GfxRenderInstManager } from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { XG1, type LevelMesh, type LevelTexture } from './Level.js';
import { setMenuCameraMatrix } from './MenuGraphics.js';
import { MenuPlasma } from './MenuBackground.js';
import { LEVEL_SCALE, LevelRenderer, type AnimatedModel } from './Render.js';
import { appendVehicle } from './Vehicle.js';

/** Renders the XG1 tournament bracket menu scene. */
export class TournamentBracket {
    private model: LevelRenderer;
    private actor: AnimatedModel;
    private plasma: MenuPlasma;
    /** Near and far clipping distances for the bracket camera. */
    public readonly clipPlanes = [160, 2000];

    /**
     * Loads bracket geometry and artwork from the menu resources.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param files Extracted resources in the menu's expected bank order.
     */
    constructor(cache: GfxRenderCache, holder: FakeTextureHolder, files: ArrayBufferSlice[]) {
        this.plasma = new MenuPlasma(cache, holder, files.slice(1), 'Tournament');
        const meshes: LevelMesh[] = [];
        const textures: LevelTexture[] = [];
        appendVehicle(files[0], 'Tournament bracket', meshes, textures, false, false, 0);
        for (const mesh of meshes) {
            mesh.translucent = true;
            mesh.primitiveColor = 0xffffff40;
        }
        this.model = new LevelRenderer(cache, meshes, textures, holder, XG1, [], null, 'animated');
        const lights = new Float32Array(60);
        lights.set([1, 1, 1], 4);
        lights.set([1, 1, 1], 8);
        lights.set([-121 / 127, -85 / 127, -32 / 127], 32);
        lights.set([51 / 127, 73 / 127, 16 / 127], 36);
        this.actor = {
            slot: { visible: true, kind: 0, scale: 1 },
            animation: { frame: 0, lights },
            matrix: mat4.create(),
            brightness: 1,
            screenSprite: false,
        };
    }

    /**
     * Installs the menu camera's initial world transform.
     * @param dst Destination camera world matrix.
     * @param eyeY Vertical eye coordinate, defaulting to 120.
     */
    public readonly setCameraMatrix = setMenuCameraMatrix;

    /**
     * Submits the animated bracket and its menu geometry.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param tick Current simulation time in native ticks.
     * @param effects Active render options for this pass.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        tick: number,
        effects: {
            /** Enables backface culling on geometry that requests it. */
            culling: boolean;
        },
    ): void {
        this.plasma.draw(manager, tick);
        const m = this.actor.matrix;
        mat4.fromTranslation(m, [160 * LEVEL_SCALE, 127 * LEVEL_SCALE, 0]);
        mat4.rotateZ(m, m, (Math.sin(tick / 96) * 16 * Math.PI) / 180);
        mat4.rotateY(m, m, (tick * 0.5 * Math.PI) / 180);
        mat4.rotateX(m, m, Math.PI);
        mat4.scale(m, m, [0.08, 0.08, 0.08]);
        this.actor.depthOnly = true;
        this.model.prepareToRender(manager, input, 0, effects, undefined, this.actor);
        this.actor.depthOnly = false;
        this.model.prepareToRender(manager, input, 0, effects, undefined, this.actor);
    }

    /**
     * Releases the GPU resources owned by this tournament bracket instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        this.plasma.destroy(device);
        this.model.destroy(device);
    }
}
