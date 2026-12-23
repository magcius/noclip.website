import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { decompress } from '../Common/Compression/LZSS.js';
import { ImageSize, r5g5b5a1 } from '../Common/N64/Image.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { fullscreenMegaState } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    GfxDevice,
    GfxFormat,
    GfxMipFilterMode,
    GfxProgram,
    GfxTexFilterMode,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    GfxRenderInstManager,
    makeSortKey,
} from '../gfx/render/GfxRenderInstManager.js';
import { readTLUT } from './Level.js';
import { n64Bilerp } from './Render.js';

const phaseSteps = [96, 70, 40];
const columnSteps = [1100, 2300, 5200];
const rowSteps = [1200, 2800, 4100];

/** Pseudo-random generator used by the menu plasma. */
export class MenuRandom {
    /** Current generator state. */
    public state = 0n;

    /**
     * Advances the menu noise generator.
     * @returns Next pseudo-random value.
     */
    public next(): number {
        const n = BigInt.asUintN(64, this.state * 1103515245n + 12345n);
        this.state = BigInt.asUintN(64, (n << 15n) ^ (n >> 27n));
        return Number((this.state >> 4n) & 0xffffffffn);
    }
}

/** GPU program for the animated menu plasma background. */
class PlasmaProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for the animated menu plasma
     * background.
     */
    public override both = `layout(std140) uniform ub_Plasma { vec4 u_Opacity; };`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the animated menu
     * plasma background.
     */
    public override vert = `
out vec2 v_UV;
void main() {
    v_UV = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
    gl_Position = vec4(2.0 * v_UV.x - 1.0, 1.0 - 2.0 * v_UV.y, 0, 1);
}`;
    /** Fragment shader that computes pixel output for the animated menu plasma background. */
    public override frag = `
uniform sampler2D u_Plasma;
uniform sampler2D u_Overlay;
in vec2 v_UV;
${n64Bilerp}
void main() {
    vec3 base = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Plasma), v_UV * 2.0).rgb * (127.0 / 255.0);
    vec4 overlay = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Overlay), v_UV);
    gl_FragColor = vec4(mix(base, overlay.rgb, overlay.a * u_Opacity.x), 1);
}`;
}

/** Animates the frontend plasma texture and overlay. */
export class MenuPlasma {
    private program: GfxProgram;
    private mappings: TextureMapping[] = [];
    private wave: DataView;
    private palette: Uint32Array;
    private pixels = new Uint32Array(64 * 32);
    private phases = new Uint16Array(6);
    private column = new Int32Array(64);
    private tick = -1;
    private random = new MenuRandom();

    /**
     * Loads the menu texture layers and seeds the plasma simulation.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param files Extracted resources in the menu's expected bank order.
     * @param name Display name used to identify the asset.
     * @param seed Initial state of the menu noise generator.
     */
    constructor(
        private cache: GfxRenderCache,
        holder: FakeTextureHolder,
        files: ArrayBufferSlice[],
        name: string,
        private seed = 0n,
    ) {
        const [wave, overlay, palette] = files.map((f) =>
            decompress(f.createDataView(4), f.createDataView().getUint32(0)),
        );
        this.wave = wave.createDataView();
        this.palette = new Uint32Array(readTLUT(palette, 0, ImageSize.G_IM_SIZ_8b, false).buffer);
        const artwork = new Uint8Array(64 * 32 * 4);
        const view = overlay.createDataView();
        for (let i = 0; i < 64 * 32; i++) {
            r5g5b5a1(artwork, i * 4, view.getUint16(i * 2));
        }
        for (const [index, wrap] of [GfxWrapMode.Mirror, GfxWrapMode.Clamp].entries()) {
            const m = new TextureMapping();
            m.gfxTexture = cache.device.createTexture(
                makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 64, 32, 1),
            );
            m.gfxSampler = cache.createSampler({
                wrapS: wrap,
                wrapT: wrap,
                minFilter: GfxTexFilterMode.Point,
                magFilter: GfxTexFilterMode.Point,
                mipFilter: GfxMipFilterMode.Nearest,
                minLOD: 0,
                maxLOD: 0,
            });
            cache.device.setResourceName(m.gfxTexture, name + (index ? ' overlay' : ' plasma'));
            if (index) {
                cache.device.uploadTextureData(m.gfxTexture, 0, [artwork]);
            }
            holder.viewerTextures.push({ gfxTexture: m.gfxTexture });
            this.mappings.push(m);
        }
        this.program = cache.createProgram(new PlasmaProgram());
    }

    private updatePlasma(tick: number): void {
        if (tick === this.tick) {
            return;
        }
        if (this.tick < 0 || tick < this.tick) {
            this.random.state = this.seed;
            for (let i = 0; i < 3 * 4 * 12; i++) {
                this.random.next();
            }
            this.phases.fill(0);
            this.tick = 0;
        }
        while (this.tick < tick) {
            for (let i = 0; i < 6; i++) {
                this.phases[i] += phaseSteps[i >> 1] + (this.random.next() & 255);
            }
            this.tick++;
        }
        const sum = (coordinate: number, axis: number, step: number[]) => {
            let value = 0;
            for (let i = 0; i < 3; i++) {
                value += this.wave.getInt16(
                    (((this.phases[2 * i + axis] + coordinate * step[i]) >> 6) & 1023) * 2,
                );
            }
            return value;
        };
        for (let x = 0; x < 64; x++) {
            this.column[x] = sum(x, 0, columnSteps);
        }
        for (let y = 0; y < 32; y++) {
            const row = sum(y, 1, rowSteps);
            for (let x = 0; x < 64; x++) {
                this.pixels[y * 64 + x] =
                    this.palette[(Math.trunc((this.column[x] + row) / 256) - 128) & 255];
            }
        }
        this.cache.device.uploadTextureData(this.mappings[0].gfxTexture!, 0, [
            new Uint8Array(this.pixels.buffer),
        ]);
    }

    /**
     * Draws the animated background and blends its overlay.
     * @param manager Destination render instruction manager.
     * @param tick Current simulation time in native ticks.
     * @param overlayOpacity Opacity of the menu overlay in byte units.
     */
    public draw(manager: GfxRenderInstManager, tick: number, overlayOpacity = 127): void {
        this.updatePlasma(tick);
        const background = manager.newRenderInst();
        background.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 2 }]);
        background.allocateUniformBufferF32(0, 4)[0] = overlayOpacity / 255;
        background.setGfxProgram(this.program);
        background.setMegaStateFlags(fullscreenMegaState);
        background.setSamplerBindingsFromTextureMappings(this.mappings);
        background.sortKey = makeSortKey(GfxRendererLayer.BACKGROUND);
        background.setDrawCount(3);
        manager.submitRenderInst(background);
    }

    /**
     * Releases the GPU resources owned by this menu plasma instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const m of this.mappings) {
            device.destroyTexture(m.gfxTexture!);
        }
    }
}
