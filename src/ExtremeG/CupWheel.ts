import { Camera } from '../Camera.js';
import { SceneAnimation } from './Animation.js';
import { mat4 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { ImageSize } from '../Common/N64/Image.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { createBufferFromData } from '../gfx/helpers/BufferHelpers.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { fillMatrix4x4 } from '../gfx/helpers/UniformBufferHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxBuffer,
    GfxBufferUsage,
    GfxBufferFrequencyHint,
    GfxInputLayout,
    GfxVertexBufferFrequency,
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
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    GfxRenderInst,
    GfxRenderInstList,
    GfxRenderInstManager,
    makeSortKey,
} from '../gfx/render/GfxRenderInstManager.js';
import { assert } from '../util.js';
import { decodeIndexed, readTLUT } from './Level.js';
import { n64Bilerp } from './Render.js';

const transitions = [
    { resource: 0, phase: 6, rate: 0.02 },
    { resource: 96, phase: 7, rate: 0.02 },
    { resource: 11, phase: 4, rate: 0.025 },
    { resource: 8, phase: 5, rate: 0.025 },
    { resource: 9, phase: 4, rate: 0.025 },
    { resource: 217, phase: 8, rate: 0.015 },
];

const wheelUniforms = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Wheel {
    Mat4x4 u_Rotation;
    vec4 u_View;
    vec4 u_Color;
};
`;

const projectWheel = `
vec4 projectWheel(vec3 position) {
    mat3 rotation = mat3(UnpackMatrix(u_Rotation));
    const float scale = 2.6 / 256.0;
    mat3 m = mat3(trunc(rotation[0] * scale * 65536.0), trunc(rotation[1] * scale * 65536.0),
        trunc(rotation[2] * scale * 65536.0)) / 65536.0;
    vec3 world = m * position + vec3(140, 98, 0);
    vec4 clip = vec4((world.x - 160.0) * 2.53195 * u_View.x, (120.0 - world.y) * 3.37593,
        6.00415 - 1.66666 * world.z, world.z + 406.0);
    clip.z = min(clip.z, clip.w);
#if GFX_CLIPSPACE_NEAR_ZERO()
    clip.z = (clip.z + clip.w) * 0.5;
#endif
    return clip;
}
`;

/** Shared GLSL that constructs the menu carousel's rim vertices. */
export const carouselVertices = `
vec3 pointLight(vec3 delta, vec3 normal, float range, vec3 color) {
    float distance = length(delta);
    return color * max(0.0, dot(normal, delta) / max(distance, 0.0001)) * max(0.0,
        1.0 - distance / range);
}

vec4 carouselLighting(vec3 position, vec3 normal, mat3 rotation, float scale) {
    vec3 n = rotation * normal;
    vec3 p = rotation * position;
    vec3 rgb = vec3(192.0 * max(0.0, -dot(n, vec3(-0.995,0,0.1))));
    float shine = pow(max(0.0, -dot(n, vec3(-0.70710677,0,0.70710677))), 32.0);
    vec3 delta = vec3(48,-32,-128) * (65536.0 * scale) - p;
    vec3 dir = normalize(delta);
    rgb += vec3(255.0 * max(0.0, dot(n, dir)) * max(0.0, (-dir.z - 0.85) / 0.15));
    rgb += pointLight(vec3(64,-48,-64) * (65536.0 * scale) - p, n, 200.0 / scale, vec3(255,255,
        192));
    rgb += pointLight(vec3(-80,64,-64) * (65536.0 * scale) - p, n, 256.0 / scale, vec3(96,0,192));
    return vec4(rgb, shine * 255.0);
}

void ringVertex(int id, out int vertex, out int sector, out vec3 position, out vec3 normal) {
    int corner = int[24](0,12,4,0,8,12,1,2,10,1,10,9,3,7,15,3,15,11,5,14,6,5,13,14)[id % 24];
    vertex = corner % 8;
    sector = id / 24 + corner / 8;
    float angle = float(sector % 40) * 6.28318530718 / 40.0;
    vec2 radial = vec2(sin(angle), -cos(angle));
    position = vec3(trunc(radial * ((vertex & 2) != 0 ? 22528.0 : 14336.0)),
        (vertex & 4) != 0 ? -512.0 : 512.0);
    if (vertex == 5 || vertex == 6) {
        normal = vec3(0,0,-1);
    }
    else if (vertex == 1 || vertex == 2) {
        normal = vec3(0,0,1);
    }
    else {
        normal = vec3((vertex & 2) != 0 ? radial : -radial, 0);
    }
}
`;

/** GPU program for the cup carousel rim. */
class CupWheelProgram extends DeviceProgram {
    /** GLSL declarations shared by the vertex and fragment stages for the cup carousel rim. */
    public override both = wheelUniforms;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the cup carousel
     * rim.
     */
    public override vert = `
${projectWheel}
out vec2 v_UV;
out vec4 v_Shade;

${carouselVertices}
void main() {
    int vertex;
    int sector;
    vec3 position;
    vec3 normal;
    ringVertex(gl_VertexID, vertex, sector, position, normal);
    mat3 rotation = mat3(UnpackMatrix(u_Rotation));
    const float scale = 2.6 / 256.0;
    gl_Position = projectWheel(position);
    v_Shade = floor(min(carouselLighting(position, normal, rotation, scale), vec4(255.0))) / 255.0;
    v_UV = vec2(0.0);
    if (vertex == 5 || vertex == 6) {
        vec2 size = u_View.yz;
        float s = floor(float(sector) * size.x * 32.0 / 40.0);
        s = trunc((s - size.x * 16.0) * (12.0 * size.y / size.x) + size.x * 16.0);
        v_UV = vec2(s / (32.0 * size.x), vertex == 5 ? 1.0 : 0.0);
    }
}
`;
    /** Fragment shader that computes pixel output for the cup carousel rim. */
    public override frag = `
uniform sampler2D u_Texture;
in vec2 v_UV;
in vec4 v_Shade;
${n64Bilerp}
void main() {
    vec3 texel = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), v_UV).rgb;
    gl_FragColor = vec4(mix(texel * v_Shade.rgb, vec3(1.0), v_Shade.a), 1.0);
}
`;
}

/** GPU program for the cup carousel aperture. */
class CupMaskProgram extends DeviceProgram {
    /** GLSL declarations shared by the vertex and fragment stages for the cup carousel aperture. */
    public override both = wheelUniforms;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the cup carousel
     * aperture.
     */
    public override vert = `
layout(location = 0) in vec3 a_Position;
${projectWheel}
void main() { gl_Position = projectWheel(a_Position); }
`;
    /** Fragment shader that computes pixel output for the cup carousel aperture. */
    public override frag = `
void main() {
    gl_FragColor = u_Color;
    gl_FragDepth = 0.0;
}
`;
}

/** GPU program for the cup transition fade. */
class CupFadeProgram extends DeviceProgram {
    /** GLSL declarations shared by the vertex and fragment stages for the cup transition fade. */
    public override both = wheelUniforms;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the cup transition
     * fade.
     */
    public override vert = GfxShaderLibrary.fullscreenVS;
    /** Fragment shader that computes pixel output for the cup transition fade. */
    public override frag = `void main() { gl_FragColor = u_Color; }`;
}

/**
 * Uploads a carousel texture and registers its preview.
 * @param cache GPU cache used to create shared programs, samplers and input layouts.
 * @param holder Texture viewer registry for the uploaded images.
 * @param file Source resource containing the encoded data.
 * @param name Display name used to identify the asset.
 * @returns Texture and sampler binding for the wheel.
 * @throws If the pixel data and palette do not fit the expected wheel texture layout.
 */
export function uploadWheelTexture(
    cache: GfxRenderCache,
    holder: FakeTextureHolder,
    file: ArrayBufferSlice,
    name: string,
): TextureMapping {
    const mapping = new TextureMapping();
    const view = file.createDataView();
    const width = view.getUint16(0);
    const height = view.getUint16(2);
    const palette = 8 + width * height;
    assert(file.byteLength === palette + 512);
    const size = ImageSize.G_IM_SIZ_8b;
    const pixels = decodeIndexed(
        file,
        8,
        width,
        height,
        size,
        readTLUT(file, palette, size, false),
    );
    const tex = cache.device.createTexture(
        makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, width, height, 1),
    );
    cache.device.uploadTextureData(tex, 0, [pixels]);
    cache.device.setResourceName(tex, name);
    holder.viewerTextures.push({ gfxTexture: tex });
    mapping.gfxTexture = tex;
    mapping.gfxSampler = cache.createSampler({
        wrapS: GfxWrapMode.Clamp,
        wrapT: GfxWrapMode.Clamp,
        minFilter: GfxTexFilterMode.Point,
        magFilter: GfxTexFilterMode.Point,
        mipFilter: GfxMipFilterMode.Nearest,
        minLOD: 0,
        maxLOD: 0,
    });
    return mapping;
}

/** Composes the rotating cup transition with its backdrop and mask. */
export class CupWheel {
    private program: GfxProgram;
    private maskProgram: GfxProgram;
    private fadeProgram: GfxProgram;
    private maskLayout: GfxInputLayout;
    private maskBuffer: GfxBuffer;
    /** Camera used to render the scene behind the rim. */
    public readonly backdropCamera = new Camera();
    /** Draws collected for the moving backdrop. */
    public readonly backdropList = new GfxRenderInstList();
    /** Draws collected for the foreground wheel rim. */
    public readonly rimList = new GfxRenderInstList();
    /** Current phase of the carousel transition. */
    public phase = 0;
    private blend = 1;
    private texture: TextureMapping;
    private rotation = mat4.create();
    private width: number;
    private height: number;

    /**
     * Checks the frontend transition table for a resource.
     * @param resource Native clip resource number.
     * @returns Whether the resource uses a wheel transition.
     */
    public static usesWheel(resource: number): boolean {
        return (
            resource === 91 || resource === 177 || transitions.some((t) => t.resource === resource)
        );
    }

    /**
     * Uploads wheel artwork and configures transitions for the clip sequence.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param file Source resource containing the encoded data.
     * @param mask Intensity mask artwork.
     * @param backdrop Animation used behind the wheel.
     * @param resources Clip resource numbers in playback order.
     * @throws If the rim geometry or its display-list commands are invalid.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        file: ArrayBufferSlice,
        mask: ArrayBufferSlice,
        /** Animation used behind the wheel. */
        public readonly backdrop: SceneAnimation,
        private resources: number[],
    ) {
        backdrop.seek(0);
        this.texture = uploadWheelTexture(cache, holder, file, 'Cup carousel wheel');
        this.width = file.createDataView().getUint16(0);
        this.height = file.createDataView().getUint16(2);
        this.program = cache.createProgram(new CupWheelProgram());
        this.maskProgram = cache.createProgram(new CupMaskProgram());
        this.fadeProgram = cache.createProgram(new CupFadeProgram());
        const mesh = mask.createDataView();
        assert(mesh.byteLength === 0x210 && mesh.getUint32(0x190) === 0x01019032);
        const positions = new Float32Array(24 * 3 * 3);
        let n = 0;
        for (let cmd = 0x1a8; cmd < 0x208; cmd += 8) {
            assert(mesh.getUint8(cmd) === 0x06);
            for (const offset of [1, 2, 3, 5, 6, 7]) {
                const index = mesh.getUint8(cmd + offset) / 2;
                assert(Number.isInteger(index) && index < 25);
                for (let axis = 0; axis < 3; axis++) {
                    positions[n++] = mesh.getInt16(index * 16 + axis * 2);
                }
            }
        }
        this.maskBuffer = createBufferFromData(
            cache.device,
            GfxBufferUsage.Vertex,
            GfxBufferFrequencyHint.Static,
            positions.buffer,
        );
        this.maskLayout = cache.createInputLayout({
            indexBufferFormat: null,
            vertexAttributeDescriptors: [
                { location: 0, bufferIndex: 0, format: GfxFormat.F32_RGB, bufferByteOffset: 0 },
            ],
            vertexBufferDescriptors: [
                { byteStride: 12, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
        });
    }

    /**
     * Samples the wheel phase and backdrop camera for the active clip.
     * @param clip Index of the current clip in the carousel resource sequence.
     * @param frame Frame index within the current animation.
     * @param frameCount Number of frames in the source clip.
     */
    public update(clip: number, frame: number, frameCount: number): void {
        const step = transitions.findIndex((t) => t.resource === this.resources[clip]);
        let pitch = 0;
        let yaw = 0;
        this.phase = 0;
        this.blend = 1;
        if (step >= 0) {
            let { phase, rate } = transitions[step];
            const end = Math.ceil(frameCount - 1 - 0.5 / (phase === 8 ? 0.02 : rate));
            const outgoing = frame >= end;
            let q = 0;
            if (outgoing) {
                this.blend = Math.max(0, 1 - (2 * (frame - end) + 1) * rate);
                q = -((1 - this.blend) ** 2);
            } else if (step > 0) {
                ({ phase, rate } = transitions[step - 1]);
                this.blend = Math.min(1, frame * 2 * rate);
                q = (1 - this.blend) ** 2;
            }
            this.phase = this.blend < 1 ? phase : 0;
            if (phase === 4) {
                pitch = -q * 90;
            } else if (phase === 6) {
                pitch = -Math.abs(q) * 180;
            } else if (phase !== 5) {
                pitch = q * (phase === 8 ? 180 : 90);
            }
            if (phase === 7) {
                yaw = -Math.abs(q) * 180;
            } else if (phase !== 4) {
                yaw = q * 90;
            }
        }
        mat4.fromXRotation(this.rotation, (pitch * Math.PI) / 180);
        mat4.rotateY(this.rotation, this.rotation, (yaw * Math.PI) / 180);
        mat4.rotateZ(this.rotation, this.rotation, (240 * Math.PI) / 180);
    }

    private setUniforms(inst: GfxRenderInst, aspect: number, r = 0, g = 0, b = 0, a = 1): void {
        const data = inst.allocateUniformBufferF32(0, 24);
        fillMatrix4x4(data, 0, this.rotation);
        data.set([4 / (3 * aspect), this.width, this.height, 0, r, g, b, a], 16);
    }

    /**
     * Submits the solid-color transition mask.
     * @param manager Destination render instruction manager.
     * @param aspect Viewport width divided by its height.
     * @param r Red component of the mask color.
     * @param g Green component of the mask color.
     * @param b Blue component of the mask color.
     */
    public drawMask(
        manager: GfxRenderInstManager,
        aspect: number,
        r: number,
        g: number,
        b: number,
    ): void {
        const inst = manager.newRenderInst();
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 0 }]);
        inst.setGfxProgram(this.maskProgram);
        inst.setVertexInput(this.maskLayout, [{ buffer: this.maskBuffer }], null);
        inst.setMegaStateFlags({
            depthCompare: GfxCompareMode.Always,
            depthWrite: true,
            cullMode: GfxCullMode.None,
        });
        inst.sortKey = makeSortKey(GfxRendererLayer.OPAQUE);
        this.setUniforms(inst, aspect, r, g, b);
        inst.setDrawCount(72);
        manager.submitRenderInst(inst);
    }

    /**
     * Submits the textured wheel rim for the current phase.
     * @param manager Destination render instruction manager.
     * @param aspect Viewport width divided by its height.
     */
    public draw(manager: GfxRenderInstManager, aspect: number): void {
        if (this.phase >= 6) {
            const fade = manager.newRenderInst();
            fade.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 0 }]);
            fade.setGfxProgram(this.fadeProgram);
            fade.setMegaStateFlags(
                setAttachmentStateSimple(
                    {
                        depthCompare:
                            this.phase === 8 ? GfxCompareMode.Always : GfxCompareMode.Greater,
                        depthWrite: false,
                    },
                    {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.SrcAlpha,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                    },
                ),
            );
            this.setUniforms(fade, aspect, 0, 0, 0, Math.trunc((1 - this.blend) * 255) / 255);
            fade.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT + 2);
            fade.setDrawCount(3);
            manager.submitRenderInst(fade);
        }
        if (this.phase) {
            manager.setCurrentList(this.rimList);
        }
        const inst = manager.newRenderInst();
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
        inst.setGfxProgram(this.program);
        inst.setMegaStateFlags({
            depthCompare: this.phase ? GfxCompareMode.GreaterEqual : GfxCompareMode.Always,
            depthWrite: this.phase !== 0,
            cullMode: GfxCullMode.Back,
        });
        inst.setSamplerBindingsFromTextureMappings([this.texture]);
        inst.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT + 3);
        this.setUniforms(inst, aspect);
        inst.setDrawCount(40 * 24);
        manager.submitRenderInst(inst);
    }

    /**
     * Releases the GPU resources owned by this cup wheel instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.maskBuffer);
        device.destroyTexture(this.texture.gfxTexture!);
    }
}
