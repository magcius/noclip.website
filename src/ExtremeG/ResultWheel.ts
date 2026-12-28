import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { DeviceProgram } from '../Program.js';
import type { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { fillMatrix4x4 } from '../gfx/helpers/UniformBufferHelpers.js';
import {
    GfxCompareMode,
    GfxCullMode,
    type GfxDevice,
    type GfxProgram,
} from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    makeSortKey,
    type GfxRenderInstManager,
} from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { carouselVertices, uploadWheelTexture } from './CupWheel.js';
import { LEVEL_SCALE, n64Bilerp, rgba16Dither } from './Render.js';

/** GPU program for the results carousel rim. */
class ResultWheelProgram extends DeviceProgram {
    /** GLSL declarations shared by the vertex and fragment stages for the results carousel rim. */
    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Wheel {
    Mat4x4 u_ClipFromWorld;
    vec4 u_CenterScale;
    vec4 u_RotationFade;
    vec4 u_TextureInfo;
};
`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the results
     * carousel rim.
     */
    public override vert = `
${carouselVertices}
out vec4 v_Shade;
out vec2 v_UV;

void main() {
    vec3 position;
    vec3 normal;
    v_UV = vec2(0.0);
#ifdef CAP
    int face = gl_VertexID / 90;
    int corner = gl_VertexID % 3;
    bool edge = face >= 2;
    int index = edge ? (gl_VertexID - 180) / 6 : (gl_VertexID % 90) / 3;
    int point = edge ? int[6](0, 2, 1, 1, 2, 3)[gl_VertexID % 6] : 0;
    index += edge ? point / 2 : (face == 0 && corner == 1 || face == 1 && corner == 2 ? 1 : 0);
    float angle = float(index % 30) * 6.28318530718 / 30.0;
    vec2 radial = vec2(sin(angle), -cos(angle));
    float side = (edge ? (point & 1) : face) == 0 ? -1.0 : 1.0;
    position = vec3(!edge && corner == 0 ? vec2(0.0) : trunc(radial * 12288.0), side * 512.0);
    normal = edge ? vec3(radial, 0.0) : vec3(0, 0, side);
#else
    int vertex;
    int sector;
    ringVertex(gl_VertexID, vertex, sector, position, normal);
    if (vertex == 5 || vertex == 6) {
        vec2 size = u_TextureInfo.xy;
        int segments = 40 / int(u_TextureInfo.z);
        int firstSector = (gl_VertexID / 24 / segments) * segments;
        int local = sector - firstSector;
        float column = floor(float(local) * size.x * 32.0 / float(segments));
        float scale = size.y / size.x * 12.0 / u_TextureInfo.z * (vertex == 6 ? 2.8 : 2.0);
        v_UV = vec2(trunc((column - size.x * 16.0) * scale + size.x * 16.0) / (size.x * 32.0),
                    vertex == 6 ? -32.0 / size.y : 1.0);
    }
#endif
    float c = u_RotationFade.x;
    float s = u_RotationFade.y;
    mat3 rotation = mat3(c,s,0, -s,c,0, 0,0,1);
#ifdef CAP
    float cy = cos(u_TextureInfo.z);
    float sy = sin(u_TextureInfo.z);
    rotation = mat3(cy,0,-sy, 0,1,0, sy,0,cy) * rotation;
#endif
    float scale = u_CenterScale.w;
    vec3 world = (trunc(rotation[0] * scale * 65536.0) * position.x +
                  trunc(rotation[1] * scale * 65536.0) * position.y +
                  trunc(rotation[2] * scale * 65536.0) * position.z + trunc(u_CenterScale.xyz
                      * 65536.0)) / 65536.0;
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(world * ${LEVEL_SCALE}, 1.0);
    if (u_RotationFade.w > 0.0) {
        float near = u_RotationFade.w;
        float far = 1024.0;
        float w = gl_Position.w / ${LEVEL_SCALE};
        float z = near * (far - w) / (far - near);
#if !GFX_CLIPSPACE_NEAR_ZERO()
        z = 2.0 * z - w;
#endif
        gl_Position.z = z * ${LEVEL_SCALE};
    }
    gl_Position.z = min(gl_Position.z, gl_Position.w);
    v_Shade = floor(min(vec4(255.0), carouselLighting(position, normal, rotation,
        scale) * u_RotationFade.z)) * gl_Position.w;
}
`;

    /** Fragment shader that computes pixel output for the results carousel rim. */
    public override frag = `
uniform sampler2D u_Texture;
in vec2 v_UV;
in vec4 v_Shade;
${n64Bilerp}
${rgba16Dither}
void main() {
    vec4 shade = floor(clamp(v_Shade * gl_FragCoord.w, vec4(0.0), vec4(255.0)) + 0.0001);
#ifdef CAP
    vec3 base = vec3(0, 128, 160);
#else
    vec2 texel = floor(v_UV * u_TextureInfo.xy * 32.0) / 32.0;
    vec3 base = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture),
        (texel + 0.5) / u_TextureInfo.xy).rgb * 255.0 + 0.5);
#endif
    vec3 combined = floor((base * shade.rgb + 128.0) / 256.0);
    vec3 rgb = combined + floor(((256.0 - combined) * shade.a + 128.0) / 256.0);
    gl_FragColor = vec4(ditherRGBA16(rgb, u_TextureInfo.w), 1.0);
}
`;
}

/** Renders the rotating results menu carousel. */
export class ResultWheel {
    private programs: GfxProgram[];
    private textures: TextureMapping[];
    private width: number;
    private height: number;

    /**
     * Loads carousel textures from the results resources.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param files Extracted resources in the menu's expected bank order.
     */
    constructor(cache: GfxRenderCache, holder: FakeTextureHolder, files: ArrayBufferSlice[]) {
        const cap = new ResultWheelProgram();
        cap.setDefineBool('CAP', true);
        this.programs = [cache.createProgram(cap), cache.createProgram(new ResultWheelProgram())];
        this.textures = files.map((file, i) =>
            uploadWheelTexture(cache, holder, file, `Results wheel / Frame ${i + 3}`),
        );
        const view = files[0].createDataView();
        this.width = view.getUint16(0);
        this.height = view.getUint16(2);
    }

    /**
     * Draws the wheel using the current menu camera and rotation.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param fade Fade factor for the results page.
     * @param culling Enables backface culling for one-sided geometry.
     * @param authored Selects the original menu camera alignment.
     * @param angle Rotation in native angle units, with 65536 units per turn.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        fade: number,
        culling: boolean,
        authored: boolean,
        angle: number,
    ): void {
        const k = fade / 255;
        const count = this.textures.length;
        for (let i = -1; i < count; i++) {
            const cap = i < 0;
            const radians = ((cap ? -k * 360 : 60 - 180 / count + k * 180) * Math.PI) / 180;
            const inst = manager.newRenderInst();
            inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
            inst.setGfxProgram(this.programs[cap ? 0 : 1]);
            inst.setSamplerBindingsFromTextureMappings([this.textures[cap ? 0 : i]]);
            inst.setMegaStateFlags({
                depthWrite: fade > 0,
                depthCompare: fade > 0 ? GfxCompareMode.GreaterEqual : GfxCompareMode.Always,
                cullMode: culling ? GfxCullMode.Back : GfxCullMode.None,
            });
            inst.sortKey = makeSortKey(GfxRendererLayer.BACKGROUND, i + 1);
            const data = inst.allocateUniformBufferF32(0, 28);
            fillMatrix4x4(data, 0, input.camera.clipFromWorldMatrix);
            data.set(
                [
                    140 + k * 20 - (cap ? 0 : 36),
                    122 - k * 2 + (cap ? 0 : 32),
                    -k * (cap ? 320 : 240),
                    (cap ? 2.15 : 2.9) / 256,
                ],
                16,
            );
            data.set(
                [
                    Math.cos(radians),
                    Math.sin(radians),
                    Math.max(0, 1 - (fade * 1.1) / 255),
                    authored ? Math.max(1, 256 - fade) : 0,
                ],
                20,
            );
            data.set(
                [
                    this.width,
                    this.height,
                    cap ? (angle * Math.PI) / 180 : count,
                    240 / input.backbufferHeight,
                ],
                24,
            );
            inst.setDrawCount(cap ? 360 : 960 / count, cap ? 0 : (i * 960) / count);
            manager.submitRenderInst(inst);
        }
    }

    /**
     * Releases the GPU resources owned by this result wheel instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const texture of this.textures) {
            device.destroyTexture(texture.gfxTexture!);
        }
    }
}
