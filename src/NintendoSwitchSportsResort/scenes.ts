import { mat4 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import type { Camera, CameraController } from '../Camera.js';
import type { SceneContext, SceneDesc, SceneGroup } from '../SceneBase.js';
import { fullscreenMegaState } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { makeBackbufferDescSimple, standardFullClearRenderPassDescriptor } from '../gfx/helpers/RenderGraphHelpers.js';
import {
    GfxDevice,
    GfxMipFilterMode,
    GfxSampler,
    GfxTexFilterMode,
    GfxTexture,
    GfxWrapMode,
} from '../gfx/platform/GfxPlatform.js';
import { GfxrAttachmentSlot } from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import type { GfxRenderInst } from '../gfx/render/GfxRenderInstManager.js';
import { preprocessProgram_GLSL } from '../gfx/shaderc/GfxShaderCompiler.js';
import {
    Checkbox,
    COOL_BLUE_COLOR,
    LayerPanel,
    Panel,
    RENDER_HACKS_ICON,
    SingleSelect,
    TIME_OF_DAY_ICON,
} from '../ui.js';
import type { SceneGfx, ViewerRenderInput } from '../viewer.js';
import type { CourseView } from './render/course.js';

const present = `
uniform sampler2D u_Frame;
in vec2 v_TexCoord;
void main() {
    vec2 uv = v_TexCoord;
    gl_FragColor = texture(SAMPLER_2D(u_Frame), uv);
}`;

const scenarios = [
    { period: 'day', name: 'Daytime' },
    { period: 'evening', name: 'Evening' },
    { period: 'night', name: 'Night' },
] as const;

class ResortScene implements SceneGfx {
    public onstatechanged?: () => void;
    private select?: SingleSelect;
    private layers: LayerPanel;
    private hacks = new Panel();
    private wireframe = new Checkbox('Wireframe');
    private collision = new Checkbox('Collision Meshes');
    private sensors = new Checkbox('Sensor Volumes');
    private paths = new Checkbox('Animation Paths');
    private pathOptions = document.createElement('div');
    private pathGroups = Object.entries({ People: 0xffdf42, Land: 0xff5836, Water: 0x20dbff, Air: 0xff66ed }).map(
        ([name, color]) => ({ name, color, box: new Checkbox(name, true) })
    );
    private requested = -1;
    private failed = false;
    private helper: GfxRenderHelper;
    private blit: GfxRenderInst;
    private sampler: GfxSampler;
    private frame: GfxTexture | null = null;
    private previousFov: number;

    constructor(
        device: GfxDevice,
        protected course: CourseView,
        private camera: Camera
    ) {
        this.layers = new LayerPanel(course.layers);
        this.helper = new GfxRenderHelper(device);
        const cache = this.helper.renderCache;
        this.previousFov = camera.fovY;
        this.blit = this.helper.renderInstManager.newRenderInst();
        this.blit.setGfxProgram(
            cache.createProgramSimple(
                preprocessProgram_GLSL(device.queryVendorInfo(), GfxShaderLibrary.fullscreenVS, present)
            )
        );
        this.blit.setMegaStateFlags(fullscreenMegaState);
        this.blit.setBindingLayouts([{ numUniformBuffers: 0, numSamplers: 1 }]);
        this.blit.setDrawCount(3);
        this.blit.setAllowSkippingIfPipelineNotReady(false);
        this.sampler = cache.createSampler({
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
        });
    }

    public getDefaultWorldMatrix(dst: mat4): void {
        mat4.copy(dst, this.course.initialMatrix);
        this.camera.fovY = this.course.fovY;
    }

    public adjustCameraController(controller: CameraController): void {
        controller.setSceneMoveSpeedMult(this.course.moveSpeed);
    }

    public createPanels(): Panel[] {
        const panels: Panel[] = [];
        if (this.course.setScenario) {
            const scenario = new Panel();
            this.select = new SingleSelect();
            scenario.customHeaderBackgroundColor = COOL_BLUE_COLOR;
            scenario.setTitle(TIME_OF_DAY_ICON, 'Scenario');
            this.select.setHeight('auto');
            this.select.setStrings(scenarios.map(s => s.name));
            this.select.setHighlighted(0);
            this.select.onselectionchange = () => {
                if (this.failed) this.requested = -1;
                this.onstatechanged?.();
            };
            scenario.contents.appendChild(this.select.elem);
            panels.push(scenario);
        }

        const hacks = this.hacks;
        hacks.customHeaderBackgroundColor = COOL_BLUE_COLOR;
        hacks.setTitle(RENDER_HACKS_ICON, 'Render Hacks');
        hacks.contents.append(
            this.wireframe.elem,
            this.collision.elem,
            this.sensors.elem,
            this.paths.elem,
            this.pathOptions
        );
        const pathsChanged = () => {
            this.updatePaths();
            this.onstatechanged?.();
        };
        this.paths.onchanged = pathsChanged;
        this.pathOptions.hidden = !this.paths.checked;
        for (const { color, box } of this.pathGroups) {
            box.elem.style.marginLeft = '12px';
            box.elem.style.paddingLeft = '6px';
            box.elem.style.borderLeft = '3px solid #' + color.toString(16).padStart(6, '0');
            box.onchanged = pathsChanged;
            this.pathOptions.appendChild(box.elem);
        }
        this.wireframe.onchanged = () => {
            this.course.setWireframe(this.wireframe.checked);
            this.onstatechanged?.();
        };
        for (const name of ['collision', 'sensors'] as const) {
            this[name].onchanged = () => {
                this.updatePhysics(name);
                this.onstatechanged?.();
            };
        }
        this.layers.onlayertoggled = () => this.onstatechanged?.();
        return [...panels, hacks, this.layers];
    }

    public render(_device: GfxDevice, input: ViewerRenderInput): void {
        if (input.backbufferWidth < 1 || input.backbufferHeight < 1) return;
        if (this.select && this.requested !== this.select.highlightedIndex)
            this.loadScenario(this.select.highlightedIndex);
        this.course.draw(
            input.camera.worldMatrix,
            input.camera.fovY,
            input.backbufferWidth,
            input.backbufferHeight,
            input.time / 1000,
            input.deltaTime / 1000,
            input.camera.projectionMatrix
        );
        const frame = this.course.frame;
        if (frame && frame !== this.frame) {
            this.frame = frame;
            this.blit.setSamplerBindingsFromTextureMappings([{ gfxTexture: frame, gfxSampler: this.sampler }]);
        }
        if (!this.frame) return;
        const builder = this.helper.renderGraph.newGraphBuilder();
        const target = makeBackbufferDescSimple(
            GfxrAttachmentSlot.Color0,
            input,
            standardFullClearRenderPassDescriptor
        );
        target.sampleCount = 1;
        const color = builder.createRenderTargetID(target, 'Course Display');
        builder.pushPass(pass => {
            pass.setDebugName('Present Resort Scene');
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, color);
            pass.exec(renderer => this.blit.drawOnPass(this.helper.renderCache, renderer));
        });
        builder.resolveRenderTargetToExternalTexture(color, input.onscreenTexture);
        this.helper.prepareToRender();
        builder.execute();
    }

    private async loadScenario(index: number): Promise<void> {
        const select = this.select!;
        this.requested = index;
        this.failed = false;
        try {
            const loaded = await this.course.setScenario!(scenarios[index].period, progress => {
                const percent = Math.floor(progress * 100);
                select.setFlairs(percent < 100 ? [{ index, extraHTML: percent + '%' }] : []);
            });
            if (loaded) this.applyHacks();
        } catch (error) {
            console.error(error);
            this.failed = true;
            select.setFlairs([{ index, extraHTML: 'Load failed. Select to retry.' }]);
        }
    }

    private applyHacks(): void {
        this.course.setWireframe(this.wireframe.checked);
        this.updatePhysics('collision');
        this.updatePhysics('sensors');
        this.updatePaths();
    }

    private updatePaths(): void {
        this.pathOptions.hidden = !this.paths.checked;
        if (this.hacks.expanded) this.hacks.elem.style.height = 'auto';
        const colors: Record<string, number> = {};
        if (this.paths.checked) {
            for (const { name, color, box } of this.pathGroups) if (box.checked) colors[name] = color;
        }
        this.course.setAnimationPaths(colors);
    }

    private async updatePhysics(name: 'collision' | 'sensors'): Promise<void> {
        if (!this.course.frame) return;
        const box = this[name];
        const label = name === 'collision' ? 'Collision Meshes' : 'Sensor Volumes';
        box.setLabel(box.checked ? label + ' (loading…)' : label);
        try {
            await this.course.setPhysics(name, box.checked);
            box.setLabel(label);
        } catch (error) {
            console.error(error);
            box.setChecked(false);
            box.setLabel(label + ' (unavailable)');
            this.onstatechanged?.();
        }
    }

    public serializeSaveState(dst: ArrayBuffer, offs: number): number {
        const flags = new Uint8Array(dst, offs, 3);
        flags[0] = this.select?.highlightedIndex ?? 0;
        flags[1] =
            Number(this.wireframe.checked) |
            (Number(this.collision.checked) << 1) |
            (Number(this.sensors.checked) << 2) |
            (Number(this.paths.checked) << 3);
        this.pathGroups.forEach(({ box }, i) => {
            if (!box.checked) flags[1] |= 1 << (i + 4);
        });
        flags[2] = this.course.layers.reduce((mask, layer, i) => (layer.visible ? mask : mask | (1 << i)), 0);
        return 3;
    }

    public deserializeSaveState(src: ArrayBufferSlice): void {
        if (src.byteLength < 3) return;
        const [index, hacks, hidden] = src.createTypedArray(Uint8Array, 0, 3);
        if (!scenarios[index]) return;
        this.select?.setHighlighted(index);
        this.course.layers.forEach((layer, i) => layer.setVisible((hidden & (1 << i)) === 0));
        this.layers.syncLayerVisibility();
        this.wireframe.setChecked(!!(hacks & 1));
        this.collision.setChecked(!!(hacks & 2));
        this.sensors.setChecked(!!(hacks & 4));
        this.paths.setChecked(!!(hacks & 8));
        this.pathGroups.forEach(({ box }, i) => box.setChecked(!(hacks & (1 << (i + 4)))));
        if (!this.select || index === this.requested) this.applyHacks();
    }

    public destroy(_device: GfxDevice): void {
        if (this.camera.fovY === this.course.fovY) this.camera.fovY = this.previousFov;
        this.frame = null;
        this.helper.destroy();
    }
}

class CourseDesc implements SceneDesc {
    public id: string;
    public name: string;

    constructor(course: number | 'wuhu') {
        if (typeof course === 'number') {
            this.id = String(course).padStart(2, '0');
            this.name = `Hole ${course}`;
        } else {
            this.id = course;
            this.name = 'Wuhu Island';
        }
    }

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const controller = new AbortController();
        const fetcher = context.dataFetcher;
        const meter = this.id === 'wuhu' ? fetcher.progressMeter : null;
        let ownsMeter = meter !== null;
        if (ownsMeter) fetcher.progressMeter = null;
        const restoreMeter = () => {
            if (ownsMeter) fetcher.progressMeter = meter;
            ownsMeter = false;
        };
        context.destroyablePool.push({
            destroy() {
                restoreMeter();
                controller.abort();
            },
        });
        const report = (progress: number) => {
            if (ownsMeter) meter?.setProgress(progress);
        };
        report(0);
        const read = async (path: string, optional = false): Promise<ArrayBuffer> => {
            controller.signal.throwIfAborted();
            const data = await fetcher.fetchData(`NintendoSwitchSportsResort/${path}`, { allow404: optional });
            controller.signal.throwIfAborted();
            if (data.byteOffset === 0 && data.byteLength === data.arrayBuffer.byteLength)
                return data.arrayBuffer as ArrayBuffer;
            return data.copyToBuffer();
        };
        try {
            const { loadCourse } = await import('./render/course.js');
            const course = await loadCourse(device, this.id, read, controller.signal, report, {
                width: context.viewerInput.backbufferWidth,
                height: context.viewerInput.backbufferHeight,
            });
            controller.signal.throwIfAborted();
            const scene = new ResortScene(device, course, context.viewerInput.camera);
            if (this.id !== 'wuhu') report(1);
            return scene;
        } catch (error) {
            restoreMeter();
            if (controller.signal.aborted) return new Promise<never>(() => {});
            controller.abort();
            throw error;
        }
    }
}

const sceneDescs: (SceneDesc | string)[] = [new CourseDesc('wuhu')];
for (const [index, course] of ['Resort', 'Classic', 'Special'].entries()) {
    sceneDescs.push(course);
    for (let hole = 1; hole <= 9; hole++) sceneDescs.push(new CourseDesc(index * 9 + hole));
}
export const sceneGroup: SceneGroup = { id: 'nssr', name: 'Nintendo Switch Sports Resort', sceneDescs };
