import { mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { decodeTex_I4 } from '../Common/N64/Image.js';
import { translateRenderMode } from '../Common/N64/RDP.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import {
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
import { GameRandom } from './Emitter.js';
import type { PathFog, FogSample } from './Fog.js';
import type { Entity } from './Objects.js';
import { LEVEL_SCALE, n64Bilerp } from './Render.js';
import { setDirectionUpBasis } from './TwoColorEffect.js';

const round = Math.fround;
const portalMode = translateRenderMode(0xc8112078);
const neighbors = [-11, -10, -9, -1, 1, 9, 10, 11];
const weights = [
    0.020999999999999994, 0.03, 0.020999999999999994, 0.03, 0.03, 0.020999999999999994, 0.03,
    0.020999999999999994,
];

/** Simulates the deforming surface of a track portal. */
export class PortalWaves {
    private rng = new GameRandom();
    /** Heights of the 10 by 10 wave grid. */
    public height = new Float32Array(100);
    private velocity = new Float32Array(100);
    private nextHeight = new Float32Array(100);
    private nextVelocity = new Float32Array(100);
    private tick = 0;

    private filter(field: Float32Array, index: number): number {
        let value = field[index];
        for (let i = 0; i < neighbors.length; i++) {
            value = round(value + field[index + neighbors[i]] * weights[i]);
        }
        return value - value * 0.204;
    }

    /**
     * Advances the wave field to the requested tick.
     * @param tick Current simulation time in native ticks.
     */
    public advance(tick: number): void {
        if (tick < this.tick) {
            this.tick = 0;
            this.rng.reset();
            this.height.fill(0);
            this.velocity.fill(0);
        }
        while (this.tick < tick) {
            this.nextVelocity.fill(0);
            if ((this.tick & 3) === 0) {
                const col = 4 + this.rng.next(3);
                const row = 5 + this.rng.next(3);
                const i = 10 * row + col;
                const impulse = this.velocity[i] < 0 ? -8 : 8;
                this.velocity[i] += impulse;
                for (const j of [9 * row + col, 11 * row + col, i + 1, i - 1]) {
                    this.velocity[j] += impulse * 0.5;
                }
            }
            for (let row = 1; row < 9; row++) {
                for (let i = row * 10 + 1; i < row * 10 + 9; i++) {
                    this.height[i] += this.velocity[i];
                    this.velocity[i] -= this.height[i] * 0.005;
                }
            }
            for (let row = 1; row < 9; row++) {
                for (let i = row * 10 + 1; i < row * 10 + 9; i++) {
                    this.nextHeight[i] = this.filter(this.height, i);
                    this.nextVelocity[i] = this.filter(this.velocity, i);
                }
            }
            [this.height, this.nextHeight] = [this.nextHeight, this.height];
            [this.velocity, this.nextVelocity] = [this.nextVelocity, this.velocity];
            this.tick++;
        }
    }

    /**
     * Writes surface normals from the current height field.
     * @param data Destination vertex data updated with the current wave normals.
     */
    public writeNormals(data: Float32Array): void {
        const h = this.height;
        for (let i = 0; i < 100; i++) {
            const dx = i % 10 === 9 ? h[i - 1] - h[i] : h[i] - h[i + 1];
            const dy = i >= 90 ? h[i - 10] - h[i] : h[i] - h[i + 10];
            const x = round(20 * round(dx));
            const y = round(-20 * round(dy));
            const z = -400;
            const length = round(Math.sqrt(round(round(round(x * x) + round(y * y)) + z * z)));
            data[i * 4] = Math.trunc(round(round(x / length) * 127));
            data[i * 4 + 1] = Math.trunc(round(round(y / length) * 127));
            data[i * 4 + 2] = Math.trunc(round(round(z / length) * 127));
        }
    }
}

/** GPU program for the rippling portal surface. */
class PortalProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for the rippling portal surface.
     */
    public override both = `
layout(std140) uniform ub_Portal {
    mat4 u_Clip;
    vec4 u_Light0;
    vec4 u_Light1;
    vec4 u_ReflectS;
    vec4 u_ReflectT;
    vec4 u_Fog;
    vec4 u_Params;
    vec4 u_Normals[100];
};`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the rippling
     * portal surface.
     */
    public override vert = `
out vec2 v_UV;
out vec4 v_Shade;
void main() {
    int cell = gl_VertexID / 6;
    int corner = int[6](0,1,10,1,11,10)[gl_VertexID % 6];
    int i = (cell / 9) * 10 + cell % 9 + corner;
    int x = i % 10;
    int y = i / 10;
    float width = float[10](0.01,0.34,0.64,0.87,0.98,0.98,0.87,0.64,0.34,0.01)[y];
    float height = float[10](1.0,0.94,0.77,0.5,0.17,-0.17,-0.5,-0.77,-0.94,-1.0)[y];
    gl_Position = u_Clip * vec4(trunc(float(20*x - 90)*width), trunc(180.0*height), 0.0, 1.0);
    if (gl_Position.w > 0.0) {
        vec2 viewport = vec2(u_Light0.w, -120.0);
        gl_Position.xy = floor(gl_Position.xy / gl_Position.w * viewport * 4.0) / (viewport * 4.0)
            * gl_Position.w;
    }
    vec3 n = u_Normals[i].xyz / 128.0;
    float l0 = max(dot(n,u_Light0.xyz),0.0);
    float l1 = max(dot(n,u_Light1.xyz),0.0);
    float ambient = (i & 1) == 0 ? 192.0 : 160.0;
    float intensity = (i & 1) == 0 ? 255.0 : 224.0;
    v_Shade.rgb = min(vec3(255), floor(vec3(0,ambient,ambient) + l0*vec3(0,intensity,
        intensity) + l1*vec3(0,intensity,0)));
    v_Shade.a = clamp(trunc(u_Fog.w + u_Params.y / gl_Position.w),0.0,255.0);
    v_Shade *= gl_Position.w;
    vec2 generated = (vec2(dot(n, u_ReflectS.xyz), dot(n, u_ReflectT.xyz)) + 1.0) * vec2(1.75, 1.0);
    v_UV = floor(generated * 1024.0) / 1024.0;
}`;
    /** Fragment shader that computes pixel output for the rippling portal surface. */
    public override frag = `
uniform sampler2D u_Mask;
uniform sampler2D u_Detail;
in vec2 v_UV;
in vec4 v_Shade;
${n64Bilerp}
uint channelDither(uint index) {
    uint state = 0u;
    uint mult = 0x343fdu;
    uint add = 0x269ec3u;
    while (index != 0u) {
        if ((index & 1u) != 0u) {
            state = state * mult + add;
        }
        add *= mult + 1u;
        mult *= mult;
        index >>= 1u;
    }
    return state >> 16u;
}
void main() {
    vec2 st = v_UV - 0.5 * dFdx(v_UV);
#if GFX_VIEWPORT_ORIGIN_TL()
    st -= 0.5 * dFdy(v_UV);
#else
    st += 0.5 * dFdy(v_UV);
#endif
    vec2 uv = (floor(st * 1024.0) / 32.0 + 0.5) / 32.0;
    float a = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask),uv).r*255.0+0.5);
    float b = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail),uv-vec2(u_Params.x,
        0)).r*255.0+0.5);
    float product = floor((a*b+128.0)/256.0);
    vec4 shade = floor(v_Shade * gl_FragCoord.w);
    vec3 color = floor((shade.rgb*product+128.0)/256.0);
    uvec2 pixel = uvec2(gl_FragCoord.xy * u_Params.z);
#if !GFX_VIEWPORT_ORIGIN_TL()
    pixel.y = 239u - pixel.y;
#endif
    uint noise = channelDither(1u + pixel.x + 320u * (pixel.y + uint(u_Params.w) * 240u));
    uvec3 threshold = uvec3(noise, noise >> 3u, noise >> 6u) & 7u;
    uvec3 rgb = uvec3(clamp(mix(color, u_Fog.rgb, shade.a / 255.0), 0.0, 255.0));
    gl_FragColor = vec4(vec3(min((rgb + 7u - threshold) >> 3u, uvec3(31))) / 31.0, 1.0);
}`;
}

/** One end of a linked track portal. */
interface Endpoint {
    /** World transform of the portal surface. */
    model: mat4;
    /** Road-aligned direction of travel through this endpoint. */
    direction: vec3;
    /** Whether racers emerge from this end. */
    destination: boolean;
}

/** Draws animated portals at the road frames of linked endpoints. */
export class TrackPortals {
    private waves = new PortalWaves();
    private normals = new Float32Array(400);
    private endpoints: Endpoint[] = [];
    private program: GfxProgram;
    private textures: TextureMapping[] = [];
    private clip = mat4.create();
    private right = vec3.create();
    private up = vec3.create();
    private look = vec3.create();

    /**
     * Loads portal artwork, links its endpoints and builds their transforms.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param file Source resource containing the encoded data.
     * @param region Decompressed track region containing the entity stream.
     * @param entities Decoded track entity records to examine.
     * @param path Racing-line sampler providing placement and orientation.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        file: ArrayBufferSlice,
        region: ArrayBufferSlice,
        entities: Entity[],
        path: PathFog,
    ) {
        this.program = cache.createProgram(new PortalProgram());
        const sampler = cache.createSampler({
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
            magFilter: GfxTexFilterMode.Point,
            minFilter: GfxTexFilterMode.Point,
            mipFilter: GfxMipFilterMode.Nearest,
        });
        for (let i = 0; i < 2; i++) {
            const pixels = new Uint8Array(32 * 32 * 4);
            const mapping = new TextureMapping();
            decodeTex_I4(pixels, file.createDataView(), i * 512, 32, 32);
            mapping.gfxSampler = sampler;
            mapping.gfxTexture = cache.device.createTexture(
                makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 32, 32, 1),
            );
            cache.device.uploadTextureData(mapping.gfxTexture, 0, [pixels]);
            cache.device.setResourceName(mapping.gfxTexture, i ? 'Portal detail' : 'Portal mask');
            holder.viewerTextures.push({ gfxTexture: mapping.gfxTexture });
            this.textures.push(mapping);
        }
        const view = region.createDataView();
        for (const e of entities.filter((e) => e.type === 5)) {
            for (const destination of [true, false]) {
                const at = e.offset + (destination ? 20 : 8);
                const frame = path.portalFrame(
                    vec3.fromValues(
                        view.getInt32(at),
                        view.getInt32(at + 4),
                        view.getInt32(at + 8),
                    ),
                );
                const { direction, position, up } = frame;
                const model = mat4.create();
                setDirectionUpBasis(
                    model,
                    -direction[0],
                    -direction[1],
                    -direction[2],
                    -up[0],
                    -up[1],
                    -up[2],
                );
                const width = destination ? round(frame.width * 3.5) : frame.width;
                const height = destination ? width * 0.5 : 1;
                mat4.scale(model, model, [
                    width * LEVEL_SCALE,
                    height * LEVEL_SCALE,
                    2 * LEVEL_SCALE,
                ]);
                for (let j = 0; j < 3; j++) {
                    model[12 + j] = position[j] * LEVEL_SCALE;
                }
                this.endpoints.push({ model, direction, destination });
            }
        }
    }

    /**
     * Draws the wave surfaces at the sampled animation time.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param tick Current simulation time in native ticks.
     * @param fog Camera environment used for clipping, color and distance fog.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        tick: number,
        fog?: FogSample,
    ): void {
        this.waves.advance(tick);
        this.waves.writeNormals(this.normals);
        const cam = input.camera.worldMatrix;
        for (const { model, direction, destination } of this.endpoints) {
            const inst = manager.newRenderInst();
            inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 2 }]);
            inst.setGfxProgram(this.program);
            inst.setSamplerBindingsFromTextureMappings(this.textures);
            inst.setMegaStateFlags({ ...portalMode, cullMode: GfxCullMode.None });
            inst.sortKey = makeSortKey(GfxRendererLayer.OPAQUE);
            const u = inst.allocateUniformBufferF32(0, 440);
            u.set(mat4.mul(this.clip, input.camera.clipFromWorldMatrix, model), 0);
            vec3.set(this.up, -cam[0] * cam[1], 1 - cam[1] * cam[1], -cam[2] * cam[1]);
            if (Math.abs(cam[5]) < 0.00001) {
                vec3.set(this.up, cam[4], cam[5], cam[6]);
            } else if (cam[5] < 0) {
                vec3.negate(this.up, this.up);
            }
            vec3.normalize(this.up, this.up);
            vec3.cross(this.look, this.up, direction);
            if (!vec3.squaredLength(this.look)) {
                vec3.set(this.look, -1, 0, 0);
            }
            vec3.normalize(this.look, this.look);
            vec3.normalize(this.right, vec3.cross(this.right, this.up, this.look));
            vec3.normalize(this.up, vec3.cross(this.up, this.look, this.right));
            for (const axis of [this.right, this.up]) {
                for (let j = 0; j < 3; j++) {
                    axis[j] = Math.trunc(Math.min(127, axis[j] * 128));
                }
            }
            for (const [i, v] of [
                [0, [0, 1, 0]],
                [1, [0, 0, 1]],
                [2, this.right],
                [3, this.up],
            ] as const) {
                const offset = 16 + 4 * i;
                for (let j = 0; j < 3; j++) {
                    u[offset + j] =
                        model[4 * j] * v[0] + model[4 * j + 1] * v[1] + model[4 * j + 2] * v[2];
                }
                const len = Math.hypot(u[offset], u[offset + 1], u[offset + 2]);
                if (len) {
                    for (let j = 0; j < 3; j++) {
                        u[offset + j] =
                            Math.min(127, Math.floor((u[offset + j] * 128) / len)) / 128;
                    }
                }
            }
            u[19] = input.camera.aspect * 120;
            u.fill(0, 32, 40);
            if (fog && fog.start < 1000) {
                const n = fog.near * LEVEL_SCALE;
                const f = fog.far * LEVEL_SCALE;
                const m = Math.trunc(128000 / (1000 - fog.start));
                const offset = Math.trunc(((500 - fog.start) * 256) / (1000 - fog.start));
                u.set([fog.red, fog.green, fog.blue, (m * (f + n)) / (f - n) + offset], 32);
                u[37] = (-m * 2 * f * n) / (f - n);
            }
            u[36] = ((destination ? tick * 2 : -tick * 2) & 4095) / 128;
            u[38] = 240 / input.backbufferHeight;
            u[39] = tick;
            u.set(this.normals, 40);
            inst.setDrawCount(81 * 6);
            manager.submitRenderInst(inst);
        }
    }

    /**
     * Releases the GPU resources owned by this track portals instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const texture of this.textures) {
            device.destroyTexture(texture.gfxTexture!);
        }
    }
}
