import { mat4 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { decompress } from '../Common/Compression/LZSS.js';
import { decodeTex_I4 } from '../Common/N64/Image.js';
import { translateRenderMode } from '../Common/N64/RDP.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import {
    GfxCompareMode,
    GfxCullMode,
    GfxDevice,
    GfxFormat,
    GfxMipFilterMode,
    GfxProgram,
    GfxTexFilterMode,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    GfxRenderInstManager,
    makeSortKey,
} from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { decalDepth } from './DecalDepth.js';
import { LEVEL_SCALE, n64Bilerp } from './Render.js';

/** GPU program for the vehicle-selection scan lines. */
class ScanProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for the vehicle-selection scan
     * lines.
     */
    public override both = `
layout(std140) uniform ub_Scan {
    mat4 u_ClipFromScan;
    vec4 u_Color;
    vec4 u_Scan;
};`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the
     * vehicle-selection scan lines.
     */
    public override vert = `
out vec2 v_UV;
out vec4 v_Color;
void main() {
    v_UV = vec2[6](vec2(0,0), vec2(1,0), vec2(1,1), vec2(0,0), vec2(1,1), vec2(0,
        1))[gl_VertexID % 6];
    bool back = gl_VertexID >= 6;
    gl_Position = u_ClipFromScan * vec4(v_UV * 200.0 - 100.0, back ? -32.0 : 16.0, 1.0);
    v_Color = back ? u_Color * vec4(1, 1, 128.0/255.0, 96.0/255.0) : u_Color;
}`;
    /** Fragment shader that computes pixel output for the vehicle-selection scan lines. */
    public override frag = `
uniform sampler2D u_Mask;
uniform sampler2D u_Detail;
uniform sampler2D u_Depth;
in vec2 v_UV;
in vec4 v_Color;
${decalDepth}
${n64Bilerp}
void main() {
    if (u_Scan.w == 0.0) {
        float z = (1.0 - gl_FragCoord.z) * (1022.0 * 256.0);
        if (!decalIntersects(int(clamp(floor(z), 0.0, 262143.0)), depthSlope(z, u_Scan.z),
                texelFetch(SAMPLER_2D(u_Depth), ivec2(gl_FragCoord.xy), 0))) {
            discard;
        }
        gl_FragColor = v_Color;
    } else {
        float a = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), v_UV).r
                * Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail), v_UV - u_Scan.xy).r;
        gl_FragColor = vec4(v_Color.rgb, v_Color.a * a);
    }
}`;
}

const decalMode = translateRenderMode(0x00504e50);
const texturedMode = translateRenderMode(0x0c1849d8);

/** Draws the scan effect across a bike in the vehicle selection scene. */
export class VehicleScans {
    private program: GfxProgram;
    private clip = mat4.create();
    private mappings: TextureMapping[] = [];

    /**
     * Uploads the scan texture and initializes its rendering state.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param file Source resource containing the encoded data.
     */
    constructor(cache: GfxRenderCache, holder: FakeTextureHolder, file: ArrayBufferSlice) {
        this.program = cache.createProgram(new ScanProgram());
        const data = decompress(
            file.createDataView(4),
            file.createDataView().getUint32(0),
        ).createDataView();
        const sampler = cache.createSampler({
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
            magFilter: GfxTexFilterMode.Point,
            minFilter: GfxTexFilterMode.Point,
            mipFilter: GfxMipFilterMode.Nearest,
        });
        for (let i = 0; i < 2; i++) {
            const pixels = new Uint8Array(32 * 32 * 4);
            decodeTex_I4(pixels, data, i * 512, 32, 32);
            const mapping = new TextureMapping();
            mapping.gfxSampler = sampler;
            mapping.gfxTexture = cache.device.createTexture(
                makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 32, 32, 1),
            );
            cache.device.uploadTextureData(mapping.gfxTexture, 0, [pixels]);
            cache.device.setResourceName(
                mapping.gfxTexture,
                i ? 'Vehicle scan detail' : 'Vehicle scan mask',
            );
            holder.viewerTextures.push({ gfxTexture: mapping.gfxTexture });
            this.mappings.push(mapping);
        }
        const depth = new TextureMapping();
        depth.lateBinding = 'RDP Decal Depth';
        depth.gfxSampler = sampler;
        this.mappings.push(depth);
    }

    /**
     * Submits the animated scan geometry during a bike transition.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param phase Phase offset in the native animation cycle.
     * @param opacity Opacity applied to the effect or menu element.
     * @param scale Size multiplier applied to the geometry.
     * @param fadingOut Whether the outgoing bike is fading from view.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        phase: number,
        opacity: number,
        scale: number,
        fadingOut: boolean,
    ): void {
        const draw = (
            pitch: number,
            roll: number,
            z: number,
            rgb: number,
            alpha: number,
            textured = false,
        ) => {
            const m = this.clip;
            mat4.translate(m, input.camera.clipFromWorldMatrix, [
                160 * LEVEL_SCALE,
                120 * LEVEL_SCALE,
                0,
            ]);
            mat4.scale(m, m, [scale * LEVEL_SCALE, scale * LEVEL_SCALE, scale * LEVEL_SCALE]);
            mat4.rotateY(m, m, (pitch * Math.PI) / 180);
            mat4.rotateX(m, m, (roll * Math.PI) / 180);
            mat4.translate(m, m, [0, 0, z]);
            const inst = manager.newRenderInst();
            inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 3 }]);
            inst.setGfxProgram(this.program);
            inst.setSamplerBindingsFromTextureMappings(this.mappings);
            inst.setMegaStateFlags({
                ...(textured ? texturedMode : decalMode),
                depthWrite: false,
                cullMode: GfxCullMode.None,
                polygonOffset: false,
                depthCompare: textured ? GfxCompareMode.GreaterEqual : GfxCompareMode.Always,
            });
            const u = inst.allocateUniformBufferF32(0, 24);
            u.set(m);
            u.set(
                [
                    (rgb >>> 16) / 255,
                    ((rgb >>> 8) & 255) / 255,
                    (rgb & 255) / 255,
                    alpha / 255,
                    (phase & 4095) / 128,
                    ((phase * 2) & 4095) / 128,
                    input.backbufferHeight / 240,
                    +textured,
                ],
                16,
            );
            inst.setDrawCount(textured ? 6 : 12);
            inst.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT + 1);
            manager.submitRenderInst(inst);
        };
        const first = (phase % 150) * 3 - 225;
        const second = (phase % 110) * 3 - 165;
        if (opacity === 255) {
            const alpha = Math.min(255, Math.trunc(96 / scale));
            draw(0, 0, (phase % 100) * 2 - 100, 0x80c0ff, Math.trunc((alpha * 2) / 3));
            draw(0, -90, first, 0xa0ffa0, alpha);
            draw(90, 0, second, 0xffffa0, alpha);
        } else {
            const alpha = Math.min(255, Math.trunc((Math.trunc((255 - opacity) / 3) + 32) / scale));
            const c = Math.trunc(((255 - opacity) * 7) / 8);
            const turn = fadingOut ? 90 : -90;
            draw(0, 0, -Math.trunc(opacity / 3), (c << 16) | (c << 8) | 255, alpha);
            draw(turn, 0, opacity >> 1, (c << 16) | 0xff00 | c, alpha >> 1);
            draw(0, turn, opacity >> 1, 0xffff00 | c, alpha >> 1);
        }
        const alpha = (z: number) =>
            Math.trunc((Math.max(255 - Math.abs(z * 2), 0) * opacity) / 255);
        draw(0, -90, first, 0x00ff00, alpha(first), true);
        draw(90, 0, second, 0x00ff00, alpha(second), true);
    }

    /**
     * Releases the GPU resources owned by this vehicle scans instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const m of this.mappings) {
            if (m.gfxTexture) {
                device.destroyTexture(m.gfxTexture);
            }
        }
    }
}
