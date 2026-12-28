import { mat4, vec3, vec4 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import type { Camera } from '../Camera.js';
import { decodeTex_I4, ImageSize } from '../Common/N64/Image.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxCompareMode,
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
    type GfxRenderInst,
    GfxRenderInstManager,
    makeSortKey,
    setSortKeyBias,
} from '../gfx/render/GfxRenderInstManager.js';
import { assert } from '../util.js';
import { PeekZManager, PeekZResult } from '../ZeldaWindWaker/d_dlst_peekZ.js';
import type { Entity } from './Objects.js';
import type { TrackFlarePlacement } from './TrackObjects.js';
import type { FogSample } from './Fog.js';
import { AnimationSlot, SceneAnimation } from './Animation.js';
import { decodeIndexed, readTLUT } from './Level.js';
import { LEVEL_SCALE, n64Bilerp, rgba16Dither } from './Render.js';

/** Compositing mode for a bright flare across the screen. */
const enum FlashMode {
    /** Uses the native stipple pattern for screen flashes. */
    Dithered = -1,
    /** Blends continuous opacity across the screen. */
    Smooth = -2,
}

/** GPU program for lens flares and their fullscreen flash. */
class FlareProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for lens flares and their
     * fullscreen flash.
     */
    public override both = `
layout(std140) uniform ub_Flare {
    vec4 u_Rect;
    vec4 u_TextureRect;
    vec4 u_Color;
    vec4 u_View;
};
`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for lens flares and
     * their fullscreen flash.
     */
    public override vert = `
out vec2 v_Texel;
void main() {
    vec2 c = vec2[6](vec2(0,0), vec2(1,0), vec2(1,1), vec2(0,0), vec2(1,1), vec2(0,1))[gl_VertexID];
    vec2 p;
    float z = 0.0;
    if (u_View.w > 0.0) {
        vec2 local = (c - 0.5) * vec2(64,-64);
        vec2 ortho = vec2(409, -546);
        vec2 right = floor(u_View.yz * ortho);
        vec2 up = floor(vec2(-u_View.z, u_View.y) * ortho);
        p = (floor(u_Rect.xy * ortho) + right * local.x + up * local.y) * vec2(160, -120) / 65536.0;
        p = vec2(floor(p.x * 4.0) * 0.25, u_Rect.w > 0.0 ? floor(p.y * 4.0) * 0.25 : floor(p.y
            + 0.5));
        z = u_Rect.z;
    } else {
        p = u_Rect.xy + c * u_Rect.zw;
    }
    gl_Position = vec4(2.0*p.x/u_View.x-1.0, 1.0-p.y/120.0, z, 1.0);
#if !GFX_CLIPSPACE_NEAR_ZERO()
    gl_Position.z = gl_Position.z * 2.0 - 1.0;
#endif
    v_Texel = u_TextureRect.xy + c * u_TextureRect.zw;
    if (u_View.w == 0.0) {
        v_Texel.y += fract(u_Rect.y);
    }
}
`;
    /** Fragment shader that computes pixel output for lens flares and their fullscreen flash. */
    public override frag = `
uniform sampler2D u_Texture;
in vec2 v_Texel;
#define BAYER_DITHER
${rgba16Dither}
${n64Bilerp}
void main() {
    if (u_View.w < 0.0) {
        float alpha = floor(u_Color.a * 255.0 + 0.5);
        float weight = floor(alpha / 8.0) / 32.0;
        if (u_View.w == ${FlashMode.Smooth}.0) {
            gl_FragColor = vec4(u_Color.rgb, weight);
            return;
        }
        vec3 destination = texelFetch(SAMPLER_2D(u_Texture), ivec2(gl_FragCoord.xy), 0).rgb;
        vec3 memory = floor(destination * 31.0 + 0.5) * 8.0;
        vec3 rgb = floor(mix(memory, floor(u_Color.rgb * 255.0 + 0.5), weight));
        gl_FragColor = vec4(ditherRGBA16(rgb, 240.0 / float(textureSize(SAMPLER_2D(u_Texture),
            0).y)), 1.0);
        return;
    }
    vec2 st = v_Texel;
    if (u_View.w > 0.0 && u_Rect.w > 0.0) {
        st -= 0.5 * dFdx(v_Texel);
#if GFX_VIEWPORT_ORIGIN_TL()
        st -= 0.5 * dFdy(v_Texel);
#else
        st += 0.5 * dFdy(v_Texel);
#endif
        st = floor(st * 32.0) / 32.0 + 0.5;
    }
    vec2 uv = st / vec2(textureSize(SAMPLER_2D(u_Texture), 0));
    vec4 tex = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv);
    if (u_View.w > 0.0) {
        vec3 color = u_View.w == 1.0 ? mix(u_Color.rgb, vec3(1.0), tex.r) : u_Color.rgb;
        gl_FragColor = vec4(color, tex.r * u_Color.a);
    } else {
        gl_FragColor = tex * u_Color;
    }
}
`;
}

const ghostSizes = [
    [16, 8],
    [32, 20],
    [16, 17],
    [32, 25],
];
const ghostImages = [1, 0, 2, 3, 1, 0];
const ghostAxes = [-0.5, -0.2, 0.3, 0.9, 1.2, 1.6];
const originView = mat4.create();
const freePoint = vec3.create();
const clipPoint = vec4.create();
const quarterPixel = (n: number) => Math.trunc(n * 4) / 4;
const fixed = (n: number) => Math.trunc(n * 65536) / 65536;
const radial = (x: number, y: number) =>
    Math.max(Math.abs(x), Math.abs(y)) + 0.5 * Math.min(Math.abs(x), Math.abs(y));

/** Screen-space state shared by cinematic and track flares. */
class FlareProjection {
    /** Projected horizontal coordinate. */
    public x = 0;
    /** Projected vertical coordinate. */
    public y = 0;
    /** Opacity accumulated by the flare fade. */
    public fade = 0;
    /** Whether the source projects into the visible view. */
    public projected = false;
    /** Current visibility weight used by the halo and ghosts. */
    public visibility = 0;
    /** Horizontal component of projected world up. */
    public upX = 0;
    /** Vertical component of projected world up. */
    public upY = 0;
    /** Multiplier applied to the halo image size. */
    public haloScale = 1;

    /**
     * Initializes a flare with its native kind and source color.
     * @param kind Native effect kind selecting artwork or simulation behavior.
     * @param color Color components in source order.
     */
    constructor(
        /** Native effect kind selecting artwork or simulation behavior. */
        public readonly kind: number,
        /** Color components in source order. */
        public readonly color: ArrayLike<number>,
    ) {}
}

/** A cinematic flare bound to an animated scene slot. */
class FlareSource extends FlareProjection {
    /** Whether the flare was exposed on the previous visibility update. */
    public exposed = false;
    /** Last simulation time processed for the flare. */
    public lastUpdate = -1;

    /**
     * Uses the authored slot to initialize the flare kind and color.
     * @param slot Sampled animation slot driving the effect.
     */
    constructor(
        /** Sampled animation slot driving the effect. */
        public readonly slot: AnimationSlot,
    ) {
        super(slot.parameter, slot.color);
    }

    /**
     * Projects the animated source and its up direction through the current camera.
     * @param camera Camera used to project the scene.
     * @param view Optional authored camera slot for native cinematic projection.
     */
    public project(camera: Camera, view?: AnimationSlot): void {
        const [sx, sy, sz] = this.slot.position;
        const xg2 = this.slot.kind === 70;
        const directional = xg2 && this.kind !== 0;
        let x: number;
        let y: number;
        let z: number;
        let inFront: boolean;
        if (view) {
            const f = view.forward;
            const up = view.up;
            mat4.lookAt(originView, [0, 0, 0], [-f[0], f[1], -f[2]], [up[0], -up[1], up[2]]);
            const py = 1 / Math.tan((view.scale * 33 * Math.PI) / 360);
            const px = py / ((camera.aspect * Math.fround(1.33)) / (4 / 3));
            x = directional ? -sx : view.position[0] - sx;
            y = directional ? sy : sy - view.position[1];
            z = directional ? -sz : view.position[2] - sz;
            const coefficient = (i: number, scale: number) =>
                fixed(Math.fround(fixed(originView[i]) * fixed(scale)));
            const component = (i: number, scale: number) =>
                coefficient(i, scale) * x +
                coefficient(i + 4, scale) * y +
                coefficient(i + 8, scale) * z;
            const w = component(2, -1);
            this.x = component(0, px) / w;
            this.y = component(1, py) / w;
            this.upX = coefficient(8, px);
            this.upY = -(coefficient(1, py) * this.upX + coefficient(9, py));
            inFront = w >= 1 && (20160 - 6400000 / w) / 19840 >= -0.5;
        } else {
            const eye = camera.worldMatrix;
            const clip = camera.clipFromWorldMatrix;
            x = directional ? -sx : -sx - eye[12] / LEVEL_SCALE;
            y = directional ? sy : sy - eye[13] / LEVEL_SCALE;
            z = directional ? -sz : -sz - eye[14] / LEVEL_SCALE;
            vec4.set(
                clipPoint,
                -sx * LEVEL_SCALE,
                sy * LEVEL_SCALE,
                -sz * LEVEL_SCALE,
                directional ? 0 : 1,
            );
            vec4.transformMat4(clipPoint, clipPoint, clip);
            this.x = clipPoint[0] / clipPoint[3];
            this.y = clipPoint[1] / clipPoint[3];
            this.upX = clip[8];
            this.upY = -(clip[1] * this.upX + clip[9]);
            inFront = -(eye[8] * x + eye[9] * y + eye[10] * z) * LEVEL_SCALE >= camera.near;
        }
        const range = xg2 ? 16384 * 1.5 : 65536 * (this.kind ? 8 : 1.5);
        this.fade = directional ? 1 : 1 - Math.hypot(x, y, z) / range;
        if (directional) {
            this.haloScale = Math.PI / 3 / (view ? (view.scale * 33 * Math.PI) / 180 : camera.fovY);
        }
        this.projected =
            this.slot.visible &&
            this.fade > 0 &&
            inFront &&
            Math.abs(this.x) <= 1.1 &&
            Math.abs(this.y) <= 1.1;
        this.exposed = this.projected && this.slot.scale >= 0.95;
    }
}

/** Texture banks for lens ghosts and directional halos. */
interface FlareArt {
    /** Packed ghost sprite artwork. */
    ghosts: ArrayBufferSlice | null;
    /** Packed directional halo artwork. */
    halos: ArrayBufferSlice | null;
}

/**
 * Splits the XG1 flare bank into sprite families.
 * @param file Source resource containing the encoded data.
 * @returns Ghost and halo artwork views.
 * @throws If the bank size differs from the expected ghost and halo layout.
 */
export function xg1FlareArt(file: ArrayBufferSlice): FlareArt {
    assert(file.byteLength === 952 + 3 * 2048);
    return { ghosts: file.subarray(0, 952), halos: file.subarray(952) };
}

/**
 * Fetches XG2 artwork for the requested flare kinds.
 * @param fetch Loads an extracted asset by its relative name.
 * @param kinds Native effect or actor kinds whose resources are needed.
 * @returns The loaded ghost and halo banks.
 */
export async function fetchXG2FlareArt(
    fetch: (name: string) => Promise<ArrayBufferSlice>,
    kinds: number[],
): Promise<FlareArt> {
    const [ghosts, halos] = await Promise.all([
        kinds.some((kind) => kind < 2) ? fetch('flare-ghosts.bin') : null,
        kinds.some((kind) => kind > 0) ? fetch('flare-halos.bin') : null,
    ]);
    return { ghosts, halos };
}

/** Draws projected halos, lens ghosts and screen flashes. */
export class LensFlare {
    private readonly program: GfxProgram;
    private readonly textures: TextureMapping[] = [];
    private readonly clips = new Map<
        SceneAnimation,
        { sources: FlareSource[]; start: number; tick: number }
    >();

    /**
     * Uploads the artwork and collects flare sources from the supplied clips.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param art Decoded artwork used by the renderer.
     * @param clips Clips that supply animations for this scene.
     * @throws If a supplied ghost or halo bank has an invalid size.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        art: FlareArt,
        clips: SceneAnimation[],
    ) {
        const sampler = cache.createSampler({
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
            minFilter: GfxTexFilterMode.Point,
            magFilter: GfxTexFilterMode.Point,
            mipFilter: GfxMipFilterMode.Nearest,
        });
        const upload = (
            index: number,
            pixels: Uint8Array,
            width: number,
            height: number,
            name: string,
        ) => {
            const mapping = new TextureMapping();
            const texture = cache.device.createTexture(
                makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, width, height, 1),
            );
            cache.device.uploadTextureData(texture, 0, [pixels]);
            cache.device.setResourceName(texture, name);
            mapping.gfxTexture = texture;
            mapping.gfxSampler = sampler;
            this.textures[index] = mapping;
            holder.viewerTextures.push({ gfxTexture: texture });
        };
        if (art.ghosts) {
            assert(art.ghosts.byteLength === 952);
            const palette = readTLUT(art.ghosts, 920, ImageSize.G_IM_SIZ_4b, false);
            let offset = 0;
            for (const [i, [width, height]] of ghostSizes.entries()) {
                const pixels = decodeIndexed(
                    art.ghosts,
                    offset,
                    width,
                    height,
                    ImageSize.G_IM_SIZ_4b,
                    palette,
                );
                upload(i, pixels, width, height, 'Lens flare / Ghost ' + (i + 1));
                offset += (width * height) / 2;
            }
        }
        if (art.halos) {
            assert(art.halos.byteLength === 4096 || art.halos.byteLength === 6144);
            const view = art.halos.createDataView();
            for (let i = 0; i * 2048 < view.byteLength; i++) {
                const pixels = new Uint8Array(64 * 64 * 4);
                decodeTex_I4(pixels, view, i * 2048, 64, 64);
                upload(4 + i, pixels, 64, 64, 'Lens flare / Halo ' + (i + 1));
            }
        }
        for (const clip of clips) {
            const slots = clip.slots.filter((s) => s.kind === (clip.xg1 ? 42 : 70));
            if (slots.length) {
                this.clips.set(clip, {
                    sources: slots.map((s) => new FlareSource(s)),
                    start: -1,
                    tick: -1,
                });
            }
        }
        this.program = cache.createProgram(new FlareProgram());
    }

    /**
     * Updates cinematic exposure and draws the flares belonging to the active clip.
     * @param manager Destination render instruction manager.
     * @param camera Camera used to project the scene.
     * @param clip Animation clip to sample.
     * @param frame Frame index within the current animation.
     * @param clock Time on the continuous animation clock used for exposure updates.
     * @param authoredCamera Uses the clip's camera for native flare projection.
     * @param occludeAfter Frame beyond which the outgoing flare is occluded.
     * @param progress Transition progress applied to the flare fade.
     */
    public draw(
        manager: GfxRenderInstManager,
        camera: Camera,
        clip: SceneAnimation,
        frame: number,
        clock: number,
        authoredCamera: boolean,
        occludeAfter = Infinity,
        progress = 0,
    ): void {
        const state = this.clips.get(clip);
        if (!state) {
            return;
        }
        const tick = Math.round(frame * 2);
        const start = clock - tick;
        if (state.start !== start || tick < state.tick) {
            state.start = start;
            state.tick = -1;
            for (const source of state.sources) {
                source.visibility = 0;
                source.exposed = false;
                source.lastUpdate = -1;
            }
        }
        const view = authoredCamera ? clip.camera : undefined;
        const first = state.tick + 1;
        for (let i = first + ((tick - first) & 1); i <= tick; i += 2) {
            if (tick - first > 0) {
                clip.seek(i / 2);
            }
            for (const source of state.sources) {
                if (!source.slot.visible) {
                    continue;
                }
                const elapsed = i - source.lastUpdate;
                const steps = elapsed > 6 ? 1 : elapsed;
                for (let j = 0; j < steps; j++) {
                    const exposed = source.exposed && (i - steps + 1 + j) / 2 <= occludeAfter;
                    source.visibility = Math.max(
                        0,
                        Math.min(255, source.visibility + (exposed ? 16 : -16)),
                    );
                }
                source.lastUpdate = i;
                source.project(camera, view);
            }
        }
        state.tick = tick;
        if (progress > 0xdfff / 65536) {
            return;
        }
        for (const source of state.sources) {
            source.project(camera, view);
        }
        this.drawSources(
            manager,
            camera.aspect * 240,
            state.sources,
            1 - 32752 / 32767,
            clip.xg1 ? undefined : FlashMode.Smooth,
            !clip.xg1,
        );
    }

    /**
     * Submits halo and ghost sprites for projected sources.
     * @param manager Destination render instruction manager.
     * @param width Viewport width used to position the sprites.
     * @param sources Projected flare sources to submit.
     * @param haloDepth Depth assigned to the directional halos.
     * @param flashMode Chooses stippled or smooth full-screen compositing.
     * @param xg2 Selects XG2 data layout and simulation rules.
     * @returns Screen flash draw requiring an extra pass, when one is produced.
     */
    protected drawSources(
        manager: GfxRenderInstManager,
        width: number,
        sources: FlareProjection[],
        haloDepth: number,
        flashMode?: FlashMode,
        xg2 = false,
    ): GfxRenderInst | undefined {
        let flashColor: number[] | undefined;
        let flashAlpha = 0;
        const quad = (
            image: number,
            rect: number[],
            texels: number[],
            color: ArrayLike<number>,
            alpha: number,
            rx = 0,
            ry = 0,
            kind = 0,
        ) => {
            const inst = manager.newRenderInst();
            inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
            inst.setGfxProgram(this.program);
            inst.setSamplerBindingsFromTextureMappings(
                kind === FlashMode.Dithered
                    ? [
                          {
                              gfxTexture: null,
                              gfxSampler: this.textures[image].gfxSampler,
                              lateBinding: 'RDP Framebuffer',
                          },
                      ]
                    : [this.textures[image]],
            );
            inst.setMegaStateFlags(
                setAttachmentStateSimple(
                    {
                        depthWrite: false,
                        depthCompare:
                            kind > 0 ? GfxCompareMode.GreaterEqual : GfxCompareMode.Always,
                    },
                    {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.SrcAlpha,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                    },
                ),
            );
            const u = inst.allocateUniformBufferF32(0, 16);
            u.set(rect);
            u.set(texels, 4);
            u.set(
                [color[0] / 255, color[1] / 255, color[2] / 255, alpha / 255, width, rx, ry, kind],
                8,
            );
            if (xg2 && this.clips.size > 0) {
                inst.sortKey = setSortKeyBias(
                    makeSortKey(GfxRendererLayer.TRANSLUCENT + 1),
                    kind > 0 ? 70 : 255,
                );
            } else if (xg2 && kind > 0) {
                inst.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT - 1);
            } else {
                inst.sortKey = setSortKeyBias(makeSortKey(GfxRendererLayer.TRANSLUCENT + 1), 3);
            }
            inst.setDrawCount(6);
            manager.submitRenderInst(inst);
            return inst;
        };
        for (const source of sources) {
            if (!source.projected) {
                continue;
            }
            const { x, y, color, kind, fade, visibility } = source;
            const screenX = ((1 + x) * width) / 2;
            const screenY = (1 - y) * 120;
            if (kind && screenX > -32 && screenX < width + 32 && screenY > -32 && screenY < 272) {
                const { upX, upY } = source;
                const scale =
                    (source.haloScale * (kind === 3 ? 0.75 : 1)) / (Math.hypot(upX, upY) || 1);
                quad(
                    3 + (xg2 ? Math.min(kind, 2) : kind),
                    [screenX, screenY, haloDepth, xg2 ? 1 : 0],
                    [0, 0, 64, 64],
                    color,
                    Math.trunc(fade * 255),
                    fixed(upY * scale),
                    fixed(-upX * scale),
                    kind,
                );
            }
            if (kind >= 2 || visibility === 0) {
                continue;
            }
            if (flashMode !== undefined && kind === 1) {
                flashAlpha = Math.trunc(
                    (Math.max(0, 255 - radial(x, y) * 512) * visibility * fade) / 256,
                );
                flashColor = Array.from(color, (c) => (c >> 4) + 239);
            }
            const opacity = Math.trunc(
                (Math.max(0, 255 - radial(x, y) * 128) * visibility * fade) / 256,
            );
            for (const [i, axis] of ghostAxes.entries()) {
                const image = ghostImages[i];
                const [w, h] = ghostSizes[image];
                const dx = x * (1 - axis);
                const dy = y * (1 - axis);
                const cx = ((1 + dx) * width) / 2;
                const cy = (1 - dy) * 120;
                if (cx < -24 || cx > width + 24 || cy < -24 || cy > 264) {
                    continue;
                }
                const left = quarterPixel(cx - w / 2);
                const top = quarterPixel(cy - w / 2);
                const right = Math.max(0, quarterPixel(cx + w / 2));
                const bottom = Math.max(0, quarterPixel(cy + (h >> 1)));
                const x0 = Math.max(0, left);
                const y0 = Math.max(0, top);
                const alpha = Math.trunc((Math.max(0, 96 - radial(dx, dy) * 80) * opacity) / 256);
                quad(
                    image,
                    [x0, y0, right - x0, bottom - y0],
                    [x0 - left, y0 - top, right - x0, bottom - y0],
                    [255, 255, 255],
                    alpha,
                );
            }
        }
        if (flashMode !== undefined && flashColor && flashAlpha > 0) {
            const inst = quad(
                0,
                [0, 0, width, 240],
                [0, 0, 0, 0],
                flashColor,
                flashAlpha,
                0,
                0,
                flashMode,
            );
            if (flashMode === FlashMode.Dithered) {
                return inst;
            }
        }
        return undefined;
    }

    /**
     * Releases the GPU resources owned by this lens flare instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        this.textures.forEach((mapping) => device.destroyTexture(mapping.gfxTexture!));
    }
}

/** Track flare with depth-tested exposure at a fixed placement. */
class TrackFlareSource extends FlareProjection {
    /** Pending depth readback used to determine exposure. */
    public depth?: PeekZResult;
    /** Depth of the projected source in the race viewport. */
    public projectedZ = 0;

    /**
     * Binds a flare to its track placement and color.
     * @param placement Decoded position and behavior for this effect source.
     */
    constructor(
        /** Decoded position and behavior for this effect source. */
        public readonly placement: TrackFlarePlacement,
    ) {
        super(placement.kind, placement.color);
    }

    /**
     * Transforms the track source into the race viewport for depth testing.
     * @param camera Camera used to project the scene.
     * @param clip Matrix projecting camera-relative track coordinates into clip space.
     * @param far Far clipping distance in native track units.
     * @param mirror X-axis sign, negative for the mirrored route.
     */
    public project(camera: Camera, clip: mat4, far: number, mirror: number): void {
        const { direction, position } = this.placement;
        const eye = camera.worldMatrix;
        const dx = direction ? mirror * direction[0] : mirror * position[0] - eye[12] / LEVEL_SCALE;
        const dy = direction ? direction[1] : position[1] - eye[13] / LEVEL_SCALE;
        const dz = direction ? direction[2] : position[2] - eye[14] / LEVEL_SCALE;
        const component = (i: number) => dx * clip[i] + dy * clip[4 + i] + dz * clip[8 + i];
        const w = component(3);
        this.haloScale = direction ? Math.PI / 3 / camera.fovY : 1;
        this.fade = direction ? 1 : 1 - Math.hypot(dx, dy, dz) / (far * (this.kind ? 8 : 1.5));
        this.projectedZ = (component(2) + clip[14]) / w;
        if (camera.isOrthographic) {
            vec3.set(
                freePoint,
                dx * LEVEL_SCALE + eye[12],
                dy * LEVEL_SCALE + eye[13],
                dz * LEVEL_SCALE + eye[14],
            );
            vec3.transformMat4(freePoint, freePoint, camera.clipFromWorldMatrix);
            this.x = freePoint[0];
            this.y = freePoint[1];
        } else {
            this.x = component(0) / w;
            this.y = component(1) / w;
        }
        this.projected =
            w >= 1 &&
            this.fade > 0 &&
            this.projectedZ >= -0.5 &&
            Math.abs(this.x) <= 1.1 &&
            Math.abs(this.y) <= 1.1;
        this.upX = clip[4];
        this.upY = -(clip[1] * this.upX + clip[5]);
    }
}

/** Projects track flares and resolves their visibility against rendered depth. */
export class TrackLensFlares extends LensFlare {
    private sources: TrackFlareSource[];
    /** Manager that queues and resolves depth samples for flare occlusion. */
    public readonly depth: PeekZManager;
    private tick = -1;
    private matrix = mat4.create();

    private variant = -1;

    /**
     * Checks the enabled placements for a screen flash source.
     * @returns Whether an active placement uses the flash kind.
     */
    public get hasFlash(): boolean {
        return this.sources.some((s) => s.kind === 1 && !s.placement.disabled);
    }

    /**
     * Decodes the XG1 flare entity types.
     * @param entities Decoded track entity records to examine.
     * @param region Decompressed track region containing the entity stream.
     * @returns Flare placements in entity order.
     */
    public static readXG1(entities: Entity[], region: ArrayBufferSlice): TrackFlarePlacement[] {
        const view = region.createDataView();
        return entities
            .filter((e) => e.type === 6 || e.type === 7 || e.type === 11 || e.type === 12)
            .map((e) => ({
                kind: e.type < 8 ? e.type - 6 : e.type - 9,
                routes: 7,
                disabled: !!view.getUint8(e.offset + 30),
                position: vec3.fromValues(e.x, e.y, e.z),
                color: region.createTypedArray(Uint8Array, e.offset + 27, 3),
            }));
    }

    /**
     * Creates the fixed flare sources and their depth readback manager.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param art Decoded artwork used by the renderer.
     * @param placements Decoded placements that instantiate this effect.
     * @param xg2 Selects XG2 data layout and simulation rules.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        art: FlareArt,
        placements: TrackFlarePlacement[],
        private readonly xg2: boolean,
    ) {
        super(cache, holder, art, []);
        this.sources = placements.map((p) => new TrackFlareSource(p));
        this.depth = new PeekZManager(placements.length);
    }

    /**
     * Updates route visibility and submits track lens effects.
     * @param manager Destination render instruction manager.
     * @param camera Camera used to project the scene.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param tick Current simulation time in native ticks.
     * @param variant Route index, including mirrored variants where supported.
     * @param dither Enables native dithering for screen flashes.
     * @returns Optional screen flash instruction for the compositor.
     */
    public drawTrack(
        manager: GfxRenderInstManager,
        camera: Camera,
        fog: FogSample,
        tick: number,
        variant: number,
        dither: boolean,
    ): GfxRenderInst | undefined {
        const device = manager.gfxRenderCache.device;
        this.depth.peekData(device);
        this.depth.beginFrame(device);
        const clip = this.matrix;
        const { near, far } = fog;
        const scale = 0.2;
        const focalLength = 1 / Math.tan(camera.fovY / 2);
        const projection = [
            focalLength / camera.aspect,
            focalLength,
            -(far + near) / (far - near),
            -1,
        ];
        for (let i = 0; i < 12; i++) {
            const row = i % 4;
            clip[i] = fixed(
                Math.fround(
                    fixed(camera.viewMatrix[row === 3 ? i - 1 : i]) *
                        fixed(scale * projection[row]),
                ),
            );
        }
        clip[14] = fixed((-2 * scale * near * far) / (far - near));
        const viewerDepth = (rdpDepth: number) => {
            const z = rdpDepth / (1022 * 256);
            const inverseDistance = (1 - (z * (far - near)) / far) / (near * LEVEL_SCALE);
            return camera.isOrthographic
                ? (camera.far - 1 / inverseDistance) / (camera.far - camera.near)
                : (inverseDistance - 1 / camera.far) / (1 / camera.near - 1 / camera.far);
        };
        const width = camera.aspect * 240;
        const elapsed = this.tick < 0 ? 0 : tick - this.tick;
        for (const s of this.sources) {
            if (elapsed < 0 || variant !== this.variant) {
                s.visibility = 0;
                s.depth = undefined;
            } else {
                const blocked =
                    s.depth?.value != null && s.depth.value > (s.depth.userData as number);
                s.visibility = Math.max(
                    0,
                    Math.min(
                        255,
                        s.visibility +
                            elapsed * (s.projected && !blocked && !s.placement.disabled ? 16 : -16),
                    ),
                );
            }
            if (!(s.placement.routes & (1 << variant % 3))) {
                s.projected = false;
                continue;
            }
            s.project(camera, clip, far, variant >= 3 ? -1 : 1);
            const px = Math.trunc(((1 + s.x) * width) / 2);
            const py = Math.trunc((1 - s.y) * 120);
            if (s.projected && s.kind < 2 && px >= 0 && px < width && py >= 0 && py < 240) {
                const threshold = s.placement.direction
                    ? 261120
                    : Math.ceil(Math.max(0, Math.min(1, s.projectedZ)) * 0x3ffff * 0.99);
                const shift = Math.max(
                    0,
                    Math.floor(Math.log2(Math.max(1, 0x3ffff - threshold))) - 11,
                );
                const minimum = Math.ceil(threshold / (1 << shift)) * (1 << shift);
                this.depth.newData(
                    (s.depth ??= new PeekZResult()),
                    ((px + 0.5) * 2) / width - 1,
                    1 - (py + 0.5) / 120,
                    viewerDepth(minimum),
                );
            } else {
                s.depth = undefined;
            }
        }
        this.tick = tick;
        this.variant = variant;
        return this.drawSources(
            manager,
            width,
            this.sources,
            Math.max(0, viewerDepth(0x7ff0 * 8)),
            dither ? FlashMode.Dithered : FlashMode.Smooth,
            this.xg2,
        );
    }

    /**
     * Releases the GPU resources owned by this track lens flares instance.
     * @param device Graphics device that allocated the resources.
     */
    public override destroy(device: GfxDevice): void {
        this.depth.destroy(device);
        super.destroy(device);
    }
}
