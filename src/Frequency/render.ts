import { mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { CameraController } from '../Camera.js';
import { createBufferFromData } from '../gfx/helpers/BufferHelpers.js';
import {
    makeMegaState,
    setAttachmentStateSimple,
} from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    makeBackbufferDescSimple,
    makeAttachmentClearDescriptor,
} from '../gfx/helpers/RenderGraphHelpers.js';
import {
    reverseDepthForClearValue,
    reverseDepthForCompareMode,
} from '../gfx/helpers/ReversedDepthHelpers.js';
import { fillMatrix4x3, fillVec4, fillVec4v } from '../gfx/helpers/UniformBufferHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxBuffer,
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxChannelWriteMask,
    GfxClipSpaceNearZ,
    GfxCompareMode,
    GfxCullMode,
    GfxDevice,
    GfxFormat,
    GfxInputLayout,
    GfxMegaStateDescriptor,
    GfxMipFilterMode,
    GfxPrimitiveTopology,
    GfxProgram,
    GfxSampler,
    GfxTexFilterMode,
    GfxTexture,
    GfxVertexBufferFrequency,
    GfxViewportOrigin,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxrAttachmentSlot,
    GfxrRenderTargetDescription,
    GfxrResolveTextureID,
} from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import { GfxRenderInst, GfxRenderInstList } from '../gfx/render/GfxRenderInstManager.js';
import { DeviceProgram } from '../Program.js';
import { TextureMapping } from '../TextureHolder.js';
import * as UI from '../ui.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';
import { Matrix43 } from './rnd.js';
import * as Rnd from './rnd.js';
import {
    CamState,
    DrawCommand,
    DrawContext,
    EnvState,
    Geometry,
    LightState,
    MeshDraw,
    RtMat,
    SpriteDraw,
    setFreeCameraWorld,
    setScreenRatio,
} from './scene.js';

const enum LightKind {
    None = 0,
    Directional = 1,
    Point = 2,
    Unlit = 3,
    Constant = 4,
}
const enum AmpProgram {
    Unlit = 0,
    Ambient = 1,
    Directional = 2,
    Point = 3,
}
const ampMaxDirectionalLights = 3;
const enum TexFunc {
    Untextured = 0,
    Modulate = 1,
    Decal = 2,
    Highlight = 3,
    Highlight2 = 4,
}

class FrequencyProgram extends DeviceProgram {
    public static a_Position = 0;
    public static a_Normal = 1;
    public static a_Color = 2;
    public static a_TexCoord = 3;
    public static ub_DrawParams = 0;

    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_DrawParams {
    Mat3x4 u_CamFromLocal;
    vec4 u_Proj;
    vec4 u_Depth;
    vec4 u_LightVec;
    vec4 u_LightAmbient;
    vec4 u_LightDiffuse;
    vec4 u_MatEmissive;
    vec4 u_MatAmbient;
    vec4 u_MatDiffuse;
    vec4 u_VertFlags;
    vec4 u_UvU;
    vec4 u_UvV;
    vec4 u_TexParams;
    vec4 u_Fog;
    vec4 u_FogColor;
    vec4 u_AmpParams;
    vec4 u_AmpBase;
    vec4 u_AmpLightColor[3];
    vec4 u_AmpLightVec[3];
    Mat3x4 u_WorldFromLocal;
};
uniform sampler2D u_Texture;
varying vec4 v_Color;
varying vec2 v_TexCoord;
varying float v_Depth;
varying float v_Fog;
`;

    public override vert = `
layout(location = ${FrequencyProgram.a_Position}) in vec3 a_Position;
layout(location = ${FrequencyProgram.a_Normal}) in vec3 a_Normal;
layout(location = ${FrequencyProgram.a_Color}) in vec4 a_Color;
layout(location = ${FrequencyProgram.a_TexCoord}) in vec2 a_TexCoord;

vec4 AmpLight() {
    vec4 V = a_Color;
    float t_Program = u_AmpParams.y;
    if (t_Program == ${AmpProgram.Unlit}.0) {
        return V;
    }
    vec4 B = u_AmpBase;
    bool vertBase = u_AmpParams.z > 0.0, vertLight = u_AmpParams.w > 0.0;
    if (t_Program == ${AmpProgram.Ambient}.0) {
        return min(vertBase ? B * V : B, vec4(1.0));
    }
    vec3 D = vec3(0.0);
    if (t_Program == ${AmpProgram.Directional}.0) {
        vec3 n = (UnpackMatrix(u_WorldFromLocal) * vec4(a_Normal, 0.0)).xyz;
        for (int i = 0; i < 3; i++) {
            D += u_AmpLightColor[i].rgb * max(0.0, dot(n, u_AmpLightVec[i].xyz));
        }
    } else {
        vec3 d = u_AmpLightVec[0].xyz - a_Position;
        float t = dot(a_Normal, d), len2 = dot(d, d), range = u_AmpLightVec[0].w;
        if (t > 0.0 && len2 <= range * range) {
            float len = sqrt(len2);
            D = u_AmpLightColor[0].rgb * t * (1.0 / len - 1.0 / range);
        }
    }
    vec3 rgb;
    if (!vertBase && !vertLight) {
        rgb = B.rgb + D;
    } else if (vertBase && !vertLight) {
        rgb = B.rgb * V.rgb + D;
    } else if (!vertBase && vertLight) {
        rgb = B.rgb + D * V.rgb;
    } else {
        rgb = (B.rgb + D) * V.rgb;
    }
    float a = vertBase ? B.a * V.a : B.a;
    return min(vec4(rgb, a), vec4(1.0));
}

vec4 Light() {
    if (u_AmpParams.x > 0.0) {
        return AmpLight();
    }
    float t_Kind = u_LightVec.w;
    vec4 vc = a_Color;
    if (t_Kind == ${LightKind.Unlit}.0) {
        return clamp(vc, 0.0, 1.0);
    }
    if (t_Kind == ${LightKind.Constant}.0) {
        return u_MatEmissive;
    }
    vec3 E = u_VertFlags.x > 0.0 ? vc.rgb : u_MatEmissive.rgb;
    vec3 A = (u_VertFlags.y > 0.0 ? vc.rgb : u_MatAmbient.rgb) * u_LightAmbient.rgb;
    vec3 D = (u_VertFlags.z > 0.0 ? vc.rgb : u_MatDiffuse.rgb) * u_LightDiffuse.rgb;
    float alpha = u_VertFlags.w > 0.0 ? vc.a : u_MatDiffuse.a;
    vec3 rgb = E;
    if (t_Kind == ${LightKind.Directional}.0) {
        float ndl = dot(a_Normal, u_LightVec.xyz);
        rgb = E + A + (ndl > 0.0 ? D * ndl : vec3(0.0));
    } else if (t_Kind == ${LightKind.Point}.0) {
        vec3 toL = u_LightVec.xyz - a_Position;
        float d2 = dot(toL, toL), r2 = u_LightAmbient.w * u_LightAmbient.w;
        if (d2 <= r2) {
            float atten = 1.0 - d2 / r2;
            float ndl = dot(a_Normal, toL);
            rgb = E + atten * (A + (ndl > 0.0 ? D * (ndl * ndl) / d2 : vec3(0.0)));
        }
    }
    return clamp(vec4(rgb, alpha), 0.0, 1.0);
}

void main() {
    vec3 c = UnpackMatrix(u_CamFromLocal) * vec4(a_Position, 1.0);
    float n = u_Proj.z, f = u_Proj.w;
    float w, z01;
    vec2 xy;
    if (u_Proj.x == 0.0) {
        w = 1.0;
        z01 = (c.y - n) / (f - n);
        xy = vec2(c.x * 2.0 - 1.0, sign(u_Proj.y) * (c.z * 2.0 / abs(u_Proj.y) + 1.0));
    } else {
        w = c.y;
        z01 = (f / (f - n)) * (1.0 - n / w);
        xy = vec2(c.x * u_Proj.x, c.z * u_Proj.y);
    }
    float zr = 1.0 - (mix(u_Depth.x, u_Depth.y, z01) - u_Depth.w);
    float zc = u_Depth.z > 0.0 ? zr * 2.0 - 1.0 : zr;
    gl_Position = vec4(xy, zc * w, w);
    v_Color = Light();
    v_Depth = w;
    v_Fog = u_Fog.z > 0.0 ? clamp((u_Fog.y - w) / (u_Fog.y - u_Fog.x), 0.0, 1.0) : 1.0;
    vec2 uv = a_TexCoord;
    if (u_UvU.w > 0.0) {
        uv = vec2(dot(u_UvU.xy, a_TexCoord) + u_UvU.z, dot(u_UvV.xy, a_TexCoord) + u_UvV.z);
    }
    v_TexCoord = uv;
}
`;

    public override frag = `
void main() {
    vec4 vc = v_Color;
    float t_Func = u_TexParams.x;
    vec4 c = vc;
    if (t_Func != ${TexFunc.Untextured}.0) {
        float lod = max(log2(max(v_Depth, 1e-6)) + u_Fog.w, 0.0);
        vec4 t = textureLod(SAMPLER_2D(u_Texture), v_TexCoord, floor(lod + 0.5));
        float ta = u_TexParams.w > 0.0 ? vc.a : t.a;
        if (t_Func == ${TexFunc.Modulate}.0) {
            c = vec4(t.rgb * vc.rgb * (u_TexParams.y > 0.0 ? 2.0 : 1.0), ta * vc.a);
        } else if (t_Func == ${TexFunc.Decal}.0) {
            c = vec4(t.rgb, ta);
        } else if (t_Func == ${TexFunc.Highlight}.0) {
            c = vec4(t.rgb * vc.rgb + vc.a * (128.0 / 255.0), ta + vc.a);
        } else {
            c = vec4(t.rgb * vc.rgb + vc.a * (128.0 / 255.0), ta);
        }
    }
    c.rgb = clamp(c.rgb, 0.0, 1.0);
    if (u_TexParams.z > 0.0 && c.a * 128.0 < 1.0) {
        discard;
    }
    if (u_Fog.z > 0.0) {
        c.rgb = mix(u_FogColor.rgb, c.rgb, v_Fog);
    }
    gl_FragColor = c;
}
`;
}

const stageBlendTexFunc = [
    TexFunc.Modulate,
    TexFunc.Decal,
    TexFunc.Highlight2,
    TexFunc.Modulate,
    TexFunc.Modulate,
    TexFunc.Modulate,
    TexFunc.Highlight,
    TexFunc.Modulate,
    TexFunc.Modulate,
    TexFunc.Modulate,
    TexFunc.Modulate,
    TexFunc.Modulate,
    TexFunc.Modulate,
];

const modulateMultiPass = 2;
const ampBlendSubtract = 13 as Rnd.Blend;
const zFuncAlways = 7;

function setBlend(
    mega: Partial<GfxMegaStateDescriptor>,
    blend: Rnd.Blend,
    writeAlpha: boolean,
): void {
    const B = GfxBlendFactor;
    let src = B.One;
    let dst = B.Zero;
    switch (blend) {
        case Rnd.Blend.Dest:
            src = B.Zero;
            dst = B.One;
            break;
        case Rnd.Blend.Add:
            src = B.One;
            dst = B.One;
            break;
        case Rnd.Blend.SrcAlpha:
        case Rnd.Blend.SrcAlphaCutout:
            src = B.SrcAlpha;
            dst = B.OneMinusSrcAlpha;
            break;
        case Rnd.Blend.SrcAlphaAdd:
            src = B.SrcAlpha;
            dst = B.One;
            break;
        case Rnd.Blend.InvSrcAlpha:
            src = B.OneMinusSrcAlpha;
            dst = B.SrcAlpha;
            break;
        case Rnd.Blend.DestAlpha:
            src = B.DstAlpha;
            dst = B.OneMinusDstAlpha;
            break;
        case Rnd.Blend.InvDestAlpha:
            src = B.OneMinusDstAlpha;
            dst = B.DstAlpha;
            break;
        case Rnd.Blend.SrcAlphaOpaque:
            src = B.SrcAlpha;
            dst = B.Zero;
            break;
        case ampBlendSubtract:
            src = B.One;
            dst = B.One;
            break;
        default:
            break;
    }
    setAttachmentStateSimple(mega, {
        blendMode: blend === ampBlendSubtract ? GfxBlendMode.ReverseSubtract : GfxBlendMode.Add,
        blendSrcFactor: src,
        blendDstFactor: dst,
    });
    mega.attachmentsState![0].alphaBlendState = {
        blendMode: GfxBlendMode.Add,
        blendSrcFactor: B.One,
        blendDstFactor: B.One,
    };
    if (writeAlpha) {
        mega.attachmentsState![0].channelWriteMask = GfxChannelWriteMask.AllChannels;
    }
}

function depthCompare(zFunc: number): GfxCompareMode {
    switch (zFunc) {
        case 0:
            return GfxCompareMode.Never;
        case 1:
            return GfxCompareMode.Less;
        case 2:
        case 3:
            return GfxCompareMode.LessEqual;
        case 7:
            return GfxCompareMode.Always;
        default:
            return GfxCompareMode.Never;
    }
}

interface PassState {
    blend: Rnd.Blend;
    tex: string | null;
    texFunc: TexFunc;
    doubles: boolean;
    lit: boolean;
    stage: RtMat['stages'][number] | null;
    stageData: Rnd.MatStage | null;
}

function selectPass(mat: RtMat | null, k: number): PassState {
    if (mat === null) {
        return {
            blend: Rnd.Blend.SrcAlpha,
            tex: null,
            texFunc: TexFunc.Untextured,
            doubles: false,
            lit: false,
            stage: null,
            stageData: null,
        };
    }
    const d = mat.data;
    const stage = mat.stages[k] ?? null;
    const stageData = d.stages[k] ?? null;
    const blend = k === 0 ? d.blend : stageData!.blend;
    const tex =
        stage !== null && stage.tex !== '' && stageData!.blend !== Rnd.Blend.Dest
            ? stage.tex
            : null;
    let texFunc = TexFunc.Untextured;
    if (tex !== null) {
        texFunc =
            k === 0
                ? (stageBlendTexFunc[stageData!.blend] ?? TexFunc.Modulate)
                : d.multiPass === modulateMultiPass
                  ? TexFunc.Modulate
                  : TexFunc.Decal;
    }
    const doubles = k === 0 && stageData !== null && stageData.blend === Rnd.Blend.Multiply2;
    const lit = d.enable && texFunc !== TexFunc.Decal;
    return { blend, tex, texFunc, doubles, lit, stage, stageData };
}

function fillUvXfm(d: Float32Array, o: number, pass: PassState): number {
    const sd = pass.stageData;
    const st = pass.stage;
    if (sd !== null && sd.genMode === Rnd.TexGen.Sphere) {
        o += fillVec4(d, o, 0.5, 0, 0.5, 1);
        o += fillVec4(d, o, 0, -0.5, 0.5, 1);
    } else if (sd !== null && st !== null && sd.useXfm) {
        const x = st.xfm;
        const bx = [x[0], -x[1]];
        const by = [-x[3], x[4]];
        const fu = -x[9] - 0.5;
        const fv = x[10] - 0.5;
        const tx = fu * bx[0] + fv * by[0] + 0.5;
        const ty = fu * bx[1] + fv * by[1] + 0.5;
        o += fillVec4(d, o, bx[0], by[0], tx, 1);
        o += fillVec4(d, o, bx[1], by[1], ty, 1);
    } else {
        o += fillVec4(d, o, 1, 0, 0, 0);
        o += fillVec4(d, o, 0, 1, 0, 0);
    }
    return o;
}

/** A texture whose pixels a movie rewrites. */
export interface MovieTexture {
    /** Width in pixels. */
    width: number;
    /** Height in pixels. */
    height: number;
    /** Whether the pixels changed since they were last uploaded. */
    dirty: boolean;
    /**
     * Gets the current image.
     *
     * @returns RGBA8 pixels, top row first.
     */
    pixels(): Uint8Array;
}

/** Decodes a texture's bitmap file into its mip levels, level 0 first, or null when it has none. */
export type BitmapResolver = (tex: Rnd.Tex) => Rnd.Bitmap[] | null;

/**
 * Creates a resolver for FreQuency ABitmap files.
 *
 * @param manager Resource manager whose load directories locate each bitmap.
 * @param bitmaps ABitmap file contents by normalised path.
 * @returns Resolver that decodes a texture's bitmap.
 */
export function abmResolver(
    manager: Rnd.Manager,
    bitmaps: Map<string, ArrayBufferSlice>,
): BitmapResolver {
    return (tex) => {
        if (tex.bitmap === '') {
            return null;
        }
        const dir = manager.loadDirs.get(tex.name) ?? '';
        const base = normalizePath(Rnd.generatedName(`${dir}/${tex.bitmap}`, 'abm'));
        const levels: Rnd.Bitmap[] = [];
        for (let level = 0; ; level++) {
            const data = bitmaps.get(level === 0 ? base : base.replace(/\.abm$/, `_m${level}.abm`));
            if (data === undefined) {
                break;
            }
            levels.push(Rnd.decodeAbm(data, tex.flags));
            if (!(tex.flags & Rnd.TexFlags.MipChain)) {
                break;
            }
        }
        return levels.length > 0 ? levels : null;
    };
}

interface TexEntry {
    texture: GfxTexture;
    ignoreAlpha: boolean;
    mipBias: number;
    movie: MovieTexture | null;
}

/** A scene's GPU textures, created on first use. */
export class TextureCache {
    private entries = new Map<string, TexEntry | null>();
    /** The clamped sampler, then the repeating sampler. */
    public mipSamplers: GfxSampler[];

    constructor(
        private device: GfxDevice,
        cache: GfxRenderCache,
        private manager: Rnd.Manager,
        private resolveBitmaps: BitmapResolver,
        private movies: Map<string, MovieTexture>,
    ) {
        const make = (wrap: GfxWrapMode) =>
            cache.createSampler({
                wrapS: wrap,
                wrapT: wrap,
                minFilter: GfxTexFilterMode.Bilinear,
                magFilter: GfxTexFilterMode.Bilinear,
                mipFilter: GfxMipFilterMode.Nearest,
                minLOD: 0,
                maxLOD: 100,
            });
        this.mipSamplers = [make(GfxWrapMode.Clamp), make(GfxWrapMode.Repeat)];
    }

    /**
     * Looks up the GPU texture for a texture, after uploading any new movie frame.
     *
     * @param name Texture resource name.
     * @returns Cached texture entry, or null for an unknown or empty texture.
     */
    public get(name: string): TexEntry | null {
        let e = this.entries.get(name);
        if (e === undefined) {
            e = this.create(name);
            this.entries.set(name, e);
        }
        if (e !== null && e.movie !== null && e.movie.dirty) {
            this.device.uploadTextureData(e.texture, 0, [e.movie.pixels()]);
            e.movie.dirty = false;
        }
        return e;
    }

    /**
     * Decodes the top mip level of a bitmap-backed texture.
     *
     * @param name Texture resource name.
     * @returns Level 0 bitmap, or null for an unknown texture or one without a bitmap.
     */
    public bitmap(name: string): Rnd.Bitmap | null {
        const tex = this.manager.find<Rnd.Tex>(name, 'Tex');
        return tex !== null ? (this.resolveBitmaps(tex)?.[0] ?? null) : null;
    }

    private create(name: string): TexEntry | null {
        const tex = this.manager.find<Rnd.Tex>(name, 'Tex');
        if (tex === null) {
            return null;
        }
        const movie = this.movies.get(name);
        if (movie !== undefined) {
            const texture = this.device.createTexture(
                makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, movie.width, movie.height, 1),
            );
            movie.dirty = true;
            return { texture, ignoreAlpha: false, mipBias: tex.mipSelect / 16, movie };
        }
        const levels = this.resolveBitmaps(tex);
        if (levels === null) {
            return null;
        }
        const texture = this.device.createTexture(
            makeTextureDescriptor2D(
                GfxFormat.U8_RGBA_NORM,
                levels[0].width,
                levels[0].height,
                levels.length,
            ),
        );
        this.device.uploadTextureData(
            texture,
            0,
            levels.map((l) => l.rgba),
        );
        const rgb24Bpp = 24;
        return {
            texture,
            ignoreAlpha: tex.bpp === rgb24Bpp,
            mipBias: tex.mipSelect / 16,
            movie: null,
        };
    }

    /**
     * Replaces the movie sources, recreating the textures that showed a movie.
     *
     * @param movies Movie textures by texture name.
     */
    public setMovies(movies: Map<string, MovieTexture>): void {
        for (const [name, e] of this.entries) {
            if (e === null || e.movie === null) {
                continue;
            }
            this.device.destroyTexture(e.texture);
            this.entries.delete(name);
        }
        this.movies = movies;
    }

    /** Destroys the GPU textures. */
    public destroy(): void {
        for (const e of this.entries.values()) {
            if (e !== null) {
                this.device.destroyTexture(e.texture);
            }
        }
    }
}

/**
 * Creates a list as tall as its items, scrolling once it passes the usual list height.
 *
 * @returns New empty list.
 */
export function createFittedSelect(): UI.SingleSelect {
    const select = new UI.SingleSelect();
    select.setHeight('');
    (select.elem.firstElementChild as HTMLElement).style.maxHeight = '200px';
    select.elem.style.marginBottom = '12px';
    return select;
}

/**
 * Resolves `.` and `..` components of a slash-separated path.
 *
 * @param path Path to normalise.
 * @returns Path without empty, `.`, or `..` components or a leading slash.
 */
export function normalizePath(path: string): string {
    const out: string[] = [];
    for (const c of path.split('/')) {
        if (c === '..') {
            out.pop();
        } else if (c !== '.' && c !== '') {
            out.push(c);
        }
    }
    return out.join('/');
}

interface GpuGeometry {
    version: number;
    vertexBuffer: GfxBuffer;
    indexBuffers: { buffer: GfxBuffer; count: number }[];
    edgeBuffer: { buffer: GfxBuffer; count: number } | null;
}

class GeometryCache {
    private entries = new Map<Geometry, GpuGeometry>();

    constructor(private device: GfxDevice) {}

    public get(g: Geometry): GpuGeometry {
        let e = this.entries.get(g);
        const bytes = new Uint8Array(g.verts.buffer, g.verts.byteOffset, g.verts.byteLength);
        if (e === undefined) {
            const vertexBuffer = this.device.createBuffer(
                Math.max(bytes.byteLength, 4),
                GfxBufferUsage.Vertex,
                GfxBufferFrequencyHint.Dynamic,
            );
            this.device.uploadBufferData(vertexBuffer, 0, bytes);
            const indexBuffers = g.faces.map((f) => ({
                buffer: createBufferFromData(
                    this.device,
                    GfxBufferUsage.Index,
                    GfxBufferFrequencyHint.Static,
                    padIndices(f).buffer as ArrayBuffer,
                ),
                count: f.length,
            }));
            const edgeBuffer =
                g.edges.length > 0
                    ? {
                          buffer: createBufferFromData(
                              this.device,
                              GfxBufferUsage.Index,
                              GfxBufferFrequencyHint.Static,
                              padIndices(g.edges).buffer as ArrayBuffer,
                          ),
                          count: g.edges.length,
                      }
                    : null;
            e = { version: g.version, vertexBuffer, indexBuffers, edgeBuffer };
            this.entries.set(g, e);
        } else if (e.version !== g.version) {
            this.device.uploadBufferData(e.vertexBuffer, 0, bytes);
            e.version = g.version;
        }
        return e;
    }

    public destroy(): void {
        for (const e of this.entries.values()) {
            this.device.destroyBuffer(e.vertexBuffer);
            for (const ib of e.indexBuffers) {
                this.device.destroyBuffer(ib.buffer);
            }
            if (e.edgeBuffer !== null) {
                this.device.destroyBuffer(e.edgeBuffer.buffer);
            }
        }
    }
}

function padIndices(a: Uint16Array): Uint16Array {
    const out = new Uint16Array(Math.max(2, a.length + (a.length & 1)));
    out.set(a);
    return out;
}

const freeCameraSpeedMult = 1 / 150;

/** Converts the games' Z-up world to noclip's Y-up world. */
export const engineToNoclip = mat4.fromValues(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1);
const glCamToEngineCam = mat4.fromValues(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);

/**
 * Expands a 4x3 transform to a column-major 4x4 matrix.
 *
 * @param m Transform to expand.
 * @param out Receives the matrix; a new matrix when omitted.
 * @returns `out`.
 */
export function matrix43ToMat4(m: Matrix43, out = mat4.create()): mat4 {
    mat4.set(
        out,
        m[0],
        m[1],
        m[2],
        0,
        m[3],
        m[4],
        m[5],
        0,
        m[6],
        m[7],
        m[8],
        0,
        m[9],
        m[10],
        m[11],
        1,
    );
    return out;
}

/**
 * Computes the noclip camera world matrix that views the scene from a game camera.
 *
 * @param out Receives the noclip camera world matrix.
 * @param camWorld Game camera world transform.
 */
export function noclipCameraFromEngine(out: mat4, camWorld: Matrix43): void {
    const e = matrix43ToMat4(camWorld);
    mat4.mul(out, engineToNoclip, e);
    mat4.mul(out, out, glCamToEngineCam);
}

function objectSpace(xfm: mat4, x: number, y: number, z: number, point: boolean, out: vec3): void {
    if (point) {
        x -= xfm[12];
        y -= xfm[13];
        z -= xfm[14];
    }
    vec3.set(
        out,
        xfm[0] * x + xfm[1] * y + xfm[2] * z,
        xfm[4] * x + xfm[5] * y + xfm[6] * z,
        xfm[8] * x + xfm[9] * y + xfm[10] * z,
    );
}

function targetBinding(tex: string, wrap: number): string {
    return `target:${wrap}:${tex}`;
}

const televisionYRatio = 0.75;

/** A scene the renderer draws. */
export interface FrequencyScene {
    /**
     * Advances the scene.
     *
     * @param viewerInput Viewer state for the frame, with time in milliseconds.
     * @returns Draws for the frame.
     */
    update(viewerInput: ViewerRenderInput): DrawContext;
    /**
     * Gets the colour the frame is cleared to.
     *
     * @returns RGBA clear colour.
     */
    clearColor(): Float32Array;
    /**
     * Gets the camera the viewer follows.
     *
     * @returns Camera state, or null when there is no game camera.
     */
    followCamera(): CamState | null;
    /**
     * Gets where the free camera starts, when it differs from the followed camera's first pose.
     *
     * @returns Camera state, or null to start from the followed camera.
     */
    startCamera?(): CamState | null;
    /** The free camera's speed relative to noclip's default. */
    cameraSpeedMult?: number;
    /**
     * Tells the scene whether the viewer flies freely instead of following the game camera.
     *
     * @param free True when the viewer flies freely.
     */
    setFreeCamera?(free: boolean): void;
    /**
     * Releases the scene's resources.
     *
     * @param device Device that created the resources.
     */
    destroy(device: GfxDevice): void;
}

const scratchMat = mat4.create();
const scratchView = mat4.create();
const scratchLocal = mat4.create();
const scratchInv = mat4.create();
const scratchVec = vec3.create();

/** A scene option stored in share links. */
export interface SharedOption {
    /**
     * Gets the current value.
     *
     * @returns Value from 0 to 255.
     */
    get(): number;
    /**
     * Applies a value from a share link and shows it in the panel.
     *
     * @param value Value from 0 to 255.
     */
    set(value: number): void;
}

/** Draws a FreQuency or Amplitude scene with the PS2 pipeline. */
export class FrequencyRenderer implements SceneGfx {
    /** Called when an option changes, to update the share link. */
    public onstatechanged?: () => void;
    /** Options stored in share links, in a fixed order. */
    protected sharedOptions: SharedOption[] = [];
    private followCheckbox: UI.Checkbox | null = null;
    /** The noclip render helper. */
    public renderHelper: GfxRenderHelper;
    /** The scene's textures. */
    public textures: TextureCache;
    private program: GfxProgram;
    private inputLayout: GfxInputLayout;
    private geometry: GeometryCache;
    private cache: GfxRenderCache;
    private renderInstList = new GfxRenderInstList(null);
    private whiteTexture: GfxTexture;
    private spriteBuffer: GfxBuffer | null = null;
    private spriteIndexBuffer: GfxBuffer | null = null;
    private spriteCapacity = 0;
    /** Whether the view follows the game's camera. */
    public followGameCamera = false;
    private freeCameraPlaced = false;
    private clipNearZNegOne: boolean;
    private targetFlipY: boolean;
    private currentSphere: Float32Array | null = null;
    private engine: Rnd.Engine;
    private frameTargets = new Set<string>();
    private targetLists = new Map<string, GfxRenderInstList>();

    constructor(
        device: GfxDevice,
        /** The scene being drawn. */
        public scene: FrequencyScene,
        manager: Rnd.Manager,
        bitmaps: BitmapResolver,
        movies: Map<string, MovieTexture>,
    ) {
        this.sharedOptions.push({
            get: () => (this.followGameCamera ? 1 : 0),
            set: (v) => {
                this.followGameCamera = v !== 0;
                this.followCheckbox?.setChecked(this.followGameCamera);
            },
        });
        this.renderHelper = new GfxRenderHelper(device);
        const cache = this.renderHelper.renderCache;
        this.program = cache.createProgram(new FrequencyProgram());
        const stride = Rnd.meshVertexFloats * 4;
        this.inputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: FrequencyProgram.a_Position,
                    format: GfxFormat.F32_RGB,
                    bufferByteOffset: 0,
                    bufferIndex: 0,
                },
                {
                    location: FrequencyProgram.a_Normal,
                    format: GfxFormat.F32_RGB,
                    bufferByteOffset: 12,
                    bufferIndex: 0,
                },
                {
                    location: FrequencyProgram.a_Color,
                    format: GfxFormat.F32_RGBA,
                    bufferByteOffset: 24,
                    bufferIndex: 0,
                },
                {
                    location: FrequencyProgram.a_TexCoord,
                    format: GfxFormat.F32_RG,
                    bufferByteOffset: 40,
                    bufferIndex: 0,
                },
            ],
            vertexBufferDescriptors: [
                { byteStride: stride, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
            indexBufferFormat: GfxFormat.U16_R,
        });
        this.cache = cache;
        this.geometry = new GeometryCache(device);
        this.textures = new TextureCache(device, cache, manager, bitmaps, movies);
        this.engine = manager.engine;
        this.whiteTexture = device.createTexture(
            makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 1, 1, 1),
        );
        device.uploadTextureData(this.whiteTexture, 0, [Uint8Array.of(255, 255, 255, 255)]);
        this.clipNearZNegOne =
            device.queryVendorInfo().clipSpaceNearZ === GfxClipSpaceNearZ.NegativeOne;
        this.targetFlipY = device.queryVendorInfo().viewportOrigin === GfxViewportOrigin.LowerLeft;
    }

    /**
     * Swaps in a rebuilt scene, releasing the previous scene's GPU resources.
     *
     * @param device Device for the new caches.
     * @param scene Rebuilt scene; the renderer takes ownership.
     * @param manager Resource manager of the rebuilt scene.
     * @param bitmaps Bitmap resolver for the rebuilt scene's textures.
     * @param movies Movie textures by texture name.
     */
    public replaceScene(
        device: GfxDevice,
        scene: FrequencyScene,
        manager: Rnd.Manager,
        bitmaps: BitmapResolver,
        movies: Map<string, MovieTexture>,
    ): void {
        this.geometry.destroy();
        this.textures.destroy();
        this.scene.destroy(device);
        this.scene = scene;
        this.geometry = new GeometryCache(device);
        this.textures = new TextureCache(device, this.cache, manager, bitmaps, movies);
        this.engine = manager.engine;
    }

    /**
     * Creates the "Follow game camera" checkbox, synchronised with share links.
     *
     * @returns New checkbox.
     */
    protected createFollowCheckbox(): UI.Checkbox {
        const box = new UI.Checkbox('Follow game camera', this.followGameCamera);
        box.onchanged = () => {
            this.followGameCamera = box.checked;
            this.onstatechanged?.();
        };
        this.followCheckbox = box;
        return box;
    }

    /**
     * Writes the shared options after the camera in a share link.
     *
     * @param dst Share link buffer.
     * @param offs Byte offset to start writing at.
     * @returns Byte offset after the last written option.
     */
    public serializeSaveState(dst: ArrayBuffer, offs: number): number {
        const view = new DataView(dst);
        view.setUint8(offs++, this.sharedOptions.length);
        for (const o of this.sharedOptions) {
            view.setUint8(offs++, o.get());
        }
        return offs;
    }

    /**
     * Applies a share link's options and retains the camera position the link set.
     *
     * @param src Share link bytes after the camera, starting with the option count.
     */
    public deserializeSaveState(src: ArrayBufferSlice): void {
        const view = src.createDataView();
        const count = Math.min(view.getUint8(0), this.sharedOptions.length, src.byteLength - 1);
        for (let i = 0; i < count; i++) {
            this.sharedOptions[i].set(view.getUint8(1 + i));
        }
        this.freeCameraPlaced = true;
    }

    /**
     * Scales the free camera's speed to the games' units.
     *
     * @param c Camera controller to adjust.
     */
    public adjustCameraController(c: CameraController): void {
        c.setSceneMoveSpeedMult(this.scene.cameraSpeedMult ?? freeCameraSpeedMult);
    }

    private freeCameraWorld(viewerInput: ViewerRenderInput): Matrix43 {
        const m = mat4.mul(scratchView, viewerInput.camera.viewMatrix, engineToNoclip);
        mat4.mul(m, glCamToEngineCam, m);
        mat4.invert(m, m);
        return Float32Array.of(
            m[0],
            m[1],
            m[2],
            m[4],
            m[5],
            m[6],
            m[8],
            m[9],
            m[10],
            m[12],
            m[13],
            m[14],
        );
    }

    private viewFromWorld(cam: CamState, viewerInput: ViewerRenderInput, out: mat4): void {
        if (this.followGameCamera || cam.fixedToScreen) {
            mat4.invert(out, matrix43ToMat4(cam.world, scratchInv));
        } else {
            mat4.mul(out, viewerInput.camera.viewMatrix, engineToNoclip);
            mat4.mul(out, glCamToEngineCam, out);
        }
    }

    private fillCommon(
        d: Float32Array,
        o: number,
        cam: CamState,
        local: mat4,
        viewerInput: ViewerRenderInput,
        depthBias: number,
    ): number {
        this.viewFromWorld(cam, viewerInput, scratchView);
        mat4.mul(scratchMat, scratchView, local);
        o += fillMatrix4x3(d, o, scratchMat);
        let sx = 1 / Math.tan(cam.fov / 2);
        const canvasRatio =
            cam.target !== undefined
                ? cam.target.height / cam.target.width
                : viewerInput.backbufferHeight / viewerInput.backbufferWidth;
        const aspect = (canvasRatio * cam.screenRect[3]) / cam.screenRect[2];
        let sy = sx / aspect;
        if (cam.fov === 0) {
            sx = 0;
            sy = aspect;
        } else if (cam.target === undefined) {
            sy = sx / ((televisionYRatio * cam.screenRect[3]) / cam.screenRect[2]);
            sx = sy * canvasRatio;
        }
        const near = Math.max(cam.near, cam.far / 1000);
        if (cam.target !== undefined && this.targetFlipY) {
            sy = -sy;
        }
        o += fillVec4(d, o, sx, sy, near, cam.far);
        o += fillVec4(d, o, cam.zRange[0], cam.zRange[1], this.clipNearZNegOne ? 1 : 0, depthBias);
        return o;
    }

    private pushMesh(cmd: MeshDraw, viewerInput: ViewerRenderInput): void {
        const gpu = this.geometry.get(cmd.geometry);
        const ib = gpu.indexBuffers[Math.min(cmd.lod, gpu.indexBuffers.length - 1)];
        matrix43ToMat4(cmd.xfm, scratchLocal);
        this.currentSphere = cmd.sphere;
        const light = this.selectLight(cmd);
        const passCount =
            ib.count === 0 ? 0 : cmd.mat !== null ? Math.max(1, cmd.mat.stages.length) : 1;
        for (let k = 0; k < passCount; k++) {
            const pass = selectPass(cmd.mat, k);
            const inst = this.renderHelper.renderInstManager.newRenderInst();
            inst.setVertexInput(this.inputLayout, [{ buffer: gpu.vertexBuffer, byteOffset: 0 }], {
                buffer: ib.buffer,
                byteOffset: 0,
            });
            inst.setDrawCount(ib.count);
            const mega: Partial<GfxMegaStateDescriptor> = makeMegaState({
                cullMode: GfxCullMode.None,
            });
            setBlend(mega, pass.blend, cmd.cam.target !== undefined);
            if (k === 0) {
                mega.depthWrite =
                    cmd.zMode === Rnd.ZMode.ZReadWrite || cmd.zMode === Rnd.ZMode.WReadWrite;
                mega.depthCompare =
                    cmd.zMode === Rnd.ZMode.None ? GfxCompareMode.Always : depthCompare(cmd.zFunc);
            } else {
                mega.depthWrite = false;
                mega.depthCompare =
                    cmd.zMode === Rnd.ZMode.None || cmd.zFunc === zFuncAlways
                        ? GfxCompareMode.Always
                        : GfxCompareMode.LessEqual;
            }
            if (this.targetsSkipDepth(cmd.cam)) {
                mega.depthWrite = false;
                mega.depthCompare = GfxCompareMode.Always;
            }
            mega.depthCompare = reverseDepthForCompareMode(mega.depthCompare!);
            inst.setMegaStateFlags(mega);
            this.fillPass(
                inst,
                cmd.cam,
                cmd.env,
                viewerInput,
                pass,
                cmd.mat,
                cmd.multiMesh ? (pass.lit ? 'none' : 'unlit') : light,
                !cmd.multiMesh,
                0,
            );
            this.renderHelper.renderInstManager.submitRenderInst(inst);
        }
        if (gpu.edgeBuffer !== null) {
            this.pushEdges(cmd, gpu, viewerInput);
        }
    }

    private pushEdges(cmd: MeshDraw, gpu: GpuGeometry, viewerInput: ViewerRenderInput): void {
        const eb = gpu.edgeBuffer!;
        const inst = this.renderHelper.renderInstManager.newRenderInst();
        inst.setPrimitiveTopology(GfxPrimitiveTopology.Lines);
        inst.setVertexInput(this.inputLayout, [{ buffer: gpu.vertexBuffer, byteOffset: 0 }], {
            buffer: eb.buffer,
            byteOffset: 0,
        });
        inst.setDrawCount(eb.count);
        const mega: Partial<GfxMegaStateDescriptor> = makeMegaState({
            cullMode: GfxCullMode.None,
            depthWrite: false,
        });
        setBlend(mega, Rnd.Blend.SrcAlpha, cmd.cam.target !== undefined);
        const edgeAlways =
            cmd.zMode === Rnd.ZMode.None ||
            cmd.zFunc === zFuncAlways ||
            this.targetsSkipDepth(cmd.cam);
        mega.depthCompare = reverseDepthForCompareMode(
            edgeAlways ? GfxCompareMode.Always : GfxCompareMode.LessEqual,
        );
        inst.setMegaStateFlags(mega);
        let color = cmd.mat !== null ? cmd.mat.specular : Float32Array.of(1, 1, 1, 1);
        if (cmd.mat?.data.amp !== undefined) {
            const c = color;
            color = Float32Array.of(
                ...[0, 1, 2].map((i) => (Math.round(c[i] * 255) & 0xff) / 255),
                Math.min(1, (Math.round(c[3] * 128) & 0xff) / 128),
            );
        } else {
            color = Float32Array.of(color[0], color[1], color[2], 1);
        }
        const edgeDepthBias = (0.0005 * (cmd.cam.zRange[1] - cmd.cam.zRange[0])) / 2;
        const pass: PassState = {
            blend: Rnd.Blend.SrcAlpha,
            tex: null,
            texFunc: TexFunc.Untextured,
            doubles: false,
            lit: false,
            stage: null,
            stageData: null,
        };
        this.fillPass(
            inst,
            cmd.cam,
            cmd.env,
            viewerInput,
            pass,
            null,
            'constant',
            true,
            edgeDepthBias,
            color,
        );
        this.renderHelper.renderInstManager.submitRenderInst(inst);
    }

    private targetsSkipDepth(cam: CamState): boolean {
        return this.engine === 'frequency' && cam.target !== undefined;
    }

    private selectLight(cmd: MeshDraw): Rnd.LightType | 'none' {
        return cmd.env.lights.length > 0 ? cmd.env.lights[0].type : 'none';
    }

    private fillPass(
        inst: GfxRenderInst,
        cam: CamState,
        env: EnvState,
        viewerInput: ViewerRenderInput,
        pass: PassState,
        mat: RtMat | null,
        lightMode: Rnd.LightType | 'none' | 'unlit' | 'constant',
        fogAllowed: boolean,
        depthBias: number,
        constantColor?: Float32Array,
    ): void {
        const words = 4 * 3 + 4 * 14 + 4 * 8 + 4 * 3;
        const d = inst.allocateUniformBufferF32(FrequencyProgram.ub_DrawParams, words);
        let o = this.fillCommon(d, 0, cam, scratchLocal, viewerInput, depthBias);

        let kind = LightKind.Unlit;
        let lightVec = [0, 0, 0];
        let ambient = [0, 0, 0];
        let diffuse = [0, 0, 0];
        let range = 0;
        if (lightMode === 'constant') {
            kind = LightKind.Constant;
        } else if (pass.lit) {
            kind = LightKind.None;
            const lights = lightMode === 'none' ? [] : env.lights;
            const sph = this.currentSphere;
            const reaches = (x: LightState) => {
                if (sph === null || sph[3] === 0) {
                    return true;
                }
                objectSpace(scratchLocal, x.world[9], x.world[10], x.world[11], true, scratchVec);
                return (
                    Math.hypot(
                        scratchVec[0] - sph[0],
                        scratchVec[1] - sph[1],
                        scratchVec[2] - sph[2],
                    ) <=
                    x.range + sph[3]
                );
            };
            const l =
                lights.find((x) => x.type === Rnd.LightType.Directional) ??
                lights.find((x) => x.type === Rnd.LightType.Point && reaches(x));
            if (l !== undefined) {
                if (l.type === Rnd.LightType.Directional) {
                    objectSpace(
                        scratchLocal,
                        -l.world[3],
                        -l.world[4],
                        -l.world[5],
                        false,
                        scratchVec,
                    );
                    kind = LightKind.Directional;
                } else {
                    objectSpace(
                        scratchLocal,
                        l.world[9],
                        l.world[10],
                        l.world[11],
                        true,
                        scratchVec,
                    );
                    kind = LightKind.Point;
                    range = l.range;
                }
                lightVec = [scratchVec[0], scratchVec[1], scratchVec[2]];
                ambient = [l.ambient[0], l.ambient[1], l.ambient[2]];
                diffuse = [l.diffuse[0], l.diffuse[1], l.diffuse[2]];
            }
        }
        o += fillVec4(d, o, lightVec[0], lightVec[1], lightVec[2], kind);
        o += fillVec4(d, o, ambient[0], ambient[1], ambient[2], range);
        o += fillVec4(d, o, diffuse[0], diffuse[1], diffuse[2], 1);
        const emissive = constantColor ?? mat?.emissive ?? Float32Array.of(0, 0, 0, 1);
        o += fillVec4v(d, o, emissive);
        o += fillVec4v(d, o, mat?.ambient ?? Float32Array.of(0, 0, 0, 1));
        o += fillVec4v(d, o, mat?.diffuse ?? Float32Array.of(1, 1, 1, 1));
        const md = mat?.data;
        o += fillVec4(
            d,
            o,
            md?.vertEmissive ? 1 : 0,
            md?.vertAmbient ? 1 : 0,
            md?.vertDiffuse ? 1 : 0,
            md?.vertAlpha ? 1 : 0,
        );
        o = fillUvXfm(d, o, pass);

        const isTarget = pass.tex !== null && this.frameTargets.has(pass.tex);
        const tex = pass.tex !== null && !isTarget ? this.textures.get(pass.tex) : null;
        const texFunc = tex !== null || isTarget ? pass.texFunc : TexFunc.Untextured;
        const cutout = pass.blend === Rnd.Blend.SrcAlphaCutout ? 1 : 0;
        o += fillVec4(d, o, texFunc, pass.doubles ? 1 : 0, cutout, tex?.ignoreAlpha ? 1 : 0);
        const fog = fogAllowed && env.fog;
        o += fillVec4(d, o, env.fogStart, env.fogEnd, fog ? 1 : 0, tex?.mipBias ?? 0);
        o += fillVec4v(d, o, env.fogColor);
        o = this.fillAmpLighting(d, o, env, pass, mat, lightMode);

        const mapping = new TextureMapping();
        const wrapRepeat = pass.stageData === null || pass.stageData.wrap !== Rnd.TexWrap.Clamp;
        if (isTarget) {
            mapping.lateBinding = targetBinding(pass.tex!, wrapRepeat ? 1 : 0);
        } else {
            mapping.gfxTexture = tex?.texture ?? this.whiteTexture;
            mapping.gfxSampler = this.textures.mipSamplers[wrapRepeat ? 1 : 0];
        }
        inst.setSamplerBindingsFromTextureMappings([mapping]);
    }

    private fillAmpLighting(
        d: Float32Array,
        o: number,
        env: EnvState,
        pass: PassState,
        mat: RtMat | null,
        lightMode: Rnd.LightType | 'none' | 'unlit' | 'constant',
    ): number {
        const amp = mat?.data.amp;
        if (amp === undefined || lightMode === 'constant') {
            o += fillVec4(d, o, 0, 0, 0, 0);
            return o + 4 * 7 + 12;
        }
        const colors = [new Float32Array(4), new Float32Array(4), new Float32Array(4)];
        const vecs = [new Float32Array(4), new Float32Array(4), new Float32Array(4)];
        const point = env.lights.find((l) => l.type === Rnd.LightType.Point);
        const dirs = env.lights
            .filter((l) => l.type === Rnd.LightType.Directional)
            .slice(0, ampMaxDirectionalLights);
        const envProgram =
            point !== undefined
                ? AmpProgram.Point
                : dirs.length > 0
                  ? AmpProgram.Directional
                  : AmpProgram.Ambient;
        const base = new Float32Array(4);
        let program = pass.lit ? envProgram : AmpProgram.Unlit;
        if (amp.vertBase) {
            if (amp.baseAmbient) {
                base.set([env.ambient[0], env.ambient[1], env.ambient[2], 1]);
            } else if (program === AmpProgram.Ambient) {
                program = AmpProgram.Unlit;
            } else {
                base.set([1, 1, 1, 1]);
            }
        } else {
            for (let c = 0; c < 4; c++) {
                base[c] = mat!.diffuse[c] * (amp.baseAmbient && c < 3 ? env.ambient[c] : 1);
            }
        }
        if (program !== AmpProgram.Unlit && lightMode === 'none') {
            program = AmpProgram.Ambient;
        }
        if (program === AmpProgram.Point) {
            const l = point!;
            objectSpace(scratchLocal, l.world[9], l.world[10], l.world[11], true, scratchVec);
            vecs[0].set([scratchVec[0], scratchVec[1], scratchVec[2], l.range]);
            const sph = this.currentSphere;
            if (sph !== null && sph[3] !== 0) {
                const dist2 =
                    (scratchVec[0] - sph[0]) ** 2 +
                    (scratchVec[1] - sph[1]) ** 2 +
                    (scratchVec[2] - sph[2]) ** 2;
                if ((l.range + sph[3]) ** 2 < dist2) {
                    program = AmpProgram.Ambient;
                }
            }
        }
        const used =
            program === AmpProgram.Point
                ? [point!]
                : program === AmpProgram.Directional
                  ? dirs
                  : [];
        used.forEach((l, i) => {
            for (let c = 0; c < 3; c++) {
                colors[i][c] = amp.vertLight ? l.diffuse[c] : mat!.ambient[c] * l.diffuse[c];
            }
        });
        if (program === AmpProgram.Directional) {
            dirs.forEach((l, i) => {
                const len = Math.hypot(l.world[3], l.world[4], l.world[5]) || 1;
                vecs[i].set([-l.world[3] / len, -l.world[4] / len, -l.world[5] / len, 0]);
            });
        }
        o += fillVec4(d, o, 1, program, amp.vertBase ? 1 : 0, amp.vertLight ? 1 : 0);
        o += fillVec4v(d, o, base);
        for (let i = 0; i < 3; i++) {
            o += fillVec4v(d, o, colors[i]);
        }
        for (let i = 0; i < 3; i++) {
            o += fillVec4v(d, o, vecs[i]);
        }
        o += fillMatrix4x3(d, o, scratchLocal);
        return o;
    }

    private pushSprites(
        device: GfxDevice,
        cmd: SpriteDraw,
        base: number,
        viewerInput: ViewerRenderInput,
    ): void {
        const passCount = cmd.mat !== null ? Math.max(1, cmd.mat.stages.length) : 1;
        mat4.identity(scratchLocal);
        for (let k = 0; k < passCount; k++) {
            const pass = selectPass(cmd.mat, k);
            pass.lit = false;
            const inst = this.renderHelper.renderInstManager.newRenderInst();
            inst.setVertexInput(
                this.inputLayout,
                [{ buffer: this.spriteBuffer!, byteOffset: base * 4 * Rnd.meshVertexFloats * 4 }],
                { buffer: this.spriteIndexBuffer!, byteOffset: 0 },
            );
            inst.setDrawCount(cmd.count * 6);
            const mega: Partial<GfxMegaStateDescriptor> = makeMegaState({
                cullMode: GfxCullMode.None,
                depthWrite: false,
            });
            setBlend(mega, pass.blend, cmd.cam.target !== undefined);
            mega.depthCompare = reverseDepthForCompareMode(
                cmd.readZ ? GfxCompareMode.Less : GfxCompareMode.Always,
            );
            inst.setMegaStateFlags(mega);
            this.fillPass(
                inst,
                cmd.cam,
                {
                    lights: [],
                    ambient: Float32Array.of(0, 0, 0, 1),
                    fog: false,
                    fogStart: 0,
                    fogEnd: 1,
                    fogColor: Float32Array.of(0, 0, 0, 1),
                },
                viewerInput,
                pass,
                cmd.mat,
                'unlit',
                false,
                0,
            );
            this.renderHelper.renderInstManager.submitRenderInst(inst);
        }
    }

    private buildSprites(device: GfxDevice, sprites: SpriteDraw[]): number[] {
        const total = sprites.reduce((n, s) => n + s.count, 0);
        if (total === 0) {
            return [];
        }
        if (total > this.spriteCapacity) {
            if (this.spriteBuffer !== null) {
                device.destroyBuffer(this.spriteBuffer);
                device.destroyBuffer(this.spriteIndexBuffer!);
            }
            this.spriteCapacity = Math.max(total, this.spriteCapacity * 2, 256);
            this.spriteBuffer = device.createBuffer(
                this.spriteCapacity * 4 * Rnd.meshVertexFloats * 4,
                GfxBufferUsage.Vertex,
                GfxBufferFrequencyHint.Dynamic,
            );
            const idx = new Uint16Array(this.spriteCapacity * 6);
            for (let i = 0; i < this.spriteCapacity; i++) {
                idx.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 2, i * 4 + 1, i * 4 + 3], i * 6);
            }
            this.spriteIndexBuffer = createBufferFromData(
                device,
                GfxBufferUsage.Index,
                GfxBufferFrequencyHint.Static,
                idx.buffer,
            );
        }
        const v = new Float32Array(total * 4 * Rnd.meshVertexFloats);
        const bases: number[] = [];
        let n = 0;
        for (const s of sprites) {
            bases.push(n);
            const cw = s.cam.world;
            for (let i = 0; i < s.count; i++, n++) {
                const half = s.sizes[i] / 2;
                for (let corner = 0; corner < 4; corner++) {
                    const cu = corner & 1;
                    const cv = corner >> 1;
                    const sr = (cu ? 1 : -1) * half;
                    const su = (cv ? -1 : 1) * half;
                    const o = (n * 4 + corner) * Rnd.meshVertexFloats;
                    for (let c = 0; c < 3; c++) {
                        v[o + c] = s.positions[i * 3 + c] + cw[c] * sr + cw[6 + c] * su;
                    }
                    v.set(s.colors.subarray(i * 4, i * 4 + 4), o + 6);
                    v[o + 10] = cu;
                    v[o + 11] = cv;
                }
            }
        }
        device.uploadBufferData(this.spriteBuffer!, 0, new Uint8Array(v.buffer));
        return bases;
    }

    private submitCommands(
        device: GfxDevice,
        commands: DrawCommand[],
        spriteBases: Map<SpriteDraw, number>,
        viewerInput: ViewerRenderInput,
    ): void {
        for (const cmd of commands) {
            if (cmd.kind === 'mesh') {
                this.pushMesh(cmd, viewerInput);
            } else if (cmd.count > 0) {
                this.pushSprites(device, cmd, spriteBases.get(cmd)!, viewerInput);
            }
        }
    }

    private prepareToRender(device: GfxDevice, viewerInput: ViewerRenderInput): DrawContext {
        this.scene.setFreeCamera?.(!this.followGameCamera);
        setScreenRatio(viewerInput.backbufferHeight / viewerInput.backbufferWidth);
        setFreeCameraWorld(
            this.followGameCamera || !this.freeCameraPlaced
                ? null
                : this.freeCameraWorld(viewerInput),
        );
        const ctx = this.scene.update(viewerInput);
        const follow = this.scene.followCamera();
        const placed = this.followGameCamera
            ? follow
            : !this.freeCameraPlaced
              ? (this.scene.startCamera?.() ?? follow)
              : null;
        if (placed !== null) {
            noclipCameraFromEngine(viewerInput.camera.worldMatrix, placed.world);
            viewerInput.camera.worldMatrixUpdated();
            this.freeCameraPlaced = true;
        }
        this.frameTargets = new Set(ctx.targets.keys());

        const template = this.renderHelper.pushTemplateRenderInst();
        template.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
        template.setGfxProgram(this.program);
        const allCommands = [...[...ctx.targets.values()].flat(), ...ctx.mainCommands];
        const sprites = allCommands.filter(
            (c): c is SpriteDraw => c.kind === 'sprites' && c.count > 0,
        );
        const bases = this.buildSprites(device, sprites);
        const spriteBases = new Map(sprites.map((sp, i) => [sp, bases[i]]));
        this.targetLists.clear();
        for (const [name, commands] of ctx.targets) {
            const list = new GfxRenderInstList(null);
            this.targetLists.set(name, list);
            this.renderHelper.renderInstManager.setCurrentList(list);
            this.submitCommands(device, commands, spriteBases, viewerInput);
        }
        this.renderHelper.renderInstManager.setCurrentList(this.renderInstList);
        this.submitCommands(device, ctx.mainCommands, spriteBases, viewerInput);
        this.renderHelper.renderInstManager.popTemplate();
        this.renderHelper.prepareToRender();
        return ctx;
    }

    /**
     * Renders a frame.
     *
     * @param device Device to render with.
     * @param viewerInput Camera, time, and output target for the frame.
     */
    public render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        const ctx = this.prepareToRender(device, viewerInput);
        const builder = this.renderHelper.renderGraph.newGraphBuilder();

        const targetTextures: { name: string; id: GfxrResolveTextureID }[] = [];
        for (const [name, list] of this.targetLists) {
            const cam = ctx.targets.get(name)!.find((c) => c.cam.target !== undefined)?.cam.target;
            if (cam === undefined) {
                continue;
            }
            const color = new GfxrRenderTargetDescription(GfxFormat.U8_RGBA_RT);
            color.setDimensions(cam.width, cam.height, 1);
            color.clearColor = { r: 0, g: 0, b: 0, a: 0 };
            const depth = new GfxrRenderTargetDescription(GfxFormat.D32F);
            depth.setDimensions(cam.width, cam.height, 1);
            depth.clearDepth = reverseDepthForClearValue(1.0);
            const colorId = builder.createRenderTargetID(color, `Target ${name}`);
            const depthId = builder.createRenderTargetID(depth, `Target ${name} Depth`);
            builder.pushPass((pass) => {
                pass.setDebugName(`Target ${name}`);
                pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, colorId);
                pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, depthId);
                pass.exec((passRenderer) =>
                    list.drawOnPassRenderer(this.renderHelper.renderCache, passRenderer),
                );
            });
            targetTextures.push({ name, id: builder.resolveRenderTarget(colorId) });
        }

        const cc = this.scene.clearColor();
        const clear = makeAttachmentClearDescriptor({ r: cc[0], g: cc[1], b: cc[2], a: 1 });
        const mainColorDesc = makeBackbufferDescSimple(
            GfxrAttachmentSlot.Color0,
            viewerInput,
            clear,
        );
        const mainDepthDesc = makeBackbufferDescSimple(
            GfxrAttachmentSlot.DepthStencil,
            viewerInput,
            clear,
        );
        const mainColorTargetID = builder.createRenderTargetID(mainColorDesc, 'Main Color');
        const mainDepthTargetID = builder.createRenderTargetID(mainDepthDesc, 'Main Depth');
        builder.pushPass((pass) => {
            pass.setDebugName('Main');
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, mainColorTargetID);
            pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, mainDepthTargetID);
            for (const t of targetTextures) {
                pass.attachResolveTexture(t.id);
            }
            pass.exec((passRenderer, scope) => {
                for (const t of targetTextures) {
                    const texture = scope.getResolveTextureForID(t.id);
                    for (const wrap of [0, 1]) {
                        this.renderInstList.resolveLateSamplerBinding(targetBinding(t.name, wrap), {
                            gfxTexture: texture,
                            gfxSampler: this.textures.mipSamplers[wrap],
                            lateBinding: undefined,
                        });
                    }
                }
                this.renderInstList.drawOnPassRenderer(this.renderHelper.renderCache, passRenderer);
            });
        });
        this.renderHelper.antialiasingSupport.pushPasses(builder, viewerInput, mainColorTargetID);
        builder.resolveRenderTargetToExternalTexture(
            mainColorTargetID,
            viewerInput.onscreenTexture,
        );
        builder.execute();
        this.renderInstList.reset();
        for (const list of this.targetLists.values()) {
            list.reset();
        }
    }

    /**
     * Releases all resources.
     *
     * @param device Device that created the resources.
     */
    public destroy(device: GfxDevice): void {
        this.geometry.destroy();
        this.textures.destroy();
        device.destroyTexture(this.whiteTexture);
        if (this.spriteBuffer !== null) {
            device.destroyBuffer(this.spriteBuffer);
            device.destroyBuffer(this.spriteIndexBuffer!);
        }
        this.scene.destroy(device);
        this.renderHelper.destroy();
    }
}
