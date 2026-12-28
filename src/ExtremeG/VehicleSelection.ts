import { mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { translateRenderMode } from '../Common/N64/RDP.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder } from '../TextureHolder.js';
import { fullscreenMegaState } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import type { GfxDevice, GfxProgram } from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    GfxRenderInstList,
    GfxRenderInstManager,
    makeSortKey,
} from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { setMenuCameraMatrix } from './MenuGraphics.js';
import { MenuPlasma, MenuRandom } from './MenuBackground.js';
import { XG1 } from './Level.js';
import { LEVEL_SCALE, LevelRenderer, type AnimatedModel } from './Render.js';
import { VehicleScans } from './VehicleScans.js';
import { VehicleHUD, type VehicleMenuData } from './VehicleHUD.js';
import { readMenuBike } from './Vehicle.js';

/** GPU program for the vehicle-selection edge gradients. */
class EdgeFrameProgram extends DeviceProgram {
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the
     * vehicle-selection edge gradients.
     */
    public override vert = `
out vec2 v_UV;
void main() {
    v_UV = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(2.0 * v_UV.x - 1.0, 1.0 - 2.0 * v_UV.y, 0, 1);
}`;
    /** Fragment shader that computes pixel output for the vehicle-selection edge gradients. */
    public override frag = `
in vec2 v_UV;
void main() {
    vec2 edge = clamp(min(v_UV, 1.0 - v_UV) * 10.0, 0.0, 1.0);
    gl_FragColor = vec4(1.0, 1.0, 1.0, 1.0 - edge.x * edge.y);
}`;
}

const edgeMode = { ...fullscreenMegaState, ...translateRenderMode(0x00504240) };

/** Interactive XG1 vehicle preview with rotating bikes and transition effects. */
export class VehicleSelection {
    /** Near and far clipping distances used by the preview. */
    public readonly clipPlanes = [40, 8000];
    /** Index of the currently selected bike. */
    public index = 0;
    private previousIndex = 0;
    private changedAt = 0;
    private initialOpacity = 0;
    private initialPitch: number;
    private initialPhase: number;
    private edgeProgram: GfxProgram;
    private scans: VehicleScans;
    private hud: VehicleHUD;
    /** Bike names in preview selection order. */
    public readonly names: string[];
    private plasma: MenuPlasma;
    private models: { model: LevelRenderer; pivot: vec3 }[];
    private preview = { reflection: false, phase: 0, opacity: 0, fog: false };
    private actor: AnimatedModel = {
        slot: { visible: true, kind: 0, scale: 1 },
        animation: { frame: 0, lights: new Float32Array(60) },
        matrix: mat4.create(),
        brightness: 1,
        screenSprite: false,
        preview: this.preview,
    };

    /**
     * Loads preview models and the original menu artwork.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param data Localized vehicle selection metadata.
     * @param background Texture banks for the plasma backdrop.
     * @param bikes Bike model banks in selection order.
     * @param scanTexture Source artwork for the moving scan effect.
     * @param font Bitmap font resource used to load the required glyphs.
     * @param stats Sprite bank used by the vehicle statistics overlay.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        data: VehicleMenuData,
        background: ArrayBufferSlice[],
        bikes: ArrayBufferSlice[],
        scanTexture: ArrayBufferSlice,
        font: ArrayBufferSlice,
        stats: ArrayBufferSlice,
    ) {
        this.names = data.bikes.map((b) => b.name);
        this.hud = new VehicleHUD(cache, holder, data, font, stats);
        this.edgeProgram = cache.createProgram(new EdgeFrameProgram());
        this.scans = new VehicleScans(cache, holder, scanTexture);
        const random = new MenuRandom();
        this.initialPitch = random.next() % 360;
        this.initialPhase = random.next() % 1000;
        for (let i = 0; i < 6; i++) {
            random.next();
        }
        this.plasma = new MenuPlasma(cache, holder, background, 'Vehicle selection', random.state);
        this.models = bikes.map((file, i) => {
            const { meshes, textures, pivot } = readMenuBike(file, this.names[i], false);
            return {
                model: new LevelRenderer(cache, meshes, textures, holder, XG1, [], null, 'preview'),
                pivot,
            };
        });
        const lights = this.actor.animation.lights;
        lights.set([1, 1, 1], 4);
        lights.fill(128 / 255, 12, 15);
        for (const [i, dir] of [
            [-121, -85, -84],
            [110, -85, -84],
            [51, 73, 64],
        ].entries()) {
            lights.set(vec3.normalize(vec3.create(), dir as vec3), 32 + 4 * i);
        }
    }

    /**
     * Writes the default vehicle preview camera transform.
     * @param dst Destination matrix updated in place.
     */
    public setCameraMatrix(dst: mat4): void {
        setMenuCameraMatrix(dst, 60);
    }

    private visibleBike(tick: number): [number, number] {
        const delta = Math.max(0, tick - this.changedAt);
        if (this.previousIndex === this.index) {
            return [this.index, Math.min(255, this.initialOpacity + 10 * delta)];
        }
        const switchTick = Math.max(1, Math.ceil(this.initialOpacity / 10));
        if (delta < switchTick) {
            return [this.previousIndex, this.initialOpacity - 10 * delta];
        }
        const switchOpacity = this.initialOpacity - 10 * (switchTick - 1);
        return [this.index, Math.min(255, switchOpacity + 10 * (delta - switchTick))];
    }

    /**
     * Starts a transition from the current bike to the requested selection.
     * @param index Zero-based index of the selected entry.
     * @param tick Current simulation time in native ticks.
     */
    public select(index: number, tick: number): void {
        if (index === this.index) {
            return;
        }
        this.hud.selectionChanged(this.index, tick - this.changedAt);
        [this.previousIndex, this.initialOpacity] = this.visibleBike(tick);
        this.changedAt = tick;
        this.index = index;
    }

    /**
     * Draws the preview bike, reflection, scan and enabled menu components.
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
            /** Whether to apply the preview fog to the bike. */
            fog: boolean;
            /** Enables the menu frame surrounding the scene. */
            menuFrame: boolean;
        },
        depthList: GfxRenderInstList,
    ): void {
        this.plasma.draw(manager, tick, Math.min(255, tick * 8) >> 1);
        this.hud.draw(manager, input.camera.aspect, this.index, tick, tick - this.changedAt);
        if (effects.menuFrame) {
            const inst = manager.newRenderInst();
            inst.setGfxProgram(this.edgeProgram);
            inst.setBindingLayouts([{ numSamplers: 0, numUniformBuffers: 0 }]);
            inst.setMegaStateFlags(edgeMode);
            inst.setDrawCount(3);
            inst.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT + 2);
            manager.submitRenderInst(inst);
        }
        const [index, opacity] = this.visibleBike(tick);
        if (!opacity) {
            return;
        }
        const { model, pivot } = this.models[index];
        const { matrix, animation } = this.actor;
        const phase = this.initialPhase + tick;
        const pitch = this.initialPitch + tick - 64 * (1 - (63 / 64) ** tick);
        const scale = (320 + 240) / 512;
        this.preview.fog = effects.fog;
        this.preview.phase = phase;
        this.preview.opacity = opacity;
        for (const [i, period] of [140, 190, 210].entries()) {
            animation.lights[8 + i] = Math.trunc((Math.sin(phase / period) + 1) * 64) / 255;
        }

        for (const reflection of [true, false]) {
            this.preview.reflection = reflection;
            mat4.fromTranslation(matrix, [
                (160 + pivot[0]) * LEVEL_SCALE,
                (112 + pivot[1]) * LEVEL_SCALE,
                pivot[2] * LEVEL_SCALE,
            ]);
            mat4.scale(matrix, matrix, [scale, scale, scale]);
            if (reflection) {
                mat4.translate(matrix, matrix, [0, 48 * LEVEL_SCALE, 0]);
                mat4.scale(matrix, matrix, [1, -1, 1]);
            }
            mat4.rotateY(matrix, matrix, (pitch * Math.PI) / 180);
            mat4.rotateZ(matrix, matrix, Math.PI);
            mat4.translate(matrix, matrix, [
                -pivot[0] * LEVEL_SCALE,
                -pivot[1] * LEVEL_SCALE,
                -pivot[2] * LEVEL_SCALE,
            ]);
            if (!reflection) {
                const main = manager.currentList;
                manager.setCurrentList(depthList);
                this.actor.writeDecalDepth = true;
                model.prepareToRender(manager, input, 0, effects, undefined, this.actor);
                this.actor.writeDecalDepth = false;
                manager.setCurrentList(main);
            }
            if (!reflection && opacity < 255) {
                this.actor.depthOnly = true;
                model.prepareToRender(manager, input, 0, effects, undefined, this.actor);
                this.actor.depthOnly = false;
            }
            model.prepareToRender(manager, input, 0, effects, undefined, this.actor);
        }
        this.scans.draw(manager, input, phase, opacity, scale, index !== this.index);
    }

    /**
     * Releases the GPU resources owned by this vehicle selection instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const { model } of this.models) {
            model.destroy(device);
        }
        this.scans.destroy(device);
        this.hud.destroy(device);
        this.plasma.destroy(device);
    }
}
