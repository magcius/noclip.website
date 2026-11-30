import { mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { decodeTex_I4, ImageSize } from '../Common/N64/Image.js';
import { translateRenderMode } from '../Common/N64/RDP.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import {
    defaultMegaState,
    setAttachmentStateSimple,
} from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { fillMatrix4x4 } from '../gfx/helpers/UniformBufferHelpers.js';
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
    type GfxRenderInst,
    GfxRenderInstManager,
    makeSortKey,
    setSortKeyBias,
} from '../gfx/render/GfxRenderInstManager.js';
import { ViewerRenderInput } from '../viewer.js';
import { AnimationSlot, SceneAnimation } from './Animation.js';
import {
    GameRandom,
    Emitter,
    TrackEmitters,
    emitterCoordinate,
    sins,
    writeXG2EmitterCorners,
    type TrackEmitterPlacement,
} from './Emitter.js';
import type { TrackFlashes } from './TrackFlash.js';
import type { TrackAnimation } from './TrackAnimation.js';
import { decodeIndexed, readTLUT } from './Level.js';
import type { TrackSpriteEmitter } from './TrackSprites.js';
import { createTrackFlocks, TrackFlock, type TrackFlockPlacement } from './TrackFlocks.js';
import type { FogSample, PathFog } from './Fog.js';
import { HeatStyle } from './Heat.js';
import type { TrackHeat, TrackLight, TrackPlane } from './TrackObjects.js';
import {
    clipTrackPlane,
    prepareCinematicPlane,
    preparePlane,
    setDirectionUpBasis,
} from './TwoColorEffect.js';
import { unpackObjectArt } from './Objects.js';
import {
    LEVEL_SCALE,
    type LevelRenderer,
    n64Bilerp,
    rdpPixelNoise,
    rgba16Dither,
    threeTextureBindings,
    variantEffectMode,
} from './Render.js';

/** GPU program for track and cinematic particle billboards. */
class ParticleProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for track and cinematic particle
     * billboards.
     */
    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Emitter {
    Mat4x4 u_Clip;
    vec4 u_Corners[4];
    vec4 u_Particles[8];
    vec4 u_Colors[8];
    vec4 u_Parameters;
    vec4 u_Fog;
};`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for track and
     * cinematic particle billboards.
     */
    public override vert = `
out vec2 v_UV;
out vec4 v_Color;
out float v_Fog;
void main() {
    int particle = gl_VertexID / 6;
    int corner = int[6](0, 1, 2, 0, 2, 3)[gl_VertexID % 6];
    vec4 q = u_Corners[corner];
    vec3 pos = vec3(q.xy, 0.0);
#ifdef XG2_TRACK_SMOKE
    pos.z = u_Particles[corner].x;
#endif
    if (u_Parameters.x > 0.0) {
        vec4 p = u_Particles[particle];
        vec2 offset = vec2[4](p.xy, vec2(p.y, -p.x), -p.xy, vec2(-p.y, p.x))[corner];
        pos = vec3(offset + vec2(0.0, p.z), 0.0);
#ifdef COLORED_SMOKE
        pos = trunc(pos);
#endif
    }
    gl_Position = UnpackMatrix(u_Clip) * vec4(pos, 1.0);
#if defined(TRACK_LIGHT) || defined(RACE_FRAMEBUFFER) || defined(TRACK_SPRITE)
    if (gl_Position.w > 0.0) {
        vec2 viewport = u_Colors[1].xy * vec2(0.5, -0.5);
        vec2 screen = gl_Position.xy / gl_Position.w * viewport;
#ifdef XG1_TRACK_SPRITE
        screen = vec2(floor(screen.x * 4.0) * 0.25, floor(screen.y + 0.5));
#else
        screen = floor(screen * 4.0) * 0.25;
#endif
#ifdef RACE_FRAMEBUFFER
        vec2 origin = abs(viewport);
        screen = clamp(screen + origin, vec2(-1022.5), vec2(1022.5)) - origin;
#endif
        gl_Position.xy = screen / viewport * gl_Position.w;
    }
#endif
#if defined(TWO_COLOR) || defined(HEAT) || defined(TRACK_LIGHT) || defined(TRACK_SMOKE) \
    || defined(TRACK_FLASH) || defined(TRACK_SPRITE)
    if (gl_Position.w > 0.0) {
        gl_Position.z = min(gl_Position.z, gl_Position.w);
    }
#else
    gl_Position.z = min(gl_Position.z, gl_Position.w);
#endif
    v_Color = u_Colors[particle];
    v_UV = q.zw;
    v_Fog = clamp(u_Fog.w + u_Parameters.w / max(gl_Position.w, 0.001), 0.0, 1.0) * gl_Position.w;
#if defined(TWO_COLOR) || defined(HEAT) || defined(TRACK_LIGHT) || defined(TRACK_SMOKE) \
    || defined(TRACK_FLASH) || defined(TRACK_SPRITE)
    if (u_Parameters.x < 0.0) {
        v_Fog = u_Particles[corner].w * gl_Position.w;
    }
#endif
}`;
    /** Fragment shader that computes pixel output for track and cinematic particle billboards. */
    public override frag = `
uniform sampler2D u_Mask;
uniform sampler2D u_Detail;
#ifdef RACE_FRAMEBUFFER
uniform sampler2D u_Framebuffer;
#endif
#if defined(RACE_FRAMEBUFFER) || defined(TRACK_SPRITE)
#define BAYER_DITHER
${rgba16Dither}
#if defined(TRACK_SMOKE) || defined(XG2_HEAT)
${rdpPixelNoise}
#endif
#endif
in vec2 v_UV;
in vec4 v_Color;
in float v_Fog;
${n64Bilerp}
void main() {
#if defined(TRACK_LIGHT) || defined(RACE_FRAMEBUFFER) || defined(TRACK_SPRITE)
    vec2 st = v_UV - 0.5 * dFdx(v_UV);
#if GFX_VIEWPORT_ORIGIN_TL()
    st -= 0.5 * dFdy(v_UV);
#else
    st += 0.5 * dFdy(v_UV);
#endif
    vec2 size = vec2(textureSize(SAMPLER_2D(u_Mask), 0));
    vec2 uv = (floor(st * size * 32.0) / 32.0 + 0.5) / size;
#ifdef RACE_FRAMEBUFFER
#ifdef TRACK_FLASH
    float mask = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), uv).r * 255.0 + 0.5);
    float intensity = floor((255.0 * mask + 128.0) / 256.0);
    vec3 color = vec3(intensity, intensity, 255.0) / 255.0;
    float alphaByte = floor((floor(v_Color.a * 255.0 + 0.5) * mask + 128.0) / 256.0);
    float threshold = float(rgba16DitherThreshold(240.0 / float(textureSize(SAMPLER_2D(
        u_Framebuffer), 0).y)));
    alphaByte = min(255.0, alphaByte + threshold * u_Colors[1].w);
#elif defined(TRACK_SMOKE)
    float mask = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), uv).r * 255.0 + 0.5);
    float detail = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail),
        uv - u_Parameters.yz).r * 255.0 + 0.5);
    vec3 color = floor((floor(v_Color.rgb * 255.0 + 0.5) * detail + 128.0) / 256.0) / 255.0;
    float nativeScale = 240.0 / float(textureSize(SAMPLER_2D(u_Framebuffer), 0).y);
    uint noise = rdpPixelNoise(nativeScale, uint(u_Colors[1].z));
    float alphaNoise = float(noise & 7u);
    float alphaByte = min(255.0, floor((floor(v_Color.a * 255.0 + 0.5) * mask + 128.0) / 256.0)
        + alphaNoise);
#elif defined(HEAT)
    vec4 fire = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), uv) * 255.0 + 0.5);
    float detail = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail), uv).r * 255.0 + 0.5);
    vec3 color = floor((floor(v_Color.rgb * 255.0 + 0.5) * fire.rgb + 128.0) / 256.0) / 255.0;
    float alphaByte = floor((detail * fire.a + 128.0) / 256.0);
#else
    float first = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), uv - vec2(u_Parameters.y,
        0.0)).r * 255.0 + 0.5);
    float second = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail), uv).r * 255.0 + 0.5);
    float combined = floor((first * second + 128.0) / 256.0);
    float alphaByte = floor((combined * floor(v_Color.a * 255.0 + 0.5) + 128.0) / 256.0);
    vec3 color = v_Color.rgb;
#endif
#ifdef XG2_HEAT
    float alphaNoise = float(rdpPixelNoise(240.0 / float(textureSize(SAMPLER_2D(u_Framebuffer),
        0).y), uint(u_Colors[1].z)) & 7u);
    alphaByte = min(255.0, alphaByte + alphaNoise);
#endif
    float alpha = floor(alphaByte / 8.0) / 32.0;
    if (alpha == 0.0) {
        discard;
    }
#elif defined(TRACK_SPRITE)
    vec4 texel = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), uv);
    if (texel.a < 0.125) {
        discard;
    }
    vec3 color = texel.rgb;
    float alpha = 1.0;
#else
    float base = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), uv).r;
    float detail = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail), uv - vec2(0.0, u_Parameters.z)).r;
    bool bound = u_Parameters.y > 0.0;
    float alpha = (bound ? base * detail : base) * v_Color.a;
    vec3 color = mix(v_Color.rgb, vec3(1.0), bound ? base : detail);
#endif
#elif defined(TWO_COLOR)
    float base = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), v_UV - vec2(u_Parameters.y, 0.0)).r;
    float detail = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail), v_UV).r;
    float alpha = base * detail * v_Color.a;
    vec3 color = mix(v_Color.rgb, u_Colors[1].rgb, base);
#elif defined(HEAT)
    vec4 fire = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), v_UV);
    float alpha = fire.a * Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail), v_UV).r;
    vec3 color = v_Color.rgb * fire.rgb;
#else
    float alpha = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Mask), v_UV).r * v_Color.a;
    float detail = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail), v_UV - u_Parameters.yz).r;
    vec3 color = u_Parameters.x > 0.0 ? v_Color.rgb * detail : mix(v_Color.rgb, vec3(1.0), detail);
#endif
    float fog = clamp(v_Fog * gl_FragCoord.w, 0.0, 1.0);
#ifdef RACE_FRAMEBUFFER
#if defined(TRACK_SMOKE) || defined(XG2_HEAT)
    fog = floor(min(fog * 255.0 + alphaNoise, 255.0) / 8.0) / 32.0;
#else
    fog = floor(fog * 255.0 / 8.0) / 32.0;
#endif
    vec3 source = floor(mix(floor(color * 255.0 + 0.5), floor(u_Fog.rgb * 255.0 + 0.5), fog));
    vec3 destination = texelFetch(SAMPLER_2D(u_Framebuffer), ivec2(gl_FragCoord.xy), 0).rgb;
    vec3 memory = floor(destination * 31.0 + 0.5) * 8.0;
#ifdef TRACK_SMOKE
    ivec3 rgb = ivec3(mix(memory, source, alpha));
    ivec3 dither = ivec3(noise, noise >> 3u, noise >> 6u) & 7;
    color = vec3(min((rgb + 7 - dither) >> 3, ivec3(31))) / 31.0;
#else
    float nativeScale = 240.0 / float(textureSize(SAMPLER_2D(u_Framebuffer), 0).y);
    color = ditherRGBA16(floor(mix(memory, source, alpha)), nativeScale);
#endif
#elif defined(TRACK_SPRITE)
    color = ditherRGBA16(floor(mix(floor(color * 255.0 + 0.5), floor(u_Fog.rgb * 255.0 + 0.5),
        floor(fog * 255.0 / 8.0) / 32.0)), u_Colors[1].z);
#else
    color = mix(color, u_Fog.rgb, fog);
#endif
    gl_FragColor = vec4(color, alpha);
}`;
}

const rotation = mat4.create();
mat4.rotateZ(rotation, rotation, Math.PI / 2);
mat4.rotateX(rotation, rotation, Math.PI / 2);
mat4.rotateY(rotation, rotation, Math.PI / 2);

const effectToWorld = mat4.fromXRotation(mat4.create(), Math.PI / 2);
const model = mat4.create();
const basis = mat4.create();
const trackMotion = mat4.create();
const planeUniforms = new Float32Array(104);
const cornerDepths = new Float32Array(4);
const position = vec3.create();
const direction = vec3.create();
const up = vec3.create();
const right = vec3.create();

function prepareHeatBillboard(
    point: vec3,
    axis: vec3,
    camera: mat4,
    width: number,
    height: number,
): void {
    vec3.normalize(direction, axis);
    vec3.set(up, camera[12] - point[0], camera[13] - point[1], camera[14] - point[2]);
    vec3.cross(right, direction, up);
    if (!vec3.squaredLength(right)) {
        vec3.set(right, 1, 0, 0);
    }
    vec3.normalize(right, right);
    mat4.set(
        model,
        -right[0] * width,
        -right[1] * width,
        -right[2] * width,
        0,
        direction[0] * height,
        direction[1] * height,
        direction[2] * height,
        0,
        0,
        0,
        0,
        0,
        point[0],
        point[1],
        point[2],
        1,
    );
}

const menuSmokeMode = { ...translateRenderMode(0xc8104340), depthCompare: GfxCompareMode.Always };
const trackSmokeMode = translateRenderMode(0xc8104b50);
const spriteMode = translateRenderMode(0xc8103078);
const flashMode = translateRenderMode(0x00504a50);
const heatMode = translateRenderMode(0xc81049d8);

/** Identifies the native effect, artwork layout and particle behavior to use. */
export type ParticleKind =
    | 'billboard'
    | 'smoke'
    | 'coloredSmoke'
    | 'heat'
    | 'twoColor'
    | 'trackLight'
    | 'spinningPlane'
    | 'trackSmoke'
    | 'menuSmoke'
    | 'xg2TrackSmoke'
    | 'trackFlash'
    | 'trackSprites';

function finishParticleUniforms(
    input: ViewerRenderInput,
    data: Float32Array,
    fog: FogSample | undefined,
    emitterFog: boolean,
    start = fog?.start,
): void {
    if (fog && start !== undefined && (emitterFog || start < 1000)) {
        const near = fog.near * LEVEL_SCALE;
        const far = fog.far * LEVEL_SCALE;
        const mult = emitterFog ? 12800 : Math.trunc(128000 / (1000 - start));
        const add = emitterFog ? -12544 : Math.trunc(((500 - start) * 256) / (1000 - start));
        data[99] = (-mult * 2 * far * near) / ((far - near) * 255);
        data[100] = fog.red / 255;
        data[101] = fog.green / 255;
        data[102] = fog.blue / 255;
        data[103] = ((mult * (far + near)) / (far - near) + add) / 255;
    }
    mat4.mul(model, input.camera.clipFromWorldMatrix, model);
    fillMatrix4x4(data, 0, model);
}

/** A translucent track effect queued for distance sorting and composition. */
export interface TrackEffectDraw {
    /** Render instruction to submit. */
    inst: GfxRenderInst;
    /** Distance sorting key for the camera. */
    distance: number;
    /** Optional grouping key for planes that sample the framebuffer. */
    framebufferPlane?: object;
}
/** Assets and placement data for track heat distortion. */
export interface TrackHeatArt {
    /** Texture resource used to draw the heat effect. */
    artwork: ArrayBufferSlice;
    /** Track locations and orientations of the heat sources. */
    placements: TrackHeat[];
    /** Optional palette bank for the heat textures. */
    palettes: ArrayBufferSlice | null;
}
/** Sprite atlases and path data paired with either emitter or flock simulation state. */
export type TrackSpriteArt = {
    /** Indexed texture atlases with null entries for absent banks. */
    atlases: (ArrayBufferSlice | null)[];
    /** Racing-line sampler used to orient sprite effects. */
    path: PathFog;
} & (
    | {
          /** Independent track sprite emitters when using the emitter form. */
          emitters: TrackSpriteEmitter[];
      }
    | {
          /** Grouped flying particles when using the flock form. */
          flocks: TrackFlockPlacement[];
      }
);
/** Quad geometry and intensity masks for lights. */
export interface TrackLightArt {
    /** Base light quad resource. */
    quad: ArrayBufferSlice;
    /** Optional quad used by animation-bound lights. */
    boundQuad?: ArrayBufferSlice;
    /** Intensity mask resources indexed by effect kind. */
    masks: (ArrayBufferSlice | undefined)[];
}

/** Loads, simulates and draws cinematic and track particle effects. */
export class SceneParticles {
    /** Placed planes, heat sources or lights drawn by this effect. */
    public placements: (TrackPlane | TrackHeat | TrackLight)[] = [];
    /** Sprite atlas and emitter data when rendering track sprites. */
    public sprites?: TrackSpriteArt;
    private flocks: TrackFlock[] = [];
    private flockVariant = -1;
    private spriteFrames: Float32Array[] = [];
    /** Track flash simulation when this effect draws lightning. */
    public flashes?: TrackFlashes;
    /** Route-specific smoke simulation when this effect draws plumes. */
    public trackSmoke?: TrackEmitters;
    private placementTick = 0;
    private xg1TrackHeat: boolean;
    private program: GfxProgram;
    private textures: GfxTexture[] = [];
    private masks: TextureMapping[] = [];
    private corners = new Float32Array(16);
    private boundCorners?: Float32Array;
    private emitters = new Map<AnimationSlot, Emitter>();
    private smokeClips: { start: number; end: number; slots: AnimationSlot[] }[] = [];
    private nextSmokeFrame = 0;
    private styles: HeatStyle[] = [];
    private heatSlots = new Map<AnimationSlot, number>();
    private heatTick = -1;
    private heatTimeline?: Uint8Array;
    private clipHeatSlots = new Map<number, AnimationSlot[]>();
    private nextHeatTick = 0;
    private rng = new GameRandom();
    private randomSource = (limit: number) => this.rng.next(limit);

    /**
     * Loads the textures and selects the render program for the effect kind.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param file Packed artwork or decoded track effect resources for the selected kind.
     * @param kind Native effect kind selecting artwork or simulation behavior.
     * @param xg1HeatSlots Optional XG1 slots that drive heat distortion.
     */
    constructor(
        private cache: GfxRenderCache,
        holder: FakeTextureHolder,
        file: ArrayBufferSlice | TrackLightArt | TrackHeatArt | TrackSpriteArt,
        private kind: ParticleKind,
        xg1HeatSlots?: AnimationSlot[],
    ) {
        const framebufferSmoke =
            kind === 'trackSmoke' || kind === 'menuSmoke' || kind === 'xg2TrackSmoke';
        const colored = kind === 'coloredSmoke' || kind === 'xg2TrackSmoke';
        const smoke = colored || kind === 'smoke' || framebufferSmoke;
        const heat = kind === 'heat';
        const plane = kind === 'twoColor' || kind === 'spinningPlane';
        const light = 'quad' in file ? file : undefined;
        const sprite = 'atlases' in file ? file : undefined;
        this.sprites = sprite;
        const flash = kind === 'trackFlash';
        const size = plane || flash ? 64 : 32;
        const trackHeat = 'placements' in file ? file.placements : undefined;
        this.xg1TrackHeat = trackHeat !== undefined;
        const asset =
            'atlases' in file
                ? file.atlases.find((a) => a !== null)!
                : 'quad' in file
                  ? file.quad
                  : 'artwork' in file
                    ? file.artwork
                    : file;
        const view =
            kind !== 'billboard' ? asset.createDataView() : unpackObjectArt(asset).createDataView();
        const vertices = kind !== 'billboard' ? 0 : 0x8010b120 - 0x80106418;
        const pixelsAt = colored ? 0 : smoke || plane || flash ? 64 : 0x8013f6d8 - 0x80106418;
        if (sprite) {
            for (let frame = 0; frame < 8; frame++) {
                const corners = new Float32Array(16);
                for (let i = 0; i < 4; i++) {
                    const p = frame * 64 + i * 16;
                    corners.set(
                        [
                            view.getInt16(p),
                            view.getInt16(p + 2),
                            view.getInt16(p + 8) / (128 * 192),
                            view.getInt16(p + 10) / (128 * 20),
                        ],
                        i * 4,
                    );
                }
                this.spriteFrames.push(corners);
            }
        } else if (colored) {
            this.corners.set([0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1]);
        } else {
            const readCorners = (corners: Float32Array, src: DataView, offset: number) => {
                for (let i = 0; i < 4; i++) {
                    const p = offset + 16 * i;
                    corners.set(
                        [
                            src.getInt16(p),
                            src.getInt16(p + 2),
                            src.getInt16(p + 8) / (flash ? 8192 : 4096),
                            src.getInt16(p + 10) / (flash ? 8192 : heat ? 6144 : 4096),
                        ],
                        4 * i,
                    );
                }
            };
            readCorners(this.corners, view, vertices);
            if (light?.boundQuad) {
                this.boundCorners = new Float32Array(16);
                readCorners(this.boundCorners, light.boundQuad.createDataView(), 0);
            }
        }
        const sampler = cache.createSampler({
            wrapS: flash || sprite ? GfxWrapMode.Clamp : GfxWrapMode.Repeat,
            wrapT: flash || sprite ? GfxWrapMode.Clamp : GfxWrapMode.Repeat,
            minFilter: GfxTexFilterMode.Point,
            magFilter: GfxTexFilterMode.Point,
            mipFilter: GfxMipFilterMode.Nearest,
            minLOD: 0,
            maxLOD: 0,
        });
        if (heat) {
            for (let i = 0; i < 4; i++) {
                this.rng.next(64);
            }
            const count = Math.min(4, trackHeat?.length ?? xg1HeatSlots?.length ?? 4);
            for (let i = 0; i < count; i++) {
                const palette = trackHeat?.[i].palette ?? 0;
                const colors =
                    palette && 'palettes' in file
                        ? file.palettes!.createDataView((palette - 1) * 98, 98)
                        : undefined;
                this.styles.push(new HeatStyle(view, this.randomSource, palette, colors));
            }
            if (trackHeat) {
                this.setTrackHeat(trackHeat);
            }
            xg1HeatSlots?.forEach((slot, i) =>
                this.heatSlots.set(slot, i < count ? i : this.rng.next(count)),
            );
        }
        for (
            let i = 0;
            i <
            (heat
                ? this.styles.length * 2
                : light
                  ? light.masks.length
                  : sprite
                    ? sprite.atlases.length
                    : flash
                      ? 1
                      : smoke || plane
                        ? 2
                        : 4);
            i++
        ) {
            const mask = light?.masks[i];
            const atlas = sprite?.atlases[i];
            if ((light && !mask) || (sprite && !atlas)) {
                continue;
            }
            const format = heat && i & 1 ? GfxFormat.U8_R_NORM : GfxFormat.U8_RGBA_NORM;
            const gfxTexture = cache.device.createTexture(
                makeTextureDescriptor2D(
                    format,
                    sprite ? 192 : size,
                    sprite ? 20 : heat ? 48 : size,
                    1,
                ),
            );
            if (heat) {
                cache.device.setResourceName(
                    gfxTexture,
                    `Heat ${1 + (i >>> 1)} / ${i & 1 ? 'I4' : 'RGBA16'}`,
                );
            } else if (atlas) {
                const ci4 = ImageSize.G_IM_SIZ_4b;
                const rgba = decodeIndexed(
                    atlas,
                    512,
                    192,
                    20,
                    ci4,
                    readTLUT(atlas, 512 + 1920, ci4, false),
                );
                cache.device.setResourceName(
                    gfxTexture,
                    sprite && 'flocks' in sprite
                        ? `Track flock ${i + 2} / CI4`
                        : i === 0
                          ? 'Track sprites / CI4'
                          : 'Directional sprites / CI4',
                );
                cache.device.uploadTextureData(gfxTexture, 0, [rgba]);
            } else {
                const rgba = new Uint8Array(size * size * 4);
                decodeTex_I4(
                    rgba,
                    mask?.createDataView() ?? view,
                    mask ? 0 : pixelsAt + (i * size * size) / 2,
                    size,
                    size,
                );
                const label = light
                    ? 'Track light'
                    : flash
                      ? 'Track flash'
                      : kind === 'spinningPlane'
                        ? 'Spinning plane'
                        : plane
                          ? 'Two-colour effect'
                          : smoke
                            ? 'Emitter'
                            : 'Billboard';
                cache.device.setResourceName(gfxTexture, `${label} / I4 ${i + 1}`);
                cache.device.uploadTextureData(gfxTexture, 0, [rgba]);
            }
            this.textures.push(gfxTexture);
            holder.viewerTextures.push({ gfxTexture });
            const mapping = new TextureMapping();
            mapping.gfxTexture = gfxTexture;
            mapping.gfxSampler = sampler;
            this.masks[i] = mapping;
        }
        if (flash) {
            this.masks.push(this.masks[0]);
        }
        const program = new ParticleProgram();
        program.setDefineBool('TRACK_SPRITE', !!sprite);
        program.setDefineBool('XG1_TRACK_SPRITE', !!sprite && 'emitters' in sprite);
        program.setDefineBool('HEAT', heat);
        program.setDefineBool('TWO_COLOR', plane);
        const xg2Heat = heat && !xg1HeatSlots && !this.xg1TrackHeat;
        program.setDefineBool('XG2_HEAT', xg2Heat);
        program.setDefineBool(
            'RACE_FRAMEBUFFER',
            kind === 'spinningPlane' || this.xg1TrackHeat || xg2Heat || framebufferSmoke || flash,
        );
        program.setDefineBool('TRACK_FLASH', flash);
        program.setDefineBool('TRACK_SMOKE', framebufferSmoke);
        program.setDefineBool('XG2_TRACK_SMOKE', kind === 'xg2TrackSmoke');
        program.setDefineBool('TRACK_LIGHT', !!light);
        program.setDefineBool('COLORED_SMOKE', colored);
        this.program = cache.createProgram(program);
    }

    /**
     * Updates track lightning for the active route and camera.
     * @param tick Current simulation time in native ticks.
     * @param camera Camera used to project the scene.
     * @param far Far clipping distance in native track units.
     * @param variant Route index, including mirrored variants where supported.
     * @param deltaTime Elapsed viewer frame time in milliseconds.
     * @returns Current flash strength applied to the environment.
     */
    public updateTrackFlashes(
        tick: number,
        camera: mat4,
        far: number,
        variant: number,
        deltaTime: number,
    ): number {
        const flashes = this.flashes!;
        if (!flashes.xg2) {
            variant = 0;
        }
        const restart = tick < this.placementTick || variant !== flashes.variant;
        if (restart) {
            this.rng.reset();
            flashes.reset(variant);
        }
        this.placementTick = tick;
        return flashes.update(
            tick,
            camera,
            LEVEL_SCALE,
            far,
            this.randomSource,
            deltaTime > 0 && !restart,
        );
    }

    /**
     * Initializes the track smoke emitters for a route.
     * @param placements Decoded placements that instantiate this effect.
     * @param variant Route index, including mirrored variants where supported.
     */
    public setTrackSmoke(placements: TrackEmitterPlacement[], variant = 0): void {
        this.trackSmoke = new TrackEmitters(
            placements,
            this.randomSource,
            variant,
            this.kind === 'xg2TrackSmoke',
        );
    }

    /**
     * Advances track smoke and rebuilds mirrored placements on route changes.
     * @param tick Current simulation time in native ticks.
     * @param variant Route index, including mirrored variants where supported.
     * @param deltaTime Elapsed viewer frame time in milliseconds.
     */
    public updateTrackSmoke(tick: number, variant: number, deltaTime: number): void {
        const xg2 = this.kind === 'xg2TrackSmoke';
        if (!xg2) {
            variant = 0;
        }
        const restart = tick < this.placementTick || this.trackSmoke!.variant !== variant;
        if (xg2 && !restart && tick - this.placementTick < 2) {
            return;
        }
        if (restart) {
            this.rng.reset();
            this.setTrackSmoke(this.trackSmoke!.source, variant);
        }
        const frameTicks = xg2 ? (deltaTime > 0 && !restart ? tick - this.placementTick : 2) : 1;
        this.trackSmoke!.advanceTo(tick, frameTicks);
        this.placementTick = tick;
    }

    /**
     * Installs the placed heat sources and initializes their local geometry.
     * @param placements Decoded placements that instantiate this effect.
     */
    public setTrackHeat(placements: TrackHeat[]): void {
        this.placements = placements;
        for (const [i, heat] of placements.entries()) {
            if (i < this.styles.length) {
                heat.style = i;
                continue;
            }
            const start = this.rng.next(this.styles.length);
            heat.style = start;
            for (let j = 0; j < this.styles.length; j++) {
                const index = (start + j) % this.styles.length;
                if (this.styles[index].palette === (heat.palette ?? 0)) {
                    heat.style = index;
                    break;
                }
            }
        }
    }

    /**
     * Associates smoke emitters with the clips and slots that drive them.
     * @param playlist Animated clips in playback order.
     */
    public setCinematicSmoke(playlist: SceneAnimation[]): void {
        let start = 0;
        for (const clip of playlist) {
            const end = start + clip.frameCount;
            this.smokeClips.push({
                start,
                end,
                slots: clip.slots.filter((s) => s.kind === 68 || s.kind === 72),
            });
            start = end;
        }
    }

    private seekCinematicSmoke(tick: number): void {
        const target =
            Math.floor(Math.max(0, tick) / 2) % this.smokeClips[this.smokeClips.length - 1].end;
        if (target === this.nextSmokeFrame - 1) {
            return;
        }
        if (target < this.nextSmokeFrame) {
            this.rng.reset();
            this.emitters.clear();
            this.nextSmokeFrame = 0;
        }
        for (const clip of this.smokeClips) {
            if (!clip.slots.length || clip.end <= this.nextSmokeFrame || clip.start > target) {
                continue;
            }
            if (this.nextSmokeFrame <= clip.start) {
                for (const slot of clip.slots) {
                    const emitter = new Emitter(this.randomSource, true);
                    emitter.primeBound();
                    this.emitters.set(slot, emitter);
                }
            }
            for (
                let i = Math.max(clip.start, this.nextSmokeFrame);
                i <= target && i < clip.end;
                i++
            ) {
                const frame = i - clip.start;
                for (const slot of clip.slots) {
                    if (slot.visibleAt(frame)) {
                        this.emitters.get(slot)!.updateBound(2 * frame + 1);
                    }
                }
            }
        }
        this.nextSmokeFrame = target + 1;
    }

    /**
     * Associates heat distortion with the clips and slots that drive it.
     * @param playlist Animated clips in playback order.
     */
    public setCinematicHeat(playlist: SceneAnimation[]): void {
        const timeline = new Uint8Array(
            playlist.reduce((ticks, clip) => ticks + clip.frameCount * 2, 0),
        );
        let tick = 0;
        for (const clip of playlist) {
            this.clipHeatSlots.set(
                tick,
                clip.slots.filter((s) => s.kind === 69 || s.kind === 42),
            );
            const planes = clip.slots.filter((s) => s.kind === 69);
            const exhausts = clip.slots.filter((s) => s.hasExhaustFlame);
            const bikes = clip.slots.filter((s) => s.suppliesExhaust);
            for (let frame = 0; frame < clip.frameCount; frame++) {
                if (planes.some((s) => s.visibleAt(frame))) {
                    timeline[tick] = 1;
                } else if (exhausts.length && bikes.some((s) => s.visibleAt(frame))) {
                    if (exhausts.some((s) => s.exhaustAt(frame, 0))) {
                        timeline[tick] = 1;
                    } else if (exhausts.some((s) => s.exhaustAt(frame, 0.5))) {
                        timeline[tick + 1] = 1;
                    }
                }

                tick += 2;
            }
        }
        this.heatTimeline = timeline;
    }

    private resetHeat(): void {
        this.rng.reset();
        for (let i = 0; i < 4; i++) {
            this.rng.next(64);
        }
        for (const style of this.styles) {
            style.reset(this.randomSource);
        }
    }

    private updateHeatTextures(steps: number, xg1: boolean): void {
        for (let i = 0; i < steps; i++) {
            for (const style of this.styles) {
                style.advance(this.randomSource);
            }
        }
        for (const style of this.styles) {
            style.convert(xg1);
        }
    }

    private uploadHeatTextures(): void {
        for (const [i, style] of this.styles.entries()) {
            this.cache.device.uploadTextureData(this.textures[2 * i], 0, [style.color]);
            this.cache.device.uploadTextureData(this.textures[2 * i + 1], 0, [style.detail]);
        }
    }

    private seekCinematicHeat(tick: number): void {
        const timeline = this.heatTimeline!;
        const target = Math.max(0, tick) % timeline.length;
        if (target < this.nextHeatTick - 1) {
            this.resetHeat();
            this.heatSlots.clear();
            this.heatTick = -1;
            this.nextHeatTick = 0;
        }
        let dirty = this.nextHeatTick === 0;
        for (; this.nextHeatTick <= target; this.nextHeatTick++) {
            const slots = this.clipHeatSlots.get(this.nextHeatTick);
            if (slots) {
                for (const slot of slots) {
                    this.heatSlots.set(slot, this.rng.next(this.styles.length));
                }
            }
            if (!timeline[this.nextHeatTick]) {
                continue;
            }
            const frameTick = this.nextHeatTick & ~1;
            const elapsed = frameTick - this.heatTick;
            this.updateHeatTextures(elapsed > 6 ? 1 : elapsed, false);
            this.heatTick = frameTick;
            dirty = true;
        }
        if (dirty) {
            this.uploadHeatTextures();
        }
    }

    /**
     * Submits a glow or exhaust flame at a transformed attachment point.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param slot Sampled animation slot driving the effect.
     * @param point World-space position of the mount.
     * @param scale Size multiplier applied to the geometry.
     * @param color Color components in source order.
     * @param alpha Opacity applied to the draw.
     * @param flame Optional forward axis and length for a stretched exhaust flame.
     */
    public drawAttachment(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        fog: FogSample | undefined,
        slot: AnimationSlot,
        point: vec3,
        scale: number,
        color: ArrayLike<number>,
        alpha: number,
        flame?: {
            /** Forward axis of the exhaust flame. */
            axis: vec3;
            /** Length of the exhaust flame along its axis. */
            height: number;
        },
    ): void {
        const camera = input.camera.worldMatrix;
        let masks = this.masks;
        if (flame) {
            const i = 2 * this.heatSlots.get(slot)!;
            masks = [this.masks[i], this.masks[i + 1]];
            prepareHeatBillboard(point, flame.axis, camera, scale, flame.height);
        } else {
            setDirectionUpBasis(
                model,
                -camera[8],
                -camera[9],
                -camera[10],
                camera[12] - point[0],
                camera[13] - point[1],
                camera[14] - point[2],
            );
            mat4.scale(model, model, [scale, scale, scale]);
            model[12] = point[0];
            model[13] = point[1];
            model[14] = point[2];
        }
        const inst = manager.newRenderInst();
        inst.setGfxProgram(this.program);
        inst.setMegaStateFlags({ ...heatMode, cullMode: GfxCullMode.None });
        if (flame) {
            this.bindFramebuffer(inst, masks);
        } else {
            inst.setSamplerBindingsFromTextureMappings(masks);
        }
        inst.sortKey = setSortKeyBias(makeSortKey(GfxRendererLayer.TRANSLUCENT + 1), slot.kind);
        const data = inst.allocateUniformBufferF32(0, 104);
        data.set(this.corners, 16);
        data.set(
            [
                color[0] / 255,
                color[1] / 255,
                color[2] / 255,
                alpha / 255,
                input.camera.aspect * 240,
                240,
            ],
            64,
        );
        data[70] = flame ? this.heatTick : 0;
        data.fill(0, 96, 104);
        finishParticleUniforms(input, data, fog, !!flame);
        inst.setDrawCount(6);
        manager.submitRenderInst(inst);
    }

    /**
     * Builds track effect draws for subsequent sorting with other translucent geometry.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param variant Route index, including mirrored variants where supported.
     * @param tick Current simulation time in native ticks.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param draws Destination list for translucent effects awaiting sorting.
     * @param specialModel Optional auxiliary mesh renderer used by the effect.
     */
    public renderTrack(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        variant: number,
        tick: number,
        fog: FogSample | undefined,
        draws: TrackEffectDraw[],
        specialModel?: LevelRenderer,
    ): void {
        if (this.sprites) {
            this.drawSprites(manager, input, fog, draws);
            return;
        }
        if (this.flashes) {
            const camera = input.camera.worldMatrix;
            for (const f of this.flashes.objects) {
                if (!f.visible || !f.opacity) {
                    continue;
                }
                const sign = f.reverse ? 1 : -1;
                setDirectionUpBasis(
                    model,
                    sign * (f.position[0] - camera[12] / LEVEL_SCALE),
                    0,
                    sign * (f.position[2] - camera[14] / LEVEL_SCALE),
                    -f.up[0],
                    -f.up[1],
                    -f.up[2],
                );
                const width = (f.halfWidth ? 0.5 : 1) * LEVEL_SCALE;
                mat4.scale(model, model, [width, LEVEL_SCALE, width]);
                vec3.scale(position, f.position, LEVEL_SCALE);
                model[12] = position[0];
                model[13] = position[1];
                model[14] = position[2];
                planeUniforms.set(this.corners, 16);
                planeUniforms.fill(1, 64, 67);
                planeUniforms[67] = f.opacity / 255;
                planeUniforms[68] = input.camera.aspect * 240;
                planeUniforms[69] = 240;
                planeUniforms[71] = this.flashes.xg2 ? 1 : 0;
                planeUniforms.fill(0, 96, 104);
                this.drawTrackQuad(
                    manager,
                    input,
                    undefined,
                    draws,
                    f.distance,
                    this.corners,
                    this.masks,
                    false,
                    64,
                    64,
                    flashMode,
                    f,
                );
            }
            return;
        }
        if (this.trackSmoke) {
            this.drawTrackSmoke(manager, input, this.placementTick, fog, draws);
            return;
        }
        const camera = input.camera.worldMatrix;
        const mirror = variant >= 3 ? -1 : 1;
        if (this.xg1TrackHeat) {
            tick -= tick % 2;
        }
        if (this.kind === 'heat' && this.heatTick !== tick) {
            if (tick < this.placementTick) {
                this.resetHeat();
                this.setTrackHeat(this.placements as TrackHeat[]);
                this.placementTick = 0;
            }
            this.updateHeatTextures(tick - this.placementTick, this.xg1TrackHeat);
            this.uploadHeatTextures();
            this.heatTick = tick;
        }
        const elapsed = tick - this.placementTick;
        this.placementTick = tick;
        const modelTick = Math.floor((input.time * 60) / 1000);
        if (this.kind === 'trackLight' && specialModel) {
            mat4.identity(trackMotion);
            specialModel.applyMotion(trackMotion, modelTick, mirror < 0);
        }
        for (const plane of this.placements) {
            const heat = 'style' in plane;
            const light = 'artwork' in plane;
            const spinning = this.kind === 'spinningPlane';
            const framebuffer = spinning || heat;
            if (spinning && !heat && !light) {
                if (elapsed < 0) {
                    plane.roll = 0;
                }
                for (let i = elapsed < 0 ? tick : elapsed; i > 0; i--) {
                    const next = Math.fround(plane.roll + plane.rollRate);
                    if (next === plane.roll) {
                        break;
                    }
                    plane.roll = next;
                }
            } else if (!heat && !light) {
                plane.roll = Math.fround(
                    elapsed < 0
                        ? plane.rollRate * tick
                        : plane.roll + Math.fround(plane.rollRate * elapsed),
                );
            }
            if (!(plane.routes & (1 << variant % 3))) {
                continue;
            }
            const [x, y, z] = plane.position;
            vec3.set(
                position,
                x * mirror - camera[12] / LEVEL_SCALE,
                y - camera[13] / LEVEL_SCALE,
                z - camera[14] / LEVEL_SCALE,
            );
            if (fog) {
                const range = fog.far + 500;
                if (
                    light || framebuffer
                        ? Math.max(
                              Math.abs(position[0]),
                              Math.abs(position[1]),
                              Math.abs(position[2]),
                          ) > range
                        : vec3.squaredLength(position) > range * range
                ) {
                    continue;
                }
            }
            if (
                (heat || light) &&
                position[0] * camera[8] + position[1] * camera[9] + position[2] * camera[10] >= 0
            ) {
                continue;
            }
            const distance =
                Math.trunc(position[0]) ** 2 +
                Math.trunc(position[1]) ** 2 +
                Math.trunc(position[2]) ** 2;
            const data = planeUniforms;
            const corners = light && plane.bound ? this.boundCorners! : this.corners;
            data.set(corners, 16);
            data.fill(0, 96, 104);
            let masks = this.masks;
            if (light) {
                data[68] = input.backbufferWidth;
                data[69] = input.backbufferHeight;
                const age = modelTick - plane.delay;
                if (
                    age < 0 ||
                    (plane.cycles && age % (plane.onTicks + plane.offTicks) >= plane.onTicks)
                ) {
                    continue;
                }
                if (plane.bound && !specialModel) {
                    continue;
                }
                if (plane.bound && plane.lastUpdate !== tick) {
                    plane.stretch = 1 + this.rng.next(1536) / 1024;
                    plane.lastUpdate = tick;
                }
                mat4.copy(model, camera);
                const scale = plane.scale * LEVEL_SCALE;
                mat4.scale(model, model, [scale, scale * plane.stretch, scale]);
                if (plane.bound) {
                    data[97] = 1;
                    data[98] = ((tick * 10) & 4095) / 128;
                }
                masks = [
                    this.masks[plane.bound ? 4 : plane.artwork],
                    this.masks[plane.bound ? 5 : 3],
                ];
            } else if (heat) {
                const axis = plane.up[this.xg1TrackHeat ? 0 : variant % 3];
                setDirectionUpBasis(
                    model,
                    -position[0],
                    0,
                    -position[2],
                    -axis[0] * mirror,
                    -axis[1],
                    -axis[2],
                );
                mat4.scale(model, model, [
                    plane.width * LEVEL_SCALE,
                    plane.height * LEVEL_SCALE,
                    LEVEL_SCALE,
                ]);
                masks = [this.masks[2 * plane.style], this.masks[2 * plane.style + 1]];
            } else {
                preparePlane(
                    model,
                    data,
                    plane.direction[0] * mirror,
                    plane.direction[1],
                    plane.direction[2],
                    position,
                    plane.scale,
                    plane.roll,
                    tick,
                    plane.primitive,
                    plane.environment,
                );
            }
            if (framebuffer) {
                data[68] = input.camera.aspect * 240;
                data[69] = 240;
                data[70] = tick;
            }
            if (light || heat) {
                for (let i = 0; i < 3; i++) {
                    data[64 + i] = plane.color[i] / 255;
                }
                data[67] = 1;
            }
            vec3.scale(position, plane.position, LEVEL_SCALE);
            position[0] *= mirror;
            if (light && plane.bound) {
                vec3.transformMat4(position, position, trackMotion);
            }
            model[12] = position[0];
            model[13] = position[1];
            model[14] = position[2];
            this.drawTrackQuad(
                manager,
                input,
                fog,
                draws,
                distance,
                corners,
                masks,
                heat,
                light || heat ? 32 : 64,
                heat ? 48 : light ? 32 : 64,
                light ? variantEffectMode : heatMode,
                framebuffer && !light ? plane : undefined,
            );
        }
    }

    private bindFramebuffer(inst: GfxRenderInst, masks: TextureMapping[]): void {
        inst.setBindingLayouts(threeTextureBindings);
        inst.setSamplerBindingsFromTextureMappings([
            ...masks,
            { gfxTexture: null, gfxSampler: masks[0].gfxSampler, lateBinding: 'RDP Framebuffer' },
        ]);
        inst.setMegaStateFlags({ attachmentsState: defaultMegaState.attachmentsState });
    }

    private drawTrackQuad(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        fog: FogSample | undefined,
        draws: TrackEffectDraw[],
        distance: number,
        corners: Float32Array,
        masks: TextureMapping[],
        emitterFog: boolean,
        width: number,
        height: number,
        mode: typeof heatMode,
        framebuffer?: object,
        depths?: Float32Array,
    ): void {
        const data = planeUniforms;
        finishParticleUniforms(input, data, fog, emitterFog, fog?.objectStart);
        const clipped =
            fog || framebuffer
                ? clipTrackPlane(
                      model,
                      corners,
                      data[99],
                      data[103],
                      input.camera.clipSpaceNearZ,
                      width,
                      height,
                      !!framebuffer,
                      depths,
                      this.kind === 'menuSmoke',
                  )
                : null;
        if (depths) {
            for (let i = 0; i < 4; i++) {
                data[32 + 4 * i] = depths[i];
            }
        }
        const submit = (vertexCount: number) => {
            const inst = manager.newRenderInst();
            inst.setGfxProgram(this.program);
            inst.setMegaStateFlags({ ...mode, cullMode: GfxCullMode.None });
            if (framebuffer) {
                this.bindFramebuffer(inst, masks);
            } else {
                inst.setSamplerBindingsFromTextureMappings(masks);
            }
            inst.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT + 1);
            inst.allocateUniformBufferF32(0, data.length).set(data);
            inst.setDrawCount(vertexCount);
            draws.push({ inst, distance, framebufferPlane: framebuffer });
        };
        if (clipped === null) {
            submit(6);
        } else {
            data[96] = -1;
            for (const triangle of clipped) {
                for (let i = 0; i < 3; i++) {
                    data.set(triangle[i].corner, 16 + i * 4);
                    if (depths) {
                        data[32 + i * 4] = triangle[i].z;
                    }
                    data[35 + i * 4] = triangle[i].fog / 255;
                }
                submit(3);
            }
        }
    }

    /**
     * Advances the track sprite and flock simulations using camera visibility.
     * @param tick Current simulation time in native ticks.
     * @param camera Camera used to project the scene.
     * @param far Far clipping distance in native track units.
     * @param variant Route index, including mirrored variants where supported.
     * @param deltaTime Elapsed viewer frame time in milliseconds.
     */
    public updateSprites(
        tick: number,
        camera: mat4,
        far: number,
        variant: number,
        deltaTime: number,
    ): void {
        const art = this.sprites!;
        const xg2 = 'flocks' in art;
        const restart = tick < this.placementTick || (xg2 && variant !== this.flockVariant);
        if (restart) {
            this.rng.reset();
            if (xg2) {
                this.flocks = createTrackFlocks(art.flocks, art.path, variant);
                this.flockVariant = variant;
            } else {
                for (const e of art.emitters) {
                    e.lastVisible = -65536;
                    for (const p of e.particles) {
                        p.age = 0;
                    }
                }
            }
            this.placementTick = 0;
        }
        const emitters = xg2 ? this.flocks : art.emitters;
        for (const e of emitters) {
            vec3.set(
                position,
                e.position[0] - camera[12] / LEVEL_SCALE,
                e.position[1] - camera[13] / LEVEL_SCALE,
                e.position[2] - camera[14] / LEVEL_SCALE,
            );
            const ahead =
                position[0] * camera[8] + position[1] * camera[9] + position[2] * camera[10] < 0;
            e.distance = ahead ? vec3.squaredLength(position) : Infinity;
        }
        const step = xg2
            ? Math.max(2, deltaTime > 0 && !restart ? tick - this.placementTick : 2)
            : 1;
        const seenRange = (xg2 ? 2 : 5) * far * far;
        for (let t = this.placementTick + step; t <= tick; t += step) {
            for (const e of emitters) {
                if (e instanceof TrackFlock) {
                    e.advance(t, step, this.rng);
                } else {
                    e.advance(t, this.rng);
                }
                if (e.distance < seenRange) {
                    e.lastVisible = t;
                }
            }
            this.placementTick = t;
        }
        for (const e of emitters) {
            if (e.distance < seenRange) {
                e.lastVisible = this.placementTick;
            }
            if (e.distance >= 1.5 * far * far) {
                e.distance = Infinity;
            }
        }
    }

    private drawSprites(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        fog: FogSample | undefined,
        draws: TrackEffectDraw[],
    ): void {
        const art = this.sprites!;
        const camera = input.camera.worldMatrix;
        const emitters = 'flocks' in art ? this.flocks : art.emitters;
        vec3.set(
            position,
            camera[12] / LEVEL_SCALE,
            camera[13] / LEVEL_SCALE,
            camera[14] / LEVEL_SCALE,
        );
        const probe = vec3.copy(direction, position);
        if (this.flockVariant >= 3) {
            probe[0] *= -1;
        }
        const pathUp = art.path.placementUp(probe, Math.max(0, this.flockVariant) % 3);
        if (this.flockVariant >= 3) {
            pathUp[0] *= -1;
        }
        for (const e of emitters) {
            if (e.distance === Infinity) {
                continue;
            }
            const flock = e instanceof TrackFlock;
            const mask = this.masks[flock ? e.kind - 2 : Number(e.directional)];
            for (const [i, p] of e.particles.entries()) {
                if (!p.age) {
                    continue;
                }
                vec3.sub(direction, p.position, position);
                vec3.cross(right, direction, input.camera.worldUp);
                if (!vec3.squaredLength(right)) {
                    right[0] = 1;
                }
                const behind = vec3.dot(right, p.velocity) < 0;
                const sign = (flock || e.directional) && behind ? 1 : -1;
                setDirectionUpBasis(
                    model,
                    sign * camera[8],
                    sign * camera[9],
                    sign * camera[10],
                    -pathUp[0],
                    -pathUp[1],
                    -pathUp[2],
                );
                for (let k = 0; k < 12; k++) {
                    if (flock) {
                        model[k] = Math.trunc(Math.fround(model[k] * e.scale) * 65536) / 65536;
                    }
                    model[k] *= LEVEL_SCALE;
                }
                model[12] = p.position[0] * LEVEL_SCALE;
                model[13] = p.position[1] * LEVEL_SCALE;
                model[14] = p.position[2] * LEVEL_SCALE;
                const frame = flock ? e.frame(i, this.placementTick) : Math.floor(p.age / 3);
                const corners = this.spriteFrames[frame & 7];
                planeUniforms.set(corners, 16);
                planeUniforms.set(
                    [input.camera.aspect * 240, 240, 240 / input.backbufferHeight, 0],
                    68,
                );
                planeUniforms.fill(0, 96, 104);
                this.drawTrackQuad(
                    manager,
                    input,
                    fog,
                    draws,
                    e.distance,
                    corners,
                    [mask, mask],
                    false,
                    192,
                    20,
                    spriteMode,
                );
            }
        }
    }

    private drawTrackSmoke(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        tick: number,
        fog: FogSample | undefined,
        draws: TrackEffectDraw[],
    ): void {
        const smoke = this.trackSmoke!;
        const camera = input.camera.worldMatrix;
        const xg2 = this.kind === 'xg2TrackSmoke';
        for (const [i, placement] of smoke.placements.entries()) {
            vec3.set(
                position,
                placement.position[0] - camera[12] / LEVEL_SCALE,
                placement.position[1] - camera[13] / LEVEL_SCALE,
                placement.position[2] - camera[14] / LEVEL_SCALE,
            );
            if (
                fog &&
                (xg2
                    ? vec3.length(position)
                    : Math.max(
                          Math.abs(position[0]),
                          Math.abs(position[1]),
                          Math.abs(position[2]),
                      )) >
                    fog.far + 500
            ) {
                continue;
            }
            if (
                xg2 &&
                position[0] * camera[8] + position[1] * camera[9] + position[2] * camera[10] >= 1536
            ) {
                continue;
            }
            const distance =
                Math.trunc(position[0]) ** 2 +
                Math.trunc(position[1]) ** 2 +
                Math.trunc(position[2]) ** 2;
            mat4.fromScaling(basis, placement.scale);
            if (!xg2) {
                setDirectionUpBasis(trackMotion, camera[8], 0, camera[10], 0, -1, 0);
                mat4.multiply(basis, basis, trackMotion);
            }
            mat4.scale(basis, basis, [LEVEL_SCALE, LEVEL_SCALE, LEVEL_SCALE]);
            vec3.scale(position, placement.position, LEVEL_SCALE);
            basis[12] = position[0];
            basis[13] = position[1];
            basis[14] = position[2];
            this.drawSmokeParticles(
                manager,
                input,
                fog,
                draws,
                distance,
                smoke.states[i],
                tick,
                i,
                placement.color,
                placement.initialColor,
            );
        }
    }

    private drawSmokeParticles(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        fog: FogSample | undefined,
        draws: TrackEffectDraw[],
        distance: number,
        emitter: Emitter,
        tick: number,
        index: number,
        color: ArrayLike<number>,
        initialColor?: Uint8Array,
    ): void {
        const xg2 = this.kind === 'xg2TrackSmoke';
        const mode = this.kind === 'menuSmoke' ? menuSmokeMode : trackSmokeMode;
        for (const [j, particle] of emitter.particles.entries()) {
            if (!particle.phase || !particle.alpha) {
                continue;
            }
            const [px, py, pz] = particle.position;
            const corners = this.corners;
            const sine = sins(particle.angle);
            const cosine = sins(particle.angle + 16384);
            if (xg2) {
                writeXG2EmitterCorners(
                    corners,
                    cornerDepths,
                    input.camera.worldMatrix,
                    particle.position,
                    sine,
                    cosine,
                    particle.radius,
                );
                mat4.copy(model, basis);
            } else {
                const dx = (sine * particle.radius) >> 15;
                const dy = (cosine * particle.radius) >> 15;
                corners[0] = emitterCoordinate(px + dx);
                corners[1] = emitterCoordinate(py + dy);
                corners[4] = emitterCoordinate(px + dy);
                corners[5] = emitterCoordinate(py - dx);
                corners[8] = emitterCoordinate(px - dx);
                corners[9] = emitterCoordinate(py - dy);
                corners[12] = emitterCoordinate(px - dy);
                corners[13] = emitterCoordinate(py + dx);
                mat4.translate(model, basis, [0, 0, emitterCoordinate(pz)]);
            }
            const data = planeUniforms;
            data.set(corners, 16);
            for (let k = 0; k < 3; k++) {
                const start = initialColor?.[k] ?? 255;
                data[64 + k] = (start + (((color[k] - start) * particle.weight) >> 12)) / 255;
            }
            data[67] = particle.alpha / 255;
            data[68] = input.camera.aspect * 240;
            data[69] = 240;
            data[70] = (tick & 0x3fff) * 64 + 8 * index + j;
            data.fill(0, 96, 104);
            data[97] = (tick & 0x3fff) / 128;
            data[98] = ((2 * tick) & 0x3fff) / 128;
            this.drawTrackQuad(
                manager,
                input,
                fog,
                draws,
                distance,
                corners,
                this.masks,
                true,
                32,
                32,
                mode,
                particle,
                xg2 ? cornerDepths : undefined,
            );
        }
    }

    /**
     * Submits cinematic particles for the sampled animation and optional track schedule.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param animation Clip supplying the actor slots, lights and current frame.
     * @param tick Current simulation time in native ticks.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param sequence Optional track schedule selecting this effect's animation.
     * @returns Deferred track effect draws when the active effect requires sorting.
     */
    public render(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        animation: SceneAnimation,
        tick: number,
        fog?: FogSample,
        sequence?: TrackAnimation,
    ): TrackEffectDraw[] | undefined {
        let draws: TrackEffectDraw[] | undefined;
        const colored = this.kind === 'coloredSmoke';
        const smoke = colored || this.kind === 'smoke' || this.kind === 'menuSmoke';
        const heat = this.kind === 'heat';
        const plane = this.kind === 'twoColor';
        if (colored) {
            this.seekCinematicSmoke(tick);
        }
        const heatKind = animation.xg1 ? 41 : 69;
        if (heat) {
            if (!animation.xg1) {
                this.seekCinematicHeat(tick);
            }
            if (!animation.slots.some((slot) => slot.visible && slot.kind === heatKind)) {
                return;
            }
            if (animation.xg1 && tick !== this.heatTick) {
                const elapsed = tick - this.heatTick;
                this.updateHeatTextures(elapsed > 6 || elapsed < 0 ? 1 : elapsed, true);
                this.uploadHeatTextures();
                this.heatTick = tick;
            }
        }
        for (const [slotIndex, slot] of animation.slots.entries()) {
            const attached = sequence !== undefined;
            const matches = attached
                ? this.kind === 'billboard' && [26, 34].includes(slot.kind)
                : plane
                  ? slot.kind === 71
                  : colored
                    ? slot.kind === 68 || slot.kind === 72
                    : slot.kind === (heat ? heatKind : smoke ? 40 : 39);
            if (!slot.visible || !matches) {
                continue;
            }
            let emitter: Emitter | undefined;
            if (smoke) {
                emitter = this.emitters.get(slot);
                if (!emitter) {
                    emitter = new Emitter(this.randomSource, colored);
                    this.emitters.set(slot, emitter);
                }
                const [x, y, z] = slot.position;
                const camera = input.camera.worldMatrix;
                vec3.set(position, -x, -z, -y);
                setDirectionUpBasis(
                    trackMotion,
                    -slot.forward[0],
                    -slot.forward[2],
                    -slot.forward[1],
                    camera[12] / LEVEL_SCALE - position[0],
                    camera[14] / LEVEL_SCALE - position[1],
                    -camera[13] / LEVEL_SCALE - position[2],
                );
                mat4.copy(basis, effectToWorld);
                mat4.scale(basis, basis, [LEVEL_SCALE, LEVEL_SCALE, LEVEL_SCALE]);
                mat4.translate(basis, basis, position);
                const transverse = (slot.scale * slot.parameter) / 128;
                mat4.scale(basis, basis, [transverse, slot.scale, transverse]);
                mat4.mul(basis, basis, trackMotion);
                mat4.mul(basis, basis, colored ? effectToWorld : rotation);
                if (this.kind === 'menuSmoke') {
                    this.drawSmokeParticles(
                        manager,
                        input,
                        fog,
                        (draws ??= []),
                        0,
                        emitter,
                        emitter.updateBound(tick),
                        slotIndex,
                        slot.color,
                    );
                    continue;
                }
                mat4.copy(model, basis);
            }
            const inst = manager.newRenderInst();
            inst.setGfxProgram(this.program);
            const primary = heat
                ? 2 * this.heatSlots.get(slot)!
                : smoke || plane || slot.parameter > 2
                  ? 0
                  : slot.parameter;
            const masks = [
                this.masks[primary],
                this.masks[heat ? primary + 1 : smoke || plane ? 1 : 3],
            ];
            inst.setMegaStateFlags(
                setAttachmentStateSimple(
                    {
                        depthWrite: false,
                        cullMode: GfxCullMode.None,
                        ...(animation.frameCount === 1 && smoke
                            ? { depthCompare: GfxCompareMode.Always }
                            : {}),
                    },
                    {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.SrcAlpha,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                    },
                ),
            );
            if (heat || plane) {
                inst.setMegaStateFlags(heatMode);
            }
            if (heat && !animation.xg1) {
                this.bindFramebuffer(inst, masks);
            } else {
                inst.setSamplerBindingsFromTextureMappings(masks);
            }
            inst.sortKey = animation.xg1
                ? makeSortKey(GfxRendererLayer.TRANSLUCENT)
                : setSortKeyBias(makeSortKey(GfxRendererLayer.TRANSLUCENT + 1), slot.kind);
            if (animation.deferredPrize && smoke) {
                inst.sortKey = setSortKeyBias(
                    makeSortKey(GfxRendererLayer.TRANSLUCENT + 1),
                    slot.color[1] < 255 ? 36 : 40,
                );
            }
            const data = inst.allocateUniformBufferF32(0, 104);
            data.set(this.corners, 16);
            data.fill(0, 96, 104);
            const [x, y, z] = slot.position;
            const camera = input.camera.worldMatrix;
            if (plane) {
                const updates = animation.frameCount === 1 ? tick + 1 : 2 * animation.frame + 1;
                prepareCinematicPlane(model, data, slot, camera, updates);
            } else if (heat) {
                vec3.set(position, -x * LEVEL_SCALE, y * LEVEL_SCALE, -z * LEVEL_SCALE);
                vec3.set(direction, -slot.forward[0], slot.forward[1], -slot.forward[2]);
                const height = slot.scale * LEVEL_SCALE;
                prepareHeatBillboard(
                    position,
                    direction,
                    camera,
                    (height * slot.parameter) / 128,
                    height,
                );
                data[68] = input.camera.aspect * 240;
                data[69] = 240;
                data[70] = this.heatTick + slotIndex;
                for (let i = 0; i < 3; i++) {
                    data[64 + i] = slot.color[i] / 255;
                }
                data[67] = 1;
            } else if (emitter) {
                emitter.prepare(colored ? 2 * animation.frame + 1 : tick, data, slot);
            } else {
                mat4.copy(model, camera);
                const scale =
                    LEVEL_SCALE * slot.scale * (attached ? (slot.kind === 26 ? 100 : 8) : 1);
                mat4.scale(model, model, [scale, scale, scale]);
                if (sequence) {
                    const axis = slot.kind === 26 ? slot.forward : slot.up;
                    const distance = slot.scale * (slot.kind === 26 ? 2880 : 192);
                    model[12] = (x - sequence.origin[0] + axis[0] * distance) * LEVEL_SCALE;
                    model[13] = (-z - sequence.origin[1] - axis[2] * distance) * LEVEL_SCALE;
                    model[14] = (y - sequence.origin[2] + axis[1] * distance) * LEVEL_SCALE;
                    data.fill(slot.kind === 26 ? 0 : 1, 64, 67);
                } else {
                    model[12] = -x * LEVEL_SCALE;
                    model[13] = y * LEVEL_SCALE;
                    model[14] = -z * LEVEL_SCALE;
                    for (let i = 0; i < 3; i++) {
                        data[64 + i] = slot.color[i] / 255;
                    }
                }
                data[67] = 1;
            }
            finishParticleUniforms(input, data, fog, smoke || heat);
            inst.setDrawCount(smoke ? 48 : 6);
            manager.submitRenderInst(inst);
        }
        return draws;
    }

    /**
     * Releases the GPU resources owned by this scene particles instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const texture of this.textures) {
            device.destroyTexture(texture);
        }
    }
}
