import { mat4, vec3 } from 'gl-matrix';
import { Camera } from '../Camera.js';
import type { SceneAnimation } from './Animation.js';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { DeviceProgram } from '../Program.js';
import type { FakeTextureHolder } from '../TextureHolder.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxCompareMode,
    type GfxDevice,
    type GfxProgram,
} from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    GfxRenderInstList,
    makeSortKey,
    type GfxRenderInstManager,
} from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { setMenuCameraMatrix } from './MenuGraphics.js';
import { XG1, type LevelMesh, type LevelTexture } from './Level.js';
import { LEVEL_SCALE, LevelRenderer, type AnimatedModel } from './Render.js';
import { RiderClip, type RiderSkin } from './Rider.js';
import { appendVehicle } from './Vehicle.js';
import type { ResultTimes } from './ResultTimes.js';
import type { ResultNotice } from './ResultNotice.js';
import { ResultWheel } from './ResultWheel.js';
import { ResultHeading } from './ResultHeading.js';
import { riders } from './Vehicles.js';

/** GPU program for the post-race screen bars. */
class ResultBarsProgram extends DeviceProgram {
    /** GLSL declarations shared by the vertex and fragment stages for the post-race screen bars. */
    public override both = `
layout(std140) uniform ub_Bars { vec4 u_View; };
`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the post-race
     * screen bars.
     */
    public override vert = `
out vec4 v_Shade;
void main() {
    int row = gl_VertexID / 12;
    bool tail = (gl_VertexID / 6 & 1) == 1;
    vec2 corner = vec2[6](vec2(0,0), vec2(1,0), vec2(1,1), vec2(0,0), vec2(1,1), vec2(0,
        1))[gl_VertexID % 6];
    float fade = clamp(u_View.y - float(row) / 8.0, 0.0, 1.0);
    fade *= clamp(2.0 * u_View.z - (u_View.w > 0.0 ? 8.0 - float(row) : float(row)) / 8.0, 0.0,
        1.0);
    float y = trunc(float((row - 4) * 22) * 0.35 * 2.16 + 118.0);
    int width = int(sqrt(10000.0 - (y - 120.0) * (y - 120.0)) + 140.0);
    int offset = int((1.0 - fade) * (1.0 - fade) * -240.0);
    float head = float(max(0, offset + width * 2 / 3));
    vec2 p = vec2(1.0 + (tail ? head : 0.0) + corner.x * (tail ? float(max(0,
        offset + width / 3)) : head), y + corner.y * 2.0);
    p = floor(p * vec2(409.0 * 160.0, 546.0 * 120.0) / 65536.0 * 4.0) * 0.25;
    gl_Position = vec4((p.x / 160.0 - 1.0) * u_View.x, 1.0 - p.y / 120.0, 0.0, 1.0);
    float alpha = floor(fade * 128.0);
    vec4 body = vec4(0, 128, 192, alpha);
    v_Shade = (tail ? mix(body, vec4(192,0,192,0), corner.x) : mix(vec4(255,255,255,alpha), body,
        corner.x)) / 255.0;
}
`;
    /** Fragment shader that computes pixel output for the post-race screen bars. */
    public override frag = `in vec4 v_Shade; void main() { gl_FragColor = v_Shade; }`;
}

/** Renders XG1's post-race riders and animated results backdrop. */
export class PostRaceRiders {
    /**
     * Provides the result sheet's page-turn animation.
     * @returns Page-turn state shared with the results time display.
     */
    public get turn() {
        return this.times.turn;
    }
    /** Draw instructions for the results backdrop. */
    public readonly backdropList = new GfxRenderInstList();
    /** Camera used by the backdrop pass. */
    public readonly backdropCamera = new Camera();
    /** Near and far clipping distances of the results scene. */
    public readonly clipPlanes = [300, 800];
    /**
     * Installs the default results menu camera.
     * @param dst Destination camera world matrix.
     * @param eyeY Vertical eye coordinate, defaulting to 120.
     */
    public readonly setCameraMatrix = setMenuCameraMatrix;
    /** Selected rider or result presentation entry. */
    public index = 0;
    private models: { skin: RiderSkin; model: LevelRenderer }[];
    private actor: AnimatedModel;
    private fade: number[] = [];
    private wheel: ResultWheel;
    private bars: GfxProgram;
    private heading: ResultHeading;

    /**
     * Loads riders, animations and result screen components.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param files Extracted resources in the menu's expected bank order.
     * @param lightTable Packed lighting settings for the result scene.
     * @param clip Animation clip to sample.
     * @param rate Playback rate of the rider animation.
     * @param backdrop Clip used behind the carousel.
     * @param wheelFrames Texture frames used by the results carousel.
     * @param font Bitmap font resource used to load the required glyphs.
     * @param notice Notice compositor for the race outcome.
     * @param times Result table and page-turn state.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        files: ArrayBufferSlice[],
        lightTable: ArrayBufferSlice,
        private clip: RiderClip,
        private rate: number,
        /** Clip used behind the carousel. */
        public readonly backdrop: SceneAnimation,
        wheelFrames: ArrayBufferSlice[],
        font: ArrayBufferSlice,
        private notice: ResultNotice,
        private times: ResultTimes,
    ) {
        this.wheel = new ResultWheel(cache, holder, wheelFrames);
        this.heading = new ResultHeading(cache, holder, font);
        this.bars = cache.createProgram(new ResultBarsProgram());
        backdrop.seek(0);
        this.models = files.map((file, i) => {
            const meshes: LevelMesh[] = [];
            const textures: LevelTexture[] = [];
            const skin = appendVehicle(file, riders[i], meshes, textures, true, true)!;
            return {
                skin,
                model: new LevelRenderer(cache, meshes, textures, holder, XG1, [], null, 'result'),
            };
        });
        const matrix = mat4.fromTranslation(mat4.create(), [
            256 * LEVEL_SCALE,
            288 * LEVEL_SCALE,
            0,
        ]);
        mat4.scale(matrix, matrix, [-0.3, 0.3, 0.3]);
        const lights = new Float32Array(60);
        const table = lightTable.createDataView(this.rate === 80 ? 40 : 0, 40);
        for (let i = 0; i < 3; i++) {
            lights[i] = table.getUint8(i) / 255;
            lights[4 + i] = table.getUint8(8 + i) / 255;
        }
        const dir = vec3.fromValues(table.getInt8(16), table.getInt8(17), table.getInt8(18));
        lights.set(vec3.normalize(dir, dir), 32);
        this.actor = {
            slot: { visible: true, kind: 0, scale: 1 },
            animation: { lights, frame: 0 },
            matrix,
            brightness: 1,
            screenSprite: false,
        };

        const f32 = Math.fround;
        let fade = 255;
        while (fade > 0) {
            const step = f32(f32(fade * f32(0.05)) + f32(0.1));
            fade = f32(fade - Math.min(fade, step));
            this.fade.push(fade);
        }
    }

    /**
     * Draws the sampled rider scene and its active menu components.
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
            /** Enables the menu frame surrounding the scene. */
            menuFrame: boolean;
            /** Uses the authored scene camera when enabled. */
            camera: boolean;
        },
    ): void {
        const fade = this.fade[tick] ?? 0;
        this.turn.update(tick);
        if (effects.menuFrame) {
            this.wheel.draw(manager, input, fade, effects.culling, effects.camera, this.turn.angle);
            this.times.draw(manager, input, fade, tick);
            const inst = manager.newRenderInst();
            inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 0 }]);
            inst.setGfxProgram(this.bars);
            inst.setMegaStateFlags(
                setAttachmentStateSimple(
                    { depthWrite: false, depthCompare: GfxCompareMode.Always },
                    {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.SrcAlpha,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                    },
                ),
            );
            const progress = Math.max(0, 255 - 2 * fade) / 255;
            inst.allocateUniformBufferF32(0, 4).set([
                4 / 3 / input.camera.aspect,
                2 * progress * progress,
                this.turn.textFade,
                +this.turn.dimming,
            ]);
            inst.sortKey = makeSortKey(GfxRendererLayer.BACKGROUND, 3);
            inst.setDrawCount(9 * 2 * 6);
            manager.submitRenderInst(inst);
            this.heading.draw(manager, input.camera.aspect, tick, fade);
        }
        const visible = Math.fround(255 - fade);
        const menuOpacity = Math.trunc(
            Math.fround(Math.fround(visible * visible) * Math.fround(1 / 255)),
        );
        if (effects.menuFrame) {
            this.notice.draw(manager, input.camera.aspect, tick, menuOpacity);
        }
        const opacity = 2 * menuOpacity - 255;
        if (opacity <= 0) {
            return;
        }
        const { skin, model } = this.models[this.index];
        skin.sample(this.clip, (tick * this.rate) / 256);
        this.actor.resultOpacity = opacity;
        if (opacity < 255) {
            this.actor.depthOnly = true;
            model.prepareToRender(manager, input, 0, effects, undefined, this.actor);
        }
        this.actor.depthOnly = false;
        model.prepareToRender(manager, input, 0, effects, undefined, this.actor);
    }

    /**
     * Releases the GPU resources owned by this post race riders instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        this.wheel.destroy(device);
        this.heading.destroy(device);
        this.notice.destroy(device);
        this.times.destroy(device);
        for (const { model } of this.models) {
            model.destroy(device);
        }
    }
}
