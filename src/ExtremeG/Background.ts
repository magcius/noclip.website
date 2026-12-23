import { mat4 } from 'gl-matrix';
import { computeViewMatrixSkybox } from '../Camera.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { fillMatrix4x4 } from '../gfx/helpers/UniformBufferHelpers.js';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { r5g5b5a1 } from '../Common/N64/Image.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import {
    fullscreenMegaState,
    setAttachmentStateSimple,
} from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxCompareMode,
    GfxCullMode,
    GfxDevice,
    GfxFormat,
    GfxMipFilterMode,
    GfxProgram,
    GfxTexFilterMode,
    GfxTexture,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    GfxRenderInstManager,
    makeSortKey,
} from '../gfx/render/GfxRenderInstManager.js';
import { ViewerRenderInput } from '../viewer.js';
import type { FogSample } from './Fog.js';
import { LEVEL_SCALE, n64Bilerp } from './Render.js';

const skyEntries = [
    [1, 2, 3],
    [1],
    [1, 1],
    [1, 2],
    [1],
    [1],
    [1, 0, 3],
    [1],
    [0, 2],
    [1, 2, 3],
    [1, 1],
    [1],
];

const backgroundTexCoord = `
vec2 backgroundTexCoord(vec2 uv, vec2 size) {
    vec2 st = uv * size;
    st -= 0.5 * dFdx(st);
#if GFX_VIEWPORT_ORIGIN_TL()
    st -= 0.5 * dFdy(st);
#else
    st += 0.5 * dFdy(st);
#endif
    return (floor(st * 32.0) / 32.0 + 0.5) / size;
}
`;

/** GPU program for the panoramic track sky. */
class SkyProgram extends DeviceProgram {
    /** GLSL declarations shared by the vertex and fragment stages for the panoramic track sky. */
    public override both = `
layout(std140) uniform ub_Background {
    vec4 u_Corners[2];
    vec4 u_Color;
};
`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the panoramic
     * track sky.
     */
    public override vert = `
out vec2 v_TexCoord;
void main() {
    int corner = int[6](0, 1, 2, 0, 2, 3)[gl_VertexID];
    vec4 uv = u_Corners[corner / 2];
    v_TexCoord = ((corner & 1) == 0 ? uv.xy : uv.zw) / vec2(64.0, 32.0);
    gl_Position = vec4((corner == 1 || corner == 2) ? 1.0 : -1.0, corner < 2 ? 1.0 : -1.0, 0.0,
        1.0);
}
`;
    /** Fragment shader that computes pixel output for the panoramic track sky. */
    public override frag = `
uniform sampler2D u_Texture;
in vec2 v_TexCoord;
${n64Bilerp}
${backgroundTexCoord}
void main() {
    vec2 uv = backgroundTexCoord(v_TexCoord, vec2(64.0, 32.0));
    vec3 sky = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv).rgb;
    gl_FragDepth = 1.0 - 32752.0 / 32767.0;
    gl_FragColor = vec4(mix(u_Color.rgb, sky, u_Color.a), 1.0);
}
`;
}

/** GPU program for the projected track grid. */
class GridProgram extends DeviceProgram {
    /** GLSL declarations shared by the vertex and fragment stages for the projected track grid. */
    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Grid {
    Mat4x4 u_Clip;
    vec4 u_Parameters;
    vec4 u_Fog;
};`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the projected
     * track grid.
     */
    public override vert = `
out vec2 v_UV;
out float v_Alpha;
void main() {
    int cell = gl_VertexID / 6;
    vec2 corner = vec2[6](vec2(0,0), vec2(0,1), vec2(1,1), vec2(0,0), vec2(1,1), vec2(1,
        0))[gl_VertexID % 6];
    vec2 grid = vec2(cell / 4, cell % 4) + corner;
    vec2 pos = (grid - 2.0) * 1024.0;
    gl_Position = UnpackMatrix(u_Clip) * vec4(pos.x, u_Parameters.x, pos.y, 1);
    v_UV = grid * 2.0;
    v_Alpha = clamp((511.0 - max(abs(pos.x), abs(pos.y)) / 4.0) / 255.0, 0.0, 1.0) * u_Parameters.y;
}`;
    /** Fragment shader that computes pixel output for the projected track grid. */
    public override frag = `
uniform sampler2D u_First;
uniform sampler2D u_Second;
in vec2 v_UV;
in float v_Alpha;
${n64Bilerp}
${backgroundTexCoord}
void main() {
    vec3 first = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_First), backgroundTexCoord(v_UV / 8.0,
        vec2(32.0))).rgb;
    vec3 second = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Second),
        backgroundTexCoord(v_UV / 2.0 - u_Parameters.zw, vec2(32.0))).rgb;
    vec3 color = first * second;
    gl_FragDepth = 1.0 - 32752.0 / 32767.0;
    gl_FragColor = u_Fog.w > 0.0 ? vec4(color, v_Alpha) : vec4(mix(u_Fog.rgb, color, v_Alpha), 1.0);
}`;
}

const gridClip = mat4.create();
const effectToScene = mat4.fromXRotation(mat4.create(), Math.PI / 2);
const effectCamera = mat4.create();

/** Draws layered skies and horizon grids selected by the camera environment. */
export class TrackBackground {
    private slots: (TextureMapping | undefined)[];
    private grids: TextureMapping[][];
    private textures: GfxTexture[] = [];
    private program: GfxProgram;
    private gridProgram: GfxProgram;

    /**
     * Loads the sky and grid bank entries assigned to a race.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param image Resolves a background bank index to its image bytes.
     * @param trackIndex Native track index used by the resource tables.
     * @returns Background initialized with the track's layer slots.
     */
    public static fromTrack(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        image: (index: number) => ArrayBufferSlice,
        trackIndex: number,
    ): TrackBackground {
        const secondary =
            trackIndex === 8 ? [5, 6] : [2, 7, 10].includes(trackIndex) ? [5, 5] : [5];
        return new TrackBackground(
            cache,
            holder,
            skyEntries[trackIndex].map((i) => (i ? image(i) : null)),
            secondary.map(image),
        );
    }

    /**
     * Uploads each populated sky and grid slot.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param skies Sky texture banks in slot order, with null for empty slots.
     * @param grids Secondary background banks in slot order, with null for empty slots.
     * @param cinematic Selects the cinematic background projection.
     * @throws If an XG2 background entry has an unsupported texture size.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        skies: (ArrayBufferSlice | null)[],
        grids: (ArrayBufferSlice | null)[],
        private cinematic = false,
    ) {
        const byImage = new Map<ArrayBufferSlice, TextureMapping[]>();
        const load = (file: ArrayBufferSlice | null, grid: boolean, index: number) => {
            if (!file) {
                return [];
            }
            let images = byImage.get(file);
            if (images) {
                return images;
            }
            if (file.byteLength !== 4096) {
                throw new Error('Invalid XG2 background texture size');
            }
            const data = file.createDataView();
            const width = grid ? 32 : 64;
            const sampler = cache.createSampler({
                wrapS: GfxWrapMode.Repeat,
                wrapT: grid ? GfxWrapMode.Repeat : GfxWrapMode.Clamp,
                minFilter: GfxTexFilterMode.Point,
                magFilter: GfxTexFilterMode.Point,
                mipFilter: GfxMipFilterMode.Nearest,
                minLOD: 0,
                maxLOD: 0,
            });
            images = [];
            for (let tile = 0; tile < (grid ? 2 : 1); tile++) {
                const pixels = new Uint8Array(4 * width * 32);
                for (let i = 0; i < width * 32; i++) {
                    r5g5b5a1(pixels, 4 * i, data.getUint16(tile * 2048 + 2 * i, true));
                }
                const tex = cache.device.createTexture(
                    makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, width, 32, 1),
                );
                cache.device.uploadTextureData(tex, 0, [pixels]);
                cache.device.setResourceName(
                    tex,
                    grid
                        ? `Environment / ${index + 1} / Tile ${tile + 1}`
                        : `Sky / RGBA16 ${index + 1}`,
                );
                holder.viewerTextures.push({ gfxTexture: tex });
                this.textures.push(tex);
                const mapping = new TextureMapping();
                mapping.gfxSampler = sampler;
                mapping.gfxTexture = tex;
                images.push(mapping);
            }
            byImage.set(file, images);
            return images;
        };
        this.slots = skies.map((file, i) => load(file, false, i)[0]);
        this.grids = grids.map((file, i) => load(file, true, i));
        this.program = cache.createProgram(new SkyProgram());
        this.gridProgram = cache.createProgram(new GridProgram());
    }

    /**
     * Submits the sky and grid layers for the current camera.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param tick Current simulation time in native ticks.
     * @param compareDepth Enables the depth comparison for the background pass.
     * @returns Whether the background produced a draw.
     */
    public prepareToRender(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        fog: FogSample,
        tick: number,
        compareDepth = false,
    ): boolean {
        const background = this.drawSky(manager, input, fog, compareDepth);
        const pair = this.grids[fog.gridSlot ?? 0];
        const opacity = Math.trunc(
            (fog.gridOpacity ?? 0) *
                Math.min(1, Math.abs((input.camera.fovY * 180) / Math.PI - 180) / 64),
        );
        if (!pair?.length || opacity <= 0) {
            return false;
        }
        const inst = manager.newRenderInst();
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 2 }]);
        inst.setGfxProgram(this.gridProgram);
        inst.setMegaStateFlags(
            setAttachmentStateSimple(
                {
                    depthWrite: false,
                    depthCompare: compareDepth ? GfxCompareMode.Greater : GfxCompareMode.Always,
                    cullMode: GfxCullMode.None,
                },
                {
                    blendMode: GfxBlendMode.Add,
                    blendSrcFactor: GfxBlendFactor.SrcAlpha,
                    blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                },
            ),
        );
        inst.setSamplerBindingsFromTextureMappings(pair);
        inst.sortKey = makeSortKey(GfxRendererLayer.BACKGROUND, 1);
        const u = inst.allocateUniformBufferF32(0, 24);
        computeViewMatrixSkybox(gridClip, input.camera);
        if (this.cinematic) {
            mat4.mul(gridClip, gridClip, effectToScene);
        }
        mat4.scale(gridClip, gridClip, [LEVEL_SCALE, LEVEL_SCALE, LEVEL_SCALE]);
        mat4.mul(gridClip, input.camera.projectionMatrix, gridClip);
        fillMatrix4x4(u, 0, gridClip);
        u[16] = background ? 512 : 256;
        u[17] = (opacity - Math.trunc((opacity * (fog.whiteness ?? 0)) / 255)) / 255;
        u[18] = ((tick >>> 1) & 127) / 128;
        u[19] = 0;
        u[20] = fog.red / 255;
        u[21] = fog.green / 255;
        u[22] = fog.blue / 255;
        u[23] = background ? 1 : 0;
        inst.setDrawCount(96);
        manager.submitRenderInst(inst);
        return true;
    }

    private drawSky(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        fog: FogSample,
        compareDepth: boolean,
    ): boolean {
        const texture = this.slots[fog.skySlot ?? 0];
        let opacity = fog.skyOpacity ?? 0;
        if (!texture || !opacity) {
            return false;
        }
        const inst = manager.newRenderInst();
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
        inst.setGfxProgram(this.program);
        inst.setMegaStateFlags(fullscreenMegaState);
        if (compareDepth) {
            inst.setMegaStateFlags({ depthCompare: GfxCompareMode.Greater });
        }
        inst.setSamplerBindingsFromTextureMappings([texture]);
        inst.sortKey = makeSortKey(GfxRendererLayer.BACKGROUND);
        const u = inst.allocateUniformBufferF32(0, 12);
        const m = effectCamera;
        if (this.cinematic) {
            mat4.fromXRotation(m, -Math.PI / 2);
            mat4.mul(m, m, input.camera.worldMatrix);
        } else {
            mat4.copy(m, input.camera.worldMatrix);
        }
        const x = -m[8];
        const y = -m[9];
        const z = -m[10];
        if (Math.abs(y) > 0.9) {
            for (let i = 0; i < 8; i += 2) {
                u[i] = 0;
                u[i + 1] = y > 0 ? 0 : 32;
            }
        } else {
            const len = Math.hypot(x, z);
            const dx = x / len;
            const dz = z / len;
            const projectedY = (axis: number) => {
                const along = dx * m[axis] + dz * m[axis + 2];
                return (
                    m[axis + 1] /
                    Math.hypot(m[axis] - dx * along, m[axis + 1], m[axis + 2] - dz * along)
                );
            };
            const up = projectedY(4);
            const right = projectedY(0);
            const fov = (input.camera.fovY * 180) / Math.PI;
            opacity = Math.trunc(opacity * Math.min(1, Math.abs(fov - 180) / 64));
            const scale = (fov > 180 ? fov - 360 : fov) / 60;
            const sum = (right + up) * scale;
            const diff = (up - right) * scale;
            const heading = (((Math.atan2(-x, z) * 40.743664) % 64) + 64) % 64;
            const pitch = 20 - y * 32;
            const texel = (v: number) => Math.trunc(Math.max(-32767, Math.min(32767, v * 32))) / 32;
            u[0] = texel(heading - sum * 32);
            u[1] = texel(pitch - diff * 16);
            u[2] = texel(heading + diff * 32);
            u[3] = texel(pitch - sum * 16);
            u[4] = texel(heading + sum * 32);
            u[5] = texel(pitch + diff * 16);
            u[6] = texel(heading - diff * 32);
            u[7] = texel(pitch + sum * 16);
        }
        u[8] = fog.red / 255;
        u[9] = fog.green / 255;
        u[10] = fog.blue / 255;
        u[11] = (opacity - Math.trunc((opacity * (fog.whiteness ?? 0)) / 255)) / 255;
        inst.setDrawCount(6);
        manager.submitRenderInst(inst);
        return true;
    }

    /**
     * Releases the GPU resources owned by this track background instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const texture of this.textures) {
            device.destroyTexture(texture);
        }
    }
}
