import { mat4, ReadonlyMat4, vec3, vec4 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { AABB, Frustum, Plane } from '../Geometry.js';
import {
    CameraController,
    computeViewMatrixSkybox,
    computeViewSpaceDepthFromWorldSpacePoint,
} from '../Camera.js';
import { createBufferFromData } from '../gfx/helpers/BufferHelpers.js';
import {
    fullscreenMegaState,
    setAttachmentStateSimple,
} from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import {
    makeBackbufferDescSimple,
    standardFullClearRenderPassDescriptor,
} from '../gfx/helpers/RenderGraphHelpers.js';
import { fillMatrix4x4, fillVec4 } from '../gfx/helpers/UniformBufferHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxBuffer,
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxCullMode,
    GfxFrontFaceMode,
    GfxDevice,
    GfxFormat,
    GfxInputLayout,
    GfxMipFilterMode,
    GfxProgram,
    GfxSampler,
    GfxSamplerFormatKind,
    GfxTextureDimension,
    GfxTexFilterMode,
    GfxTexture,
    GfxVertexBufferFrequency,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import { GfxrAttachmentSlot } from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import { GfxRenderInstList } from '../gfx/render/GfxRenderInstManager.js';
import { DeviceProgram } from '../Program.js';
import { GlobalSaveManager, SaveStateLocation } from '../SaveManager.js';
import { SaveStateSerializer } from '../SaveState.js';
import { SceneContext, SceneDesc, SceneGroup } from '../SceneBase.js';
import { SceneGfx, ViewerRenderInput, Texture as ViewerTexture } from '../viewer.js';
import * as UI from '../ui.js';
import {
    terrainHeight,
    junctionRoadPieces,
    t14DirtRoadJoin,
    TERRAIN_SPACING as SAMPLE,
    TERRAIN_HEIGHT_SCALE as VSCALE,
} from './RoadSurface.js';
import { roadLighting } from './RoadLighting.js';
import { missionLight, parseMSN, MSN, ZMAP_DIM } from './MSN.js';
import {
    I76Texture,
    makeTexture,
    makeShadedTerrain,
    indicesToTexture,
    paletteLightLevels,
    parseACT,
} from './Texture.js';
import {
    buildModels,
    BuiltMesh,
    HeadlightMesh,
    decodeIndexedTexture,
    decodeTexture,
    GraphicsFiles,
    loadStartCameras,
} from './Models.js';
import { terrainPatches, terrainRow } from './Terrain.js';

const pathBase = `Interstate76`;
const anisoSetting = 'Interstate76AnisotropicFiltering';
const fullTerrainSetting = 'Interstate76FullResolutionTerrain';

const ZONE_DIM = 128;
const ZONE_BYTES = 0x8000;
const CELL_WORLD = 640;
const HEIGHT_MASK = 0x0fff;
const TEXTURE_WORLD = 8 * SAMPLE;

const WORLD_SCALE = 100;
const scratchClipFromScaledWorld = mat4.create();
const scratchGameView = mat4.create(),
    scratchGameClip = mat4.create();
const scratchSkyClip = mat4.create(),
    scratchProjection = mat4.create();
const flipX = vec3.fromValues(-1, 1, 1);
const gameToViewer = mat4.fromScaling(mat4.create(), flipX);

const lightDepthShader = `
float lightDepthFactor(float depth) {
    return clamp(0.74958265 + depth * 0.000417362, 0.75, 1.0);
}
`;

const terrainBindingLayout = { numSamplers: 5, numUniformBuffers: 1 };
const shadedTerrainBindingLayout = {
    ...terrainBindingLayout,
    samplerEntries: Array.from({ length: 5 }, () => ({
        dimension: GfxTextureDimension.n2DArray,
        formatKind: GfxSamplerFormatKind.Float,
    })),
};

/** Shades full-resolution terrain grids and adaptive terrain patches. */
class TerrainProgram extends DeviceProgram {
    /** Vertex attribute location for position. */
    public static a_Position = 0;
    /** Vertex attribute location for texture coordinates. */
    public static a_TexCoord = 1;
    /** Vertex attribute location for the terrain slope along X. */
    public static a_SlopeX = 2;
    /** Vertex attribute location for patch texture, lighting and queue depths. */
    public static a_PatchDepth = 3;
    /** Uniform buffer binding for scene transforms and draw parameters. */
    public static ub_SceneParams = 0;

    /** Transforms grid or patch vertices and calculates terrain brightness and texture depth. */
    public override vert = `
#ifdef FULL_RESOLUTION
layout(location = 0) in vec2 a_HeightSlope;
#else
layout(location = ${TerrainProgram.a_Position}) in vec3 a_Position;
layout(location = ${TerrainProgram.a_TexCoord}) in vec2 a_TexCoord;
layout(location = ${TerrainProgram.a_SlopeX}) in float a_SlopeX;
layout(location = ${TerrainProgram.a_PatchDepth}) in vec3 a_PatchDepth;
#endif
out vec2 v_TexCoord;
#ifdef PALETTED
out vec3 v_Position;
out vec3 v_SunDepth;
#else
out float v_Shade;
#endif
#ifdef FULL_RESOLUTION
out float v_ViewDepth;
#else
flat out float v_QueueDepth;
#endif
out float v_TextureDepth;
${lightDepthShader}
void main() {
#ifdef FULL_RESOLUTION
    vec2 grid = vec2(gl_VertexID % ${ZONE_DIM + 1}, gl_VertexID / ${ZONE_DIM + 1});
    vec2 xz = u_Zone.xy + grid * ${SAMPLE.toFixed(1)};
    vec3 position = vec3(xz.x, a_HeightSlope.x, xz.y);
    float depth = dot(u_Depth, vec4(position, 1.0));
    float lightDepth = depth, slope = a_HeightSlope.y;
    v_ViewDepth = depth;
    v_TexCoord = grid / 8.0;
    v_TextureDepth = 0.0;
#else
    vec3 position = a_Position;
    v_TexCoord = a_TexCoord;
    float depth = dot(u_Depth, vec4(position, 1.0));
    float slope = a_SlopeX;
    v_QueueDepth = a_PatchDepth.z;
    v_TextureDepth = a_PatchDepth.x / u_Params.z;
    float lightDepth = a_PatchDepth.y;
#endif
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(position, 1.0);
#ifdef PALETTED
    v_Position = position;
    v_SunDepth = vec3(u_TerrainLight.xy, lightDepth);
#else
    float diffuse = max(0.0, u_TerrainLight.y - slope * u_TerrainLight.x);
    int level = int(roundEven(clamp(diffuse * lightDepthFactor(depth), 0.0, 1.0) * 31.0));
    float shade = u_TerrainLight.z > 0.0 ? u_LightLevels[level / 4][level % 4] : 0.808122;
    v_Shade = shade * gl_Position.w;
#endif
}
`;

    /**
     * Selects the terrain geometry and color paths.
     * @param paletted Whether terrain colors come from light-table texture layers.
     * @param fullResolution Whether to use the full-resolution terrain grid.
     */
    constructor(paletted: boolean, fullResolution = false) {
        super();
        const sampler = paletted ? '2DArray' : '2D';
        const sample = (i: number) =>
            paletted
                ? `textureLod(SAMPLER_2DArray(u_Level${i}), vec3(v_TexCoord, row), 0.0)`
                : `textureGrad(SAMPLER_2D(u_Level${i}), v_TexCoord, dx, dy)`;
        this.both =
            (paletted ? 'precision highp float;\nprecision highp sampler2DArray;\n' : '') +
            Array.from(
                { length: 5 },
                (_, i) => `layout(binding = ${i}) uniform sampler${sampler} u_Level${i};`,
            ).join('\n') +
            '\n';
        this.both += `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_SceneParams {
    Mat4x4 u_ClipFromWorld;
    vec4 u_Params;
    vec4 u_Depth;
    vec4 u_LightLevels[8];
    vec4 u_TerrainLight;
#ifdef FULL_RESOLUTION
    vec4 u_Zone;
    vec4 u_ProjectionDepth;
#endif
};
`;
        this.maxSamplerBinding = 4;
        this.setDefineBool('PALETTED', paletted);
        this.setDefineBool('FULL_RESOLUTION', fullResolution);
        this.frag = `
in vec2 v_TexCoord;
#ifdef PALETTED
in vec3 v_Position;
in vec3 v_SunDepth;
${lightDepthShader}
#else
in float v_Shade;
#endif
#ifdef FULL_RESOLUTION
in float v_ViewDepth;
#else
flat in float v_QueueDepth;
#endif
in float v_TextureDepth;
void main() {
#ifdef FULL_RESOLUTION
    float z = -max(u_Zone.z, (v_ViewDepth + 0.5) * ${WORLD_SCALE.toFixed(1)});
    gl_FragDepth = clamp((u_ProjectionDepth.x * z + u_ProjectionDepth.y)
        / (u_ProjectionDepth.z * z + u_ProjectionDepth.w), 0.0, 1.0);
#else
    gl_FragDepth = v_QueueDepth;
#endif
#ifdef PALETTED
    vec3 normal = normalize(cross(dFdx(v_Position), dFdy(v_Position)));
    normal *= sign(normal.y);
    float diffuse = clamp(dot(normal.xy, v_SunDepth.xy) * lightDepthFactor(v_SunDepth.z), 0.0, 1.0);
    float row = floor(roundEven((1.0 - diffuse) * 8064.0) / 256.0);
#else
    vec2 dx = dFdx(v_TexCoord), dy = dFdy(v_TexCoord);
#endif
    vec4 t_Color;
    if (v_TextureDepth <= 1.0) {
        t_Color = ${sample(0)};
    } else if (v_TextureDepth <= 2.0) {
        t_Color = ${sample(1)};
    } else if (v_TextureDepth <= 4.0) {
        t_Color = ${sample(2)};
    } else if (v_TextureDepth <= 8.0) {
        t_Color = ${sample(3)};
    } else {
        t_Color = ${sample(4)};
    }
#ifdef PALETTED
    gl_FragColor = t_Color;
#else
    gl_FragColor = vec4(t_Color.rgb * (v_Shade * gl_FragCoord.w), 1.0);
#endif
}
`;
    }
}

/** Draws the cloud layer above the terrain. */
class SkyProgram extends DeviceProgram {
    /** Highest texture sampler binding reserved by the program. */
    public override maxSamplerBinding = 0;
    /** Uniform buffer binding for the sky transform and sky parameters. */
    public static ub_SkyParams = 0;

    /** Positions the cloud layer and computes cloud texture coordinates and brightness. */
    public override vert = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_SkyParams {
    Mat4x4 u_ClipFromSky;
    vec4 u_CloudParams;
};
out vec2 v_TexCoord;
flat out float v_CloudLight;
void main() {
    const ivec2 corners[6] = ivec2[6](ivec2(0, 0), ivec2(1, 0), ivec2(1, 1),
                                       ivec2(0, 0), ivec2(1, 1), ivec2(0, 1));
    int face = int(uint(gl_VertexID) / 6u);
    ivec2 grid = ivec2(face / 8, face % 8) + corners[gl_VertexID % 6];
    float latitude = float(grid.x) * 0.3926990817;
    float azimuth = float(grid.y % 8) * 0.7853981634;
    vec2 horizontal = sin(latitude) * vec2(cos(azimuth), sin(azimuth));
    vec3 position = vec3(6000.0 * horizontal.x, 6000.0 * cos(latitude) - 5400.0,
        6000.0 * horizontal.y);
    gl_Position = UnpackMatrix(u_ClipFromSky) * vec4(position, 1.0);
    gl_Position.z = 0.5 * gl_Position.w;
    v_TexCoord = 2.0 + 4.0 * horizontal + u_CloudParams.xy;
    v_CloudLight = u_CloudParams.z;
}
`;

    /** Modulates the cloud texture by cloud brightness. */
    public override frag = `
layout(location = 0) uniform sampler2D u_Cloud;
in vec2 v_TexCoord;
flat in float v_CloudLight;
void main() {
    gl_FragColor = vec4(texture(SAMPLER_2D(u_Cloud), v_TexCoord).rgb * v_CloudLight, 1.0);
}
`;
}

const shadowState = setAttachmentStateSimple(
    { depthWrite: false, polygonOffset: true, cullMode: GfxCullMode.None },
    {
        blendMode: GfxBlendMode.Add,
        blendSrcFactor: GfxBlendFactor.SrcAlpha,
        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
    },
);

/** Draws projected model shadows with per-vertex opacity. */
class ShadowProgram extends DeviceProgram {
    /** Transform and shadow color uniforms shared by both shader stages. */
    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Shadow {
    Mat4x4 u_ClipFromWorld;
    vec4 u_Color;
};
`;
    /** Transforms shadow vertices and passes their opacity to the fragment stage. */
    public override vert = `
layout(location = 0) in vec4 a_PositionAlpha;
flat out float v_Alpha;
void main() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_PositionAlpha.xyz, 1.0);
    v_Alpha = a_PositionAlpha.w;
}
`;
    /** Combines uniform shadow color with interpolated opacity. */
    public override frag = `
flat in float v_Alpha;
void main() { gl_FragColor = vec4(u_Color.rgb, v_Alpha); }
`;
}

const headlightStates = [GfxBlendFactor.Dst, GfxBlendFactor.Dst, GfxBlendFactor.SrcAlpha].map(
    (blendSrcFactor) =>
        setAttachmentStateSimple(
            { depthWrite: false, cullMode: GfxCullMode.Back, frontFace: GfxFrontFaceMode.CCW },
            {
                blendMode: GfxBlendMode.Add,
                blendSrcFactor,
                blendDstFactor: GfxBlendFactor.One,
            },
        ),
);

/** Draws translucent headlight geometry. */
class HeadlightProgram extends DeviceProgram {
    /** Highest texture sampler binding reserved by the program. */
    public override maxSamplerBinding = 0;
    /** Headlight transform, mask strength and depth uniforms shared by both shader stages. */
    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Headlight {
    Mat4x4 u_ClipFromWorld;
    vec4 u_Params;
};
`;
    /** Transforms headlight vertices and passes texture coordinates to the fragment stage. */
    public override vert = `
layout(location = 0) in vec3 a_Position;
layout(location = 1) in vec2 a_UV;
out vec2 v_UV;
void main() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Position, 1.0);
    v_UV = a_UV;
}
`;
    /** Samples the headlight texture and applies the beam opacity. */
    public override frag = `
layout(location = 0) uniform sampler2D u_Mask;
in vec2 v_UV;
void main() {
    vec3 color = mix(vec3(1.0), texture(SAMPLER_2D(u_Mask), v_UV).rgb, u_Params.x);
    gl_FragColor = vec4(color, 30.0 / 255.0);
    gl_FragDepth = u_Params.y;
}
`;
}

function queueWindowDepth(
    camera: ViewerRenderInput['camera'],
    gameDepth: number,
    bucketOffset: number,
): number {
    const depth = Math.fround(gameDepth),
        rounded = Math.round(depth);
    const bucket = rounded & 1 && rounded - depth === 0.5 ? rounded - 1 : rounded;
    const z = -Math.max(camera.near, (bucket + bucketOffset) * WORLD_SCALE),
        p = camera.projectionMatrix;
    const ndc = (p[10] * z + p[14]) / (p[11] * z + p[15]);
    return Math.min(1, Math.max(0, (ndc - camera.clipSpaceNearZ) / (1 - camera.clipSpaceNearZ)));
}

/** Shades road surfaces with depth-dependent lighting. */
class RoadProgram extends DeviceProgram {
    /** Vertex attribute location for position. */
    public static a_Position = 0;
    /** Vertex attribute location for texture coordinates. */
    public static a_TexCoord = 1;
    /** Maximum number of clipped polygon corners available for road lighting. */
    public static maxCorners = 16;

    /**
     * Selects the road shading path.
     * @param paletted Whether to sample road colors from a palette and light table.
     */
    constructor(paletted: boolean) {
        super();
        this.setDefineBool('PALETTED', paletted);
        if (paletted) {
            this.both += 'layout(binding = 1) uniform sampler2D u_LightTable;\n';
        }
        this.maxSamplerBinding = paletted ? 1 : 0;
    }

    /** Road transform, lighting and texture declarations shared by both shader stages. */
    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Road {
    Mat4x4 u_ClipFromWorld;
    vec4 u_LightParams;
    vec4 u_Queue;
    vec4 u_Corners[${RoadProgram.maxCorners}];
};
layout(binding = 0) uniform sampler2D u_Atlas;
`;
    /** Projects road geometry and computes depth-dependent vertex brightness. */
    public override vert = `
layout(location = ${RoadProgram.a_Position}) in vec3 a_Position;
layout(location = ${RoadProgram.a_TexCoord}) in vec2 a_TexCoord;
out vec2 v_TexCoord;
#ifdef PALETTED
out float v_Light;
${lightDepthShader}
#endif
void main() {
    mat4 clip = UnpackMatrix(u_ClipFromWorld);
    gl_Position = clip * vec4(a_Position, 1.0);
    v_TexCoord = a_TexCoord;
#ifdef PALETTED
    float depth = dot(u_LightParams, vec4(a_Position, 1.0));
    v_Light = clamp(u_Queue.y * lightDepthFactor(depth), 0.0, 1.0) * gl_Position.w;
#endif
}
`;
    /** Samples the road surface and shades it using the clipped polygon's light values. */
    public override frag = `
in vec2 v_TexCoord;
#ifdef PALETTED
in float v_Light;
#else
float cross2(vec2 a, vec2 b) { return a.x * b.y - a.y * b.x; }
float shadeRoad() {
    if (u_LightParams.w == 0.0) {
        return u_LightParams.z;
    }
    vec2 screen = gl_FragCoord.xy;
#if !GFX_VIEWPORT_ORIGIN_TL()
    screen.y = 2.0 * u_LightParams.y - screen.y;
#endif
    vec4 a = u_Corners[0];
    for (int i = 2; i < int(u_LightParams.w); i++) {
        vec4 b = u_Corners[i - 1], c = u_Corners[i];
        vec2 ab = b.xy - a.xy, ac = c.xy - a.xy, ap = screen - a.xy;
        float area = cross2(ab, ac);
        if (area == 0.0) {
            continue;
        }
        vec2 weights = vec2(cross2(ap, ac), cross2(ab, ap)) / area;
        if (all(greaterThanEqual(weights, vec2(-0.00001))) && weights.x + weights.y <= 1.00001) {
            return a.w + dot(weights, vec2(b.w, c.w) - a.w);
        }
    }
    return a.w;
}
#endif
void main() {
    gl_FragDepth = u_Queue.x;
#ifdef PALETTED
    float intensity = clamp(v_Light * gl_FragCoord.w, 0.0, 1.0);
    float row = floor(roundEven((1.0 - intensity) * 8064.0) / 256.0);
    int index = int(round(texture(SAMPLER_2D(u_Atlas), v_TexCoord).r * 255.0));
    if (index == 255) {
        discard;
    }
    gl_FragColor = vec4(texelFetch(TEXTURE(u_LightTable), ivec2(index, int(row)), 0).rgb, 1.0);
#else
    vec4 color = texture(SAMPLER_2D(u_Atlas), v_TexCoord);
    if (color.a < 0.5) {
        discard;
    }
    vec3 rgb = color.rgb / color.a * shadeRoad();
    gl_FragColor = vec4(roundEven(rgb * 255.0) / 255.0, 1.0);
#endif
}
`;
}

/** Draws models with atlas textures, material tint and animated frames. */
class TexturedObjectProgram extends DeviceProgram {
    /** Highest texture sampler binding reserved by the program. */
    public override maxSamplerBinding = 0;
    /** Vertex attribute location for position. */
    public static a_Position = 0;
    /** Vertex attribute location for texture coordinates. */
    public static a_TexCoord = 1;
    /** Vertex attribute location for model color modulation. */
    public static a_Tint = 2;
    /** Vertex attribute location for the texture rectangle within the model atlas. */
    public static a_AtlasRect = 3;
    /** Vertex attribute location for atlas frame width, frame count and playback rate. */
    public static a_Animation = 4;
    /** Vertex attribute location for model surface brightness. */
    public static a_Light = 5;
    /** Uniform buffer binding for scene transforms and draw parameters. */
    public static ub_SceneParams = 0;

    /** Projects model vertices and selects the atlas frame and light level. */
    public override vert = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_SceneParams {
    Mat4x4 u_ClipFromWorld;
    vec4 u_Time;
    vec4 u_Depth;
    vec4 u_LightLevels[8];
};
layout(location = ${TexturedObjectProgram.a_Position}) in vec3 a_Position;
layout(location = ${TexturedObjectProgram.a_TexCoord}) in vec2 a_TexCoord;
layout(location = ${TexturedObjectProgram.a_Tint}) in vec4 a_Tint;
out vec2 v_TexCoord;
out vec4 v_Tint;
layout(location = ${TexturedObjectProgram.a_AtlasRect}) in vec4 a_AtlasRect;
layout(location = ${TexturedObjectProgram.a_Animation}) in vec3 a_Animation;
layout(location = ${TexturedObjectProgram.a_Light}) in float a_Light;
flat out vec4 v_AtlasRect;
flat out float v_QueueDepth;
${lightDepthShader}
void main() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Position, 1.0);
    v_QueueDepth = u_Time.w;
    v_TexCoord = a_TexCoord;
    v_Tint = a_Tint;
    float depth = dot(u_Depth, vec4(a_Position, 1.0));
    float attenuation = mix(1.0, lightDepthFactor(depth), u_Time.y);
    int level = int(roundEven(clamp(a_Light * attenuation, 0.0, 1.0) * 31.0));
    v_Tint.rgb *= u_LightLevels[level / 4][level % 4];
    v_AtlasRect = a_AtlasRect;
    v_AtlasRect.x += mod(floor(u_Time.x * a_Animation.z), a_Animation.y) * a_Animation.x;
}
`;

    /** Samples the atlas and tints visible model texels. */
    public override frag = `
layout(location = 0) uniform sampler2D u_Atlas;
in vec2 v_TexCoord;
in vec4 v_Tint;
flat in vec4 v_AtlasRect;
flat in float v_QueueDepth;
float wrapUV(float x) {
    return x >= 0.0 && x <= 1.0 ? x : fract(x);
}
void main() {
    gl_FragDepth = v_QueueDepth >= 0.0 ? v_QueueDepth : gl_FragCoord.z;
    vec2 uv = v_TexCoord;
    uv = v_AtlasRect.xy + vec2(wrapUV(uv.x), wrapUV(uv.y)) * v_AtlasRect.zw;
    vec4 t_Color = textureGrad(SAMPLER_2D(u_Atlas), uv,
        dFdx(v_TexCoord) * v_AtlasRect.zw, dFdy(v_TexCoord) * v_AtlasRect.zw);
    if (v_Tint.a > 0.5) {
        if (t_Color.a < 0.5) {
            discard;
        }
        t_Color.rgb /= t_Color.a;
    }
    gl_FragColor = vec4(t_Color.rgb * v_Tint.rgb, 1.0);
}
`;
}

/** Draws the panoramic horizon behind terrain. */
class HorizonProgram extends DeviceProgram {
    /** Uniform buffer binding for the horizon transform. */
    public static ub_Params = 0;

    /** Transforms the horizon band and computes panorama coordinates. */
    public override vert = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Params {
    Mat4x4 u_ClipFromHorizon;
};
layout(location = 0) uniform sampler2D u_Horizon;
out vec2 v_TexCoord;
void main() {
    const vec2 corners[6] = vec2[6](vec2(0, 0), vec2(0, 1), vec2(1, 1),
                                     vec2(0, 0), vec2(1, 1), vec2(1, 0));
    int face = int(uint(gl_VertexID) / 6u);
    vec2 corner = corners[gl_VertexID % 6];
    float azimuth = (float(face) + corner.x) * 0.3926990817;
    vec3 pos = vec3(6000.0 * sin(azimuth), 1170.54187 * corner.y, 6000.0 * cos(azimuth));
    gl_Position = UnpackMatrix(u_ClipFromHorizon) * vec4(pos, 1.0);
    gl_Position.z = 0.5 * gl_Position.w;
    v_TexCoord = vec2((float(face) + mix(1.0 / 128.0, 127.0 / 128.0, corner.x)) / 16.0, corner.y);
}
`;

    /** Samples the panorama and discards transparent texels. */
    public override frag = `
layout(location = 0) uniform sampler2D u_Horizon;
in vec2 v_TexCoord;
void main() {
    float halfTexel = 0.5 / float(textureSize(SAMPLER_2D(u_Horizon), 0).y);
    vec2 uv = vec2(v_TexCoord.x, clamp(v_TexCoord.y, halfTexel, 1.0 - halfTexel));
    vec4 c = texture(SAMPLER_2D(u_Horizon), uv);
    if (c.a < 0.5) {
        discard;
    }
    gl_FragColor = vec4(c.rgb / c.a, 1.0);
}
`;
}

interface PlacedZone {
    cx: number;
    cy: number;
    bounds: AABB;
    cells?: GfxBuffer;
    start: number;
    count: number;
}

function terrainSampler(
    ter: Uint16Array,
    msn: MSN,
    mask = HEIGHT_MASK,
): (gx: number, gz: number) => number {
    return (gx, gz) => {
        const zmapCx = gx >> 7,
            zmapCz = gz >> 7;
        if (zmapCx < 0 || zmapCz < 0 || zmapCx >= ZMAP_DIM || zmapCz >= ZMAP_DIM) {
            return 0;
        }
        const z = msn.zmap[zmapCz * ZMAP_DIM + zmapCx];
        if (z === 0xff || z >= msn.zoneCount) {
            return 0;
        }
        return ter[z * (ZONE_BYTES / 2) + (gz & 127) * ZONE_DIM + (gx & 127)] & mask;
    };
}

interface SimpleMesh {
    vertexBuffer: GfxBuffer;
    indexBuffer: GfxBuffer;
    indexCount: number;
    inputLayout: GfxInputLayout;
}

const ROAD_TILE_NAMES = [
    'r2anr_11',
    'r2anr_21',
    'r2anr_31',
    'r2anr_41',
    'r2anr_51',
    'r2anr_61',
    'r2anr_71',
    'r2anr_81',
    'r2anr_91',
    'r2anr_01',
    'r2ayr_11',
    'r2ayr_21',
    'r2ayr_31',
    'r2ayr_41',
    'r2ayr_51',
    'r2ayr_61',
    'r2ayr_71',
    'r2ayr_81',
    'r2ayr_91',
    'r2ayr_01',
    'r2dnr_17',
    'r2dnr_27',
    'r2dnr_37',
    'r2dnr_47',
    'r2dnr_57',
    'r2wnr_19',
    'r2wnr_29',
    'r2wnr_39',
    'r2wnr_49',
    'r2wnr_59',
];
const ROAD_TILES = [
    [0, 10, 1, 11, 2, 12, 3, 13, 4, 14],
    [20, 21, 22, 23, 24],
    [25, 26, 27, 28, 29],
];

interface AtlasRectS {
    x: number;
    y: number;
    w: number;
    h: number;
}

function packRoadAtlas(tiles: (I76Texture | undefined)[], indexed: boolean) {
    const PAD = 1;
    const cellW = Math.max(1, ...tiles.map((t) => (t ? t.width : 0)));
    const cellH = Math.max(1, ...tiles.map((t) => (t ? t.height : 0)));
    const cols = 8;
    const rows = Math.ceil(tiles.length / cols);
    const ATLAS_W = cols * (cellW + PAD);
    const ATLAS_H = rows * (cellH + PAD);
    const rgba = new Uint8Array(ATLAS_W * ATLAS_H * 4);
    const idx = indexed ? new Uint8Array(ATLAS_W * ATLAS_H).fill(255) : undefined;
    const rects: (AtlasRectS | undefined)[] = [];
    for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        if (t === undefined) {
            rects.push(undefined);
            continue;
        }
        const cx = (i % cols) * (cellW + PAD),
            cy = Math.floor(i / cols) * (cellH + PAD);
        for (let y = 0; y < t.height; y++) {
            const src = y * t.width,
                dst = (cy + y) * ATLAS_W + cx;
            rgba.set(t.rgba.subarray(src * 4, (src + t.width) * 4), dst * 4);
            if (idx && t.idx) {
                idx.set(t.idx.subarray(src, src + t.width), dst);
            }
        }
        rects.push({ x: cx, y: cy, w: t.width, h: t.height });
    }
    return { atlas: { width: ATLAS_W, height: ATLAS_H, rgba }, idx, rects };
}

/** Lists loaded scene textures for the viewer's texture browser. */
class I76TextureHolder implements UI.TextureListHolder {
    /** Display labels in the same order as the registered textures. */
    public textureNames: string[] = [];
    /** Optional notification callback for the viewer's texture list. */
    public onnewtextures: (() => void) | null = null;
    private textures: GfxTexture[] = [];
    /**
     * Appends a loaded texture to the scene's texture browser.
     * @param name Display label.
     * @param tex GPU texture to register. An absent texture is skipped.
     */
    public add(name: string, tex: GfxTexture | undefined): void {
        if (tex === undefined) {
            return;
        }
        this.textureNames.push(name);
        this.textures.push(tex);
    }
    /**
     * Looks up a texture by its position in the browser list.
     * @param i Zero-based index in the texture list.
     * @returns Viewer texture for the selected entry.
     */
    public getViewerTexture(i: number): Promise<ViewerTexture> {
        return Promise.resolve({ gfxTexture: this.textures[i] });
    }
}

/** Renders an Interstate '76 mission or model gallery and configures its camera. */
class I76Scene implements SceneGfx {
    private renderHelper: GfxRenderHelper;
    private renderInstList = new GfxRenderInstList();
    private program: GfxProgram;
    private zones: PlacedZone[] = [];
    private terrainCell: (gx: number, gz: number) => number;
    private terrainLayout: GfxInputLayout;
    private terrainBuffer: GfxBuffer | undefined;
    private terrainVertices = new Float32Array(0);
    private terrainCamera = new Float64Array(11).fill(NaN);
    private sceneParams = new Float32Array(60);
    private fullResolution = GlobalSaveManager.loadSetting(fullTerrainSetting, true);
    private fixedTerrain?: { program: GfxProgram; layout: GfxInputLayout; indices: GfxBuffer };
    private centerX = 0;
    private centerZ = 0;
    private skyTexture: GfxTexture;
    private skyProgram: GfxProgram;
    private headlights?: {
        buffer: GfxBuffer;
        layout: GfxInputLayout;
        program: GfxProgram;
        texture: GfxTexture;
        ranges: HeadlightMesh['ranges'];
    };
    private shadowProgram: GfxProgram;
    private shadowMesh?: {
        buffer: GfxBuffer;
        layout: GfxInputLayout;
        ranges: BuiltMesh['shadowRanges'];
        lamps: BuiltMesh['lamps'];
        color: vec3;
    };
    private texturedObjectProgram: GfxProgram;
    private roadProgram: GfxProgram;
    private skyLight: number;
    private light: ReturnType<typeof missionLight>;
    private objAtlasTex: GfxTexture | undefined;
    private objMesh:
        | {
              vertexBuffer: GfxBuffer;
              placements: BuiltMesh['placements'];
              inputLayout: GfxInputLayout;
          }
        | undefined;
    private roadMesh: SimpleMesh | undefined;
    private roadQuads: {
        center: vec3;
        corners: vec3[];
        radius: number;
        plane: Plane;
        start: number;
        count: number;
    }[] = [];
    private indexedRoad?: { atlas: GfxTexture; lightTable: GfxTexture };
    private roadAtlasTex: GfxTexture | undefined;
    private horizonProgram: GfxProgram;
    private horizonTexture: GfxTexture | undefined;
    private anisotropicFiltering = GlobalSaveManager.loadSetting(anisoSetting, true);
    private sampler: GfxSampler;
    /** Textures available in the viewer's texture browser. */
    public textureHolder = new I76TextureHolder();
    private cameraController?: CameraController;
    private startCamera?: mat4;
    private bumperCamera?: mat4;
    private gameFrustum = new Frustum();
    /** Reloads the mission with the other color mode when the viewer toggles the 8-bit option. */
    public changeAssetSet?: () => void;

    /**
     * Prepares terrain, roads, sky and model resources for rendering.
     * @param context Viewer services and graphics device.
     * @param sceneId Mission or model gallery identifier.
     * @param ter Packed terrain samples grouped by zone.
     * @param msn Mission placements, zone map and lighting.
     * @param terrainTextures Terrain textures indexed by tile.
     * @param skyTex Cloud texture for the sky.
     * @param lightLevels Brightness factors indexed by light level.
     * @param builtObjects Optional assembled model geometry and texture atlas.
     * @param horizonTex Optional panoramic horizon texture.
     * @param cameras Driver and bumper camera transforms in game coordinates.
     * @param roadTiles Road surface images for the road atlas.
     * @param overviewCamera Initial overview transform in game coordinates, updated in place.
     * @param paletted Whether to use the 8-bit asset set.
     * @param shadedTerrain Optional terrain texture arrays indexed by light level within each tile.
     * @param roadPalette Optional palette and light table for indexed road colors.
     */
    constructor(
        context: SceneContext,
        private sceneId: string,
        ter: Uint16Array,
        msn: MSN,
        private terrainTextures: GfxTexture[],
        skyTex: GfxTexture,
        private lightLevels: Float32Array,
        builtObjects: BuiltMesh | undefined,
        horizonTex: GfxTexture | undefined,
        cameras: { driver?: mat4; bumper?: mat4 },
        roadTiles: (I76Texture | undefined)[],
        private overviewCamera = mat4.create(),
        private paletted = false,
        private shadedTerrain?: GfxTexture[],
        roadPalette?: { colors: Uint8Array; lum: ArrayBufferSlice },
    ) {
        this.renderHelper = new GfxRenderHelper(context.device, context);
        const cache = this.renderHelper.renderCache;
        this.program = cache.createProgram(new TerrainProgram(!!shadedTerrain));
        this.skyProgram = cache.createProgram(new SkyProgram());
        this.shadowProgram = cache.createProgram(new ShadowProgram());
        this.roadProgram = cache.createProgram(new RoadProgram(!!roadPalette));
        this.texturedObjectProgram = cache.createProgram(new TexturedObjectProgram());
        this.horizonProgram = cache.createProgram(new HorizonProgram());
        this.horizonTexture = horizonTex;
        this.skyTexture = skyTex;
        this.light = missionLight(msn.hour);
        this.skyLight = msn.worldRefs.length && !paletted ? lightLevels[25] : 1;
        this.sampler = this.createSampler();

        const placed = this.zones;
        let minX = Infinity,
            minZ = Infinity,
            maxX = -Infinity,
            maxZ = -Infinity;
        for (let cy = 0; cy < ZMAP_DIM; cy++) {
            for (let cx = 0; cx < ZMAP_DIM; cx++) {
                const z = msn.zmap[cy * ZMAP_DIM + cx];
                if (z === 0xff || z >= msn.zoneCount) {
                    continue;
                }
                placed.push({ cx, cy, bounds: new AABB(), start: 0, count: 0 });
                minX = Math.min(minX, cx * CELL_WORLD);
                maxX = Math.max(maxX, (cx + 1) * CELL_WORLD);
                minZ = Math.min(minZ, cy * CELL_WORLD);
                maxZ = Math.max(maxZ, (cy + 1) * CELL_WORLD);
            }
        }
        if (placed.length === 0) {
            minX = minZ = 0;
            maxX = maxZ = 0;
        }
        this.centerX = (minX + maxX) / 2;
        this.centerZ = (minZ + maxZ) / 2;

        this.terrainCell = terrainSampler(ter, msn, 0xffff);
        this.terrainLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: TerrainProgram.a_Position,
                    format: GfxFormat.F32_RGB,
                    bufferIndex: 0,
                    bufferByteOffset: 0,
                },
                {
                    location: TerrainProgram.a_TexCoord,
                    format: GfxFormat.F32_RG,
                    bufferIndex: 0,
                    bufferByteOffset: 3 * 4,
                },
                {
                    location: TerrainProgram.a_SlopeX,
                    format: GfxFormat.F32_R,
                    bufferIndex: 0,
                    bufferByteOffset: 5 * 4,
                },
                {
                    location: TerrainProgram.a_PatchDepth,
                    format: GfxFormat.F32_RGB,
                    bufferIndex: 0,
                    bufferByteOffset: 6 * 4,
                },
            ],
            vertexBufferDescriptors: [
                { byteStride: 9 * 4, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
            indexBufferFormat: null,
        });
        const sampleHeight = terrainSampler(ter, msn);
        for (const { cx, cy, bounds } of placed) {
            let low = Infinity,
                high = -Infinity;
            for (let z = 0; z <= ZONE_DIM; z++) {
                for (let x = 0; x <= ZONE_DIM; x++) {
                    const h = sampleHeight(cx * ZONE_DIM + x, cy * ZONE_DIM + z);
                    low = Math.min(low, h);
                    high = Math.max(high, h);
                }
            }
            bounds.set(
                (cx * CELL_WORLD - this.centerX) * WORLD_SCALE,
                low * VSCALE * WORLD_SCALE,
                (cy * CELL_WORLD - this.centerZ) * WORLD_SCALE,
                ((cx + 1) * CELL_WORLD - this.centerX) * WORLD_SCALE,
                high * VSCALE * WORLD_SCALE,
                ((cy + 1) * CELL_WORLD - this.centerZ) * WORLD_SCALE,
            );
        }

        const startCamera = (this.startCamera = cameras.driver);
        this.bumperCamera = cameras.bumper;
        for (const camera of [startCamera, this.bumperCamera]) {
            if (!camera) {
                continue;
            }
            camera[12] = (camera[12] - this.centerX) * WORLD_SCALE;
            camera[13] *= WORLD_SCALE;
            camera[14] = (camera[14] - this.centerZ) * WORLD_SCALE;
        }

        const overviewId = sceneId === 'n35_msn' ? 'n35' : sceneId;
        const key = GlobalSaveManager.getSaveStateSlotKey(`${pathBase}/${overviewId}`, 1);
        const overview = GlobalSaveManager.loadStateFromLocation(key, SaveStateLocation.Defaults);
        if (
            overview === null ||
            !new SaveStateSerializer().deserializeSaveState(
                { cameraWorldMatrix: this.overviewCamera, sceneData: null },
                overview,
            )
        ) {
            if (startCamera && sceneId !== 'cars') {
                mat4.copy(this.overviewCamera, startCamera);
            }
        }

        this.convertSaveStateCamera(this.overviewCamera, this.overviewCamera);
        for (const camera of [startCamera, this.bumperCamera]) {
            if (camera) {
                this.convertSaveStateCamera(camera, camera);
            }
        }

        if (builtObjects !== undefined && builtObjects.verts.length > 0) {
            for (const { bounds } of builtObjects.placements) {
                vec3.scale(bounds.min, bounds.min, WORLD_SCALE);
                vec3.scale(bounds.max, bounds.max, WORLD_SCALE);
            }
            if (builtObjects.headlights) {
                const { verts, ranges, texture } = builtObjects.headlights;
                const spheres = new Set(ranges.flatMap((r) => [r.sphere, r.owner]));
                for (const sphere of spheres) {
                    vec3.scale(sphere.center, sphere.center, WORLD_SCALE);
                    sphere.radius *= WORLD_SCALE;
                }
                this.headlights = {
                    ranges,
                    texture: makeTexture(cache.device, texture),
                    program: cache.createProgram(new HeadlightProgram()),
                    buffer: createBufferFromData(
                        cache.device,
                        GfxBufferUsage.Vertex,
                        GfxBufferFrequencyHint.Static,
                        verts.buffer,
                    ),
                    layout: cache.createInputLayout({
                        vertexAttributeDescriptors: [
                            {
                                location: 0,
                                format: GfxFormat.F32_RGB,
                                bufferIndex: 0,
                                bufferByteOffset: 0,
                            },
                            {
                                location: 1,
                                format: GfxFormat.F32_RG,
                                bufferIndex: 0,
                                bufferByteOffset: 12,
                            },
                        ],
                        vertexBufferDescriptors: [
                            { byteStride: 20, frequency: GfxVertexBufferFrequency.PerVertex },
                        ],
                        indexBufferFormat: null,
                    }),
                };
                this.textureHolder.add('Headlight mask', this.headlights.texture);
            }
            if (builtObjects.shadows.length) {
                for (const range of builtObjects.shadowRanges) {
                    for (const { bounds } of [range, ...range.alternatives]) {
                        vec3.scale(bounds.min, bounds.min, WORLD_SCALE);
                        vec3.scale(bounds.max, bounds.max, WORLD_SCALE);
                    }
                    vec3.scale(range.center, range.center, WORLD_SCALE);
                }
                for (const lamp of builtObjects.lamps) {
                    vec3.scale(lamp.center, lamp.center, WORLD_SCALE);
                    lamp.radius *= WORLD_SCALE;
                }
                const color = vec3.create();
                for (let i = 0; i < 3; i++) {
                    color[i] =
                        Math.floor((builtObjects.shadowPalette[i] * lightLevels[0] * 255) / 256) /
                        255;
                }
                this.shadowMesh = {
                    color,
                    ranges: builtObjects.shadowRanges,
                    lamps: builtObjects.lamps,
                    buffer: createBufferFromData(
                        cache.device,
                        GfxBufferUsage.Vertex,
                        GfxBufferFrequencyHint.Static,
                        builtObjects.shadows.buffer,
                    ),
                    layout: cache.createInputLayout({
                        vertexAttributeDescriptors: [
                            {
                                location: 0,
                                format: GfxFormat.F32_RGBA,
                                bufferIndex: 0,
                                bufferByteOffset: 0,
                            },
                        ],
                        vertexBufferDescriptors: [
                            { byteStride: 16, frequency: GfxVertexBufferFrequency.PerVertex },
                        ],
                        indexBufferFormat: null,
                    }),
                };
            }
            this.objAtlasTex = makeTexture(cache.device, builtObjects.atlas);
            this.objMesh = {
                vertexBuffer: createBufferFromData(
                    cache.device,
                    GfxBufferUsage.Vertex,
                    GfxBufferFrequencyHint.Static,
                    builtObjects.verts.buffer,
                ),
                placements: builtObjects.placements,
                inputLayout: cache.createInputLayout({
                    vertexAttributeDescriptors: [
                        {
                            location: TexturedObjectProgram.a_Position,
                            format: GfxFormat.F32_RGB,
                            bufferIndex: 0,
                            bufferByteOffset: 0,
                        },
                        {
                            location: TexturedObjectProgram.a_TexCoord,
                            format: GfxFormat.F32_RG,
                            bufferIndex: 0,
                            bufferByteOffset: 3 * 4,
                        },
                        {
                            location: TexturedObjectProgram.a_Tint,
                            format: GfxFormat.F32_RGBA,
                            bufferIndex: 0,
                            bufferByteOffset: 5 * 4,
                        },
                        {
                            location: TexturedObjectProgram.a_AtlasRect,
                            format: GfxFormat.F32_RGBA,
                            bufferIndex: 0,
                            bufferByteOffset: 9 * 4,
                        },
                        {
                            location: TexturedObjectProgram.a_Animation,
                            format: GfxFormat.F32_RGB,
                            bufferIndex: 0,
                            bufferByteOffset: 13 * 4,
                        },
                        {
                            location: TexturedObjectProgram.a_Light,
                            format: GfxFormat.F32_R,
                            bufferIndex: 0,
                            bufferByteOffset: 16 * 4,
                        },
                    ],
                    vertexBufferDescriptors: [
                        { byteStride: 17 * 4, frequency: GfxVertexBufferFrequency.PerVertex },
                    ],
                    indexBufferFormat: null,
                }),
            };
        }
        if (roadTiles.some((t) => t !== undefined)) {
            const roadPack = packRoadAtlas(roadTiles, !!roadPalette);
            if (roadPack.idx && roadPalette) {
                const atlas = cache.device.createTexture(
                    makeTextureDescriptor2D(
                        GfxFormat.U8_R_NORM,
                        roadPack.atlas.width,
                        roadPack.atlas.height,
                        1,
                    ),
                );
                cache.device.uploadTextureData(atlas, 0, [roadPack.idx]);
                const table = roadPalette.lum.createTypedArray(Uint8Array, 0, 32 * 256);
                this.indexedRoad = {
                    atlas,
                    lightTable: makeTexture(
                        cache.device,
                        indicesToTexture(256, 32, table, roadPalette.colors),
                    ),
                };
            }
            this.roadAtlasTex = makeTexture(cache.device, roadPack.atlas);
            this.roadMesh = this.buildRoadMesh(
                cache,
                msn,
                sampleHeight,
                roadPack.rects,
                roadPack.atlas.width,
                roadPack.atlas.height,
                builtObjects?.junctionFaces ?? [],
            );
        }

        this.terrainTextures.forEach((tex, i) =>
            this.textureHolder.add(i === 0 ? 'Terrain' : `Terrain LOD ${i}`, tex),
        );
        this.textureHolder.add('Sky / Clouds', this.skyTexture);
        this.textureHolder.add('Objects atlas', this.objAtlasTex);
        this.textureHolder.add('Roads atlas', this.roadAtlasTex);
        this.textureHolder.add('Horizon', this.horizonTexture);
    }

    private createSampler(): GfxSampler {
        const aniso = !this.paletted && this.anisotropicFiltering;
        const filter = this.paletted ? GfxTexFilterMode.Point : GfxTexFilterMode.Bilinear;
        return this.renderHelper.renderCache.createSampler({
            minFilter: filter,
            magFilter: filter,
            mipFilter: aniso ? GfxMipFilterMode.Linear : GfxMipFilterMode.Nearest,
            maxAnisotropy: aniso ? 16 : 1,
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
        });
    }

    /**
     * Builds the scene's rendering and asset controls.
     * @returns Panels for the viewer sidebar.
     */
    public createPanels(): UI.Panel[] {
        const renderPanel = new UI.Panel();
        renderPanel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        renderPanel.setTitle(UI.RENDER_HACKS_ICON, 'Render Options');
        if (this.changeAssetSet) {
            const palette = new UI.Checkbox('8-bit version', this.paletted);
            palette.onchanged = this.changeAssetSet;
            renderPanel.contents.appendChild(palette.elem);
        }
        if (!this.paletted) {
            const aniso = new UI.Checkbox('Anisotropic Filtering', this.anisotropicFiltering);
            aniso.onchanged = () => {
                this.anisotropicFiltering = aniso.checked;
                this.sampler = this.createSampler();
                GlobalSaveManager.saveSetting(anisoSetting, aniso.checked);
            };
            renderPanel.contents.appendChild(aniso.elem);
        }
        if (this.sceneId !== 'cars' && this.sceneId !== 'characters') {
            const detail = new UI.Checkbox('Full-resolution terrain', this.fullResolution);
            detail.elem.title =
                'Use every terrain cell and ' +
                'the highest-resolution ground texture at all distances.';
            detail.onchanged = () => {
                this.fullResolution = detail.checked;
                GlobalSaveManager.saveSetting(fullTerrainSetting, detail.checked);
            };
            renderPanel.contents.appendChild(detail.elem);
        }
        return [renderPanel];
    }

    private buildRoadMesh(
        cache: GfxRenderCache,
        msn: MSN,
        sampleHeight: (gx: number, gz: number) => number,
        rects: (AtlasRectS | undefined)[],
        atlasW: number,
        atlasH: number,
        junctionFaces: BuiltMesh['junctionFaces'],
    ): SimpleMesh | undefined {
        const verts: number[] = [],
            idx: number[] = [];
        const stride = 5;
        const point = (x: number, z: number) =>
            vec3.fromValues(x - this.centerX, terrainHeight(sampleHeight, x, z), z - this.centerZ);
        const pieces = junctionRoadPieces(msn.roads, junctionFaces);
        if (this.sceneId === 't14') {
            const join = t14DirtRoadJoin(msn.roads);
            if (join) {
                pieces.push(join);
            }
        }
        const replaced = new Set(
            pieces.flatMap((piece) => (piece.replaces ? [piece.replaces] : [])),
        );
        for (const road of [...msn.roads, ...pieces]) {
            const tileOffset = 'tileOffset' in road ? road.tileOffset : 0;
            const tiles = ROAD_TILES[((road.material % 3) + 3) % 3];
            for (let k = 0; k + 1 < road.points.length; k++) {
                const a = road.points[k],
                    b = road.points[k + 1];
                const rect = rects[tiles[(k + tileOffset) % tiles.length]];
                if (!rect) {
                    continue;
                }
                if (!('tileOffset' in road) && (replaced.has(a) || replaced.has(b))) {
                    continue;
                }
                const corners = [
                    point(a.rx, a.rz),
                    point(a.lx, a.lz),
                    point(b.lx, b.lz),
                    point(b.rx, b.rz),
                ];
                let plane = new Plane();
                plane.setTri(corners[0], corners[1], corners[2]);
                if (plane.n[1] <= 0) {
                    const other = new Plane();
                    other.setTri(corners[0], corners[2], corners[3]);
                    if (other.n[1] > 0) {
                        plane = other;
                    }
                }
                const center = vec3.lerp(vec3.create(), corners[0], corners[2], 0.5);
                const start = idx.length;
                const base = verts.length / stride;
                for (let i = 0; i < 4; i++) {
                    verts.push(...corners[i]);
                    const u = i === 1 || i === 2 ? 1 : 0,
                        v = i >= 2 ? 1 : 0;
                    verts.push(
                        (rect.x + 0.5 + u * (rect.w - 1)) / atlasW,
                        (rect.y + 0.5 + v * (rect.h - 1)) / atlasH,
                    );
                }
                idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
                const radius = Math.max(...corners.map((c) => vec3.distance(c, center)));
                this.roadQuads.push({
                    corners,
                    radius,
                    center: vec3.scale(center, center, WORLD_SCALE),
                    plane,
                    start,
                    count: idx.length - start,
                });
            }
        }
        if (idx.length === 0) {
            return undefined;
        }
        return {
            vertexBuffer: createBufferFromData(
                cache.device,
                GfxBufferUsage.Vertex,
                GfxBufferFrequencyHint.Static,
                new Float32Array(verts).buffer,
            ),
            indexBuffer: createBufferFromData(
                cache.device,
                GfxBufferUsage.Index,
                GfxBufferFrequencyHint.Static,
                new Uint32Array(idx).buffer,
            ),
            indexCount: idx.length,
            inputLayout: cache.createInputLayout({
                vertexAttributeDescriptors: [
                    {
                        location: RoadProgram.a_Position,
                        format: GfxFormat.F32_RGB,
                        bufferIndex: 0,
                        bufferByteOffset: 0,
                    },
                    {
                        location: RoadProgram.a_TexCoord,
                        format: GfxFormat.F32_RG,
                        bufferIndex: 0,
                        bufferByteOffset: 3 * 4,
                    },
                ],
                vertexBufferDescriptors: [
                    { byteStride: stride * 4, frequency: GfxVertexBufferFrequency.PerVertex },
                ],
                indexBufferFormat: GfxFormat.U32_R,
            }),
        };
    }

    /**
     * Sets movement speed for the active mission or gallery camera.
     * @param c Controller to configure.
     */
    public adjustCameraController(c: CameraController): void {
        this.cameraController = c;
        c.setKeyMoveSpeed(60);
        c.setSceneMoveSpeedMult(this.sceneId === 'characters' ? 0.075 : 2.5);
    }

    /**
     * Copies the scene's overview camera transform.
     * @param dst Matrix to overwrite in viewer coordinates.
     */
    public getDefaultWorldMatrix(dst: mat4): void {
        mat4.copy(dst, this.overviewCamera);
    }

    /**
     * Converts a saved game-space camera transform to viewer coordinates.
     * @param dst Matrix to overwrite.
     * @param src Saved camera transform.
     */
    public convertSaveStateCamera(dst: mat4, src: ReadonlyMat4): void {
        mat4.mul(dst, gameToViewer, src);
        mat4.scale(dst, dst, flipX);
    }

    /**
     * Restores the Driver gallery camera for a five-byte saved state.
     * @param data Scene-specific saved bytes.
     */
    public deserializeSaveState(data: ArrayBufferSlice): void {
        if (this.sceneId === 'characters' && data.byteLength === 5 && this.cameraController) {
            this.getDefaultWorldMatrix(this.cameraController.camera.worldMatrix);
            this.cameraController.camera.worldMatrixUpdated();
        }
    }

    private drawFullResolutionTerrain(
        device: GfxDevice,
        camera: ViewerRenderInput['camera'],
        sceneParams: Float32Array,
    ): void {
        if (!this.fixedTerrain) {
            const cache = this.renderHelper.renderCache;
            const indices = new Uint16Array(ZONE_DIM * ZONE_DIM * 6);
            let i = 0;
            for (let z = 0; z < ZONE_DIM; z++) {
                for (let x = 0; x < ZONE_DIM; x++) {
                    const a = z * (ZONE_DIM + 1) + x,
                        c = a + ZONE_DIM + 1;
                    indices.set([a, c, c + 1, a, c + 1, a + 1], i);
                    i += 6;
                }
            }
            this.fixedTerrain = {
                program: cache.createProgram(new TerrainProgram(!!this.shadedTerrain, true)),
                layout: cache.createInputLayout({
                    vertexAttributeDescriptors: [
                        {
                            location: 0,
                            format: GfxFormat.F32_RG,
                            bufferIndex: 0,
                            bufferByteOffset: 0,
                        },
                    ],
                    vertexBufferDescriptors: [
                        { byteStride: 8, frequency: GfxVertexBufferFrequency.PerVertex },
                    ],
                    indexBufferFormat: GfxFormat.U16_R,
                }),
                indices: createBufferFromData(
                    device,
                    GfxBufferUsage.Index,
                    GfxBufferFrequencyHint.Static,
                    indices.buffer,
                ),
            };
        }
        const height = (x: number, z: number) => this.terrainCell(x, z) & HEIGHT_MASK;
        for (const zone of this.zones) {
            if (!this.gameFrustum.contains(zone.bounds)) {
                continue;
            }
            if (!zone.cells) {
                const cells = new Float32Array((ZONE_DIM + 1) ** 2 * 2);
                let i = 0;
                for (let iz = 0; iz <= ZONE_DIM; iz++) {
                    for (let ix = 0; ix <= ZONE_DIM; ix++) {
                        const x = zone.cx * ZONE_DIM + ix,
                            z = zone.cy * ZONE_DIM + iz;
                        cells[i++] = height(x, z) * VSCALE;
                        cells[i++] =
                            ((height(x + 1, z) - height(x - 1, z)) * VSCALE) / (2 * SAMPLE);
                    }
                }
                zone.cells = createBufferFromData(
                    device,
                    GfxBufferUsage.Vertex,
                    GfxBufferFrequencyHint.Static,
                    cells.buffer,
                );
            }
            const ri = this.renderHelper.renderInstManager.newRenderInst();
            ri.setGfxProgram(this.fixedTerrain.program);
            ri.setVertexInput(this.fixedTerrain.layout, [{ buffer: zone.cells }], {
                buffer: this.fixedTerrain.indices,
            });
            const ub = ri.allocateUniformBufferF32(TerrainProgram.ub_SceneParams, 68);
            ub.set(sceneParams.subarray(0, 60));
            fillVec4(
                ub,
                60,
                zone.cx * CELL_WORLD - this.centerX,
                zone.cy * CELL_WORLD - this.centerZ,
                camera.near,
            );
            const p = camera.projectionMatrix,
                nearZ = camera.clipSpaceNearZ;
            fillVec4(
                ub,
                64,
                (p[10] - nearZ * p[11]) / (1 - nearZ),
                (p[14] - nearZ * p[15]) / (1 - nearZ),
                p[11],
                p[15],
            );
            ri.setDrawCount(ZONE_DIM * ZONE_DIM * 6);
            this.renderInstList.submitRenderInst(ri);
        }
    }

    private updateTerrain(
        device: GfxDevice,
        camera: ViewerRenderInput['camera'],
        depth: Float32Array,
    ): void {
        const eyeX = Math.fround((this.centerX - camera.worldMatrix[12] / WORLD_SCALE) / SAMPLE);
        const eyeZ = Math.fround((this.centerZ + camera.worldMatrix[14] / WORLD_SCALE) / SAMPLE);
        const projectionX = camera.isOrthographic
            ? 1 / (Math.tan(camera.fovY / 2) * camera.aspect)
            : Math.abs(camera.projectionMatrix[0]);
        const proj = camera.projectionMatrix;
        const state = [eyeX, eyeZ, projectionX, ...depth, proj[10], proj[14], proj[11], proj[15]];
        if (state.every((value, i) => this.terrainCamera[i] === value)) {
            return;
        }
        this.terrainCamera.set(state);
        const height = (x: number, z: number) => this.terrainCell(x, z) & HEIGHT_MASK;
        const previousVertices = this.terrainVertices;
        const patch: number[] = [];
        let used = 0;
        for (const zone of this.zones) {
            zone.count = 0;
        }
        terrainPatches(
            this.zones,
            this.terrainCell,
            eyeX,
            eyeZ,
            projectionX,
            (zi, ring, anchor, centerHeight) => {
                const zone = this.zones[zi];
                if (!zone.count) {
                    zone.start = used / 9;
                }
                patch.length = 0;
                let nearest = Infinity,
                    origin = 0;
                const vertex = (key: number, h: number) => {
                    const gx = key % terrainRow,
                        gz = Math.floor(key / terrainRow);
                    const x = gx * SAMPLE - this.centerX,
                        y = h * VSCALE,
                        z = gz * SAMPLE - this.centerZ;
                    patch.push(
                        x,
                        y,
                        z,
                        (gx * SAMPLE) / TEXTURE_WORLD,
                        (gz * SAMPLE) / TEXTURE_WORLD,
                        ((height(gx + 1, gz) - height(gx - 1, gz)) * VSCALE) / (2 * SAMPLE),
                    );
                    const d = depth[0] * x + depth[1] * y + depth[2] * z + depth[3];
                    patch.push(d);
                    return d;
                };
                for (const key of ring) {
                    const d = vertex(key, height(key % terrainRow, Math.floor(key / terrainRow)));
                    if (key === ring[0]) {
                        origin = d;
                    }
                    nearest = Math.min(nearest, d);
                }
                let pivot = ring.indexOf(anchor);
                if (pivot < 0) {
                    pivot = ring.length;
                    vertex((ring[0] + Math.max(...ring)) / 2, centerHeight);
                }
                const required = used + ring.length * 3 * 9;
                if (required > this.terrainVertices.length) {
                    const grown = new Float32Array(2 ** Math.ceil(Math.log2(required)));
                    grown.set(this.terrainVertices);
                    this.terrainVertices = grown;
                }
                const append = (i: number, queueDepth: number) => {
                    for (let j = 0; j < 6; j++) {
                        this.terrainVertices[used++] = patch[i * 7 + j];
                    }
                    this.terrainVertices[used++] = nearest;
                    this.terrainVertices[used++] = origin;
                    this.terrainVertices[used++] = queueDepth;
                };
                for (let i = 0; i < ring.length; i++) {
                    const next = (i + 1) % ring.length;
                    if (i === pivot || next === pivot) {
                        continue;
                    }
                    const farthest = Math.max(
                        patch[pivot * 7 + 6],
                        patch[next * 7 + 6],
                        patch[i * 7 + 6],
                    );
                    const queueDepth = queueWindowDepth(camera, farthest, 0.5);
                    append(pivot, queueDepth);
                    append(next, queueDepth);
                    append(i, queueDepth);
                }
                zone.count = used / 9 - zone.start;
            },
        );
        if (used > 0) {
            if (!this.terrainBuffer || previousVertices !== this.terrainVertices) {
                if (this.terrainBuffer) {
                    device.destroyBuffer(this.terrainBuffer);
                }
                this.terrainBuffer = device.createBuffer(
                    this.terrainVertices.byteLength,
                    GfxBufferUsage.Vertex,
                    GfxBufferFrequencyHint.Dynamic,
                );
            }
            device.uploadBufferData(
                this.terrainBuffer,
                0,
                new Uint8Array(this.terrainVertices.buffer, 0, used * 4),
            );
        }
    }

    /**
     * Draws one frame of the mission or model gallery.
     * @param device Graphics device for submission.
     * @param viewerInput Camera, viewport and time for the frame.
     */
    public render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        const template = this.renderHelper.pushTemplateRenderInst();
        template.setBindingLayouts([{ numSamplers: 1, numUniformBuffers: 1 }]);

        const data = this.sceneParams;
        const camera = viewerInput.camera;
        mat4.scale(scratchGameView, camera.viewMatrix, flipX);
        mat4.scale(scratchGameClip, camera.clipFromWorldMatrix, flipX);
        this.gameFrustum.updateClipFrustum(scratchGameClip, camera.clipSpaceNearZ);
        let projection = camera.projectionMatrix;
        if (this.paletted) {
            mat4.fromTranslation(scratchProjection, [
                1 / viewerInput.backbufferWidth,
                -1 / viewerInput.backbufferHeight,
                0,
            ]);
            projection = mat4.mul(scratchProjection, scratchProjection, projection);
            mat4.mul(scratchGameClip, projection, scratchGameView);
        }
        mat4.scale(scratchClipFromScaledWorld, scratchGameClip, [
            WORLD_SCALE,
            WORLD_SCALE,
            WORLD_SCALE,
        ]);
        fillMatrix4x4(data, 0, scratchClipFromScaledWorld);
        fillVec4(
            data,
            16,
            viewerInput.time / 1000,
            this.light.daylight ? 1 : 0,
            (viewerInput.backbufferWidth * TEXTURE_WORLD) / 512,
            -1,
        );
        const v = scratchGameView;
        fillVec4(data, 20, -v[2], -v[6], -v[10], -v[14] / WORLD_SCALE);
        data.set(this.lightLevels, 24);
        fillVec4(data, 56, this.light.x, this.light.y, this.terrainTextures.length > 1 ? 1 : 0, 0);
        template.allocateUniformBufferF32(TerrainProgram.ub_SceneParams, data.length).set(data);

        const sphereVisible = (center: vec3, radius: number): boolean => {
            const depth = computeViewSpaceDepthFromWorldSpacePoint(scratchGameView, center);
            return (
                depth + radius >= camera.near &&
                depth - radius <= camera.far &&
                this.gameFrustum.containsSphere(center, 1.1 * radius)
            );
        };

        {
            const skyInst = this.renderHelper.renderInstManager.newRenderInst();
            skyInst.setGfxProgram(this.skyProgram);
            skyInst.setBindingLayouts([{ numSamplers: 1, numUniformBuffers: 1 }]);
            skyInst.setSamplerBindings(0, [
                { gfxTexture: this.skyTexture, gfxSampler: this.sampler },
            ]);
            const sky = skyInst.allocateUniformBufferF32(SkyProgram.ub_SkyParams, 20);
            computeViewMatrixSkybox(scratchSkyClip, camera);
            mat4.scale(scratchSkyClip, scratchSkyClip, flipX);
            scratchSkyClip[14] = -100;
            mat4.mul(scratchSkyClip, projection, scratchSkyClip);
            fillMatrix4x4(sky, 0, scratchSkyClip);
            const drift = (Math.floor((viewerInput.time * 30) / 1000) / (1001 - 1 / 128)) % 1;
            fillVec4(sky, 16, -drift, drift, this.skyLight, 0);
            skyInst.setVertexInput(null, null, null);
            skyInst.setDrawCount(8 * 8 * 6);
            skyInst.setMegaStateFlags(fullscreenMegaState);
            this.renderInstList.submitRenderInst(skyInst);
        }

        if (this.horizonTexture !== undefined) {
            const hi = this.renderHelper.renderInstManager.newRenderInst();
            hi.setGfxProgram(this.horizonProgram);
            hi.setBindingLayouts([{ numSamplers: 1, numUniformBuffers: 1 }]);
            hi.setSamplerBindings(0, [
                { gfxTexture: this.horizonTexture, gfxSampler: this.sampler },
            ]);
            const hp = hi.allocateUniformBufferF32(HorizonProgram.ub_Params, 16);
            const height = camera.worldMatrix[13] / WORLD_SCALE;
            computeViewMatrixSkybox(scratchSkyClip, camera);
            mat4.scale(scratchSkyClip, scratchSkyClip, flipX);
            scratchSkyClip[12] = -height * scratchSkyClip[4];
            scratchSkyClip[13] = -height * (scratchSkyClip[5] + 9.2);
            scratchSkyClip[14] = -height * scratchSkyClip[6];
            mat4.mul(scratchSkyClip, projection, scratchSkyClip);
            fillMatrix4x4(hp, 0, scratchSkyClip);
            hi.setVertexInput(null, null, null);
            hi.setDrawCount(16 * 6);
            hi.setMegaStateFlags(fullscreenMegaState);
            this.renderInstList.submitRenderInst(hi);
        }

        const terrainTemplate = this.renderHelper.renderInstManager.pushTemplate();
        terrainTemplate.setGfxProgram(this.program);
        terrainTemplate.setBindingLayouts([
            this.shadedTerrain ? shadedTerrainBindingLayout : terrainBindingLayout,
        ]);
        terrainTemplate.setSamplerBindings(
            0,
            Array.from({ length: 5 }, (_, i) => ({
                gfxTexture:
                    this.shadedTerrain?.[i] ?? this.terrainTextures[i] ?? this.terrainTextures[0],
                gfxSampler: this.sampler,
            })),
        );
        terrainTemplate.setMegaStateFlags({
            cullMode: GfxCullMode.Back,
            frontFace: GfxFrontFaceMode.CW,
        });
        if (this.fullResolution && this.sceneId !== 'cars' && this.sceneId !== 'characters') {
            this.drawFullResolutionTerrain(device, camera, data);
        } else {
            this.updateTerrain(device, camera, data.subarray(20, 24));
            if (this.terrainBuffer) {
                for (const zone of this.zones) {
                    if (!zone.count || !this.gameFrustum.contains(zone.bounds)) {
                        continue;
                    }
                    const ri = this.renderHelper.renderInstManager.newRenderInst();
                    ri.setVertexInput(this.terrainLayout, [{ buffer: this.terrainBuffer }], null);
                    ri.setDrawCount(zone.count, zone.start);
                    this.renderInstList.submitRenderInst(ri);
                }
            }
        }

        this.renderHelper.renderInstManager.popTemplate();

        const decalBucketOffset = this.fullResolution ? 0 : 0.5;
        if (this.roadMesh && this.roadAtlasTex) {
            const mesh = this.roadMesh;
            const wm = camera.worldMatrix;
            const x = -wm[12] / WORLD_SCALE,
                y = wm[13] / WORLD_SCALE,
                z = wm[14] / WORLD_SCALE;
            const lighting = {
                levels: this.lightLevels,
                sun: Math.fround(this.light.y * this.light.strength),
                clipFromRoad: scratchClipFromScaledWorld,
                depthDirection: vec3.fromValues(-v[2], -v[6], -v[10]),
                depthOffset: -v[14] / WORLD_SCALE,
                near: camera.near / WORLD_SCALE,
                width: viewerInput.backbufferWidth,
                height: viewerInput.backbufferHeight,
                perspectiveScale: camera.isOrthographic ? 0 : WORLD_SCALE,
            };
            const samplers = [
                {
                    gfxTexture: this.indexedRoad?.atlas ?? this.roadAtlasTex,
                    gfxSampler: this.sampler,
                },
            ];
            if (this.indexedRoad) {
                samplers.push({
                    gfxTexture: this.indexedRoad.lightTable,
                    gfxSampler: this.sampler,
                });
            }
            let start = 0,
                end = 0,
                queueDepth = 0,
                light: number | vec4[] = 1;
            const submit = (): void => {
                if (start === end) {
                    return;
                }
                const ri = this.renderHelper.renderInstManager.newRenderInst();
                ri.setGfxProgram(this.roadProgram);
                const params = ri.allocateUniformBufferF32(0, 24 + 4 * RoadProgram.maxCorners);
                fillMatrix4x4(params, 0, scratchClipFromScaledWorld);
                if (this.indexedRoad) {
                    ri.setBindingLayouts([{ numSamplers: 2, numUniformBuffers: 1 }]);
                    params.set(lighting.depthDirection, 16);
                    params[19] = lighting.depthOffset;
                } else if (typeof light === 'number') {
                    fillVec4(params, 16, 0, 0, light, 0);
                } else {
                    fillVec4(params, 16, lighting.width / 2, lighting.height / 2, 0, light.length);
                    for (let i = 0; i < light.length; i++) {
                        params.set(light[i], 24 + i * 4);
                    }
                }
                fillVec4(params, 20, queueDepth, lighting.sun);
                ri.setSamplerBindings(0, samplers);
                ri.setVertexInput(mesh.inputLayout, [{ buffer: mesh.vertexBuffer }], {
                    buffer: mesh.indexBuffer,
                });
                ri.setDrawCount(end - start, start);
                ri.sortKey = 1 + queueDepth;
                ri.setMegaStateFlags({ cullMode: GfxCullMode.None, depthWrite: false });
                this.renderInstList.submitRenderInst(ri);
            };
            for (const { center, corners, radius, plane, start: first, count } of this.roadQuads) {
                const depth = computeViewSpaceDepthFromWorldSpacePoint(scratchGameView, center);
                if (
                    depth < camera.near - 10 * WORLD_SCALE ||
                    plane.distance(x, y, z) < 0 ||
                    !this.gameFrustum.containsSphere(center, 11 * WORLD_SCALE)
                ) {
                    continue;
                }
                const quadLight = this.indexedRoad
                    ? 1
                    : roadLighting(corners, depth / WORLD_SCALE, radius, lighting);
                if (typeof quadLight !== 'number' && quadLight.length < 3) {
                    continue;
                }
                const nearest =
                    Math.min(...corners.map((p) => vec3.dot(lighting.depthDirection, p))) +
                    lighting.depthOffset;
                const roadDepth = queueWindowDepth(camera, nearest, decalBucketOffset);
                if (first !== end || light !== quadLight || roadDepth !== queueDepth) {
                    submit();
                    start = first;
                    queueDepth = roadDepth;
                    light = quadLight;
                }
                end = first + count;
            }
            submit();
        }
        if (this.objMesh !== undefined && this.objAtlasTex !== undefined) {
            const mesh = this.objMesh;
            const submit = (start: number, end: number, decalDepth: number): void => {
                const oi = this.renderHelper.renderInstManager.newRenderInst();
                oi.setGfxProgram(this.texturedObjectProgram);
                oi.setBindingLayouts([{ numSamplers: 1, numUniformBuffers: 1 }]);
                oi.setSamplerBindings(0, [
                    { gfxTexture: this.objAtlasTex!, gfxSampler: this.sampler },
                ]);
                oi.setVertexInput(
                    mesh.inputLayout,
                    [{ buffer: mesh.vertexBuffer, byteOffset: 0 }],
                    null,
                );
                oi.setDrawCount(end - start, start);
                const decal = decalDepth >= 0;
                if (decal) {
                    const ub = oi.allocateUniformBufferF32(
                        TexturedObjectProgram.ub_SceneParams,
                        56,
                    );
                    ub.set(data.subarray(0, 56));
                    ub[19] = decalDepth;
                }
                oi.sortKey = decal ? 1 + decalDepth : 4;
                oi.setMegaStateFlags({
                    cullMode: GfxCullMode.Back,
                    frontFace: GfxFrontFaceMode.CCW,
                    depthWrite: !decal,
                });
                this.renderInstList.submitRenderInst(oi);
            };
            let start = 0,
                end = 0,
                decalDepth = -1;
            for (const placement of mesh.placements) {
                if (!this.gameFrustum.contains(placement.bounds)) {
                    continue;
                }
                let nextDepth = -1;
                if (placement.decalPoints) {
                    let nearest = Infinity;
                    for (const p of placement.decalPoints) {
                        nearest = Math.min(
                            nearest,
                            data[20] * p[0] + data[21] * p[1] + data[22] * p[2] + data[23],
                        );
                    }
                    nextDepth = queueWindowDepth(camera, nearest, decalBucketOffset);
                }
                if (placement.start !== end || nextDepth !== decalDepth) {
                    if (end > start) {
                        submit(start, end, decalDepth);
                    }
                    start = placement.start;
                    decalDepth = nextDepth;
                }
                end = placement.start + placement.count;
            }
            if (end > start) {
                submit(start, end, decalDepth);
            }
        }

        if (this.shadowMesh) {
            const { buffer, layout, ranges, lamps, color } = this.shadowMesh;
            const active = new Set<number>();
            for (let i = 0; i < lamps.length && active.size < 24; i++) {
                const { center, radius } = lamps[i];
                if (sphereVisible(center, 3 * radius)) {
                    active.add(i);
                }
            }
            const shadow = this.renderHelper.pushTemplateRenderInst();
            shadow.setGfxProgram(this.shadowProgram);
            shadow.setBindingLayouts([{ numSamplers: 0, numUniformBuffers: 1 }]);
            const uniform = shadow.allocateUniformBufferF32(0, 20);
            fillMatrix4x4(uniform, 0, scratchClipFromScaledWorld);
            fillVec4(uniform, 16, color[0], color[1], color[2], 0);
            shadow.setVertexInput(layout, [{ buffer, byteOffset: 0 }], null);
            shadow.setMegaStateFlags(shadowState);
            if (this.headlights) {
                shadow.sortKey = 5;
            }
            let start = 0,
                end = 0;
            const submit = (): void => {
                if (end > start) {
                    const ri = this.renderHelper.renderInstManager.newRenderInst();
                    ri.setDrawCount(end - start, start);
                    this.renderInstList.submitRenderInst(ri);
                }
            };
            for (const caster of ranges) {
                const range = caster.alternatives.find((a) => active.has(a.lamp)) ?? caster;
                if (!range.count || !this.gameFrustum.contains(range.bounds)) {
                    continue;
                }
                if (range.start !== end) {
                    submit();
                    start = range.start;
                }
                end = range.start + range.count;
            }
            submit();
            this.renderHelper.renderInstManager.popTemplate();
        }

        if (this.headlights) {
            const { program, layout, buffer, texture, ranges } = this.headlights;
            const eye = camera.worldMatrix;
            const inCockpit = [this.startCamera, this.bumperCamera].some(
                (m) =>
                    m &&
                    Math.hypot(eye[12] - m[12], eye[13] - m[13], eye[14] - m[14]) <
                        0.01 * WORLD_SCALE,
            );
            const beam = this.renderHelper.pushTemplateRenderInst();
            beam.setGfxProgram(program);
            beam.setVertexInput(layout, [{ buffer, byteOffset: 0 }], null);
            beam.setSamplerBindings(0, [{ gfxTexture: texture, gfxSampler: this.sampler }]);
            for (const range of ranges) {
                const { sphere, owner } = range;
                if (
                    (range.cockpit !== undefined && range.cockpit !== inCockpit) ||
                    !sphereVisible(sphere.center, sphere.radius) ||
                    (!range.cockpit && !sphereVisible(owner.center, owner.radius * 1.1))
                ) {
                    continue;
                }
                const centerZ = computeViewSpaceDepthFromWorldSpacePoint(
                    scratchGameView,
                    sphere.center,
                );
                const ownerZ = range.cockpit
                    ? -5 * WORLD_SCALE
                    : computeViewSpaceDepthFromWorldSpacePoint(scratchGameView, owner.center) -
                      owner.radius;
                const z = -Math.max(
                    camera.near,
                    ownerZ < centerZ ? ownerZ : centerZ - sphere.radius,
                );
                const p = camera.projectionMatrix;
                const ndc = (p[10] * z + p[14]) / (p[11] * z + p[15]);
                const depth = (ndc - camera.clipSpaceNearZ) / (1 - camera.clipSpaceNearZ);
                for (const [pass, state] of headlightStates.entries()) {
                    const ri = this.renderHelper.renderInstManager.newRenderInst();
                    ri.setMegaStateFlags(state);
                    ri.sortKey = 2 + depth;
                    const ub = ri.allocateUniformBufferF32(0, 20);
                    fillMatrix4x4(ub, 0, scratchClipFromScaledWorld);
                    fillVec4(ub, 16, pass === 0 ? 0 : 1, depth);
                    ri.setDrawCount(range.count, range.start);
                    this.renderInstList.submitRenderInst(ri);
                }
            }
            this.renderHelper.renderInstManager.popTemplate();
        }

        const builder = this.renderHelper.renderGraph.newGraphBuilder();
        const mainColorDesc = makeBackbufferDescSimple(
            GfxrAttachmentSlot.Color0,
            viewerInput,
            standardFullClearRenderPassDescriptor,
        );
        const mainDepthDesc = makeBackbufferDescSimple(
            GfxrAttachmentSlot.DepthStencil,
            viewerInput,
            standardFullClearRenderPassDescriptor,
        );
        const mainColorTargetID = builder.createRenderTargetID(mainColorDesc, 'Main Color');
        const mainDepthTargetID = builder.createRenderTargetID(mainDepthDesc, 'Main Depth');
        builder.pushPass((pass) => {
            pass.setDebugName('Terrain');
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, mainColorTargetID);
            pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, mainDepthTargetID);
            pass.exec((passRenderer) => {
                this.renderInstList.drawOnPassRenderer(this.renderHelper.renderCache, passRenderer);
            });
        });
        this.renderHelper.renderInstManager.popTemplate();
        this.renderHelper.antialiasingSupport.pushPasses(builder, viewerInput, mainColorTargetID);
        builder.resolveRenderTargetToExternalTexture(
            mainColorTargetID,
            viewerInput.onscreenTexture,
        );
        this.renderHelper.prepareToRender();
        builder.execute();
        this.renderInstList.reset();
    }

    /**
     * Releases scene textures, geometry buffers and render resources.
     * @param device Graphics device used to create the scene.
     */
    public destroy(device: GfxDevice): void {
        this.gameFrustum.getRust().free();
        if (this.headlights) {
            device.destroyTexture(this.headlights.texture);
            device.destroyBuffer(this.headlights.buffer);
        }
        if (this.shadowMesh) {
            device.destroyBuffer(this.shadowMesh.buffer);
        }
        this.renderHelper.destroy();
        for (const texture of this.terrainTextures) {
            device.destroyTexture(texture);
        }
        this.shadedTerrain?.forEach((texture) => device.destroyTexture(texture));
        device.destroyTexture(this.skyTexture);
        if (this.terrainBuffer) {
            device.destroyBuffer(this.terrainBuffer);
        }
        if (this.fixedTerrain) {
            device.destroyBuffer(this.fixedTerrain.indices);
        }
        for (const zone of this.zones) {
            if (zone.cells) {
                device.destroyBuffer(zone.cells);
            }
        }
        if (this.objMesh !== undefined) {
            device.destroyBuffer(this.objMesh.vertexBuffer);
        }
        if (this.objAtlasTex !== undefined) {
            device.destroyTexture(this.objAtlasTex);
        }
        if (this.roadMesh !== undefined) {
            device.destroyBuffer(this.roadMesh.vertexBuffer);
            device.destroyBuffer(this.roadMesh.indexBuffer);
        }
        if (this.indexedRoad) {
            device.destroyTexture(this.indexedRoad.atlas);
            device.destroyTexture(this.indexedRoad.lightTable);
        }
        if (this.roadAtlasTex !== undefined) {
            device.destroyTexture(this.roadAtlasTex);
        }
        if (this.horizonTexture !== undefined) {
            device.destroyTexture(this.horizonTexture);
        }
    }
}

function computeCenter(msn: MSN): { centerX: number; centerZ: number } {
    let minX = Infinity,
        minZ = Infinity,
        maxX = -Infinity,
        maxZ = -Infinity,
        any = false;
    for (let cy = 0; cy < ZMAP_DIM; cy++) {
        for (let cx = 0; cx < ZMAP_DIM; cx++) {
            const z = msn.zmap[cy * ZMAP_DIM + cx];
            if (z === 0xff || z >= msn.zoneCount) {
                continue;
            }
            any = true;
            minX = Math.min(minX, cx * CELL_WORLD);
            maxX = Math.max(maxX, (cx + 1) * CELL_WORLD);
            minZ = Math.min(minZ, cy * CELL_WORLD);
            maxZ = Math.max(maxZ, (cy + 1) * CELL_WORLD);
        }
    }
    if (!any) {
        return { centerX: 0, centerZ: 0 };
    }
    return { centerX: (minX + maxX) / 2, centerZ: (minZ + maxZ) / 2 };
}

async function loadHorizon(
    files: GraphicsFiles,
    ref: string,
    pal: Uint8Array,
): Promise<I76Texture | undefined> {
    const list = await files.get(ref);
    if (!list) {
        return undefined;
    }
    const names = new TextDecoder()
        .decode(list.createTypedArray(Uint8Array))
        .trim()
        .toLowerCase()
        .split(/\s+/);
    const unique = new Map<string, I76Texture>();
    await Promise.all(
        [...new Set(names)].map(async (name) => {
            const strip = await decodeTexture(files, name.replace(/\.map$/, ''), pal);
            if (strip) {
                unique.set(name, strip);
            }
        }),
    );
    const first = unique.get(names[0]);
    if (!first || names.some((n) => unique.get(n)?.height !== first.height)) {
        return undefined;
    }
    const width = names.reduce((w, n) => w + unique.get(n)!.width, 0);
    const rgba = new Uint8Array(width * first.height * 4);
    let x = 0;
    for (const name of names) {
        const strip = unique.get(name)!;
        const stride = strip.width * 4;
        for (let y = 0; y < strip.height; y++) {
            rgba.set(strip.rgba.subarray(y * stride, (y + 1) * stride), (y * width + x) * 4);
        }
        x += strip.width;
    }
    return { width, height: first.height, rgba };
}

async function loadGraphicsFiles(context: SceneContext, paletted = false): Promise<GraphicsFiles> {
    const buf = await context.dataFetcher.fetchData(`${pathBase}/gfx/manifest.json`, {
        skipPersistentCache: true,
    });
    const names: string[] = JSON.parse(new TextDecoder().decode(buf.createTypedArray(Uint8Array)));
    return new GraphicsFiles(context.dataFetcher, new Set(names), paletted);
}

/** Loads a mission from the Interstate '76 scene picker. */
class I76SceneDesc implements SceneDesc {
    /** Selects the mission overview on entry. */
    public readonly startAtDefaultCamera = true;
    /**
     * Defines a mission entry in the scene picker.
     * @param id Identifier used in viewer links.
     * @param name Label in the scene picker.
     * @param mission Asset basename shared by color variants.
     * @param hidden Whether to hide the entry in the picker.
     */
    constructor(
        /** Identifier used in viewer links. */
        public id: string,
        /** Label in the scene picker. */
        public name: string,
        /** Asset basename shared by color variants. */
        public mission = id,
        /** Whether to hide the entry in the picker. */
        public hidden = false,
    ) {}

    /**
     * Loads mission assets in the selected color mode and prepares the renderer.
     * @param device Graphics device for scene resources.
     * @param context Viewer services for loading assets and configuring the scene.
     * @returns Mission scene ready for the viewer.
     * @throws If a required terrain or sky texture is missing.
     */
    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const dataFetcher = context.dataFetcher;
        const alternate = this.mission !== this.id;
        const paletted = alternate || this.mission === 'n35_msn';
        const [terBuf, msnBuf] = await Promise.all([
            dataFetcher.fetchData(`${pathBase}/miss/${this.mission}.ter`),
            dataFetcher.fetchData(
                `${pathBase}/${alternate ? 'miss8' : 'miss'}/${this.mission}.msn`,
            ),
        ]);
        const ter = terBuf.createTypedArray(Uint16Array);
        const msn = parseMSN(msnBuf);

        if (/^m\d\d$/.test(this.mission)) {
            const spawns = msn.objects.filter((obj) => obj.name.toLowerCase() === 'spawn');
            msn.objects = msn.objects.filter((obj) => obj.name.toLowerCase() !== 'spawn');
            if (spawns[0]) {
                msn.objects.push({ ...spawns[0], name: 'valepre1', flags: spawns[0].flags | 0x10 });
            }
            if (spawns[1]) {
                msn.objects.push({ ...spawns[1], name: 'vdstag1' });
            }
        }

        const files = await loadGraphicsFiles(context, paletted);
        const refs = msn.worldRefs.map((name) => name.toLowerCase());
        const palRef = refs.find((name) => name.endsWith('.act'))!;
        const pal = parseACT(
            ((await files.get(palRef)) ?? (await files.get(palRef.replace(/^t0(\d\d)_/, 't$1_'))))!,
        );
        const maps = refs.filter((name) => name.endsWith('.map'));
        const terrainName =
            maps.find((name) => name.includes('sd_')) ?? maps.find((name) => name.startsWith('t'));
        const skyName = maps.find((name) => name.startsWith('nk'));
        const horizonName = refs.find((name) => name.endsWith('.hzd'));
        const { centerX, centerZ } = computeCenter(msn);
        const groups = new Set(msn.roads.map((road) => ((road.material % 3) + 3) % 3));
        const tileIndices = new Set([...groups].flatMap((group) => ROAD_TILES[group]));
        const roadTable = groups.size ? await files.get(this.id.split('_')[0] + '.rtm') : undefined;
        const tileNames = ROAD_TILE_NAMES.slice();
        if (roadTable) {
            const names =
                new TextDecoder()
                    .decode(roadTable.createTypedArray(Uint8Array))
                    .toLowerCase()
                    .match(/[a-z0-9_]+(?=\.map\b)/g) ?? [];
            for (let i = 0; i < Math.min(names.length, tileNames.length); i++) {
                tileNames[i] = names[i];
            }
        }
        const [terrain, sky, horizon, lum, builtObjects, cameras, roadTiles] = await Promise.all([
            Promise.all(
                [2, 3, 4, 5, 6].map(async (level) => {
                    const base = terrainName!.slice(0, 4) + level + terrainName!.slice(5, -4);
                    const indexed = paletted ? await decodeIndexedTexture(files, base) : undefined;
                    const texture = paletted
                        ? indexed &&
                          indicesToTexture(indexed.width, indexed.height, indexed.idx, pal)
                        : await decodeTexture(files, base, pal);
                    if (!texture) {
                        throw new Error(`Missing terrain texture ${base} for ${this.id}`);
                    }
                    return { texture, indexed };
                }),
            ),
            decodeTexture(files, skyName!.slice(0, -4), pal),
            horizonName ? loadHorizon(files, horizonName, pal) : undefined,
            files.get(refs.find((ref) => ref.endsWith('.lum')) ?? 't01.lum'),
            buildModels(files, msn, pal, centerX, centerZ, terrainSampler(ter, msn)),
            loadStartCameras(files, msn),
            Promise.all(
                tileNames.map((name, i) =>
                    tileIndices.has(i) ? decodeTexture(files, name, pal) : undefined,
                ),
            ),
        ]);
        if (!sky) {
            throw new Error(`Missing sky texture for ${this.id}`);
        }
        const lightLevels = paletteLightLevels(pal, lum);
        const shaded =
            paletted && lum
                ? terrain.map((t) => makeShadedTerrain(device, t.indexed!, pal, lum))
                : undefined;
        const terrainTex = terrain.map((t) => makeTexture(device, t.texture)),
            skyTex = makeTexture(device, sky);
        const horizonTex = horizon && makeTexture(device, horizon);
        const scene = new I76Scene(
            context,
            this.mission,
            ter,
            msn,
            terrainTex,
            skyTex,
            lightLevels,
            builtObjects,
            horizonTex,
            cameras,
            roadTiles,
            undefined,
            paletted,
            shaded,
            paletted && lum ? { colors: pal, lum } : undefined,
        );
        for (const [index, camera] of [cameras.driver, cameras.bumper].entries()) {
            if (camera) {
                const cameraWorldMatrix = mat4.create();
                scene.convertSaveStateCamera(cameraWorldMatrix, camera);
                GlobalSaveManager.setDefaultCamera(`${id}/${this.id}`, index + 2, {
                    cameraWorldMatrix,
                    sceneData: null,
                });
            }
        }
        if (this.mission !== 'n35_msn') {
            scene.changeAssetSet = () => {
                const camera = context.viewerInput.camera;
                const cameraWorldMatrix = mat4.create();
                scene.convertSaveStateCamera(cameraWorldMatrix, camera.worldMatrix);
                context.sceneLoader.loadSceneById(
                    id,
                    alternate ? this.mission : this.mission + '_8bit',
                    { cameraWorldMatrix, sceneData: null, fovY: camera.fovY },
                );
            };
        }
        return scene;
    }
}

/** Loads the Cars or Driver gallery. */
class I76ModelDisplay implements SceneDesc {
    /**
     * Selects initial camera behavior by gallery.
     * @returns True for Cars and false for Driver.
     */
    public get startAtDefaultCamera(): boolean {
        return this.id === 'cars';
    }

    /**
     * Defines a model gallery entry in the scene picker.
     * @param id Gallery identifier used in viewer links.
     * @param name Label in the scene picker.
     */
    constructor(
        /** Gallery identifier used in viewer links. */
        public id: 'cars' | 'characters',
        /** Label in the scene picker. */
        public name: string,
    ) {}

    /**
     * Assembles the selected vehicle or driver gallery.
     * @param device Graphics device for scene resources.
     * @param context Viewer services for loading models and textures.
     * @returns Model gallery with an initial camera transform.
     * @throws If the gallery has no model placements.
     */
    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const lineup =
            this.id === 'characters'
                ? ['ag11drvr']
                : [
                      'vppirna1',
                      'vjsovrn1',
                      'vsvan1',
                      'vfratlr1',
                      'vgoon1',
                      'vleoprd1',
                      'vagrapl1',
                      'valepre1',
                      'vastryd1',
                      'vazamz1',
                      'vdillo1',
                      'vjdread1',
                      'vccameo1',
                      'vcgcour1',
                      'vchacnd1',
                      'vcmanta1',
                      'vcpolic1',
                      'vcroyal1',
                      'vcvan1',
                      'vdlight1',
                      'vdrampg1',
                      'vdstag1',
                      'vfcoupe1',
                      'vfdclyd1',
                      'vfpalmn1',
                      'vfypony1',
                      'vpjrabt1',
                      'vrmarsh1',
                      'vavikea1',
                      'vwfwolf1',
                      'vwclown1',
                      'vxamblc1',
                      'vxhears1',
                      'vxktrac1',
                      'vstank1',
                      'vxbus1',
                      'vmcargo1',
                      'vmload1',
                      'vxmilk1',
                      'vmxmarx1',
                  ];
        const columns = Math.min(8, lineup.length),
            rows = Math.ceil(lineup.length / columns);
        const center = CELL_WORLD / 2;
        const zmap = new Uint8Array(ZMAP_DIM * ZMAP_DIM).fill(0xff);
        zmap[0] = 0;
        const msn: MSN = {
            zmap,
            zoneCount: 1,
            roads: [],
            worldRefs: [],
            hour: 15,
            objects: lineup.map((name, i) => ({
                name,
                flags: 0,
                objectType: 0,
                rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
                position: vec3.fromValues(
                    center + ((i % columns) - (columns - 1) / 2) * 8,
                    0,
                    center + ((rows - 1) / 2 - Math.floor(i / columns)) * 12,
                ),
            })),
        };
        const files = await loadGraphicsFiles(context);
        const palette = parseACT((await files.get('t01_16.act'))!);
        const [models, lum] = await Promise.all([
            buildModels(files, msn, palette, center, center),
            files.get('t01.lum'),
        ]);
        const lightLevels = paletteLightLevels(palette, lum);
        const solid = (level: number) =>
            makeTexture(device, {
                width: 1,
                height: 1,
                rgba: new Uint8Array([level, level, level, 255]),
            });
        if (!models?.placements.length) {
            throw new Error("Missing Interstate '76 model data for " + this.name);
        }
        const bounds = models.placements[0].bounds;
        const target = vec3.add(vec3.create(), bounds.min, bounds.max);
        vec3.scale(target, target, 0.5);
        vec3.add(target, target, [center, 0, center]);
        const eye = vec3.scaleAndAdd(
            vec3.create(),
            target,
            [-3.3, 2.3, 4.8],
            this.id === 'characters' ? 0.33 : 1,
        );
        const closeUp = mat4.targetTo(mat4.create(), eye, target, [0, 1, 0]);
        const galleryCenter = vec3.fromValues(0, 0, 450);
        const galleryEye = vec3.scaleAndAdd(
            vec3.create(),
            galleryCenter,
            [700, 4200, 4750],
            Math.max(1, 1.3 / context.viewerInput.camera.aspect),
        );
        const overview = mat4.targetTo(mat4.create(), galleryEye, galleryCenter, [0, 1, 0]);
        return new I76Scene(
            context,
            this.id,
            new Uint16Array(ZONE_DIM * ZONE_DIM),
            msn,
            [solid(85)],
            solid(45),
            lightLevels,
            models,
            undefined,
            { driver: closeUp },
            [],
            overview,
        );
    }
}

const id = 'Interstate76';
const name = "Interstate '76";
const trips = [
    't01',
    't02',
    't03',
    't04',
    't05',
    't06',
    't07',
    't08',
    't09',
    't10',
    't11',
    't12',
    't13',
    't14',
    't15',
    't16',
    't17',
];
const melee: [string, string][] = [
    ['m01', 'The Crater'],
    ['m02', 'Dunes'],
    ['m03', 'Air Base'],
    ['m04', 'Suburbia'],
    ['m05', 'Slick Track'],
    ['m06', 'Tombstone'],
    ['m07', 'Hope Springs'],
    ['m08', 'Creeper Canyon'],
    ['m09', 'Mesa Maze'],
    ['m10', 'Salt Flats'],
    ['m11', "Vigilante's Paradise"],
    ['m12', 'Night Driver'],
    ['m13', 'Dodge'],
    ['m14', "Jorczak's Peak"],
    ['m15', 'A Lot of Asphalt'],
];
const scenarios = ['s01', 's02', 's03', 's04', 's05', 's06', 's07'];
const nitro: [string, string][] = [
    ['b01', 'Training'],
    ['n01', 'Evening Stroll'],
    ['n02', 'Grape Vine'],
    ['n03', 'Killing Field'],
    ['n05', 'Rift'],
    ['n06', 'Shelf Life'],
    ['n09', 'Desert Sun'],
    ['n10', 'Elim. Center'],
    ['n11', 'So Many Roads'],
    ['n12', 'Three Corners'],
    ['n13', "Touch N' Go"],
    ['n14', 'Four Corners'],
    ['n15', 'Tri, tri again'],
    ['n16', '4 Leaf Cleaver'],
    ['n17', 'Star of Dave'],
    ['n18', "Basin'"],
    ['n19', 'Lookout Below'],
    ['n20', 'Flaggstuff'],
    ['n21', 'Cactus Mountain'],
    ['n22', 'Crazy Eight'],
    ['n23', 'Drag Race'],
    ['n24', 'Matterhorn Run'],
    ['n25', 'Mojave Sprint'],
    ['n26', 'Night Moves'],
    ['n27', 'Over the Hill'],
    ['n28', 'Pitchfork'],
    ['n29', 'The Noose'],
    ['n30', 'The Twister'],
    ['n31', 'Speedway Boogie'],
    ['n32', 'Bowls of Fun'],
    ['n33', 'Vigilantes Peak'],
    ['n34', 'Drinkys Delight'],
    ['n35', 'Evening Jog (Race)'],
    ['n35_msn', 'Evening Jog (MSN)'],
    ['n40', 'Two Corners'],
    ['n41', '2 Leaf Cleaver'],
    ['n42', '3 Leaf Cleaver'],
    ['n43', "Basin'"],
    ['n44', 'Lookout Below'],
    ['n45', 'Lookout Below'],
    ['n46', 'Grape Vine'],
    ['n51', 'The Crater'],
    ['n52', 'Dunes'],
    ['n53', 'Air Base'],
    ['n54', 'Suburbia'],
    ['n55', 'Slick Track'],
    ['n56', 'Tombstone'],
    ['n57', 'Hope Springs'],
    ['n58', 'Creeper Canyon'],
    ['n59', 'Mesa Maze'],
    ['n60', 'Salt Flats'],
    ['n61', 'Vig. Paradise'],
    ['n62', 'Night Driver'],
    ['n63', 'Dodge'],
    ['n64', "Jorczak's Peak"],
    ['n65', 'Lot of Asphalt'],
    ['p01', 'A New Hope'],
    ['p02', 'Mad Clown'],
    ['p03', 'Bad Fuel'],
    ['p04', 'Two Days Before'],
    ['p05', 'Stop n Go'],
    ['p06', 'Crimson'],
    ['p07', 'Piece B with U'],
    ['p08', 'l Bus'],
    ['p09', 'Mojo Rising'],
    ['p10', 'Mother'],
    ['p11', 'Never Get Out'],
    ['p12', 'Allies'],
    ['p13', 'Shutdown'],
    ['p14', 'Nice Try'],
    ['p15', 'Decoys'],
    ['p16', 'Foxy Cat'],
    ['p17', 'Velocity'],
    ['p18', 'Break In'],
    ['p19', 'Assassination'],
];
const sceneDescs = [
    'The TRIP',
    ...trips.map((m) => new I76SceneDesc(m, `Scene ${Number(m.slice(1))}`)),
    'Intro',
    new I76SceneDesc('a01', 'Intro (A01)'),
    'Melee / Arena',
    ...melee.map(([m, mname]) => new I76SceneDesc(m, mname)),
    'Scenarios',
    ...scenarios.map((m) => new I76SceneDesc(m, `Scenario ${Number(m.slice(1))}`)),
    'Nitro Pack',
    ...nitro.map(([m, mname]) => new I76SceneDesc(m, mname)),
    'Models',
    new I76ModelDisplay('cars', 'Cars'),
    new I76ModelDisplay('characters', 'Driver'),
];

/** Campaign, scenario, arena, Nitro Pack and model scenes for Interstate '76. */
export const sceneGroup: SceneGroup = {
    id,
    name,
    sceneDescs: sceneDescs.flatMap<string | SceneDesc>((scene) =>
        scene instanceof I76SceneDesc && scene.id !== 'n35_msn'
            ? [scene, new I76SceneDesc(scene.id + '_8bit', scene.name + ' (8-bit)', scene.id, true)]
            : [scene],
    ),
};
