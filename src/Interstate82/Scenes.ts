import { mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { lerp, saturate } from '../MathHelpers.js';
import { AABB } from '../Geometry.js';
import { CameraController, computeViewSpaceDepthFromWorldSpacePoint } from '../Camera.js';
import { colorNewFromRGBA } from '../Color.js';
import { createBufferFromData } from '../gfx/helpers/BufferHelpers.js';
import {
    fullscreenMegaState,
    setAttachmentStateSimple,
} from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import {
    makeAttachmentClearDescriptor,
    makeBackbufferDescSimple,
} from '../gfx/helpers/RenderGraphHelpers.js';
import { makeImageBitmapTexture2D } from '../gfx/helpers/TextureHelpers.js';
import { fillMatrix4x4, fillVec4 } from '../gfx/helpers/UniformBufferHelpers.js';
import { DataFetcher } from '../DataFetcher.js';
import {
    GfxBindingLayoutDescriptor,
    GfxBlendFactor,
    GfxBlendMode,
    GfxBuffer,
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxCompareMode,
    GfxCullMode,
    GfxDevice,
    GfxFormat,
    GfxInputLayout,
    GfxMipFilterMode,
    GfxProgram,
    GfxSampler,
    GfxSamplerFormatKind,
    GfxTexFilterMode,
    GfxTexture,
    GfxTextureDimension,
    GfxTextureUsage,
    GfxVertexBufferFrequency,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import { GfxrAttachmentSlot } from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import {
    GfxRenderInstList,
    GfxRendererLayer,
    makeSortKey,
    setSortKeyDepth,
} from '../gfx/render/GfxRenderInstManager.js';
import { DeviceProgram } from '../Program.js';
import { GlobalSaveManager } from '../SaveManager.js';
import { SceneContext, SceneDesc, SceneGroup } from '../SceneBase.js';
import { SceneGfx, ViewerRenderInput, Texture as ViewerTexture } from '../viewer.js';
import * as UI from '../ui.js';
import { FakeTextureHolder } from '../TextureHolder.js';
import { parseMSA, I82World, I82Atmosphere, I82PointLight } from './MSA.js';
import {
    parseTerrain,
    terrainHeightAt,
    buildTerrainMesh,
    buildWaterMesh,
    I82Terrain,
    TerrainLightBatch,
    WaterMesh,
    CELL_SIZE,
} from './Terrain.js';
import { parseStf, parseVdf, parseCdfWheel, I82Placement } from './Objects.js';
import {
    parseSixMesh,
    buildRenderMesh,
    extractWheelMounts,
    SixRenderMesh,
    SixPose,
    SixMatAnim,
    worldToPartSpace,
} from './SixMesh.js';
import { LensFlares } from './LensFlares.js';
import { buildSkyDome, buildHorizonBand } from './Sky.js';
import { buildRoadMeshes, RoadGeometry } from './RoadMesh.js';

const pathBase = `Interstate82`;
const WORLD_SCALE = 100;
const ROAD_CELL_DEPTH = 3 * WORLD_SCALE;
const scratchClip = mat4.create();
const scratchGameClip = mat4.create();
const identityModel = mat4.create();
const scratchPartModel = mat4.create();
const nativeToWorld = mat4.fromScaling(mat4.create(), [WORLD_SCALE, WORLD_SCALE, WORLD_SCALE]);
const scratchBoundsMatrix = mat4.create();
const scratchBounds = new AABB();
const ANIM_TIME_SCALE = 0.5;
const ANIM_FPS = 30;
const scratchSkyClip = mat4.create();
const scratchSkyModel = mat4.create();
const scratchCamPos = vec3.create();
const scratchLightColor = vec3.create();
const scratchFogColor = vec3.create();
const scratchObjPos = vec3.create();

const terrainBindingLayouts: GfxBindingLayoutDescriptor[] = [
    {
        numUniformBuffers: 2,
        numSamplers: 2,
        samplerEntries: [
            { dimension: GfxTextureDimension.n2DArray, formatKind: GfxSamplerFormatKind.Float },
            {
                dimension: GfxTextureDimension.n2D,
                formatKind: GfxSamplerFormatKind.UnfilterableFloat,
            },
        ],
    },
];

const worldUniforms = `
layout(std140) uniform ub_SceneParams {
    Mat4x4 u_ClipFromWorld;
    vec4 u_LightDir;
    vec4 u_Misc;
    vec4 u_LightColor;
    vec4 u_Fog;
    vec4 u_FogDist;
    vec4 u_ViewDepth;
    vec4 u_ProjectionDepth;
};
`;

const vertexFog = `
float fogAtVertex(float viewDepth, vec4 distances, float intensity) {
    if (distances.w == 0.0) {
        return 0.0;
    }
    float depth = roundEven(viewDepth);
    if (depth < -50.0) {
        return 0.0;
    }
    if (depth >= 350.0) {
        return 1.0;
    }
    if (depth <= distances.x) {
        return 0.0;
    }
    float amount = depth > distances.y ? intensity
        : intensity - (distances.y - depth) * distances.z;
    float visibility = clamp(1.0 - amount, 0.0, 1.0) * 255.0;
    return 1.0 - roundEven(roundEven(visibility * 2048.0) / 2048.0) / 255.0;
}
`;

const vertexLighting = `
vec3 sunlight(vec3 normal, vec3 lightDir) {
    float ndl = max(dot(normal, lightDir), 0.0);
    return u_LightColor.rgb * u_LightColor.w + (u_LightColor.rgb * u_Misc.y) * (ndl * ndl);
}

vec3 packVertexLight(vec3 color) {
    vec3 bytes = roundEven(roundEven(color * 255.0 * 2048.0) / 2048.0);
    color = min(bytes, vec3(255.0));
    if (bytes.g > 255.0) {
        color.r = 255.0;
    }
    if (bytes.b > 255.0) {
        color.rg = vec2(255.0);
    }
    return color / 255.0;
}
`;

const fragmentDepth = `
float windowDepth(vec2 projection) {
#if !GFX_CLIPSPACE_NEAR_ZERO()
    if (projection.x != 0.0) {
        return projection.x * gl_FragCoord.w + projection.y;
    }
#endif
    return gl_FragCoord.z;
}
`;

const roadCellDepth = `
float roadCellDepthOffset(float clipW, vec2 projectionOffset) {
    return projectionOffset.x / max(clipW + ${ROAD_CELL_DEPTH.toFixed(1)},
        ${ROAD_CELL_DEPTH.toFixed(1)}) + projectionOffset.y;
}
`;

/** Renders terrain tiles with directional light, local lights and fog. */
class TerrainProgram extends DeviceProgram {
    /** Vertex attribute location for position. */
    public static a_Position = 0;
    /** Vertex attribute location for the surface normal. */
    public static a_Normal = 1;
    /** Vertex attribute location for the terrain's local RGB lighting. */
    public static a_LocalLight = 2;
    /** Uniform buffer binding for scene transforms and draw parameters. */
    public static ub_SceneParams = 0;

    /** Transforms terrain vertices and evaluates vertex lighting and fog. */
    public override vert = `
precision highp sampler2DArray;
${GfxShaderLibrary.MatrixLibrary}
${worldUniforms}
layout(std140) uniform ub_TerrainParams {
    vec4 u_TerrainParams;
    vec4 u_WaterPlane;
};
layout(location = 0) uniform sampler2DArray u_TileArray;
layout(location = 1) uniform sampler2D u_IndexTex;
layout(location = ${TerrainProgram.a_Position}) in vec3 a_Position;
layout(location = ${TerrainProgram.a_Normal}) in vec3 a_Normal;
layout(location = ${TerrainProgram.a_LocalLight}) in vec3 a_LocalLight;
out float v_HeightAboveWater;
out vec3 v_VertexLight;
out vec2 v_TexCoord;
out float v_Fog;
#ifdef ROAD_CELL
out float v_DepthOffset;
${roadCellDepth}
#endif
${vertexFog}
${vertexLighting}
void main() {
    vec4 worldPos = vec4(a_Position, 1.0);
    v_HeightAboveWater = a_Position.y - u_WaterPlane.x;
    worldPos.y = u_WaterPlane.x + u_WaterPlane.y * v_HeightAboveWater;
    gl_Position = UnpackMatrix(u_ClipFromWorld) * worldPos;
#ifdef ROAD_CELL
    v_DepthOffset = roadCellDepthOffset(gl_Position.w, u_TerrainParams.yz);
#endif
    vec3 color = sunlight(a_Normal, u_LightDir.xyz) + a_LocalLight * u_TerrainParams.x;
    v_VertexLight = packVertexLight(color) * gl_Position.w;
    v_TexCoord = a_Position.zx * u_Misc.w;
    v_Fog = fogAtVertex(dot(u_ViewDepth, worldPos), u_FogDist, u_Fog.w) * gl_Position.w;
}
`;

    /** Samples terrain tile colors and applies lighting, fog and road-cell depth adjustments. */
    public override frag = `
precision highp float;
precision highp sampler2DArray;
${GfxShaderLibrary.MatrixLibrary}
layout(location = 0) uniform sampler2DArray u_TileArray;
layout(location = 1) uniform sampler2D u_IndexTex;
${worldUniforms}
in float v_HeightAboveWater;
in vec3 v_VertexLight;
in vec2 v_TexCoord;
in float v_Fog;
${fragmentDepth}
#ifdef ROAD_CELL
in float v_DepthOffset;
#endif
void main() {
    if (v_HeightAboveWater < 0.0) {
        discard;
    }
#ifdef ROAD_CELL
    gl_FragDepth = clamp(windowDepth(u_ProjectionDepth.xy)
        - v_DepthOffset * gl_FragCoord.w, 0.0, 1.0);
#elif !GFX_CLIPSPACE_NEAR_ZERO()
    gl_FragDepth = windowDepth(u_ProjectionDepth.xy);
#endif
    float cellDim = u_LightDir.w;
    vec2 cellCoord = v_TexCoord * cellDim;
    ivec2 cell = ivec2(clamp(floor(cellCoord), vec2(0.0), vec2(cellDim - 1.0)));
    float packed = texelFetch(TEXTURE(u_IndexTex), cell, 0).r;
    float layer = mod(packed, 64.0);
    float rot = mod(floor(packed / 64.0), 4.0);
    float hflip = mod(floor(packed / 512.0), 2.0);
    float vflip = mod(floor(packed / 1024.0), 2.0);
    float a = rot * 1.5707963;
    float cs = cos(a), sn = sin(a);
    mat2 orient = mat2(vec2(cs, -sn) * (1.0 - 2.0 * hflip), vec2(sn, cs) * (1.0 - 2.0 * vflip));
    vec2 grid = cellCoord.yx;
    vec2 tileUV = orient * (fract(grid) - 0.5) + 0.5;
    vec4 t_Color = textureGrad(SAMPLER_2DArray(u_TileArray), vec3(tileUV, layer),
                               orient * dFdx(grid), orient * dFdy(grid));
    vec3 lit = t_Color.rgb * (v_VertexLight * gl_FragCoord.w);
    gl_FragColor = vec4(mix(lit, u_Fog.rgb, v_Fog * gl_FragCoord.w), 1.0);
}
`;
}

/** Quantizes the rendered frame to RGB565 color precision. */
class RGB565Program extends DeviceProgram {
    /** Color texture binding shared by both shader stages. */
    public override both = `layout(binding = 0) uniform sampler2D u_Color;`;
    /** Highest texture sampler binding reserved by the program. */
    public override maxSamplerBinding = 0;
    /** Generates the full-screen triangle for color conversion. */
    public override vert = GfxShaderLibrary.fullscreenVS;
    /** Quantizes red and blue to five bits and green to six bits. */
    public override frag = `
void main() {
    vec4 color = texelFetch(TEXTURE(u_Color), ivec2(gl_FragCoord.xy), 0);
    ivec3 rgb = ivec3(round(color.rgb * 255.0)) >> ivec3(3, 2, 3);
    rgb = (rgb << ivec3(3, 2, 3)) | (rgb >> ivec3(2, 4, 2));
    gl_FragColor = vec4(vec3(rgb) / 255.0, color.a);
}
`;
}

/** Renders the sky dome and horizon band with a height cutoff. */
class SkyProgram extends DeviceProgram {
    /** Highest texture sampler binding reserved by the program. */
    public override maxSamplerBinding = 0;
    /** Vertex attribute location for position. */
    public static a_Position = 0;
    /** Vertex attribute location for texture coordinates. */
    public static a_TexCoord = 1;
    /** Uniform buffer binding for the sky transform and sky parameters. */
    public static ub_SkyParams = 0;
    /** Transforms sky vertices and computes height for clipping. */
    public override vert = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_SkyParams {
    Mat4x4 u_SkyClipFromLocal;
    vec4 u_ClipHeight;
};
layout(location = ${SkyProgram.a_Position}) in vec3 a_Position;
layout(location = ${SkyProgram.a_TexCoord}) in vec2 a_TexCoord;
out vec2 v_TexCoord;
out float v_ClipHeight;
void main() {
    gl_Position = UnpackMatrix(u_SkyClipFromLocal) * vec4(a_Position, 1.0);
    v_TexCoord = a_TexCoord;
    v_ClipHeight = a_Position.y * u_ClipHeight.x + u_ClipHeight.y;
}
`;
    /** Samples the sky texture above the height cutoff. */
    public override frag = `
precision highp float;
${GfxShaderLibrary.MatrixLibrary}
layout(location = 0) uniform sampler2D u_Tex;
in vec2 v_TexCoord;
in float v_ClipHeight;
void main() {
    if (v_ClipHeight < 0.0) {
        discard;
    }
    gl_FragColor = texture(SAMPLER_2D(u_Tex), v_TexCoord);
}
`;
}

const skyMegaState = {
    depthCompare: GfxCompareMode.Always,
    depthWrite: false,
    cullMode: GfxCullMode.None,
};
const horizonMegaState = setAttachmentStateSimple(
    { ...skyMegaState },
    {
        blendMode: GfxBlendMode.Add,
        blendSrcFactor: GfxBlendFactor.SrcAlpha,
        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
    },
);
const skyBindingLayouts: GfxBindingLayoutDescriptor[] = [{ numUniformBuffers: 1, numSamplers: 1 }];

/** Draws colored markers for object placements. */
class ObjectMarkerProgram extends DeviceProgram {
    /** Vertex attribute location for position. */
    public static a_Position = 0;
    /** Vertex attribute location for marker color. */
    public static a_Color = 1;
    /** Uniform buffer binding for scene transforms and draw parameters. */
    public static ub_SceneParams = 0;
    /** Projects marker vertices and passes their colors to the fragment stage. */
    public override vert = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_SceneParams {
    Mat4x4 u_ClipFromWorld;
    vec4 u_LightDir;
};
layout(location = ${ObjectMarkerProgram.a_Position}) in vec3 a_Position;
layout(location = ${ObjectMarkerProgram.a_Color}) in vec3 a_Color;
out vec3 v_Color;
void main() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Position, 1.0);
    v_Color = a_Color;
}
`;
    /** Writes the interpolated marker color. */
    public override frag = `
in vec3 v_Color;
void main() { gl_FragColor = vec4(v_Color, 1.0); }
`;
}

function objMeshFrag(blend: boolean): string {
    return `
precision highp float;
${GfxShaderLibrary.MatrixLibrary}
layout(location = 0) uniform sampler2D u_Texture;
${worldUniforms}
#ifdef REFLECTION_MAP
in vec3 v_Reflection;
#endif
in vec4 v_VertexLight;
in vec2 v_TexCoord;
in vec3 v_WorldPos;
in float v_Fog;
${fragmentDepth}
void main() {
#if !GFX_CLIPSPACE_NEAR_ZERO()
    gl_FragDepth = windowDepth(u_ProjectionDepth.xy);
#endif
    vec3 n = normalize(cross(dFdx(v_WorldPos), dFdy(v_WorldPos)));
    float shade = u_LightColor.w + u_Misc.y
        * clamp(abs(dot(n, normalize(u_LightDir.xyz))), 0.0, 1.0);
    vec2 dx = dFdx(v_TexCoord), dy = dFdy(v_TexCoord);
    vec2 size = vec2(textureSize(TEXTURE(u_Texture), 0));
    float lx = dot(dx * size, dx * size), ly = dot(dy * size, dy * size);
    vec4 t_Color;
    if (u_Misc.x > 0.0 && max(lx, ly) > 4.0) {
        vec2 offset = 0.25 * (lx > ly ? dx : dy);
        if (lx > ly) {
            dx *= 0.5;
        } else {
            dy *= 0.5;
        }
        t_Color = 0.5 * (textureGrad(SAMPLER_2D(u_Texture), v_TexCoord - offset, dx, dy)
                       + textureGrad(SAMPLER_2D(u_Texture), v_TexCoord + offset, dx, dy));
    } else {
        t_Color = textureGrad(SAMPLER_2D(u_Texture), v_TexCoord, dx, dy);
    }
    ${blend ? 'if (t_Color.a < 0.0625) { discard; }' : ''}
    vec4 vertexLight = v_VertexLight * gl_FragCoord.w;
    vec3 lighting = u_LightColor.rgb * shade * (1.0 - vertexLight.a) + vertexLight.rgb;
#ifdef POINT_LIGHT_COUNT
    lighting = min(lighting, vec3(1.0));
#endif
    vec3 lit = t_Color.rgb * lighting;
#ifdef REFLECTION_MAP
    lit = min(vec3(1.0), lit + texture(SAMPLER_2D(u_ReflectionMap), v_Reflection.xy).rgb
        * (v_Reflection.z * t_Color.a));
#endif
#ifdef WINDOW_ROWS
    vec2 windowUV = v_TexCoord * vec2(1.0, float(WINDOW_ROWS)) / 32.0;
    vec3 windows = texelFetch(TEXTURE(u_WindowMask), ivec2(fract(windowUV) * 32.0), 0).rgb;
    lit = mix(windows, lit, t_Color.a);
#endif
    gl_FragColor = vec4(mix(lit, u_Fog.rgb, v_Fog * gl_FragCoord.w),
        ${blend ? 't_Color.a' : '1.0'});
}
`;
}

/** Shades model materials with vertex lighting, fog and optional window or reflection textures. */
class ObjectMeshProgram extends DeviceProgram {
    /** Highest texture sampler binding reserved by the program. */
    public override maxSamplerBinding = 0;
    /** Vertex attribute location for position. */
    public static a_Position = 0;
    /** Vertex attribute location for texture coordinates. */
    public static a_TexCoord = 1;
    /** Vertex attribute location for precomputed material lighting. */
    public static a_BakedLight = 2;
    /** Vertex attribute location for the surface normal. */
    public static a_Normal = 3;
    /** Uniform buffer binding for model transforms and material lighting. */
    public static ub_ObjectParams = 1;
    /** Transforms model vertices and evaluates their lighting and fog. */
    public override vert = `
${GfxShaderLibrary.MatrixLibrary}
${worldUniforms}
layout(std140) uniform ub_ObjectParams {
    Mat4x4 u_WorldFromLocal;
#ifdef POINT_LIGHT_COUNT
    vec4 u_LightFade;
    vec4 u_PointLights[POINT_LIGHT_COUNT * 2];
#endif
#ifdef REFLECTION_MAP
    vec4 u_ReflectionEye;
#endif
    vec4 u_UVXform;
};
layout(location = ${ObjectMeshProgram.a_Position}) in vec3 a_Position;
layout(location = ${ObjectMeshProgram.a_TexCoord}) in vec2 a_TexCoord;
layout(location = ${ObjectMeshProgram.a_BakedLight}) in vec4 a_BakedLight;
layout(location = ${ObjectMeshProgram.a_Normal}) in vec4 a_Normal;
#ifdef REFLECTION_MAP
out vec3 v_Reflection;
#endif
out vec4 v_VertexLight;
out vec2 v_TexCoord;
out vec3 v_WorldPos;
out float v_Fog;
${vertexFog}
${vertexLighting}
void main() {
    vec3 wp = (UnpackMatrix(u_WorldFromLocal) * vec4(a_Position, 1.0)).xyz;
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(wp, 1.0);
    vec3 color = a_BakedLight.rgb;
    if (a_Normal.w > 0.0 && a_BakedLight.a == 0.0) {
        vec3 localLight = u_LightDir.xyz * mat3(UnpackMatrix(u_WorldFromLocal));
        color = sunlight(a_Normal.xyz, localLight);
    }
#ifdef POINT_LIGHT_COUNT
    for (int i = 0; i < POINT_LIGHT_COUNT; i++) {
        vec4 light = u_PointLights[i * 2];
        vec3 delta = a_Position - light.xyz;
        float falloff = max(0.0, light.w - dot(delta, delta)) * u_LightFade.x;
        color += u_PointLights[i * 2 + 1].rgb * falloff;
    }
#endif
    color = packVertexLight(color);
    v_VertexLight = vec4(color, max(a_Normal.w, a_BakedLight.a)) * (gl_Position.w * u_Misc.z);
    v_TexCoord = a_TexCoord * u_UVXform.zw + vec2(u_UVXform.x, -u_UVXform.y);
#ifdef REFLECTION_MAP
    vec3 ray = normalize(mat3(UnpackMatrix(u_WorldFromLocal))
        * reflect(a_Position - u_ReflectionEye.xyz, a_Normal.xyz));
    float u = (atan(ray.z, ray.x) + 3.14159265) * 0.15915;
    v_Reflection = vec3(u, 0.5 - 0.5 * ray.y, u_ReflectionEye.w);
#endif
    v_WorldPos = wp;
    v_Fog = fogAtVertex(dot(u_ViewDepth, vec4(v_WorldPos, 1.0)),
        u_FogDist, u_Fog.w) * gl_Position.w;
}
`;
    /** Samples the material texture and combines material effects, lighting and fog. */
    public override frag = objMeshFrag(false);
    /**
     * Configures material shading for an object draw.
     * @param blend Whether to preserve texture alpha for blending.
     * @param lightCount Number of point lights in the shader variant.
     * @param windowRows Number of rows in the lit window mask, or zero to disable the mask.
     * @param reflection Whether to sample a reflection map.
     */
    constructor(blend = false, lightCount = 0, windowRows = 0, reflection = false) {
        super();
        if (windowRows) {
            this.maxSamplerBinding = 1;
            this.both = 'layout(binding = 1) uniform sampler2D u_WindowMask;\n';
            this.setDefineString('WINDOW_ROWS', String(windowRows));
        }
        if (reflection) {
            this.maxSamplerBinding = 1;
            this.both = 'layout(binding = 1) uniform sampler2D u_ReflectionMap;\n';
            this.setDefineBool('REFLECTION_MAP', true);
        }
        if (lightCount) {
            this.setDefineString('POINT_LIGHT_COUNT', String(lightCount));
        }
        this.frag = objMeshFrag(blend);
    }
}

const objectMeshBindingLayouts: GfxBindingLayoutDescriptor[] = [
    { numUniformBuffers: 2, numSamplers: 1 },
];
const twoTextureBindingLayouts: GfxBindingLayoutDescriptor[] = [
    { numUniformBuffers: 2, numSamplers: 2 },
];
const windowMaskName = 'dplights.bmp';

const waterMaterial = 'hg44sa1.bmp';

/** Renders translucent water with animated texture coordinates and fog. */
class WaterProgram extends DeviceProgram {
    /** Highest texture sampler binding reserved by the program. */
    public override maxSamplerBinding = 0;
    /** Vertex attribute location for position. */
    public static a_Position = 0;
    /** Uniform buffer binding for water color, motion and depth settings. */
    public static ub_WaterParams = 1;
    /** Water transform, fog and texture declarations shared by both shader stages. */
    public override both = `
${GfxShaderLibrary.MatrixLibrary}
${worldUniforms}
layout(std140) uniform ub_WaterParams {
    vec4 u_WaterMisc;
};
layout(location = 0) uniform sampler2D u_WaterTexture;
`;
    /** Transforms the water surface and calculates texture coordinates, depth offset and fog. */
    public override vert = `
layout(location = ${WaterProgram.a_Position}) in vec4 a_Position;
out vec2 v_TexCoord;
out float v_Fog;
out float v_DepthOffset;
${roadCellDepth}
${vertexFog}
void main() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Position.xyz, 1.0);
    v_DepthOffset = a_Position.w * roadCellDepthOffset(gl_Position.w, u_WaterMisc.yz);
    v_TexCoord = a_Position.xz / ${CELL_SIZE}.0 + u_WaterMisc.x;
    v_Fog = fogAtVertex(dot(u_ViewDepth, vec4(a_Position.xyz, 1.0)),
        u_FogDist, u_Fog.w) * gl_Position.w;
}
`;
    /** Applies the water texture, fog, opacity and depth adjustment. */
    public override frag = `
in vec2 v_TexCoord;
in float v_Fog;
in float v_DepthOffset;
${fragmentDepth}
void main() {
    gl_FragDepth = clamp(windowDepth(u_ProjectionDepth.xy)
        - v_DepthOffset * gl_FragCoord.w, 0.0, 1.0);
    vec3 col = texture(SAMPLER_2D(u_WaterTexture), v_TexCoord).rgb * (128.0 / 255.0);
    gl_FragColor = vec4(mix(col, u_Fog.rgb, v_Fog * gl_FragCoord.w), 128.0 / 255.0);
}
`;
}

const waterMegaState = setAttachmentStateSimple(
    { depthWrite: false, cullMode: GfxCullMode.None },
    {
        blendMode: GfxBlendMode.Add,
        blendSrcFactor: GfxBlendFactor.SrcAlpha,
        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
    },
);

const objBlendMegaState = setAttachmentStateSimple(
    { depthWrite: true, cullMode: GfxCullMode.Back },
    {
        blendMode: GfxBlendMode.Add,
        blendSrcFactor: GfxBlendFactor.SrcAlpha,
        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
    },
);

interface WeatherParams {
    count: number;
    box: number;
    fall: number;
    drift: number;
    halfW: number;
    stretch: number;
    color: [number, number, number];
}
const SNOW_PARAMS: WeatherParams = {
    count: 1200,
    box: 44,
    fall: 3.5,
    drift: 1.2,
    halfW: 0.22,
    stretch: 1.0,
    color: [1.0, 1.0, 1.0],
};
const RAIN_PARAMS: WeatherParams = {
    count: 1600,
    box: 44,
    fall: 42,
    drift: 0.0,
    halfW: 0.06,
    stretch: 7.0,
    color: [0.7, 0.75, 0.8],
};

/** Draws precipitation particles around the camera. */
class WeatherProgram extends DeviceProgram {
    /** Highest texture sampler binding reserved by the program. */
    public override maxSamplerBinding = 0;
    /** Vertex attribute location for the particle's initial offset in the weather volume. */
    public static a_Seed = 0;
    /** Vertex attribute location for the corner of a camera-facing particle. */
    public static a_Corner = 1;
    /** Vertex attribute location for texture coordinates. */
    public static a_TexCoord = 2;
    /** Uniform buffer binding for particle motion and billboard orientation. */
    public static ub_WeatherParams = 0;
    /** Moves precipitation particles and aligns their quads with the camera. */
    public override vert = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_WeatherParams {
    Mat4x4 u_ClipFromWorld;
    vec4 u_Right;
    vec4 u_Up;
    vec4 u_CamPos;
    vec4 u_Params;
    vec4 u_ProjectionDepth;
};
layout(location = ${WeatherProgram.a_Seed}) in vec3 a_Seed;
layout(location = ${WeatherProgram.a_Corner}) in vec2 a_Corner;
layout(location = ${WeatherProgram.a_TexCoord}) in vec2 a_TexCoord;
out vec2 v_TexCoord;
void main() {
    float box = u_Params.x, t = u_CamPos.w;
    vec3 p = a_Seed * box;
    p.y -= t * u_Params.y;
    p.x += sin(t * 0.7 + a_Seed.z * 31.0) * u_Params.z;
    p.z += cos(t * 0.6 + a_Seed.x * 27.0) * u_Params.z;
    p += box * floor((u_CamPos.xyz - p) / box + 0.5);
    vec3 wp = p + u_Right.xyz * (a_Corner.x * u_Right.w)
        + u_Up.xyz * (a_Corner.y * u_Right.w * u_Up.w);
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(wp, 1.0);
    v_TexCoord = a_TexCoord;
}
`;
    /** Samples precipitation sprites and discards transparent fragments. */
    public override frag = `
precision highp float;
${GfxShaderLibrary.MatrixLibrary}
layout(location = 0) uniform sampler2D u_Tex;
layout(std140) uniform ub_WeatherParams {
    Mat4x4 u_ClipFromWorld;
    vec4 u_Right;
    vec4 u_Up;
    vec4 u_CamPos;
    vec4 u_Params;
    vec4 u_ProjectionDepth;
};
${fragmentDepth}
in vec2 v_TexCoord;
void main() {
    vec4 t_Color = texture(SAMPLER_2D(u_Tex), v_TexCoord);
    if (t_Color.a < 0.02) { discard; }
#if !GFX_CLIPSPACE_NEAR_ZERO()
    gl_FragDepth = windowDepth(u_ProjectionDepth.xy);
#endif
    gl_FragColor = vec4(t_Color.rgb, t_Color.a);
}
`;
}
const weatherBindingLayouts: GfxBindingLayoutDescriptor[] = [
    { numUniformBuffers: 1, numSamplers: 1 },
];
const weatherMegaState = setAttachmentStateSimple(
    { depthWrite: false, cullMode: GfxCullMode.None },
    {
        blendMode: GfxBlendMode.Add,
        blendSrcFactor: GfxBlendFactor.SrcAlpha,
        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
    },
);

function buildWeatherParticles(count: number): { vertices: Float32Array; indices: Uint32Array } {
    let s = 0x9e3779b9 >>> 0;
    const rnd = (): number => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const corners = [
        [-1, -1, 0, 1],
        [1, -1, 1, 1],
        [1, 1, 1, 0],
        [-1, 1, 0, 0],
    ];
    const verts = new Float32Array(count * 4 * 7);
    const indices = new Uint32Array(count * 6);
    let vo = 0,
        io = 0;
    for (let i = 0; i < count; i++) {
        const sx = rnd(),
            sy = rnd(),
            sz = rnd();
        const base = i * 4;
        for (const c of corners) {
            verts[vo++] = sx;
            verts[vo++] = sy;
            verts[vo++] = sz;
            verts[vo++] = c[0];
            verts[vo++] = c[1];
            verts[vo++] = c[2];
            verts[vo++] = c[3];
        }
        indices[io++] = base;
        indices[io++] = base + 1;
        indices[io++] = base + 2;
        indices[io++] = base;
        indices[io++] = base + 2;
        indices[io++] = base + 3;
    }
    return { vertices: verts, indices };
}

interface Mesh {
    vertexBuffer: GfxBuffer;
    indexBuffer: GfxBuffer;
    indexCount: number;
    inputLayout: GfxInputLayout;
}

interface ObjDrawGPU {
    reflective: boolean;
    windowRows: number;
    bounds?: AABB;
    center?: vec3;
    radius: number;
    transform?: Float32Array;
    part?: number;
    texture: GfxTexture;
    start: number;
    count: number;
    anim?: SixMatAnim;
    transparent: boolean;
}

function evalUVAnim(anim: SixMatAnim, t: number): [number, number, number, number] {
    const kf = anim.keyframes;
    const t0 = kf[0].time,
        t1 = kf[kf.length - 1].time;
    const span = t1 - t0;
    const lt = span > 1e-6 ? t0 + ((((t - t0) % span) + span) % span) : t0;
    let i = 0;
    while (i < kf.length - 1 && kf[i + 1].time <= lt) {
        i++;
    }
    const a = kf[i],
        b = kf[Math.min(i + 1, kf.length - 1)];
    const d = b.time - a.time;
    const f = d > 1e-6 ? (lt - a.time) / d : 0;
    return [
        a.uOff + (b.uOff - a.uOff) * f,
        a.vOff + (b.vOff - a.vOff) * f,
        a.uScale + (b.uScale - a.uScale) * f,
        a.vScale + (b.vScale - a.vScale) * f,
    ];
}

interface ObjMeshGPU {
    bounds: AABB;
    pose?: SixPose;
    vertexBuffer: GfxBuffer;
    colorBuffer: GfxBuffer;
    normalBuffer: GfxBuffer;
    indexBuffer: GfxBuffer;
    inputLayout: GfxInputLayout;
    draws: ObjDrawGPU[];
}

function placementMatrix(dst: mat4, rot: number[], pos: [number, number, number]): void {
    dst[0] = rot[0];
    dst[4] = rot[3];
    dst[8] = rot[6];
    dst[12] = pos[0];
    dst[1] = rot[1];
    dst[5] = rot[4];
    dst[9] = rot[7];
    dst[13] = pos[1];
    dst[2] = rot[2];
    dst[6] = rot[5];
    dst[10] = rot[8];
    dst[14] = pos[2];
    dst[3] = 0;
    dst[7] = 0;
    dst[11] = 0;
    dst[15] = 1;
}

/** Renders an Interstate '82 world and configures its camera and atmosphere. */
class I82Scene implements SceneGfx {
    private renderHelper: GfxRenderHelper;
    private renderInstList = new GfxRenderInstList();
    private program: GfxProgram;
    private roadCellProgram: GfxProgram;
    private roadCells: Set<number>;
    private skyProgram: GfxProgram;
    private rgb565Program: GfxProgram;
    private objectMeshProgram: GfxProgram;
    private pointLights: I82PointLight[];
    private visiblePartLights: I82PointLight[] = [];
    private lightPrograms = new Map<number, GfxProgram>();
    private objectMeshBlendProgram: GfxProgram;
    private waterProgram: GfxProgram;
    private waterMesh: Mesh | undefined;
    private waterLevel: number;
    private reflectiveCells?: Uint8Array;
    private waterTexture?: GfxTexture;
    private windowMask?: GfxTexture;
    private sampler: GfxSampler;
    private indexSampler: GfxSampler;
    private objSampler: GfxSampler;
    private samplerAniso: GfxSampler;
    private objSamplerAniso: GfxSampler;
    private anisoEnabled = true;
    private weatherEnabled = true;
    private mesh: Mesh;
    private terrainLightGeneration = 0;
    private terrainLightAltitude = NaN;
    private skyDome: Mesh;
    private skyHorizon: Mesh;
    private zeroAttributeBuffer: GfxBuffer;
    private attributeBuffers: GfxBuffer[] = [];
    private objMeshes = new Map<string, ObjMeshGPU>();
    private objPlacements: { mesh: ObjMeshGPU; model: mat4; bounds?: AABB }[] = [];
    private roadDraws: {
        vertexBuffer: GfxBuffer;
        indexBuffer: GfxBuffer;
        indexCount: number;
        inputLayout: GfxInputLayout;
        texture: GfxTexture;
    }[] = [];
    private objTextures: GfxTexture[] = [];
    private lensFlares?: LensFlares;
    private clampSampler: GfxSampler;
    private weatherProgram: GfxProgram;
    private weatherInputLayout: GfxInputLayout;
    private weatherSampler: GfxSampler;
    private weatherMesh: Mesh | undefined;
    private weatherTexture: GfxTexture | undefined;
    private weatherParams: WeatherParams | undefined;
    private radius: number;
    /** Optional gallery camera transform in viewer coordinates. */
    public lineupCamera?: mat4;
    private centerX: number;
    private centerZ: number;
    private cellDim: number;
    private lightDir: vec3;
    private surface: I82Atmosphere;
    private underground?: I82Atmosphere;
    private lightingEnabled = true;
    private undergroundLighting: boolean;
    private reflectionTexture?: GfxTexture;
    private undergroundReflectionTexture?: GfxTexture;
    private fogEnabled = false;
    /** Textures available in the viewer's texture browser. */
    public textureHolder: FakeTextureHolder;

    /**
     * Prepares mission geometry, textures and lighting for rendering.
     * @param context Viewer services and graphics device.
     * @param sceneId Mission or gallery identifier.
     * @param world Mission atmosphere, lights and object placements.
     * @param vertices Packed terrain vertices.
     * @param indices Terrain triangle indices.
     * @param extent Width of the square terrain in game units.
     * @param centerX Terrain center X in game units.
     * @param centerZ Terrain center Z in game units.
     * @param cellDim Number of terrain subtiles along each axis.
     * @param cellSpheres Optional bounding spheres for terrain cell culling.
     * @param terrainLightBatches Light batches indexed by terrain cell.
     * @param meshData Renderable models indexed by placement filename.
     * @param wheelData Wheel models and chassis mounts for vehicles.
     * @param objTextures Textures for object materials.
     * @param skyTexture Sky dome texture.
     * @param horizonTexture Panoramic horizon texture.
     * @param tileArray Texture array of terrain surfaces.
     * @param indexTex Lookup texture for terrain tile selection and orientation.
     * @param waterGeo Optional water geometry and reflection cells.
     * @param roadGeo Road meshes and terrain cells crossed by roads.
     * @param worldTextures Textures for mission surfaces, including roads.
     * @param weatherTex Optional precipitation texture.
     */
    constructor(
        context: SceneContext,
        sceneId: string,
        world: I82World,
        vertices: Float32Array,
        indices: Uint32Array,
        extent: number,
        centerX: number,
        centerZ: number,
        cellDim: number,
        private cellSpheres: Float32Array | undefined,
        private terrainLightBatches: Map<number, TerrainLightBatch[]>,
        meshData: Map<string, SixRenderMesh>,
        wheelData: Map<string, VehicleWheels>,
        objTextures: Map<string, GfxTexture>,
        private skyTexture: GfxTexture,
        private horizonTexture: GfxTexture,
        private tileArray: GfxTexture,
        private indexTex: GfxTexture,
        waterGeo: WaterMesh | undefined,
        roadGeo: RoadGeometry,
        worldTextures: Map<string, GfxTexture>,
        weatherTex: GfxTexture | undefined,
    ) {
        this.renderHelper = new GfxRenderHelper(context.device, context);
        const cache = this.renderHelper.renderCache;
        this.pointLights = world.lights.filter((light) => !light.prelight);
        this.program = cache.createProgram(new TerrainProgram());
        this.roadCells = roadGeo.cells;
        const roadCellProgram = new TerrainProgram();
        roadCellProgram.setDefineBool('ROAD_CELL', true);
        this.roadCellProgram = cache.createProgram(roadCellProgram);
        this.skyProgram = cache.createProgram(new SkyProgram());
        this.rgb565Program = cache.createProgram(new RGB565Program());
        this.surface = world.surface;
        this.underground = world.underground;
        this.undergroundLighting =
            !this.underground ||
            this.underground.lightAmbient !== 0 ||
            this.underground.lightDiffuse !== 0;
        this.cellDim = cellDim;
        this.sampler = cache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
        });
        this.indexSampler = cache.createSampler({
            minFilter: GfxTexFilterMode.Point,
            magFilter: GfxTexFilterMode.Point,
            mipFilter: GfxMipFilterMode.Nearest,
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
        });
        this.mesh = {
            vertexBuffer: createBufferFromData(
                context.device,
                GfxBufferUsage.Vertex,
                GfxBufferFrequencyHint.Static,
                vertices.buffer,
            ),
            indexBuffer: createBufferFromData(
                context.device,
                GfxBufferUsage.Index,
                GfxBufferFrequencyHint.Static,
                indices.buffer,
            ),
            indexCount: indices.length,
            inputLayout: cache.createInputLayout({
                vertexAttributeDescriptors: [
                    {
                        location: TerrainProgram.a_Position,
                        bufferIndex: 0,
                        bufferByteOffset: 0,
                        format: GfxFormat.F32_RGB,
                    },
                    {
                        location: TerrainProgram.a_Normal,
                        bufferIndex: 0,
                        bufferByteOffset: 3 * 4,
                        format: GfxFormat.F32_RGB,
                    },
                    {
                        location: TerrainProgram.a_LocalLight,
                        bufferIndex: 0,
                        bufferByteOffset: 6 * 4,
                        format: GfxFormat.F32_RGB,
                    },
                ],
                vertexBufferDescriptors: [
                    { byteStride: 9 * 4, frequency: GfxVertexBufferFrequency.PerVertex },
                ],
                indexBufferFormat: GfxFormat.U32_R,
            }),
        };
        const skyInputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: SkyProgram.a_Position,
                    bufferIndex: 0,
                    bufferByteOffset: 0,
                    format: GfxFormat.F32_RGB,
                },
                {
                    location: SkyProgram.a_TexCoord,
                    bufferIndex: 0,
                    bufferByteOffset: 3 * 4,
                    format: GfxFormat.F32_RG,
                },
            ],
            vertexBufferDescriptors: [
                { byteStride: 5 * 4, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
            indexBufferFormat: GfxFormat.U32_R,
        });
        const makeSkyMesh = (sm: { vertices: Float32Array; indices: Uint32Array }): Mesh => ({
            vertexBuffer: createBufferFromData(
                context.device,
                GfxBufferUsage.Vertex,
                GfxBufferFrequencyHint.Static,
                sm.vertices.buffer,
            ),
            indexBuffer: createBufferFromData(
                context.device,
                GfxBufferUsage.Index,
                GfxBufferFrequencyHint.Static,
                sm.indices.buffer,
            ),
            indexCount: sm.indices.length,
            inputLayout: skyInputLayout,
        });
        this.skyDome = makeSkyMesh(buildSkyDome());
        this.skyHorizon = makeSkyMesh(buildHorizonBand(world.horizonHeight));

        this.centerX = centerX;
        this.centerZ = centerZ;
        this.radius = extent / 2;
        const length = Math.fround(Math.hypot(...world.lightDir));
        this.lightDir = vec3.scale(
            vec3.create(),
            world.lightDir,
            length ? Math.fround(0.9999998807907104 / length) : 0,
        );

        this.objectMeshProgram = cache.createProgram(new ObjectMeshProgram());
        this.objectMeshBlendProgram = cache.createProgram(new ObjectMeshProgram(true));
        this.objSampler = cache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            maxLOD: 0,
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
        });
        this.samplerAniso = cache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Linear,
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
            maxAnisotropy: 16,
        });
        this.objSamplerAniso = cache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Linear,
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
            maxAnisotropy: 16,
        });
        const white = context.device.createTexture(
            makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 1, 1, 1),
        );
        context.device.uploadTextureData(white, 0, [new Uint8Array([200, 200, 200, 255])]);
        this.objTextures.push(white, ...objTextures.values());
        const viewerTextures: ViewerTexture[] = [];
        const addTex = (name: string, t: GfxTexture | undefined): void => {
            if (t === undefined) {
                return;
            }
            t.ResourceName = name;
            viewerTextures.push({ gfxTexture: t });
        };
        for (const [name, t] of objTextures) {
            addTex(name, t);
        }
        for (const [name, t] of worldTextures) {
            addTex(name, t);
        }
        addTex('sky', skyTexture);
        addTex('horizon', horizonTexture);
        this.reflectionTexture = worldTextures.get(world.reflectionMap);
        this.undergroundReflectionTexture = world.undergroundReflectionMap
            ? worldTextures.get(world.undergroundReflectionMap)
            : undefined;
        addTex('weather', weatherTex);
        this.textureHolder = new FakeTextureHolder(viewerTextures);
        const halo = objTextures.get('lfhhead.tga'),
            reflection = objTextures.get('lffwhite.tga');
        if (halo && reflection) {
            this.lensFlares = new LensFlares(
                this.renderHelper,
                halo,
                reflection,
                vertices,
                indices,
                cellDim,
                extent / cellDim,
                !!cellSpheres,
            );
        }
        this.clampSampler = cache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
        });
        this.weatherProgram = cache.createProgram(new WeatherProgram());
        this.weatherSampler = cache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
        });
        this.weatherInputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: WeatherProgram.a_Seed,
                    bufferIndex: 0,
                    bufferByteOffset: 0,
                    format: GfxFormat.F32_RGB,
                },
                {
                    location: WeatherProgram.a_Corner,
                    bufferIndex: 0,
                    bufferByteOffset: 3 * 4,
                    format: GfxFormat.F32_RG,
                },
                {
                    location: WeatherProgram.a_TexCoord,
                    bufferIndex: 0,
                    bufferByteOffset: 5 * 4,
                    format: GfxFormat.F32_RG,
                },
            ],
            vertexBufferDescriptors: [
                { byteStride: 7 * 4, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
            indexBufferFormat: GfxFormat.U32_R,
        });
        if (world.weather !== undefined && weatherTex !== undefined) {
            this.weatherParams = world.weather === 'snow' ? SNOW_PARAMS : RAIN_PARAMS;
            this.weatherTexture = weatherTex;
            const wp = buildWeatherParticles(this.weatherParams.count);
            this.weatherMesh = {
                vertexBuffer: createBufferFromData(
                    context.device,
                    GfxBufferUsage.Vertex,
                    GfxBufferFrequencyHint.Static,
                    wp.vertices.buffer,
                ),
                indexBuffer: createBufferFromData(
                    context.device,
                    GfxBufferUsage.Index,
                    GfxBufferFrequencyHint.Static,
                    wp.indices.buffer,
                ),
                indexCount: wp.indices.length,
                inputLayout: this.weatherInputLayout,
            };
        }
        this.zeroAttributeBuffer = createBufferFromData(
            context.device,
            GfxBufferUsage.Vertex,
            GfxBufferFrequencyHint.Static,
            new ArrayBuffer(16),
        );
        const objMeshInputLayout = (hasColors: boolean, hasNormals: boolean) =>
            cache.createInputLayout({
                vertexAttributeDescriptors: [
                    {
                        location: ObjectMeshProgram.a_Position,
                        bufferIndex: 0,
                        bufferByteOffset: 0,
                        format: GfxFormat.F32_RGB,
                    },
                    {
                        location: ObjectMeshProgram.a_TexCoord,
                        bufferIndex: 0,
                        bufferByteOffset: 3 * 4,
                        format: GfxFormat.F32_RG,
                    },
                    {
                        location: ObjectMeshProgram.a_BakedLight,
                        bufferIndex: 1,
                        bufferByteOffset: 0,
                        format: GfxFormat.U8_RGBA_NORM,
                    },
                    {
                        location: ObjectMeshProgram.a_Normal,
                        bufferIndex: 2,
                        bufferByteOffset: 0,
                        format: hasNormals ? GfxFormat.F32_RGB : GfxFormat.F32_RGBA,
                    },
                ],
                vertexBufferDescriptors: [
                    { byteStride: 5 * 4, frequency: GfxVertexBufferFrequency.PerVertex },
                    {
                        byteStride: 4,
                        frequency: hasColors
                            ? GfxVertexBufferFrequency.PerVertex
                            : GfxVertexBufferFrequency.PerInstance,
                    },
                    {
                        byteStride: hasNormals ? 12 : 16,
                        frequency: hasNormals
                            ? GfxVertexBufferFrequency.PerVertex
                            : GfxVertexBufferFrequency.PerInstance,
                    },
                ],
                indexBufferFormat: GfxFormat.U32_R,
            });
        const vertexBounds = (rm: SixRenderMesh, start: number, count: number): AABB => {
            const bounds = new AABB();
            for (let i = start; i < start + count; i++) {
                const v = rm.indices[i] * 5;
                vec3.set(scratchObjPos, rm.vertices[v], rm.vertices[v + 1], rm.vertices[v + 2]);
                bounds.unionPoint(scratchObjPos);
            }
            return bounds;
        };
        const attributeBuffer = (data?: ArrayBuffer) => {
            if (!data) {
                return this.zeroAttributeBuffer;
            }
            const buffer = createBufferFromData(
                context.device,
                GfxBufferUsage.Vertex,
                GfxBufferFrequencyHint.Static,
                data,
            );
            this.attributeBuffers.push(buffer);
            return buffer;
        };
        const buildObjGPU = (rm: SixRenderMesh): ObjMeshGPU => {
            const bounds = new AABB();
            const draws = rm.draws.map((d) => {
                const box = vertexBounds(rm, d.start, d.count);
                let center: vec3 | undefined;
                let radius = 0;
                if (this.pointLights.length || d.reflective) {
                    center = vec3.create();
                    box.centerPoint(center);
                }
                if (center && this.pointLights.length) {
                    for (let i = d.start; i < d.start + d.count; i++) {
                        const v = rm.indices[i] * 5;
                        vec3.set(
                            scratchObjPos,
                            rm.vertices[v],
                            rm.vertices[v + 1],
                            rm.vertices[v + 2],
                        );
                        radius = Math.max(radius, vec3.squaredDistance(scratchObjPos, center));
                    }
                    radius = Math.sqrt(radius) * 1.05;
                }
                if (d.transform) {
                    scratchBounds.transform(box, d.transform);
                    bounds.union(bounds, scratchBounds);
                } else {
                    bounds.union(bounds, box);
                }
                return {
                    ...d,
                    bounds: d.part !== undefined || d.transform ? box : undefined,
                    center,
                    radius,
                    texture: objTextures.get(d.texture) ?? white,
                };
            });
            return {
                pose: rm.pose,
                bounds,
                draws,
                vertexBuffer: createBufferFromData(
                    context.device,
                    GfxBufferUsage.Vertex,
                    GfxBufferFrequencyHint.Static,
                    rm.vertices.buffer,
                ),
                indexBuffer: createBufferFromData(
                    context.device,
                    GfxBufferUsage.Index,
                    GfxBufferFrequencyHint.Static,
                    rm.indices.buffer,
                ),
                colorBuffer: attributeBuffer(rm.colors?.buffer),
                normalBuffer: attributeBuffer(rm.normals.buffer),
                inputLayout: objMeshInputLayout(!!rm.colors, true),
            };
        };
        for (const [key, rm] of meshData) {
            this.objMeshes.set(key, buildObjGPU(rm));
        }
        const wheelGPU = new Map<string, ObjMeshGPU>();
        for (const [key, w] of wheelData) {
            wheelGPU.set(key, buildObjGPU(w.mesh));
        }

        const scratchT = vec3.create();
        const start =
            world.objects.find((p) => p.player) ??
            world.objects.find((p) => p.file === 'a_spawn.stf');
        if (start) {
            const camera = mat4.create();
            placementMatrix(camera, start.rot, start.pos);
            const eye = meshData.get(start.file)?.playerEye;
            if (eye) {
                mat4.translate(camera, camera, eye);
            }
            mat4.rotateY(camera, camera, Math.PI);
            camera[12] *= WORLD_SCALE;
            camera[13] *= WORLD_SCALE;
            camera[14] *= WORLD_SCALE;
            GlobalSaveManager.setDefaultCamera(`Interstate82/${sceneId}`, 2, {
                cameraWorldMatrix: camera,
                sceneData: null,
                fovY: 2 * Math.atan(1 / context.viewerInput.camera.aspect),
            });
        }
        const addPlacement = (mesh: ObjMeshGPU, source: SixRenderMesh, model: mat4): void => {
            let bounds: AABB | undefined;
            if (!mesh.pose) {
                bounds = new AABB();
                bounds.transform(mesh.bounds, mat4.mul(scratchBoundsMatrix, nativeToWorld, model));
            }
            this.objPlacements.push({ mesh, model, bounds });
            this.lensFlares?.addOccluder(source, model, mesh.bounds);
            if (source.trafficHeads) {
                this.lensFlares?.addSignal(model, source.trafficHeads);
            }
            for (const lamp of source.lamps) {
                this.lensFlares?.addLamp(model, lamp.position, lamp.color);
            }
        };
        for (const p of world.objects) {
            const gpu = this.objMeshes.get(p.file);
            if (gpu === undefined) {
                continue;
            }
            const model = mat4.create();
            placementMatrix(model, p.rot, p.pos);
            addPlacement(gpu, meshData.get(p.file)!, model);
            const w = wheelData.get(p.file);
            const wgpu = wheelGPU.get(p.file);
            if (w !== undefined && wgpu !== undefined) {
                for (const m of w.mounts) {
                    const wmodel = mat4.clone(model);
                    vec3.set(scratchT, m[0], m[1], m[2]);
                    mat4.translate(wmodel, wmodel, scratchT);
                    addPlacement(wgpu, w.mesh, wmodel);
                }
            }
        }
        const roadFallback = this.objTextures[0];
        for (const [texName, data] of roadGeo.meshes) {
            this.roadDraws.push({
                vertexBuffer: createBufferFromData(
                    context.device,
                    GfxBufferUsage.Vertex,
                    GfxBufferFrequencyHint.Static,
                    data.vertices.buffer,
                ),
                indexBuffer: createBufferFromData(
                    context.device,
                    GfxBufferUsage.Index,
                    GfxBufferFrequencyHint.Static,
                    data.indices.buffer,
                ),
                indexCount: data.indices.length,
                inputLayout: objMeshInputLayout(false, false),
                texture: worldTextures.get(texName) ?? roadFallback,
            });
        }
        for (const t of worldTextures.values()) {
            this.objTextures.push(t);
        }

        this.waterProgram = cache.createProgram(new WaterProgram());
        this.waterLevel = world.waterLevel;
        this.waterTexture = objTextures.get(waterMaterial);
        this.windowMask = objTextures.get(windowMaskName);
        this.reflectiveCells = waterGeo?.reflectiveCells;
        if (waterGeo !== undefined) {
            this.waterMesh = {
                vertexBuffer: createBufferFromData(
                    context.device,
                    GfxBufferUsage.Vertex,
                    GfxBufferFrequencyHint.Static,
                    waterGeo.vertices.buffer,
                ),
                indexBuffer: createBufferFromData(
                    context.device,
                    GfxBufferUsage.Index,
                    GfxBufferFrequencyHint.Static,
                    waterGeo.indices.buffer,
                ),
                indexCount: waterGeo.indices.length,
                inputLayout: cache.createInputLayout({
                    vertexAttributeDescriptors: [
                        {
                            location: WaterProgram.a_Position,
                            bufferIndex: 0,
                            bufferByteOffset: 0,
                            format: GfxFormat.F32_RGBA,
                        },
                    ],
                    vertexBufferDescriptors: [
                        { byteStride: 4 * 4, frequency: GfxVertexBufferFrequency.PerVertex },
                    ],
                    indexBufferFormat: GfxFormat.U32_R,
                }),
            };
        }
    }

    /**
     * Sets movement speed for the Interstate '82 camera.
     * @param c Controller to configure.
     */
    public adjustCameraController(c: CameraController): void {
        c.setKeyMoveSpeed(60);
        c.setSceneMoveSpeedMult(2.5);
    }

    /**
     * Frames the model lineup or the mission terrain.
     * @param dst Matrix to overwrite with the initial camera transform in viewer coordinates.
     */
    public getDefaultWorldMatrix(dst: mat4): void {
        if (this.lineupCamera) {
            mat4.copy(dst, this.lineupCamera);
            return;
        }
        const r = this.radius * WORLD_SCALE;
        mat4.targetTo(
            dst,
            [this.centerX * WORLD_SCALE, r * 1.2, (this.centerZ + this.radius) * WORLD_SCALE],
            [this.centerX * WORLD_SCALE, 0, this.centerZ * WORLD_SCALE],
            [0, 1, 0],
        );
    }

    /**
     * Draws one frame with lighting and atmosphere for the camera's altitude.
     * @param device Graphics device for submission.
     * @param viewerInput Camera, viewport and time for the frame.
     */
    public render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        const above = this.surface,
            below = this.underground ?? above;
        const height = Math.fround(viewerInput.camera.worldMatrix[13] / WORLD_SCALE);
        const underground =
            this.underground === undefined || height >= above.altitude
                ? 0
                : height <= below.altitude
                  ? 1
                  : saturate((above.altitude - height) / (above.altitude - below.altitude));
        const far =
            Math.max(100, lerp(above.clipPlane, below.clipPlane, underground)) * WORLD_SCALE;
        const undergroundWeight = this.undergroundLighting ? Math.fround(underground) : 0;
        const surfaceWeight = Math.fround(1 - undergroundWeight);
        const mixLight = (surface: number, lower: number) =>
            Math.fround(surface * surfaceWeight + lower * undergroundWeight);
        const amb = this.lightingEnabled
            ? saturate(mixLight(above.lightAmbient, below.lightAmbient))
            : 1;
        const dif = this.lightingEnabled
            ? saturate(mixLight(above.lightDiffuse, below.lightDiffuse))
            : 0;
        const lc = scratchLightColor;
        for (let c = 0; c < 3; c++) {
            lc[c] = this.lightingEnabled
                ? Math.trunc(mixLight(above.lightColor[c], below.lightColor[c])) / 255
                : 1;
        }
        const fogColor = vec3.lerp(scratchFogColor, above.fogColor, below.fogColor, underground);
        const fogInt = this.fogEnabled
            ? lerp(above.fogIntensity, below.fogIntensity, underground)
            : 0;
        const fogMin = Math.fround(lerp(above.fogMin, below.fogMin, underground));
        const fogMax = Math.fround(lerp(above.fogMax, below.fogMax, underground));
        const fogSlope = fogMax > fogMin ? Math.fround(fogInt) / (fogMax - fogMin) : 0;
        const template = this.renderHelper.pushTemplateRenderInst();
        template.setBindingLayouts(terrainBindingLayouts);
        template.setSamplerBindings(0, [
            {
                gfxTexture: this.tileArray,
                gfxSampler: this.anisoEnabled ? this.samplerAniso : this.sampler,
            },
            { gfxTexture: this.indexTex, gfxSampler: this.indexSampler },
        ]);
        const data = template.allocateUniformBufferF32(TerrainProgram.ub_SceneParams, 16 + 7 * 4);
        mat4.fromTranslation(scratchGameClip, [
            1 / viewerInput.backbufferWidth,
            -1 / viewerInput.backbufferHeight,
            0,
        ]);
        mat4.mul(scratchGameClip, scratchGameClip, viewerInput.camera.clipFromWorldMatrix);
        mat4.scale(scratchClip, scratchGameClip, [WORLD_SCALE, WORLD_SCALE, WORLD_SCALE]);
        let off = fillMatrix4x4(data, 0, scratchClip);
        off += fillVec4(
            data,
            off,
            this.lightDir[0],
            this.lightDir[1],
            this.lightDir[2],
            this.cellDim,
        );
        off += fillVec4(
            data,
            off,
            this.anisoEnabled ? 1 : 0,
            dif,
            this.lightingEnabled ? 1 : 0,
            0.5 / this.radius,
        );
        off += fillVec4(data, off, lc[0], lc[1], lc[2], amb);
        off += fillVec4(data, off, fogColor[0], fogColor[1], fogColor[2], fogInt);
        off += fillVec4(data, off, fogMin, fogMax, fogSlope, this.fogEnabled ? 1 : 0);
        const camera = viewerInput.camera;
        const viewMatrix = camera.viewMatrix;
        off += fillVec4(
            data,
            off,
            -viewMatrix[2],
            -viewMatrix[6],
            -viewMatrix[10],
            -viewMatrix[14] / WORLD_SCALE,
        );

        const depthRange = 1 - camera.clipSpaceNearZ;
        const depthScale = camera.isOrthographic ? 0 : camera.projectionMatrix[14] / depthRange;
        const depthBias = (-camera.projectionMatrix[10] - camera.clipSpaceNearZ) / depthRange;
        fillVec4(data, off, depthScale, depthBias, 0, 0);
        if (this.underground === undefined || height >= below.altitude) {
            const radius = far - 10 * WORLD_SCALE;
            const level = this.waterLevel * WORLD_SCALE;
            mat4.getTranslation(scratchCamPos, viewerInput.camera.worldMatrix);
            const drawSky = (
                skyMesh: Mesh,
                tex: GfxTexture,
                horizon: boolean,
                mirror: boolean,
            ): void => {
                mat4.fromTranslation(scratchSkyModel, scratchCamPos);
                scratchSkyModel[0] = radius;
                scratchSkyModel[5] = mirror ? -radius : radius;
                scratchSkyModel[10] = radius;
                if (mirror) {
                    scratchSkyModel[13] =
                        2 * level + (horizon ? -scratchCamPos[1] : scratchCamPos[1]);
                }
                mat4.mul(scratchSkyClip, scratchGameClip, scratchSkyModel);
                const si = this.renderHelper.renderInstManager.newRenderInst();
                si.setGfxProgram(this.skyProgram);
                si.setBindingLayouts(skyBindingLayouts);
                const sampler = horizon
                    ? this.clampSampler
                    : this.anisoEnabled
                      ? this.samplerAniso
                      : this.sampler;
                si.setSamplerBindings(0, [{ gfxTexture: tex, gfxSampler: sampler }]);
                const params = si.allocateUniformBufferF32(SkyProgram.ub_SkyParams, 20);
                fillMatrix4x4(params, 0, scratchSkyClip);
                const side = this.cellSpheres ? (mirror ? -1 : 1) : 0;
                fillVec4(
                    params,
                    16,
                    side * scratchSkyModel[5],
                    side * (scratchSkyModel[13] - level),
                );
                si.setVertexInput(
                    skyMesh.inputLayout,
                    [{ buffer: skyMesh.vertexBuffer, byteOffset: 0 }],
                    { buffer: skyMesh.indexBuffer, byteOffset: 0 },
                );
                si.setDrawCount(skyMesh.indexCount);
                si.setMegaStateFlags(horizon ? horizonMegaState : skyMegaState);
                this.renderInstList.submitRenderInst(si);
            };
            drawSky(this.skyDome, this.skyTexture, false, false);
            if (this.cellSpheres) {
                drawSky(this.skyDome, this.skyTexture, false, true);
            }
            drawSky(this.skyHorizon, this.horizonTexture, true, false);
            if (this.cellSpheres) {
                drawSky(this.skyHorizon, this.horizonTexture, true, true);
            }
        }

        const perspectiveOffset = depthScale * ROAD_CELL_DEPTH;
        const orthoOffset = camera.isOrthographic
            ? (camera.projectionMatrix[10] * ROAD_CELL_DEPTH) / depthRange
            : 0;
        const drawTerrain = (
            start: number,
            end: number,
            fade: number,
            roadCell: boolean,
            mirror: boolean,
        ): void => {
            const ri = this.renderHelper.renderInstManager.newRenderInst();
            ri.setGfxProgram(roadCell ? this.roadCellProgram : this.program);
            const params = ri.allocateUniformBufferF32(1, 8);
            fillVec4(params, 4, this.waterLevel, mirror ? -1 : 1);
            fillVec4(params, 0, this.lightingEnabled ? fade : 0, perspectiveOffset, orthoOffset, 0);
            ri.setVertexInput(this.mesh.inputLayout, [{ buffer: this.mesh.vertexBuffer }], {
                buffer: this.mesh.indexBuffer,
            });
            ri.setDrawCount(end - start, start);
            ri.setMegaStateFlags({ cullMode: mirror ? GfxCullMode.Front : GfxCullMode.Back });
            this.renderInstList.submitRenderInst(ri);
        };
        if (this.cellSpheres) {
            const altitude = !this.underground
                ? 0
                : height > above.altitude
                  ? above.altitude + 5
                  : height < below.altitude
                    ? below.altitude - 5
                    : height;
            if (altitude !== this.terrainLightAltitude) {
                this.terrainLightAltitude = altitude;
                this.terrainLightGeneration++;
            }
            let start = 0,
                fade = -1,
                roadCell = false,
                reflective = false;
            const endRange = (end: number): void => {
                if (fade < 0) {
                    return;
                }
                drawTerrain(start, end, fade, roadCell, false);
                if (reflective) {
                    drawTerrain(start, end, fade, roadCell, true);
                }
            };
            const beginRange = (
                index: number,
                next: number,
                nextRoadCell: boolean,
                nextReflective: boolean,
            ): void => {
                if (next === fade && nextRoadCell === roadCell && nextReflective === reflective) {
                    return;
                }
                endRange(index);
                start = index;
                fade = next;
                roadCell = nextRoadCell;
                reflective = nextReflective;
            };
            for (let i = 0; i < this.cellSpheres.length; i += 4) {
                vec3.set(
                    scratchObjPos,
                    this.cellSpheres[i] * WORLD_SCALE,
                    this.cellSpheres[i + 1] * WORLD_SCALE,
                    this.cellSpheres[i + 2] * WORLD_SCALE,
                );
                const radius = this.cellSpheres[i + 3] * WORLD_SCALE;
                const depth = -(
                    viewMatrix[2] * scratchObjPos[0] +
                    viewMatrix[6] * scratchObjPos[1] +
                    viewMatrix[10] * scratchObjPos[2] +
                    viewMatrix[14]
                );
                const cell = i / 4;
                if (
                    depth + radius < camera.near ||
                    depth - radius > camera.far ||
                    !camera.frustum.containsSphere(scratchObjPos, radius * 1.1)
                ) {
                    beginRange(cell * 24, -1, false, false);
                    continue;
                }
                const hasRoad = this.roadCells.has(cell);
                const reflect = !!this.reflectiveCells?.[cell];
                const batches = this.terrainLightBatches.get(cell);
                if (!batches) {
                    beginRange(cell * 24, 0, hasRoad, reflect);
                    continue;
                }
                for (let s = 0; s < 4; s++) {
                    const batch = batches[s];
                    if (batch.generation !== this.terrainLightGeneration) {
                        if (depth - radius > far) {
                            beginRange(cell * 24 + s * 6, 0, hasRoad, reflect);
                            continue;
                        }
                        const [x, y, z] = batch.center;
                        const centerDepth = Math.fround(
                            -(
                                viewMatrix[2] * x +
                                viewMatrix[6] * y +
                                viewMatrix[10] * z +
                                viewMatrix[14] / WORLD_SCALE
                            ),
                        );
                        batch.fade = Math.fround(saturate((100 - centerDepth) / 50));
                        batch.generation = this.terrainLightGeneration;
                    }
                    beginRange(cell * 24 + s * 6, batch.fade, hasRoad, reflect);
                }
            }
            endRange(this.mesh.indexCount);
        } else {
            drawTerrain(0, this.mesh.indexCount, 0, false, false);
        }

        for (const rd of this.roadDraws) {
            const mi = this.renderHelper.renderInstManager.newRenderInst();
            mi.setGfxProgram(this.objectMeshProgram);
            mi.setBindingLayouts(objectMeshBindingLayouts);
            const od = mi.allocateUniformBufferF32(ObjectMeshProgram.ub_ObjectParams, 16 + 4);
            const oo = fillMatrix4x4(od, 0, identityModel);
            fillVec4(od, oo, 0, 0, 1, 1);
            mi.setSamplerBindings(0, [
                {
                    gfxTexture: rd.texture,
                    gfxSampler: this.anisoEnabled ? this.objSamplerAniso : this.objSampler,
                },
            ]);
            mi.setVertexInput(
                rd.inputLayout,
                [
                    { buffer: rd.vertexBuffer },
                    { buffer: this.zeroAttributeBuffer },
                    { buffer: this.zeroAttributeBuffer },
                ],
                { buffer: rd.indexBuffer, byteOffset: 0 },
            );
            mi.setDrawCount(rd.indexCount);
            mi.setMegaStateFlags({ cullMode: GfxCullMode.Back, depthWrite: true });
            this.renderInstList.submitRenderInst(mi);
        }

        const animT = Math.floor((viewerInput.time / 1000) * ANIM_TIME_SCALE * ANIM_FPS) / ANIM_FPS;
        const environment =
            underground < 0.5 ? this.reflectionTexture : this.undergroundReflectionTexture;
        for (const placement of this.objPlacements) {
            if (placement.bounds && !viewerInput.camera.frustum.contains(placement.bounds)) {
                continue;
            }
            vec3.set(
                scratchObjPos,
                placement.model[12] * WORLD_SCALE,
                placement.model[13] * WORLD_SCALE,
                placement.model[14] * WORLD_SCALE,
            );
            const depth = computeViewSpaceDepthFromWorldSpacePoint(viewMatrix, scratchObjPos);
            placement.mesh.pose?.sample(viewerInput.time / 1000);
            for (const d of placement.mesh.draws) {
                const local =
                    d.part !== undefined ? placement.mesh.pose!.matrices[d.part] : d.transform;
                const model = local
                    ? mat4.mul(scratchPartModel, placement.model, local)
                    : placement.model;
                if (d.bounds) {
                    scratchBounds.transform(
                        d.bounds,
                        mat4.mul(scratchBoundsMatrix, nativeToWorld, model),
                    );
                    if (!viewerInput.camera.frustum.contains(scratchBounds)) {
                        continue;
                    }
                }
                const mi = this.renderHelper.renderInstManager.newRenderInst();
                const blend = d.transparent;
                let program = blend ? this.objectMeshBlendProgram : this.objectMeshProgram;
                const lamps = this.visiblePartLights;
                lamps.length = 0;
                let fade = 0;
                let reflectionStrength = 0;
                if (d.center) {
                    vec3.transformMat4(scratchObjPos, d.center, model);
                    const z = -(
                        viewMatrix[2] * scratchObjPos[0] +
                        viewMatrix[6] * scratchObjPos[1] +
                        viewMatrix[10] * scratchObjPos[2] +
                        viewMatrix[14] / WORLD_SCALE
                    );
                    fade = saturate((100 - z) / 50);
                    if (d.reflective && environment) {
                        reflectionStrength = Math.round(255 * saturate(1 - z / 32)) / 255;
                    }
                    if (fade > 0 && this.lightingEnabled) {
                        for (const light of this.pointLights) {
                            if (
                                vec3.squaredDistance(light.position, scratchObjPos) <=
                                (d.radius + light.radius) ** 2
                            ) {
                                lamps.push(light);
                            }
                        }
                    }
                }
                const windowMask = d.windowRows ? this.windowMask : undefined;
                const windowRows = windowMask ? d.windowRows : 0;
                if (lamps.length || windowRows || reflectionStrength) {
                    const key =
                        (lamps.length * 4 + (reflectionStrength ? 3 : windowRows)) * 2 +
                        Number(blend);
                    program =
                        this.lightPrograms.get(key) ??
                        this.renderHelper.renderCache.createProgram(
                            new ObjectMeshProgram(
                                blend,
                                lamps.length,
                                windowRows,
                                reflectionStrength > 0,
                            ),
                        );
                    this.lightPrograms.set(key, program);
                }
                mi.setGfxProgram(program);
                mi.setBindingLayouts(
                    windowRows || reflectionStrength
                        ? twoTextureBindingLayouts
                        : objectMeshBindingLayouts,
                );
                const od = mi.allocateUniformBufferF32(
                    ObjectMeshProgram.ub_ObjectParams,
                    20 + (reflectionStrength ? 4 : 0) + (lamps.length ? 4 + lamps.length * 8 : 0),
                );
                let oo = fillMatrix4x4(od, 0, model);
                if (lamps.length) {
                    oo += fillVec4(od, oo, fade, 0, 0, 0);
                    for (const light of lamps) {
                        worldToPartSpace(scratchObjPos, light.position, model);
                        oo += fillVec4(
                            od,
                            oo,
                            scratchObjPos[0],
                            scratchObjPos[1],
                            scratchObjPos[2],
                            light.radius ** 2,
                        );
                        const scale = Math.fround(0.5 / (255 * light.radius ** 2));
                        oo += fillVec4(
                            od,
                            oo,
                            light.color[0] * scale,
                            light.color[1] * scale,
                            light.color[2] * scale,
                            0,
                        );
                    }
                }
                if (reflectionStrength) {
                    const camera = viewerInput.camera.worldMatrix;
                    vec3.set(
                        scratchObjPos,
                        camera[12] / WORLD_SCALE,
                        height,
                        camera[14] / WORLD_SCALE,
                    );
                    worldToPartSpace(scratchObjPos, scratchObjPos, model);
                    oo += fillVec4(
                        od,
                        oo,
                        scratchObjPos[0],
                        scratchObjPos[1],
                        scratchObjPos[2],
                        reflectionStrength,
                    );
                }
                const uv = d.anim !== undefined ? evalUVAnim(d.anim, animT) : [0, 0, 1, 1];
                fillVec4(od, oo, uv[0], uv[1], uv[2], uv[3]);
                const samplers = [
                    {
                        gfxTexture: d.texture,
                        gfxSampler: this.anisoEnabled ? this.objSamplerAniso : this.objSampler,
                    },
                ];
                if (reflectionStrength && environment) {
                    samplers.push({ gfxTexture: environment, gfxSampler: this.objSampler });
                } else if (windowMask) {
                    samplers.push({ gfxTexture: windowMask, gfxSampler: this.indexSampler });
                }
                mi.setSamplerBindings(0, samplers);
                mi.setVertexInput(
                    placement.mesh.inputLayout,
                    [
                        { buffer: placement.mesh.vertexBuffer },
                        { buffer: placement.mesh.colorBuffer },
                        { buffer: placement.mesh.normalBuffer },
                    ],
                    { buffer: placement.mesh.indexBuffer, byteOffset: 0 },
                );
                mi.setDrawCount(d.count, d.start);
                if (d.transparent) {
                    mi.setMegaStateFlags(objBlendMegaState);
                    mi.sortKey = setSortKeyDepth(makeSortKey(GfxRendererLayer.TRANSLUCENT), depth);
                } else {
                    mi.setMegaStateFlags({ cullMode: GfxCullMode.Back });
                }
                this.renderInstList.submitRenderInst(mi);
            }
        }

        if (this.waterMesh && this.waterTexture) {
            const wi = this.renderHelper.renderInstManager.newRenderInst();
            wi.setGfxProgram(this.waterProgram);
            wi.setBindingLayouts(objectMeshBindingLayouts);
            wi.setSamplerBindings(0, [
                {
                    gfxTexture: this.waterTexture,
                    gfxSampler: this.anisoEnabled ? this.objSamplerAniso : this.objSampler,
                },
            ]);
            const wpd = wi.allocateUniformBufferF32(WaterProgram.ub_WaterParams, 4);
            fillVec4(
                wpd,
                0,
                ((viewerInput.time / 1000) * 0.02) % 1,
                perspectiveOffset,
                orthoOffset,
            );
            wi.setVertexInput(
                this.waterMesh.inputLayout,
                [{ buffer: this.waterMesh.vertexBuffer, byteOffset: 0 }],
                { buffer: this.waterMesh.indexBuffer, byteOffset: 0 },
            );
            wi.setDrawCount(this.waterMesh.indexCount);
            wi.setMegaStateFlags(waterMegaState);
            this.renderInstList.submitRenderInst(wi);
        }

        if (
            this.weatherEnabled &&
            this.weatherMesh !== undefined &&
            this.weatherTexture !== undefined &&
            this.weatherParams !== undefined
        ) {
            const wm = viewerInput.camera.worldMatrix;
            const wpar = this.weatherParams;
            const ei = this.renderHelper.renderInstManager.newRenderInst();
            ei.setGfxProgram(this.weatherProgram);
            ei.setBindingLayouts(weatherBindingLayouts);
            const ed = ei.allocateUniformBufferF32(WeatherProgram.ub_WeatherParams, 16 + 5 * 4);
            let eo = fillMatrix4x4(ed, 0, scratchClip);
            eo += fillVec4(ed, eo, wm[0], wm[1], wm[2], wpar.halfW);
            eo += fillVec4(ed, eo, wm[4], wm[5], wm[6], wpar.stretch);
            eo += fillVec4(
                ed,
                eo,
                wm[12] / WORLD_SCALE,
                wm[13] / WORLD_SCALE,
                wm[14] / WORLD_SCALE,
                viewerInput.time / 1000,
            );
            eo += fillVec4(ed, eo, wpar.box, wpar.fall, wpar.drift, 0);
            fillVec4(ed, eo, depthScale, depthBias, 0, 0);
            ei.setSamplerBindings(0, [
                { gfxTexture: this.weatherTexture, gfxSampler: this.weatherSampler },
            ]);
            ei.setVertexInput(
                this.weatherMesh.inputLayout,
                [{ buffer: this.weatherMesh.vertexBuffer, byteOffset: 0 }],
                { buffer: this.weatherMesh.indexBuffer, byteOffset: 0 },
            );
            ei.setDrawCount(this.weatherMesh.indexCount);
            ei.setMegaStateFlags(weatherMegaState);
            this.renderInstList.submitRenderInst(ei);
        }

        this.lensFlares?.draw(
            this.renderInstList,
            viewerInput,
            scratchClip,
            WORLD_SCALE,
            this.clampSampler,
        );
        const builder = this.renderHelper.renderGraph.newGraphBuilder();
        const clearDesc = makeAttachmentClearDescriptor(
            colorNewFromRGBA(fogColor[0], fogColor[1], fogColor[2], 1.0),
        );
        const mainColorDesc = makeBackbufferDescSimple(
            GfxrAttachmentSlot.Color0,
            viewerInput,
            clearDesc,
        );
        const mainDepthDesc = makeBackbufferDescSimple(
            GfxrAttachmentSlot.DepthStencil,
            viewerInput,
            clearDesc,
        );
        mainDepthDesc.pixelFormat = GfxFormat.D32F;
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
        builder.pushPass((pass) => {
            pass.setDebugName('RGB565 framebuffer');
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, mainColorTargetID);
            const color = builder.resolveRenderTarget(mainColorTargetID);
            pass.attachResolveTexture(color);
            const inst = this.renderHelper.renderInstManager.newRenderInst();
            inst.setGfxProgram(this.rgb565Program);
            inst.setBindingLayouts([{ numSamplers: 1, numUniformBuffers: 0 }]);
            inst.setMegaStateFlags(fullscreenMegaState);
            inst.setAllowSkippingIfPipelineNotReady(false);
            inst.setDrawCount(3);
            pass.exec((renderer, scope) => {
                inst.setSamplerBindings(0, [
                    {
                        gfxTexture: scope.getResolveTextureForID(color),
                        gfxSampler: this.indexSampler,
                    },
                ]);
                inst.drawOnPass(this.renderHelper.renderCache, renderer);
            });
        });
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
     * Builds the scene's lighting, fog and texture controls.
     * @returns Panels for the viewer sidebar.
     */
    public createPanels(): UI.Panel[] {
        const renderHacksPanel = new UI.Panel();
        renderHacksPanel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        renderHacksPanel.setTitle(UI.RENDER_HACKS_ICON, 'Render Hacks');
        const lightingCheckbox = new UI.Checkbox('Lighting', true);
        lightingCheckbox.onchanged = () => {
            this.lightingEnabled = lightingCheckbox.checked;
        };
        renderHacksPanel.contents.appendChild(lightingCheckbox.elem);
        if (this.underground) {
            const underground = new UI.Checkbox('Underground lighting', this.undergroundLighting);
            underground.onchanged = () => {
                this.undergroundLighting = underground.checked;
            };
            renderHacksPanel.contents.appendChild(underground.elem);
        }
        const fogCheckbox = new UI.Checkbox('Fog', false);
        fogCheckbox.onchanged = () => {
            this.fogEnabled = fogCheckbox.checked;
        };
        renderHacksPanel.contents.appendChild(fogCheckbox.elem);
        const anisoCheckbox = new UI.Checkbox('Anisotropic Filtering', this.anisoEnabled);
        anisoCheckbox.onchanged = () => {
            this.anisoEnabled = anisoCheckbox.checked;
        };
        renderHacksPanel.contents.appendChild(anisoCheckbox.elem);
        if (this.weatherMesh !== undefined) {
            const weatherCheckbox = new UI.Checkbox('Weather', true);
            weatherCheckbox.onchanged = () => {
                this.weatherEnabled = weatherCheckbox.checked;
            };
            renderHacksPanel.contents.appendChild(weatherCheckbox.elem);
        }
        return [renderHacksPanel];
    }

    /**
     * Releases scene textures, geometry buffers and render resources.
     * @param device Graphics device used to create the scene.
     */
    public destroy(device: GfxDevice): void {
        this.renderHelper.destroy();
        device.destroyBuffer(this.zeroAttributeBuffer);
        for (const buffer of this.attributeBuffers) {
            device.destroyBuffer(buffer);
        }
        device.destroyTexture(this.tileArray);
        device.destroyTexture(this.indexTex);
        device.destroyTexture(this.skyTexture);
        device.destroyTexture(this.horizonTexture);
        for (const t of this.objTextures) {
            device.destroyTexture(t);
        }
        if (this.weatherTexture !== undefined) {
            device.destroyTexture(this.weatherTexture);
        }
        if (this.weatherMesh !== undefined) {
            device.destroyBuffer(this.weatherMesh.vertexBuffer);
            device.destroyBuffer(this.weatherMesh.indexBuffer);
        }
    }
}

const TILE_SIZE = 256;

async function decodeTextureImage(data: ArrayBufferSlice, name: string): Promise<ImageBitmap> {
    const bitmap = await createImageBitmap(new Blob([data.copyToBuffer()]), {
        premultiplyAlpha: 'none',
    });
    if (!name.endsWith('.bmp')) {
        return bitmap;
    }
    try {
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(bitmap, 0, 0);
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < image.data.length; i += 4) {
            for (let c = 0; c < 3; c++) {
                const value = image.data[i + c] >>> 3;
                image.data[i + c] = (value << 3) | (value >>> 2);
            }
        }
        return createImageBitmap(image);
    } finally {
        bitmap.close();
    }
}

function bitmapToRGBA(bitmap: ImageBitmap): Uint8Array {
    const canvas = document.createElement('canvas');
    canvas.width = TILE_SIZE;
    canvas.height = TILE_SIZE;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0, TILE_SIZE, TILE_SIZE);
    return new Uint8Array(ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data.buffer);
}

function texPath(name: string): string {
    if (name.endsWith('.bmp')) {
        return name.slice(0, -4) + '.png';
    }
    if (name.endsWith('.tga')) {
        return name + '.png';
    }
    return name;
}

async function buildTileArray(
    device: GfxDevice,
    dataFetcher: DataFetcher,
    tileNames: string[],
): Promise<GfxTexture> {
    const layerBytes = TILE_SIZE * TILE_SIZE * 4;
    const depth = Math.max(1, tileNames.length);
    const data = new Uint8Array(layerBytes * depth);
    data.fill(128);
    await Promise.all(
        tileNames.map(async (name, i) => {
            if (!name.endsWith('.bmp')) {
                return;
            }
            const b = await dataFetcher.fetchData(`${pathBase}/tex/${texPath(name)}`, {
                allow404: true,
            });
            if (b === null || b.byteLength === 0) {
                return;
            }
            try {
                const bitmap = await decodeTextureImage(b, name);
                try {
                    data.set(bitmapToRGBA(bitmap), layerBytes * i);
                } finally {
                    bitmap.close();
                }
            } catch {}
        }),
    );
    const tex = device.createTexture({
        dimension: GfxTextureDimension.n2DArray,
        pixelFormat: GfxFormat.U8_RGBA_NORM,
        width: TILE_SIZE,
        height: TILE_SIZE,
        depthOrArrayLayers: depth,
        numLevels: 1,
        usage: GfxTextureUsage.Sampled,
    });
    device.uploadTextureData(tex, 0, [data]);
    return tex;
}

function buildIndexTexture(device: GfxDevice, terrain: I82Terrain): GfxTexture {
    const dim = terrain.subDim;
    const waterRe = /^(tfw|tdw)|wosth|wwat/i;
    const isWaterSurf = terrain.surfaceTextures.map((n) => waterRe.test(n));
    const f = new Float32Array(dim * dim);
    for (let i = 0; i < f.length; i++) {
        const s = terrain.subtileSurface[i];
        f[i] =
            s +
            terrain.subtileRot[i] * 64 +
            (isWaterSurf[s] ? 256 : 0) +
            terrain.subtileHFlip[i] * 512 +
            terrain.subtileVFlip[i] * 1024;
    }
    const tex = device.createTexture(makeTextureDescriptor2D(GfxFormat.F32_R, dim, dim, 1));
    device.uploadTextureData(tex, 0, [f]);
    return tex;
}

const MISSING_TEXTURES = new Set(['stgn13.tga', 'stgn16.tga', 'stgn25.tga']);

async function loadImageTexture(
    device: GfxDevice,
    dataFetcher: DataFetcher,
    dir: string,
    name: string,
    mipmapped = false,
): Promise<GfxTexture | undefined> {
    if (MISSING_TEXTURES.has(name.toLowerCase())) {
        return undefined;
    }
    const b = await dataFetcher.fetchData(`${pathBase}/${dir}/${texPath(name)}`, {
        allow404: true,
    });
    if (b === null || b.byteLength === 0) {
        return undefined;
    }
    try {
        const bitmap = await decodeTextureImage(b, name);
        try {
            if (!mipmapped) {
                return makeImageBitmapTexture2D(device, bitmap);
            }

            const { width, height } = bitmap;
            const levels = 1 + Math.floor(Math.log2(Math.max(width, height)));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, width >> 1);
            canvas.height = Math.max(1, height >> 1);
            const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
            ctx.globalCompositeOperation = 'copy';
            ctx.imageSmoothingQuality = 'high';
            const mips: Uint8ClampedArray[] = [];
            for (let level = 1; level < levels; level++) {
                const w = Math.max(1, width >> level),
                    h = Math.max(1, height >> level);
                ctx.drawImage(bitmap, 0, 0, w, h);
                mips.push(ctx.getImageData(0, 0, w, h).data);
            }
            const desc = makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, width, height, levels);
            desc.usage |= GfxTextureUsage.RenderTarget;
            const texture = device.createTexture(desc);
            device.copyExternalImageToTexture(texture, 0, bitmap);
            device.uploadTextureData(texture, 1, mips);
            return texture;
        } finally {
            bitmap.close();
        }
    } catch {
        return undefined;
    }
}

async function fetchText(dataFetcher: DataFetcher, name: string): Promise<string | undefined> {
    const b = await dataFetcher.fetchData(`${pathBase}/meshes/${name}`, { allow404: true });
    if (b === null || b.byteLength === 0) {
        return undefined;
    }
    return new TextDecoder('latin1').decode(b.createTypedArray(Uint8Array));
}

/** Wheel geometry and attachment positions for a vehicle. */
interface VehicleWheels {
    /** Renderable wheel shared by the mounts. */
    mesh: SixRenderMesh;
    /** Wheel center positions in chassis coordinates. */
    mounts: [number, number, number][];
}

async function resolveMesh(
    dataFetcher: DataFetcher,
    ref: string,
): Promise<
    { base: string; wheelBase?: string; clip?: number; trafficLight?: boolean } | undefined
> {
    const text = await fetchText(dataFetcher, ref);
    if (text === undefined) {
        return undefined;
    }
    if (ref.endsWith('.vdf')) {
        const cdf = parseVdf(text);
        if (cdf === undefined) {
            return undefined;
        }
        const cdfText = await fetchText(dataFetcher, cdf);
        if (cdfText === undefined) {
            return undefined;
        }
        const base = parseStf(cdfText);
        return base !== undefined ? { base, wheelBase: parseCdfWheel(cdfText) } : undefined;
    }
    const base = parseStf(text);
    return base !== undefined
        ? {
              base,
              trafficLight: /^\s*Traffic_Light\b/i.test(text),
              clip: /^\s*Pedestrian_Object\b/i.test(text) ? 0 : undefined,
          }
        : undefined;
}

async function loadSixMesh(dataFetcher: DataFetcher, base: string, clip?: number) {
    const buffer = await dataFetcher.fetchData(`${pathBase}/meshes/${base}.sbx`, {
        allow404: true,
    });
    return buffer?.byteLength ? parseSixMesh(buffer, clip) : undefined;
}

function buildMesh(
    raw: ReturnType<typeof parseSixMesh>,
    texNames: Set<string>,
    keepParts: boolean,
) {
    if (!raw) {
        return undefined;
    }
    const rm = buildRenderMesh(raw, keepParts);
    if (!rm.draws.length) {
        return undefined;
    }
    for (const draw of rm.draws) {
        if (draw.texture) {
            texNames.add(draw.texture);
        }
        if (draw.windowRows) {
            texNames.add(windowMaskName);
        }
    }
    return { rm, raw };
}

async function loadObjectMeshes(
    device: GfxDevice,
    dataFetcher: DataFetcher,
    placements: I82Placement[],
    pointLighting: boolean,
): Promise<{
    meshes: Map<string, SixRenderMesh>;
    wheels: Map<string, VehicleWheels>;
    textures: Map<string, GfxTexture>;
}> {
    const playerFile = placements.find((p) => p.player)?.file;
    const refs = [
        ...new Set(
            placements
                .filter((p) => p.file.endsWith('.stf') || p.file.endsWith('.vdf'))
                .map((p) => p.file),
        ),
    ];
    const meshes = new Map<string, SixRenderMesh>();
    const wheels = new Map<string, VehicleWheels>();
    const texNames = new Set<string>();
    const resolved = await Promise.all(
        refs.map((ref) => resolveMesh(dataFetcher, ref).catch(() => undefined)),
    );
    const raw = await Promise.all(
        resolved.map((r) => r && loadSixMesh(dataFetcher, r.base, r.clip).catch(() => undefined)),
    );
    const keepParts =
        pointLighting ||
        resolved.some((r) => r?.trafficLight) ||
        raw.some((mesh) => mesh?.parts.some((part) => /^h_lgt[cs]/i.test(part.name)));
    await Promise.all(
        resolved.map(async (r, i) => {
            if (r === undefined) {
                return;
            }
            const ref = refs[i];
            try {
                const loaded = buildMesh(raw[i], texNames, keepParts);
                if (loaded === undefined) {
                    return;
                }
                if (ref === playerFile && loaded.raw) {
                    const parts = loaded.raw.parts;
                    const i = parts.findIndex((p) => p.name.toUpperCase() === 'H_POV');
                    if (i >= 0) {
                        const pose = new SixPose(parts, [i]);
                        pose.sample(0);
                        loaded.rm.playerEye = mat4.getTranslation(vec3.create(), pose.matrices[i]);
                    }
                }
                if (r.trafficLight && loaded.raw) {
                    const parts = loaded.raw.parts;
                    const heads = parts.flatMap((part, i) =>
                        /^null[12]$/i.test(part.name) ? [i] : [],
                    );
                    if (heads.length) {
                        const pose = new SixPose(parts, heads);
                        pose.sample(0);
                        loaded.rm.trafficHeads = heads.map((i) => pose.matrices[i]);
                    }
                }
                if (loaded.rm.lamps.length || loaded.rm.trafficHeads) {
                    texNames.add('lfhhead.tga');
                    texNames.add('lffwhite.tga');
                }
                meshes.set(ref, loaded.rm);
                if (r.wheelBase !== undefined && loaded.raw !== undefined) {
                    const mounts = extractWheelMounts(loaded.raw);
                    if (mounts.length > 0) {
                        const w = buildMesh(
                            await loadSixMesh(dataFetcher, r.wheelBase),
                            texNames,
                            keepParts,
                        );
                        if (w !== undefined) {
                            wheels.set(ref, { mesh: w.rm, mounts });
                        }
                    }
                }
            } catch {}
        }),
    );
    const textures = new Map<string, GfxTexture>();
    await Promise.all(
        [...texNames].map(async (name) => {
            const tex = await loadImageTexture(
                device,
                dataFetcher,
                'objtex',
                name,
                name !== windowMaskName,
            );
            if (tex !== undefined) {
                textures.set(name, tex);
            }
        }),
    );
    return { meshes, wheels, textures };
}

/** Loads a mission from the Interstate '82 scene picker. */
class I82SceneDesc implements SceneDesc {
    /**
     * Defines a mission entry in the scene picker.
     * @param id Mission identifier used in viewer links and asset paths.
     * @param name Label in the scene picker.
     * @param startAtDefaultCamera Whether the viewer should use the scene's default camera on
     * entry.
     */
    constructor(
        /** Mission identifier used in viewer links and asset paths. */
        public id: string,
        /** Label in the scene picker. */
        public name: string,
        /** Whether the viewer should use the scene's default camera on entry. */
        public readonly startAtDefaultCamera = true,
    ) {}

    /**
     * Loads the mission definition and matching terrain.
     * @param context Viewer services for loading mission and terrain files.
     * @returns Parsed world and terrain.
     * @throws If the terrain format cannot be decoded.
     */
    protected async loadWorld(
        context: SceneContext,
    ): Promise<{ world: I82World; terrain: I82Terrain }> {
        const dataFetcher = context.dataFetcher;
        const [msaBuf, mrmBuf] = await Promise.all([
            dataFetcher.fetchData(`${pathBase}/worlds/${this.id}.msa`),
            dataFetcher.fetchData(`${pathBase}/terrain/${this.id}.mrm`),
        ]);
        const world = parseMSA(msaBuf);
        const terrain = parseTerrain(mrmBuf);
        if (terrain === undefined) {
            throw new Error(`I82: ${this.id}: terrain parse failed`);
        }
        return { world, terrain };
    }

    /**
     * Loads terrain, models, textures and atmosphere for the selected world.
     * @param device Graphics device for scene resources.
     * @param context Viewer services for loading assets.
     * @returns Scene ready to render.
     */
    public async createScene(device: GfxDevice, context: SceneContext): Promise<I82Scene> {
        const dataFetcher = context.dataFetcher;
        const { world, terrain } = await this.loadWorld(context);

        const tileArray = await buildTileArray(device, dataFetcher, terrain.surfaceTextures);
        const indexTex = buildIndexTexture(device, terrain);

        const { meshes, wheels, textures } = await loadObjectMeshes(
            device,
            dataFetcher,
            world.objects,
            world.lights.some((light) => !light.prelight),
        );

        for (const p of world.objects) {
            const mesh = meshes.get(p.file);
            if (!mesh?.lamps.length) {
                continue;
            }
            const model = mat4.create();
            placementMatrix(model, p.rot, p.pos);
            for (const lamp of mesh.lamps) {
                if (lamp.radius > 0) {
                    world.lights.push({
                        prelight: false,
                        radius: lamp.radius,
                        position: vec3.transformMat4(vec3.create(), lamp.position, model),
                        color: vec3.scale(vec3.create(), lamp.color, 255),
                    });
                }
            }
        }
        const { vertices, indices, lightBatches, extent, centerX, centerZ } = buildTerrainMesh(
            terrain,
            world.lights,
        );

        let skyTex =
            world.skyTexture !== ''
                ? await loadImageTexture(device, dataFetcher, 'tex', world.skyTexture)
                : undefined;
        if (skyTex === undefined) {
            skyTex = device.createTexture(makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 1, 1, 1));
            const c = world.surface.fogColor;
            device.uploadTextureData(skyTex, 0, [
                new Uint8Array([c[0] * 255, c[1] * 255, c[2] * 255, 255]),
            ]);
        }

        let horizonTex =
            world.horizonTexture !== ''
                ? await loadImageTexture(device, dataFetcher, 'tex', world.horizonTexture)
                : undefined;
        if (horizonTex === undefined) {
            horizonTex = device.createTexture(
                makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 1, 1, 1),
            );
            device.uploadTextureData(horizonTex, 0, [new Uint8Array(4)]);
        }

        const roadGeo = buildRoadMeshes(world.roads, (x, z) => terrainHeightAt(terrain, x, z));
        const waterGeo = buildWaterMesh(terrain, world.waterLevel, roadGeo.cells);
        if (waterGeo && !textures.has(waterMaterial)) {
            const surface = await loadImageTexture(
                device,
                dataFetcher,
                'objtex',
                waterMaterial,
                true,
            );
            if (surface) {
                textures.set(waterMaterial, surface);
            }
        }
        const worldTextures = new Map<string, GfxTexture>();
        const roadNames = new Set(world.roads.map((r) => r.filename).filter(Boolean));
        const names = new Set(roadNames);
        if (
            [...meshes.values(), ...Array.from(wheels.values(), (w) => w.mesh)].some((mesh) =>
                mesh.draws.some((d) => d.reflective),
            )
        ) {
            if (world.reflectionMap) {
                names.add(world.reflectionMap);
            }
            if (world.underground && world.undergroundReflectionMap) {
                names.add(world.undergroundReflectionMap);
            }
        }
        await Promise.all(
            [...names].map(async (name) => {
                const tex = await loadImageTexture(
                    device,
                    dataFetcher,
                    'tex',
                    name,
                    roadNames.has(name),
                );
                if (tex !== undefined) {
                    worldTextures.set(name, tex);
                }
            }),
        );

        const weatherTexName =
            world.weather === 'snow'
                ? 'pfx_snow.tga'
                : world.weather === 'rain'
                  ? 'pfx_rain.tga'
                  : undefined;
        const weatherTex =
            weatherTexName !== undefined
                ? await loadImageTexture(device, dataFetcher, 'objtex', weatherTexName)
                : undefined;

        return new I82Scene(
            context,
            this.id,
            world,
            vertices,
            indices,
            extent,
            centerX,
            centerZ,
            terrain.subDim,
            terrain.cellSpheres,
            lightBatches,
            meshes,
            wheels,
            textures,
            skyTex,
            horizonTex,
            tileArray,
            indexTex,
            waterGeo,
            roadGeo,
            worldTextures,
            weatherTex,
        );
    }
}

/** Arranges vehicles or characters in a model gallery. */
class I82Lineup extends I82SceneDesc {
    /**
     * Defines a model gallery with regularly spaced rows and columns.
     * @param id Gallery identifier used in viewer links.
     * @param name Label in the scene picker.
     * @param files Model definition filenames in display order.
     * @param spacing Distance between neighboring model origins in game units.
     * @param columns Number of models per row.
     */
    constructor(
        id: string,
        name: string,
        private files: string[],
        private spacing: number,
        private columns: number,
    ) {
        super(id, name, false);
    }

    /**
     * Builds the gallery and frames its model rows.
     * @param device Graphics device for gallery resources.
     * @param context Viewer services for loading models and textures.
     * @returns Gallery scene with a camera fitted to the lineup.
     */
    public override async createScene(device: GfxDevice, context: SceneContext): Promise<I82Scene> {
        const scene = await super.createScene(device, context);
        const rows = Math.ceil(this.files.length / this.columns);
        const center = Math.ceil((Math.max(this.columns, rows) * this.spacing) / 16) * 8;
        const width = this.columns * this.spacing;
        const eye = vec3.fromValues(center, rows === 1 ? 1.2 : width * 0.8, center + width);
        const target = vec3.fromValues(center, rows === 1 ? 0.95 : 0, center);
        scene.lineupCamera = mat4.targetTo(
            mat4.create(),
            vec3.scale(eye, eye, WORLD_SCALE),
            vec3.scale(target, target, WORLD_SCALE),
            [0, 1, 0],
        );
        return scene;
    }

    /**
     * Arranges gallery models in a grid on flat terrain.
     * @returns Gallery world and generated terrain.
     */
    protected override async loadWorld(): Promise<{ world: I82World; terrain: I82Terrain }> {
        const rows = Math.ceil(this.files.length / this.columns);
        const dim = 1 + Math.ceil((Math.max(this.columns, rows) * this.spacing) / 16);
        const center = (dim - 1) * 8;
        const objects: I82Placement[] = this.files.map((file, i) => ({
            file,
            rot: [1, 0, 0, 0, 1, 0, 0, 0, 1],
            pos: [
                center + ((i % this.columns) - (this.columns - 1) / 2) * this.spacing,
                0,
                center + ((rows - 1) / 2 - Math.floor(i / this.columns)) * this.spacing,
            ],
        }));
        const world: I82World = {
            missionDescription: this.name,
            objects,
            lights: [],
            roads: [],
            surfaces: [],
            textureRefs: [],
            lightDir: vec3.fromValues(0.4, 0.8, 0.4),
            surface: {
                altitude: 0,
                clipPlane: 300,
                lightColor: Uint8Array.of(255, 255, 255),
                lightDiffuse: 0.55,
                lightAmbient: 0.5,
                fogColor: vec3.fromValues(0.2, 0.2, 0.2),
                fogIntensity: 0,
                fogMin: 0,
                fogMax: 300,
            },
            skyTexture: '',
            horizonTexture: '',
            horizonHeight: 0,
            waterLevel: -1,
            reflectionMap: 'lvenv.bmp',
            weather: undefined,
        };
        const tile = new Uint8Array(1);
        const terrain: I82Terrain = {
            fineDim: dim,
            cellDim: 1,
            subDim: 1,
            heights: new Float32Array(dim * dim),
            normalIndices: new Uint8Array(dim * dim),
            normalTable: Float32Array.of(0, 1, 0),
            minHeight: 0,
            maxHeight: 0,
            surfaceTextures: [],
            subtileSurface: tile,
            subtileDiagonal: tile,
            subtileRot: tile,
            subtileHFlip: tile,
            subtileVFlip: tile,
        };
        return { world, terrain };
    }
}

const id = 'Interstate82';
const name = "Interstate '82";
const LEVEL_NAMES: Record<string, string> = {
    a01: 'Commence head punching',
    a02: 'Tape 2: Weapons, Armed Conflict, & You',
    m01: 'Area 49 Brawl',
    m02: 'Country Club',
    m03: 'Mall Brawl',
    m04: 'Urban Riverbed Brawl',
    m05: 'Vegas, Baby',
    m06: 'Circus Brawl',
    m07: 'Construction Site Brawl',
    m08: "Rank's Pit",
    m09: 'Action Sewers',
    m10: 'Circle of Death',
    m11: '3 the Hard Way',
    m12: 'Area 49 Surface',
    m13: 'On High',
    m14: 'Action Mall',
    m15: 'Action Construction Site',
    t01: 'Zircon Lounge',
    t03: 'The Search for Groove',
    t04: 'Inbound Creepers',
    t05: 'Shopping Spree',
    t06: 'Ambush!',
    t07: "Rank's Pit",
    t08: 'Boogie, Baby!',
    t09: 'Stop the Flow',
    t11: 'Catch a Creeper by the Toe',
    t12: 'Fuzzy Bear',
    t14: 'Trench Run',
    t16: 'Area 49',
    t17: 'Area 49 : Kill Solarzano',
    t21: 'Brimstone',
    t23: 'Septic Journey',
    t24: 'SSS Duck Party',
    t25: 'Shoot dat Robot',
};
const desc = (code: string): I82SceneDesc =>
    new I82SceneDesc(code, LEVEL_NAMES[code] ?? code.toUpperCase());
const arena = ['a01', 'a02'];
const melee = [
    'm01',
    'm02',
    'm03',
    'm04',
    'm05',
    'm06',
    'm07',
    'm08',
    'm09',
    'm10',
    'm11',
    'm12',
    'm13',
    'm14',
    'm15',
];
const trip = [
    't01',
    't03',
    't04',
    't05',
    't06',
    't07',
    't08',
    't09',
    't11',
    't12',
    't14',
    't16',
    't17',
    't21',
    't23',
    't24',
    't25',
];
const sceneDescs = [
    'The Trip',
    ...trip.map(desc),
    'Arena',
    ...arena.map(desc),
    'Melee',
    ...melee.map(desc),
    'Models',
    new I82Lineup(
        'cars',
        'Cars',
        [
            'busstock.vdf',
            'camstock.vdf',
            'chpstock.vdf',
            'clystock.vdf',
            'copstock.vdf',
            'crgstock.vdf',
            'cusstock.vdf',
            'delstock.vdf',
            'drlstock.vdf',
            'dsnstock.vdf',
            'fiastock.vdf',
            'golstock.vdf',
            'hotstock.vdf',
            'lisstock.vdf',
            'litstock.vdf',
            'lnsstock.vdf',
            'manstock.vdf',
            'mlkstock.vdf',
            'palstock.vdf',
            'panstock.vdf',
            'passtock.vdf',
            'perstock.vdf',
            'pnystock.vdf',
            'polstock.vdf',
            'relstock.vdf',
            'roystock.vdf',
            'shvstock.vdf',
            'stgstock.vdf',
            'stnstock.vdf',
            'trkstock.vdf',
            'vanstock.vdf',
            'vmwstock.vdf',
            'wgnstock.vdf',
        ],
        13,
        6,
    ),
    new I82Lineup(
        'characters',
        'Characters',
        ['taurus.stf', 'skye.stf', 'dickie.stf', 'sheriff.stf', 'contra.stf', 'sss.stf'],
        2,
        6,
    ),
];

/** Campaign, arena, melee and model scenes for Interstate '82. */
export const sceneGroup: SceneGroup = {
    id,
    name,
    sceneDescs,
};
