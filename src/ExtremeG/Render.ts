import { mat4, vec3 } from 'gl-matrix';
import { fillMatrix4x4 } from '../gfx/helpers/UniformBufferHelpers.js';
import { defaultMegaState } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { createBufferFromData } from '../gfx/helpers/BufferHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxClipSpaceNearZ,
    GfxCompareMode,
    GfxBuffer,
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxCullMode,
    GfxDevice,
    GfxFormat,
    GfxIndexBufferDescriptor,
    GfxInputLayout,
    GfxMipFilterMode,
    GfxProgram,
    GfxTexFilterMode,
    GfxTexture,
    GfxVertexBufferDescriptor,
    GfxVertexBufferFrequency,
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
    setSortKeyDepth,
} from '../gfx/render/GfxRenderInstManager.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { decalDepth } from './DecalDepth.js';
import { translateRenderMode } from '../Common/N64/RDP.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { ViewerRenderInput } from '../viewer.js';
import type { AnimationSlot, SceneAnimation } from './Animation.js';
import type { FogSample } from './Fog.js';
import type { Dialect, LevelMesh, LevelTexture } from './Level.js';
import { PICKUP_LIFT } from './Objects.js';

const spinningEffectMode = translateRenderMode(0x0c184dd8);
const orbitingEffectMode = translateRenderMode(0x0c1849d8);
/** RDP render state for the cinematic variant effect. */
export const variantEffectMode = translateRenderMode(0xc8104b50);
const previewReflectionMode = translateRenderMode(0x0c184a74);
const previewFadeMode = translateRenderMode(0x0c184dd8);
const dampedFadeMode = translateRenderMode(0xc81049f8);
const dampedOpaqueMode = translateRenderMode(0xc8103078);
const scrollingSurfaceMode = translateRenderMode(0xc81049d8);
const reflectionView = mat4.create();
const reflectionEye = vec3.create();
const reflectionTarget = vec3.create();
const reflectionUp = vec3.create();

/** GLSL implementation of the N64 three-point texture filter. */
export const n64Bilerp = `
vec4 Texture2D_N64_Bilerp(PD_SAMPLER_2D(t_Texture), vec2 t_TexCoord) {
    vec2 t_Size = vec2(textureSize(PU_SAMPLER_2D(t_Texture), 0));
    vec2 t_Offs = fract(t_TexCoord*t_Size - vec2(0.5));
    t_Offs -= step(1.0, t_Offs.x + t_Offs.y);
    vec4 t_S0 = texture(PU_SAMPLER_2D(t_Texture), t_TexCoord - t_Offs / t_Size);
    vec4 t_S1 = texture(PU_SAMPLER_2D(t_Texture), t_TexCoord - vec2(t_Offs.x - sign(t_Offs.x),
        t_Offs.y) / t_Size);
    vec4 t_S2 = texture(PU_SAMPLER_2D(t_Texture), t_TexCoord - vec2(t_Offs.x,
        t_Offs.y - sign(t_Offs.y)) / t_Size);
    return t_S0 + abs(t_Offs.x)*(t_S1-t_S0) + abs(t_Offs.y)*(t_S2-t_S0);
}
`;

/** GLSL that reproduces pixel noise for RDP shading. */
export const rdpPixelNoise = `
uint rdpPixelNoise(float nativeScale, uint primitive) {
    uvec2 pixel = uvec2(gl_FragCoord.xy * nativeScale);
#if !GFX_VIEWPORT_ORIGIN_TL()
    pixel.y = 239u - pixel.y;
#endif
    uvec3 seed = uvec3(pixel, primitive);
    for (int i = 0; i < 3; i++) {
        seed = ((seed >> 8u) ^ seed.yzx) * 1103515245u;
    }
    return seed.x >> 16u;
}
`;

/** GLSL that quantizes and dithers output to native RGBA16 precision. */
export const rgba16Dither = `
int rgba16DitherThreshold(float nativeScale) {
    ivec2 pixel = ivec2(gl_FragCoord.xy * nativeScale);
#if !GFX_VIEWPORT_ORIGIN_TL()
    pixel.y = 239 - pixel.y;
#endif
#ifdef BAYER_DITHER
#define USE_BAYER_MATRIX true
#endif
#ifdef USE_BAYER_MATRIX
    if (USE_BAYER_MATRIX) {
        return int[16](0,4,1,5, 4,0,5,1, 3,7,2,6, 7,3,6,2)[(pixel.y & 3) * 4 + (pixel.x & 3)];
    }
#endif
    return int[16](0,6,1,7, 4,2,5,3, 3,5,2,4, 7,1,6,0)[(pixel.y & 3) * 4 + (pixel.x & 3)];
}
vec3 ditherRGBA16(vec3 color, float nativeScale) {
    int dither = rgba16DitherThreshold(nativeScale);
    ivec3 rgb = ivec3(clamp(color, vec3(0.0), vec3(255.0)));
    return vec3(min((rgb + (7 - dither)) >> 3, ivec3(31))) / 31.0;
}
`;

const rdpCoverage = `
vec2 rdpCoverageOffset(int instance) {
    int index = 7 - instance;
    int row = index >> 1;
    return vec2(0.5) - vec2((index & 1) * 2 + (row & 1), row) * 0.25;
}
`;

/** GPU program for track geometry and animated model materials. */
class ExtremeGProgram extends DeviceProgram {
    /** Vertex attribute location for model position. */
    public static a_Position = 0;
    /** Vertex attribute location for texture coordinates. */
    public static a_TexCoord = 1;
    /** Vertex attribute location for color or encoded normals. */
    public static a_Color = 2;
    /** Vertex attribute location for the local rotation or billboard origin. */
    public static a_Origin = 3;
    /** Vertex attribute location for the pickup's local up vector. */
    public static a_PickupUp = 4;

    /** Uniform block binding for scene and material parameters. */
    public static ub_SceneParams = 0;

    /**
     * GLSL declarations shared by the vertex and fragment stages for track geometry and animated
     * model materials.
     */
    public override both = `
${GfxShaderLibrary.MatrixLibrary}

layout(std140) uniform ub_SceneParams {
    Mat4x4 u_ClipFromWorld;
    vec4 u_Swing;
    vec4 u_Eye;
    vec4 u_Fog;
    vec4 u_Billboard;
    vec4 u_Vehicle;
    vec4 u_CameraRight;
    vec4 u_CameraUp;
#ifdef TRACK_SCROLL
    vec4 u_Environment;
#endif
#if defined(TRACK_DECORATION) || defined(WRITE_TRACK_DEPTH)
    vec4 u_DepthParams;
#endif
#if defined(SCENE_ANIMATION) || defined(GRID_BIKE)
    Mat4x4 u_Model;
#endif
#ifdef SCENE_ANIMATION
    vec4 u_Tint;
    vec4 u_LightColors[8];
    vec4 u_LightDirections[7];
#ifdef VEHICLE_PREVIEW
    vec4 u_Reflection;
#endif
#endif
};
`;

    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for track geometry and
     * animated model materials.
     */
    public override vert = `
layout(location = 0) in vec3 a_Position;
layout(location = 1) in vec2 a_TexCoord;
layout(location = 2) in vec4 a_Color;
layout(location = 3) in vec3 a_Origin;
#ifdef TRACK_PICKUPS
layout(location = 4) in vec3 a_PickupUp;
#endif

out vec2 v_TexCoord;
out vec4 v_Color;
out float v_Fog;
out vec2 v_VehicleDetail;
#ifdef CUP_COCKPIT
${rdpCoverage}
out float v_ClipZ;
#endif
#ifdef TRACK_DECORATION
out vec3 v_Edge;
#endif

void main() {
    vec3 position = a_Position;
#ifdef TRACK_PICKUPS
    if (u_Eye.w >= 0.0) {
        vec3 facing = u_Eye.xyz - a_Origin - a_PickupUp * u_Eye.w;
        if (u_Eye.w == 0.0) {
            facing.y = 0.0;
        }
        facing = dot(facing, facing) > 0.0 ? normalize(facing) : vec3(0, 0, 1);
        vec3 right = cross(a_PickupUp, facing);
        right = dot(right, right) > 0.0 ? normalize(right) : vec3(1, 0, 0);
        vec3 up = cross(facing, right);
        up = dot(up, up) > 0.0 ? normalize(up) : vec3(1, 0, 0);
        vec3 local = a_Position - a_Origin;
        local.y *= u_Vehicle.w;
        if (u_Eye.w > 0.0) {
            local.xz *= u_Vehicle.w;
        }
        vec2 cs = cos(u_Swing.xy);
        vec2 sn = sin(u_Swing.xy);
        local.yz = mat2(cs.x, sn.x, -sn.x, cs.x) * local.yz;
        local.xy = mat2(cs.y, sn.y, -sn.y, cs.y) * local.xy;
        local.y += u_Eye.w;
        position = a_Origin + mat3(right, up, facing) * local;
    }
#endif
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(position, 1.0);
#ifdef TRACK_PICKUPS
    if (u_Eye.w >= 0.0 && gl_Position.w > 0.0) {
        vec2 viewport = vec2(u_Billboard.x, -120.0);
        gl_Position.xy = floor(gl_Position.xy / gl_Position.w * viewport * 4.0) / (viewport * 4.0)
            * gl_Position.w;
    }
#endif
    if (u_Billboard.z > 0.0) {
        gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Origin, 1.0);
        gl_Position.xy += (a_Position.xy - a_Origin.xy) * u_Billboard.xy;
    }
#ifdef CUP_COCKPIT
    vec2 viewport = vec2(u_Billboard.x, -120.0);
    if (gl_Position.w > 0.0) {
        vec2 pixel = gl_Position.xy / gl_Position.w * viewport;
        gl_Position.xy = floor(pixel * 4.0) / (4.0 * viewport) * gl_Position.w;
    }
    gl_Position.xy += rdpCoverageOffset(gl_InstanceID) / viewport * gl_Position.w * u_Billboard.y;
    v_ClipZ = gl_Position.z;
    gl_Position.z = 0.0;
#else
    if (gl_Position.w > 0.0) {
        gl_Position.z = min(gl_Position.z, gl_Position.w);
    }
#endif
    float w = gl_Position.w;
#ifdef TRACK_DECORATION
    v_Edge = vec3(0.0);
    v_Edge[gl_VertexID % 3] = w;
#endif
    v_Fog = clamp(u_Fog.w + u_Swing.w / max(w, 0.001), 0.0, 1.0) * w;
#ifdef VEHICLE_PREVIEW
    if (u_Reflection.a > 0.0) {
        float z = gl_Position.z / w;
#if GFX_CLIPSPACE_NEAR_ZERO()
        z = 2.0 * z - 1.0;
#endif
        float start = u_Reflection.a;
        v_Fog = clamp((trunc(128000.0 / (920.0 - start)) * -z + trunc((500.0 - start) * 256.0 / (
            920.0 - start))) / 255.0, 0.0, 1.0) * w;
    }
#endif
    v_TexCoord = a_TexCoord;
    v_Color = a_Color;
    v_VehicleDetail = vec2(0.0);
    if (u_Vehicle.x > 0.0) {
        vec3 normal = normalize(a_Color.rgb);
#ifdef GRID_BIKE
        normal = mat3(UnpackMatrix(u_Model)) * normal;
#endif
        vec3 light = floor((sin(u_Vehicle.y / vec3(140.0, 190.0, 210.0)) + 1.0) * 64.0) / 255.0;
        vec3 shade = vec3(max(dot(normal, normalize(vec3(-121, -85, -84))), 0.0));
        shade += light * max(dot(normal, normalize(vec3(110, -85, -84))), 0.0);
        shade += vec3(128.0 / 255.0 * max(dot(normal, normalize(vec3(51, 73, 64))), 0.0));
        if (u_Vehicle.x == 2.0) {
            shade = vec3(128.0 / 255.0 + max(dot(normal, normalize(vec3(-90, 0, -90))), 0.0)
                       + 96.0 / 255.0 * max(dot(normal, normalize(vec3(90, 90, 0))), 0.0));
        }
        if (u_Vehicle.x == 3.0) {
            shade = vec3(10, 10, 60) / 255.0 + max(dot(normal, normalize(vec3(-90, 0, 90))), 0.0)
                  + 32.0 / 255.0 * max(dot(normal, normalize(vec3(90, 90, 0))), 0.0);
        }
#ifdef SCENE_ANIMATION
#ifdef RESULT_RIDER
        normal = vec3(-1, 1, 1) * a_Color.rgb * (255.0 / 127.0);
#else
        normal = normalize(mat3(UnpackMatrix(u_Model)) * normal);
#endif
        shade = u_LightColors[0].rgb;
        for (int i = 0; i < 7; i++) {
            shade += u_LightColors[i + 1].rgb * max(dot(normal, u_LightDirections[i].xyz), 0.0);
        }
#ifdef CUP_COCKPIT
        v_Color.rgb = floor(min(shade, vec3(1.0)) * 255.0) * w;
#else
        v_Color = vec4(min(shade, vec3(1.0)), 1.0) * u_Tint;
#endif
#else
        v_Color = vec4(min(shade, vec3(1.0)), a_Color.a);
#endif
        if (u_Vehicle.z > 0.0) {
            v_TexCoord = (vec2(dot(normal, u_CameraRight.xyz), dot(normal,
                u_CameraUp.xyz)) + 1.0) * vec2(u_Vehicle.z, u_CameraRight.w);
        }
        v_VehicleDetail = a_TexCoord * vec2(u_CameraUp.w * 4.0 / 32.0, u_Vehicle.w / 16.0);
    }
#ifdef SCENE_ANIMATION
    if (u_LightColors[0].w > 0.0) {
        v_Color = u_Tint;
    }
#endif
#ifdef RESULT_RIDER
    v_Color.rgb = floor(v_Color.rgb * 255.0) * (w / 255.0);
#endif
}
`;

    /**
     * Fragment shader that computes pixel output for track geometry and animated model materials.
     */
    public override frag = `
precision highp float;
precision highp int;
uniform sampler2D u_Texture;
uniform sampler2D u_AlphaTexture;

${n64Bilerp}
#ifdef RESULT_RIDER
${rgba16Dither}
#endif

in vec2 v_TexCoord;
in vec4 v_Color;
in float v_Fog;
in vec2 v_VehicleDetail;

#if defined(SCENE_ANIMATION) || defined(WRITE_TRACK_DEPTH)
${decalDepth}
#endif
void main() {
#ifdef COUNTDOWN_PANEL
    vec4 panel = u_LightColors[4];
    vec2 uv = v_TexCoord * vec2(1.0, 4.0);
    vec2 digitUV = clamp(uv, vec2(0.5 / 32.0), vec2(31.5 / 32.0));
    digitUV.y = (panel.x + digitUV.y) * 0.25;
    vec3 digit = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), digitUV).rgb;
    vec3 noise = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture), uv * vec2(panel.w,
        1.0) - u_LightColors[5].xy).rgb;
    vec3 display = mix(noise, digit, panel.y) * panel.z;
    gl_FragColor = vec4(mix(display, u_Fog.rgb, clamp(v_Fog * gl_FragCoord.w, 0.0, 1.0)), 1.0);
    return;
#endif
#ifdef SCROLLING_MESH
    float base = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), v_TexCoord).r * 255.0;
    vec2 uv = v_TexCoord * vec2(1.0, 16.0) - mod(u_Vehicle.y * vec2(1.0, 8.0), 4096.0) / 128.0;
    float detail = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture), uv).r * 255.0;
    float combined = floor((floor(detail) * 32.0 + 128.0) / 256.0) + floor(base);
    gl_FragColor = vec4(u_Tint.rgb, min(255.0, floor((combined * u_Tint.a * 255.0 + 128.0)
        / 256.0)) / 255.0);
    return;
#endif
#ifdef RESULT_RIDER
    if (u_Tint.a < 0.0) {
        gl_FragColor = vec4(1.0);
        return;
    }
#endif
    vec4 t_Color = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), v_TexCoord) * v_Color;
#ifdef RESULT_RIDER
    t_Color.rgb *= gl_FragCoord.w;
    if (u_Tint.a == 1.0) {
        t_Color.rgb = ditherRGBA16(t_Color.rgb * 255.0, u_LightColors[7].w);
    }
#endif
#ifdef VEHICLE_PREVIEW
    gl_FragDepth = gl_FragCoord.z;
    if (u_Reflection.a != 0.0) {
        gl_FragDepth = 1.0 - 262136.0 / 262143.0;
        t_Color.rgb = mix(u_Reflection.rgb, t_Color.rgb, 144.0 / 256.0);
        if (u_Reflection.a > 0.0) {
            t_Color.a *= v_Fog * gl_FragCoord.w;
        }
        gl_FragColor = t_Color;
        return;
    }
#endif
#ifdef SCROLLING_RING
    float opacity = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture),
        v_TexCoord - vec2(u_Billboard.w, 0.0)).r;
    if (opacity * 255.0 < 32.0) {
        discard;
    }
    t_Color.a = 1.0;
#else
    if (u_Billboard.z > 0.0) {
        float highlight = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture), v_TexCoord).r;
        t_Color.rgb = mix(v_Color.rgb, vec3(1.0), highlight);
    } else if (u_Billboard.w >= 0.0) {
        vec2 dy = dFdy(v_TexCoord);
#if !GFX_VIEWPORT_ORIGIN_TL()
        dy = -dy;
#endif
        vec2 st = v_TexCoord - (dFdx(v_TexCoord) + dy) * u_Billboard.y;
        vec2 uv = (floor(st * 1024.0) / 32.0 + 0.5) / 32.0;
        float mask = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv).a;
        float cloud = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture), uv + vec2(0.0,
            u_Billboard.w)).a;
        t_Color.rgb = v_Color.rgb;
        t_Color.a = floor((round(mask * 255.0) * round(cloud * 255.0) + 128.0) / 256.0) / 255.0;
    } else if (u_Vehicle.x > 0.0 && u_Swing.z > 0.0) {
        t_Color.rgb *= Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture), v_VehicleDetail).rgb;
    } else if (u_Swing.z > 0.0) {
        vec2 texels = v_TexCoord * vec2(textureSize(SAMPLER_2D(u_Texture), 0));
        vec2 uv = texels / vec2(textureSize(SAMPLER_2D(u_AlphaTexture), 0));
        t_Color.a = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture), uv).r;
    }
#ifdef SCENE_ANIMATION
    if (u_LightColors[0].w == 2.0) {
        t_Color.rgb = v_Color.rgb;
    }
    if (u_LightColors[1].w > 0.0) {
        float column = u_LightColors[2].w;
        vec2 uv = v_TexCoord - vec2(column / 256.0, 0.0);
        vec2 inset = 0.5 / vec2(textureSize(SAMPLER_2D(u_Texture), 0));
        uv = clamp(uv, inset, 1.0 - inset);
        t_Color = vec4(v_Color.rgb, Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv).r);
    }
#endif
    if (t_Color.a <= 0.0) {
        discard;
    }
#endif
#ifdef WRITE_TRACK_DEPTH
    float z = (1.0 - gl_FragCoord.z) * (1022.0 * 256.0);
    gl_FragColor = packDecalDepth(int(clamp(floor(z), 0.0, 262143.0)), depthSlope(z,
        u_DepthParams.x));
    return;
#endif
#ifdef SCENE_ANIMATION
    float depthPass = u_LightColors[3].w;
    if (depthPass != 0.0) {
        float z = (1.0 - gl_FragCoord.z) * (1022.0 * 256.0);
        int sz = int(clamp(floor(z), 0.0, 262143.0));
        int slope = depthSlope(z, abs(depthPass));
        if (depthPass > 0.0) {
            gl_FragColor = packDecalDepth(sz, slope);
            return;
        }
        if (!decalIntersects(sz, slope, texelFetch(SAMPLER_2D(u_AlphaTexture),
            ivec2(gl_FragCoord.xy), 0))) {
            discard;
        }
        gl_FragColor = t_Color;
        return;
    }
#endif
    t_Color.rgb = mix(t_Color.rgb, u_Fog.rgb, clamp(v_Fog * gl_FragCoord.w, 0.0, 1.0));
    gl_FragColor = t_Color;
}
`;
}

/** GPU program for lit particle and vehicle materials. */
export class LitParticleProgram extends ExtremeGProgram {
    /**
     * Selects the lit particle shader variant for the source game.
     * @param xg2 Selects XG2 data layout and simulation rules.
     */
    constructor(xg2 = false) {
        super();
        this.setDefineBool('XG2_TRACK_MODEL', xg2);
        this.setDefineBool('SCENE_ANIMATION', true);
    }

    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for lit particle and
     * vehicle materials.
     */
    public override vert = `
layout(location = 0) in vec3 a_Position;
layout(location = 1) in vec2 a_TexCoord;
layout(location = 2) in vec4 a_Color;
out vec2 v_UV;
out vec4 v_Shade;
#if defined(TRACK_WING) || defined(TRACK_MODEL_FADE) || defined(TRACK_ENGINE_GLOW)
#define RDP_COVERAGE
flat out vec2 v_SamplePos;
${rdpCoverage}
#endif
#ifdef TRACK_WING
layout(location = 3) in vec3 a_NextCorner;
layout(location = 4) in vec3 a_LastCorner;
float cornerRow(vec3 corner) {
    vec4 clip = UnpackMatrix(u_ClipFromWorld) * vec4(corner, 1.0);
    return floor(clip.y / clip.w * -480.0) * 0.25;
}
#endif
void main() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Position, 1.0);
    float w = gl_Position.w;
#ifdef RDP_COVERAGE
    vec2 offset = rdpCoverageOffset(gl_InstanceID);
    v_SamplePos = 0.5 - offset;
#endif
    if (w > 0.0) {
        vec2 viewport = vec2(u_LightColors[1].w, -120.0);
        vec2 screen = gl_Position.xy / w * viewport;
#ifdef XG2_TRACK_MODEL
        screen = floor(screen * 4.0) * 0.25;
#ifdef TRACK_WING
#if !GFX_VIEWPORT_ORIGIN_TL()
        if (screen.y == cornerRow(a_NextCorner) || screen.y == cornerRow(a_LastCorner)) {
            screen.y -= u_LightColors[2].w / 256.0;
        }
#endif
#endif
#ifdef RDP_COVERAGE
        screen += offset * u_LightColors[2].w;
#endif
#else
        screen = vec2(floor(screen.x * 4.0) * 0.25, floor(screen.y + 0.5));
#endif
        gl_Position.xy = screen / viewport * w;
        gl_Position.z = min(gl_Position.z, w);
    }
    vec3 direction = transpose(mat3(UnpackMatrix(u_Model))) * u_LightDirections[0].xyz;
    float diffuse = length(direction) > 0.0 ? max(dot(a_Color.rgb * (255.0 / 128.0),
        normalize(direction)), 0.0) : 0.0;
    vec3 shade = min(vec3(255.0), floor(255.0 * (u_LightColors[0].rgb + diffuse
        * u_LightColors[1].rgb)));
    float fog = clamp(trunc(255.0 * (u_Fog.w + u_Swing.w / max(w, 0.001))), 0.0, 255.0);
    v_Shade = vec4(shade, fog) * w;
#ifdef RESULT_BIKE
    v_UV = a_TexCoord;
    if (u_Vehicle.z > 0.0) {
        mat3 rotation = mat3(UnpackMatrix(u_Model));
        vec3 normal = rotation * (a_Color.rgb * (255.0 / 128.0)) / length(rotation[0]);
        v_UV = (vec2(normal.x, dot(normal, u_LightDirections[1].xyz)) + 1.0) * vec2(u_Vehicle.z,
            u_CameraRight.w);
    }
#else
    v_UV = a_TexCoord * a_Color.a;
#endif
}`;
    /** Fragment shader that computes pixel output for lit particle and vehicle materials. */
    public override frag = `
#ifdef RESULT_BIKE
${decalDepth}
#endif
uniform sampler2D u_Texture;
#if defined(TRACK_ENGINE_GLOW) || defined(RESULT_BIKE) || defined(TRACK_MODEL_FADE)
uniform sampler2D u_AlphaTexture;
uniform sampler2D u_Framebuffer;
${rdpPixelNoise}
#endif
#if defined(TRACK_ENGINE_GLOW) || defined(TRACK_MODEL_FADE)
vec3 expandRGB5(ivec3 rgb) {
    return vec3((rgb << 3) | (rgb >> 2)) / 255.0;
}
vec3 blendRGB5(vec3 color, float weight, ivec3 dither) {
    vec3 dst = texelFetch(SAMPLER_2D(u_Framebuffer), ivec2(gl_FragCoord.xy), 0).rgb;
    ivec3 memory = ivec3(floor(dst * 31.0 + 0.5));
    ivec3 blended = ivec3(mix(vec3(memory * 8), color, weight));
    ivec3 rgb = min((blended + 7 - dither) >> 3, ivec3(31));
    return expandRGB5(rgb) + (dst - expandRGB5(memory)) * (1.0 - weight);
}
#endif
in vec2 v_UV;
in vec4 v_Shade;
#if defined(TRACK_WING) || defined(TRACK_MODEL_FADE) || defined(TRACK_ENGINE_GLOW)
#define RDP_COVERAGE
flat in vec2 v_SamplePos;
#endif
${n64Bilerp}
#if !defined(TRACK_ENGINE_GLOW) && !defined(RESULT_BIKE)
#define BAYER_DITHER
#endif
${rgba16Dither}
void main() {
    vec2 samplePos = vec2(0.5);
#ifdef RDP_COVERAGE
    samplePos = v_SamplePos;
#endif
    vec2 st = v_UV - samplePos.x * dFdx(v_UV);
#if GFX_VIEWPORT_ORIGIN_TL()
    st -= samplePos.y * dFdy(v_UV);
#else
    st += samplePos.y * dFdy(v_UV);
#endif
    vec2 size = vec2(textureSize(SAMPLER_2D(u_Texture), 0));
    vec2 uv = (floor(st * size * 32.0) / 32.0 + 0.5) / size;
#ifdef TRACK_FISH
    uv = clamp(uv, 0.5 / size, 1.0 - 0.5 / size);
#endif
    vec4 tex = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv);
#ifdef TRACK_ENGINE_GLOW
    float highlight = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture), uv).r;
    vec3 color = vec3(floor((vec2(192.0, 208.0) * floor(highlight * 255.0 + 0.5) + 128.0) / 256.0),
        255.0);
    float alpha = floor((u_Tint.a * 255.0 * floor(tex.r * 255.0 + 0.5) + 128.0) / 256.0);
    float nativeScale = u_LightColors[2].w;
    float alphaDither = float(rgba16DitherThreshold(nativeScale));
    float weight = floor((alpha + alphaDither) / 8.0) / 32.0;
    if (weight <= 0.0) {
        discard;
    }
    float fog = floor(clamp(floor(v_Shade.a * gl_FragCoord.w) + alphaDither, 0.0,
        255.0) / 8.0) / 32.0;
    color = floor(mix(color, floor(u_Fog.rgb * 255.0 + 0.5), fog));
    uint noise = rdpPixelNoise(nativeScale, uint(u_LightColors[3].w));
    ivec3 dither = ivec3(noise, noise >> 3u, noise >> 6u) & 7;
    gl_FragColor = vec4(blendRGB5(color, weight, dither), 1.0);
#else
    if (u_LightColors[0].w == 0.0 && tex.a < 0.125) {
        discard;
    }
    vec4 shade = clamp(floor(v_Shade * gl_FragCoord.w), 0.0, 255.0);
#ifdef TRACK_FISH
    vec3 color = floor((floor(tex.rgb * 255.0 + 0.5) * u_LightColors[4].rgb + 128.0) / 256.0);
    color += floor(((255.0 - color) * u_LightColors[4].w + 128.0) / 256.0);
#else
    vec3 color = floor((floor(tex.rgb * 255.0 + 0.5) * shade.rgb + 128.0) / 256.0);
#endif
#ifdef TRACK_MODEL_FADE
    float alphaDither = float(rgba16DitherThreshold(u_LightColors[2].w));
    shade.a = min(shade.a + alphaDither, 255.0);
#endif
    color = floor(mix(color, floor(u_Fog.rgb * 255.0 + 0.5), floor(shade.a / 8.0) / 32.0));
#ifdef RESULT_BIKE
    float z = (1.0 - gl_FragCoord.z) * (1022.0 * 256.0);
    int sz = int(clamp(floor(z), 0.0, 262143.0));
    int slope = depthSlope(z, 1.0 / u_LightColors[2].w);
    if (u_LightColors[7].w < 0.0) {
        gl_FragColor = packDecalDepth(sz, slope);
        return;
    }
    if (u_Tint.a < 1.0) {
        if (!decalIntersects(sz, slope, texelFetch(SAMPLER_2D(u_AlphaTexture),
            ivec2(gl_FragCoord.xy), 0))) {
            discard;
        }
        float nativeScale = u_LightColors[2].w;
        float alpha = floor((floor(tex.a * 255.0 + 0.5) * floor(u_Tint.a * 255.0 + 0.5) + 128.0)
            / 256.0);
        float noise = float(rdpPixelNoise(nativeScale, uint(u_Vehicle.y)) & 7u);
        float weight = floor((alpha + noise) / 8.0) / 32.0;
        if (weight <= 0.0) {
            discard;
        }
        vec3 dst = texelFetch(SAMPLER_2D(u_Framebuffer), ivec2(gl_FragCoord.xy), 0).rgb;
        color = floor(mix(floor(dst * 31.0 + 0.5) * 8.0, color, weight));
    }
#endif
#ifdef TRACK_MODEL_FADE
    float alpha = round(u_Tint.a * 255.0) + alphaDither;
    float weight = alpha >= 255.0 ? 1.0 : floor(alpha / 8.0) / 32.0;
    gl_FragColor = vec4(blendRGB5(color, weight, ivec3(int(alphaDither))), 1.0);
#else
    float alpha = 1.0;
#ifdef XG2_TRACK_MODEL
    if (u_LightColors[0].w != 0.0) {
        alpha = u_Tint.a;
    }
    else if (u_Tint.a < 1.0) {
        alpha = tex.a * u_Tint.a;
    }
#endif
    gl_FragColor = vec4(ditherRGBA16(color, u_LightColors[2].w), alpha);
#endif
#endif
}`;
}

/** GPU program for the cup cinematic cockpit. */
class CupCockpitProgram extends ExtremeGProgram {
    /** Fragment shader that computes pixel output for the cup cinematic cockpit. */
    public override frag = `
uniform sampler2D u_Texture;
#ifdef CUP_SHELL
uniform sampler2D u_Framebuffer;
#else
in vec2 v_TexCoord;
${n64Bilerp}
${decalDepth}
#endif
in vec4 v_Color;
in float v_Fog;
in float v_ClipZ;
#define USE_BAYER_MATRIX (u_LightColors[1].w > 0.0)
${rgba16Dither}
${rdpPixelNoise}
void main() {
    float depth = v_ClipZ * gl_FragCoord.w;
#if !GFX_CLIPSPACE_NEAR_ZERO()
    depth = depth * 0.5 + 0.5;
#endif
    if (depth < 0.0) {
        discard;
    }
    gl_FragDepth = min(depth, 1.0);
    float nativeScale = u_Billboard.y;
    float noise = float(rdpPixelNoise(nativeScale, uint(u_Vehicle.y)) & 7u);
    vec3 shade = clamp(floor(v_Color.rgb * gl_FragCoord.w), 0.0, 255.0);
    vec3 surface = round(u_Tint.rgb * 255.0);
#ifndef CUP_SHELL
    vec2 size = vec2(textureSize(SAMPLER_2D(u_Texture), 0));
    vec2 uv = (floor(v_TexCoord * size * 32.0) / 32.0 + 0.5) / size;
    vec4 tex = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv);
    if (tex.a < 0.125) {
        discard;
    }
    if (u_LightColors[3].w > 0.0) {
        float z = (1.0 - gl_FragDepth) * (1022.0 * 256.0);
        gl_FragColor = packDecalDepth(int(clamp(floor(z), 0.0, 262143.0)), depthSlope(z,
            u_LightColors[3].w));
        return;
    }
    surface *= tex.rgb;
#endif
    vec3 color = floor((round(surface) * shade + 128.0) / 256.0);
    float fog = floor(clamp(v_Fog * gl_FragCoord.w * 255.0 + noise, 0.0, 255.0) / 8.0) / 32.0;
    color = floor(mix(color, round(u_Fog.rgb * 255.0), fog));
#ifdef CUP_SHELL
    float alpha = floor(min(255.0, round(u_Tint.a * 255.0) + noise) / 8.0) / 32.0;
    vec3 dst = texelFetch(SAMPLER_2D(u_Framebuffer), ivec2(gl_FragCoord.xy), 0).rgb;
    color = floor(mix(round(dst * 31.0) * 8.0, color, alpha));
#endif
    gl_FragColor = vec4(ditherRGBA16(color, nativeScale), 1.0);
}`;
}

/** GPU program for scrolling track surfaces. */
class ScrollingSurfaceProgram extends ExtremeGProgram {
    /** Fragment shader that computes pixel output for scrolling track surfaces. */
    public override frag = `
precision highp float;
precision highp int;
uniform sampler2D u_Texture;
#ifdef TRACK_DECORATION
uniform sampler2D u_AlphaTexture;
in vec3 v_Edge;
#ifdef TRACK_DECAL
uniform sampler2D u_SurfaceDepth;
${decalDepth}
#endif
#endif
in vec2 v_TexCoord;
in vec4 v_Color;
in float v_Fog;
${n64Bilerp}
void main() {
#ifdef TRACK_DECORATION
    vec3 edge = dFdx(v_Edge * gl_FragCoord.w);
    float major = abs(edge.x) >= abs(edge.y) ? edge.x : edge.y;
    major = abs(major) >= abs(edge.z) ? major : edge.z;
    vec3 stw = vec3(v_TexCoord, 1.0) * gl_FragCoord.w;
    vec3 dx = dFdx(stw) * u_DepthParams.x;
    vec3 dy = dFdy(stw) * u_DepthParams.x;
#if !GFX_VIEWPORT_ORIGIN_TL()
    dy = -dy;
#endif
    stw -= 0.5 * (dx + dy);
    vec3 next = stw + sign(major) * dx;
    vec2 uv = (floor(stw.xy / stw.z * 1024.0) / 32.0 + 0.5) / 32.0;
    vec2 nextUV = (floor(next.xy / next.z * 1024.0) / 32.0 + 0.5) / 32.0;
    vec2 shift = vec2(0.0, u_Environment.w);
    float base = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv - shift).r * 255.0 + 0.5);
    float detail = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_AlphaTexture),
        uv - shift.yx).r * 255.0 + 0.5);
    float following = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture),
        nextUV - shift).r * 255.0 + 0.5);
    vec3 primitive = floor(v_Color.rgb * 255.0 + 0.5);
    vec3 first = primitive + floor(((u_Environment.rgb - primitive) * base + 128.0) / 256.0);
    vec3 rgb = floor((following * first + 128.0) / 256.0);
    float alpha = floor((detail * 128.0 + 128.0) / 256.0);
#ifdef TRACK_DECAL
    float z = (1.0 - gl_FragCoord.z) * (1022.0 * 256.0);
    if (!decalIntersects(int(clamp(floor(z), 0.0, 262143.0)), depthSlope(z, u_DepthParams.x),
                         texelFetch(SAMPLER_2D(u_SurfaceDepth), ivec2(gl_FragCoord.xy), 0))) {
        discard;
    }
#endif
#else
    vec2 st = v_TexCoord - 0.5 * dFdx(v_TexCoord);
#if GFX_VIEWPORT_ORIGIN_TL()
    st -= 0.5 * dFdy(v_TexCoord);
#else
    st += 0.5 * dFdy(v_TexCoord);
#endif
    vec2 uv = (floor(st * 2048.0) / 32.0 + 0.5) / 64.0;
    float phase = u_Environment.w;
    float first = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv - vec2(0.0,
        phase)).r * 255.0 + 0.5);
    float second = floor(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv + vec2(-0.5,
        phase)).r * 255.0 + 0.5);
    float combined = floor((first * second + 128.0) / 256.0);
    vec3 primitive = floor(v_Color.rgb * 255.0 + 0.5);
    vec3 rgb = primitive + floor(((u_Environment.rgb - primitive) * combined + 128.0) / 256.0);
    float alpha = combined;
#endif
    gl_FragColor = vec4(mix(rgb / 255.0, u_Fog.rgb, clamp(v_Fog * gl_FragCoord.w, 0.0, 1.0)),
        alpha / 255.0);
}
`;
}

/** GPU program for the opening cinematic strip. */
class CinematicStripProgram extends ExtremeGProgram {
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the opening
     * cinematic strip.
     */
    public override vert = `
layout(location = 0) in vec3 a_Position;
layout(location = 1) in vec2 a_TexCoord;
out vec2 v_TexCoord;
out float v_FarDistance;
void main() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Position, 1.0);
#if GFX_CLIPSPACE_NEAR_ZERO()
    v_FarDistance = gl_Position.z;
#else
    v_FarDistance = gl_Position.z + gl_Position.w;
#endif
    gl_Position.z = 0.0;
    v_TexCoord = a_TexCoord;
}
`;
    /** Fragment shader that computes pixel output for the opening cinematic strip. */
    public override frag = `
uniform sampler2D u_Texture;
in vec2 v_TexCoord;
in float v_FarDistance;
${n64Bilerp}
void main() {
    if (v_FarDistance < 0.0) {
        discard;
    }
    gl_FragColor = vec4(Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture),
        v_TexCoord).rgb * (128.0 / 255.0), u_Tint.a);
    gl_FragDepth = 1.0 - 16.0 / 32767.0;
}
`;
}

/** Layout for programs with one scene uniform block and two texture samplers. */
export const bindingLayouts = [
    {
        /** Number of required uniform buffer bindings. */
        numUniformBuffers: 1,
        /** Number of required texture and sampler bindings. */
        numSamplers: 2,
    },
];
/** Layout for programs that sample three textures. */
export const threeTextureBindings = [
    {
        /** Number of required uniform buffer bindings. */
        numUniformBuffers: 1,
        /** Number of required texture and sampler bindings. */
        numSamplers: 3,
    },
];

const ST_FRACTION = 32;

/** Multiplier converting native level coordinates into viewer world units. */
export const LEVEL_SCALE = 0.72;

function meshVertexStride(mesh: LevelMesh): number {
    if (mesh.pickupGlow || mesh.swings || mesh.rdpWing) {
        return 15;
    }
    return mesh.turns ? 12 : 9;
}

function buildVertexData(
    mesh: LevelMesh,
    width: number,
    height: number,
    scale: number,
): Float32Array {
    const stride = meshVertexStride(mesh);
    const data = new Float32Array(mesh.vertices.length * stride);
    for (let i = 0; i < mesh.vertices.length; i++) {
        const vertex = mesh.vertices[i];
        const at = i * stride;
        data[at + 0] = vertex.x * LEVEL_SCALE;
        data[at + 1] = vertex.y * LEVEL_SCALE;
        data[at + 2] = vertex.z * LEVEL_SCALE;
        data[at + 3] = (vertex.s * scale) / (ST_FRACTION * width);
        data[at + 4] = (vertex.t * scale) / (ST_FRACTION * height);
        data[at + 5] = vertex.r / 0xff;
        data[at + 6] = vertex.g / 0xff;
        data[at + 7] = vertex.b / 0xff;
        data[at + 8] = (vertex.a ?? 0xff) / 0xff;
        if (mesh.rdpWing) {
            for (let j = 1; j <= 2; j++) {
                const corner = mesh.vertices[i - (i % 3) + ((i + j) % 3)];
                data.set(
                    [corner.x * LEVEL_SCALE, corner.y * LEVEL_SCALE, corner.z * LEVEL_SCALE],
                    at + 6 + 3 * j,
                );
            }
        } else if (stride >= 12) {
            data[at + 9] = (vertex.ox ?? vertex.x) * LEVEL_SCALE;
            data[at + 10] = (vertex.oy ?? vertex.y) * LEVEL_SCALE;
            data[at + 11] = (vertex.oz ?? vertex.z) * LEVEL_SCALE;
            if (vertex.pickupUp) {
                data.set(vertex.pickupUp, at + 12);
            }
        }
    }
    return data;
}

/** GPU geometry, material bindings and draw state for one decoded mesh. */
class MeshRenderer {
    private vertexBuffer: GfxBuffer;
    private indexBuffer: GfxBuffer;
    private inputLayout: GfxInputLayout;
    private vertexBufferDescriptors: GfxVertexBufferDescriptor[];
    private indexBufferDescriptor: GfxIndexBufferDescriptor;
    private indexCount: number;
    private rider?: {
        skin: NonNullable<LevelMesh['riderSkin']>;
        indices: number[];
        data: Float32Array;
        version: number;
    };
    /** Bit mask of track routes that include this geometry. */
    public readonly routeMask: number;
    /** Whether vertices face the current camera. */
    public readonly billboard: boolean;
    /** Whether the mesh uses the pickup glow material. */
    public readonly pickupGlow: boolean;
    /** Pickup animation source when the mesh follows a pickup. */
    public readonly pickupAnimation: LevelMesh['pickupAnimation'];
    /** Vehicle material flags supplied by the model decoder. */
    public readonly vehicle: LevelMesh['vehicle'];
    private texGen: LevelMesh['texGen'];
    private doubleSided: boolean;
    private cullOnRepeat: boolean;
    private primitiveColor: number;
    private cupShell?: GfxProgram;
    private wingProgram?: GfxProgram;
    /** Texture scrolling parameters and the shader used to apply them. */
    public readonly trackScroll?: NonNullable<LevelMesh['trackScroll']> & {
        /** Compiled GPU program for the scrolling surface. */
        program: GfxProgram;
    };
    private wipe: boolean;
    private width: number;
    private height: number;

    /**
     * Uploads mesh vertices and indices and resolves the draw material.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param mesh Decoded geometry and its material flags.
     * @param texture Decoded image used by the mesh when present.
     * @param scale Size multiplier applied to the geometry.
     * @param mapping Texture and sampler binding for the draw.
     * @param translucent Whether to draw using the translucent pass.
     * @param turns Enables rotation of the displayed object.
     * @param swings Enables the rocking motion of a pickup icon.
     * @param alphaMapping Optional secondary texture binding for the alpha mask.
     * @param cockpit Enables cockpit-specific material handling.
     */
    constructor(
        cache: GfxRenderCache,
        mesh: LevelMesh,
        texture: LevelTexture | undefined,
        scale: number,
        private mapping: TextureMapping,
        /** Whether to draw using the translucent pass. */
        public translucent: boolean,

        /** Enables rotation of the displayed object. */
        public turns = false,
        /** Enables the rocking motion of a pickup icon. */
        public swings = false,
        private alphaMapping?: TextureMapping,
        private cockpit = false,
    ) {
        const device = cache.device;
        const vertexData = buildVertexData(mesh, texture?.width ?? 1, texture?.height ?? 1, scale);
        const indexData = new Uint32Array(mesh.indices);
        this.indexCount = indexData.length;
        this.wipe = mesh.wipe === true;
        this.primitiveColor = mesh.primitiveColor ?? 0xffffffff;
        if (mesh.rdpWing) {
            const program = new LitParticleProgram(true);
            program.setDefineBool('TRACK_WING', true);
            this.wingProgram = cache.createProgram(program);
        }
        if (mesh.cupShell) {
            const program = new CupCockpitProgram();
            program.setDefineBool('CUP_SHELL', true);
            program.setDefineBool('CUP_COCKPIT', true);
            program.setDefineBool('SCENE_ANIMATION', true);
            this.cupShell = cache.createProgram(program);
        }
        if (mesh.trackScroll) {
            const program = new ScrollingSurfaceProgram();
            program.setDefineBool('TRACK_SCROLL', true);
            program.setDefineBool(
                'TRACK_DECORATION',
                mesh.trackScroll.decorationLayer !== undefined,
            );
            program.setDefineBool('TRACK_DECAL', mesh.trackScroll.decorationLayer === 'decal');
            this.trackScroll = { ...mesh.trackScroll, program: cache.createProgram(program) };
        }
        this.vehicle = mesh.vehicle;
        this.texGen = mesh.texGen;
        this.doubleSided = mesh.doubleSided === true;
        this.cullOnRepeat = mesh.cullOnRepeat === true;
        this.width = texture?.width ?? 1;
        this.height = texture?.height ?? 1;
        this.billboard = mesh.billboard === true;
        this.pickupGlow = mesh.pickupGlow === true;
        this.pickupAnimation = mesh.pickupAnimation;
        this.routeMask = mesh.routeMask ?? 7;

        if (mesh.riderSkin) {
            this.rider = {
                skin: mesh.riderSkin,
                indices: mesh.vertices.map((v) => v.skinIndex ?? -1),
                data: vertexData,
                version: -1,
            };
        }
        this.vertexBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            this.rider ? GfxBufferFrequencyHint.Dynamic : GfxBufferFrequencyHint.Static,
            vertexData.buffer,
        );
        this.indexBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Index,
            GfxBufferFrequencyHint.Static,
            indexData.buffer,
        );

        const stride = meshVertexStride(mesh);
        this.inputLayout = cache.createInputLayout({
            indexBufferFormat: GfxFormat.U32_R,
            vertexAttributeDescriptors: [
                {
                    location: ExtremeGProgram.a_Position,
                    bufferIndex: 0,
                    format: GfxFormat.F32_RGB,
                    bufferByteOffset: 0 * 0x04,
                },
                {
                    location: ExtremeGProgram.a_TexCoord,
                    bufferIndex: 0,
                    format: GfxFormat.F32_RG,
                    bufferByteOffset: 3 * 0x04,
                },
                {
                    location: ExtremeGProgram.a_Color,
                    bufferIndex: 0,
                    format: GfxFormat.F32_RGBA,
                    bufferByteOffset: 5 * 0x04,
                },
                ...(stride === 15
                    ? [
                          {
                              location: ExtremeGProgram.a_PickupUp,
                              bufferIndex: 0,
                              format: GfxFormat.F32_RGB,
                              bufferByteOffset: 12 * 0x04,
                          },
                      ]
                    : []),
                ...(this.turns || mesh.rdpWing
                    ? [
                          {
                              location: ExtremeGProgram.a_Origin,
                              bufferIndex: 0,
                              format: GfxFormat.F32_RGB,
                              bufferByteOffset: 9 * 0x04,
                          },
                      ]
                    : []),
            ],
            vertexBufferDescriptors: [
                { byteStride: stride * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
        });
        this.vertexBufferDescriptors = [{ buffer: this.vertexBuffer }];
        this.indexBufferDescriptor = { buffer: this.indexBuffer };
    }

    /**
     * Builds the render instruction and uniforms for this mesh instance.
     * @param renderInstManager Destination render instruction manager.
     * @param viewerInput Viewer frame containing camera, viewport and timing.
     * @param clipFromModel Matrix transforming model coordinates into clip space.
     * @param program Shader program used to submit the draw.
     * @param time Position on the animation timeline in native frame units.
     * @param culling Enables backface culling for one-sided geometry.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param mirrored Whether the track or actor is reflected across X.
     * @param actor Optional animated instance supplying transforms and render overrides.
     * @param writeTrackDepth Enables the separate track depth pass.
     * @param gridPose Optional transform placing the stationary racer on the grid.
     */
    public prepareToRender(
        renderInstManager: GfxRenderInstManager,
        viewerInput: ViewerRenderInput,
        clipFromModel: mat4,
        program: GfxProgram,
        time: number,
        culling: boolean,
        fog?: FogSample,
        mirrored = false,
        actor?: AnimatedModel,
        writeTrackDepth = false,
        gridPose?: mat4,
    ): void {
        if (
            this.indexCount === 0 ||
            this.pickupAnimation?.scale === 0 ||
            ((actor?.writeDecalDepth || writeTrackDepth) && this.translucent)
        ) {
            return;
        }
        const eye = viewerInput.camera.worldMatrix;
        let scrollDistance = 0;
        if (this.trackScroll) {
            const origin = this.trackScroll.origin;
            const x = origin[0] - eye[12] / LEVEL_SCALE;
            const y = origin[1] - eye[13] / LEVEL_SCALE;
            const z = origin[2] - eye[14] / LEVEL_SCALE;
            if (fog && Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) > fog.far + 500) {
                return;
            }
            scrollDistance = Math.hypot(Math.trunc(x), Math.trunc(y), Math.trunc(z));
        }

        if (this.rider && this.rider.version !== this.rider.skin.revision) {
            const { skin, indices, data } = this.rider;
            const { placement: m, positions: pos, normals: normal } = skin;
            for (let i = 0; i < indices.length; i++) {
                const p = indices[i] * 3;
                if (p < 0) {
                    continue;
                }
                for (let j = 0; j < 3; j++) {
                    data[i * 9 + j] =
                        LEVEL_SCALE *
                        (m
                            ? m[j] * pos[p] +
                              m[j + 4] * pos[p + 1] +
                              m[j + 8] * pos[p + 2] +
                              m[j + 12]
                            : pos[p + j]);
                    data[i * 9 + 5 + j] =
                        (m
                            ? m[j] * normal[p] + m[j + 4] * normal[p + 1] + m[j + 8] * normal[p + 2]
                            : normal[p + j]) / 255;
                }
            }
            renderInstManager.gfxRenderCache.device.uploadBufferData(
                this.vertexBuffer,
                0,
                new Uint8Array(data.buffer),
            );
            this.rider.version = skin.revision;
        }
        const renderInst = renderInstManager.newRenderInst();
        renderInst.setGfxProgram(
            this.cupShell ??
                this.wingProgram ??
                this.trackScroll?.program ??
                actor?.program ??
                program,
        );
        renderInst.setVertexInput(
            this.inputLayout,
            this.vertexBufferDescriptors,
            this.indexBufferDescriptor,
        );
        const decal = actor?.slot.kind === 61 && !!actor.unlitColor;
        const layer = this.trackScroll?.decorationLayer;
        if (layer === 'decal' || actor?.framebufferDraws || actor?.bikeOpacity !== undefined) {
            renderInst.setBindingLayouts(threeTextureBindings);
            const resultBike = actor?.bikeOpacity !== undefined;
            const depthMapping =
                resultBike && actor.framebufferDraws
                    ? {
                          gfxTexture: null,
                          gfxSampler: this.mapping.gfxSampler,
                          lateBinding: 'RDP Decal Depth',
                      }
                    : (this.alphaMapping ?? this.mapping);
            const target =
                resultBike && !actor.framebufferDraws
                    ? this.mapping
                    : {
                          gfxTexture: null,
                          gfxSampler: this.mapping.gfxSampler,
                          lateBinding: layer === 'decal' ? 'RDP Decal Depth' : 'RDP Framebuffer',
                      };
            renderInst.setSamplerBindingsFromTextureMappings([this.mapping, depthMapping, target]);
        } else if (this.cupShell) {
            renderInst.setSamplerBindingsFromTextureMappings([
                this.mapping,
                {
                    gfxTexture: null,
                    gfxSampler: this.mapping.gfxSampler,
                    lateBinding: 'RDP Framebuffer',
                },
            ]);
        } else {
            renderInst.setSamplerBindingsFromTextureMappings([
                this.mapping,
                decal
                    ? {
                          gfxTexture: null,
                          gfxSampler: this.mapping.gfxSampler,
                          lateBinding: 'RDP Decal Depth',
                      }
                    : (this.alphaMapping ?? this.mapping),
            ]);
        }
        renderInst.setMegaStateFlags({
            cullMode:
                !culling || this.billboard || this.doubleSided
                    ? GfxCullMode.None
                    : mirrored !== !!actor?.flipWinding
                      ? GfxCullMode.Front
                      : GfxCullMode.Back,
            ...(this.translucent
                ? {
                      attachmentsState: [
                          {
                              channelWriteMask: actor?.depthOnly ? 0 : 0xf,
                              rgbBlendState: {
                                  blendMode: GfxBlendMode.Add,
                                  blendSrcFactor: GfxBlendFactor.SrcAlpha,
                                  blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                              },
                              alphaBlendState: {
                                  blendMode: GfxBlendMode.Add,
                                  blendSrcFactor: GfxBlendFactor.One,
                                  blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                              },
                          },
                      ],
                      depthWrite: actor?.depthOnly === true,
                  }
                : {}),
        });

        if (actor?.unlitColor) {
            renderInst.setMegaStateFlags(
                this.billboard
                    ? variantEffectMode
                    : actor.slot.kind === 61
                      ? spinningEffectMode
                      : orbitingEffectMode,
            );
        }
        if (actor?.trackModelOpacity !== undefined) {
            renderInst.setMegaStateFlags(
                this.translucent
                    ? scrollingSurfaceMode
                    : actor.trackModelOpacity < 255
                      ? dampedFadeMode
                      : dampedOpaqueMode,
            );
        }
        if (actor?.framebufferDraws) {
            renderInst.setMegaStateFlags({ attachmentsState: defaultMegaState.attachmentsState });
            actor.framebufferDraws.push(renderInst);
        }
        if (this.trackScroll) {
            renderInst.setMegaStateFlags(scrollingSurfaceMode);
        }
        if (this.cupShell) {
            renderInst.setMegaStateFlags({
                ...scrollingSurfaceMode,
                attachmentsState: defaultMegaState.attachmentsState,
            });
        }
        if (decal || layer === 'decal') {
            renderInst.setMegaStateFlags({
                depthCompare: GfxCompareMode.Always,
                polygonOffset: false,
            });
        }
        renderInst.sortKey = makeSortKey(
            this.translucent && !actor?.depthOnly
                ? GfxRendererLayer.TRANSLUCENT
                : GfxRendererLayer.OPAQUE,
        );
        const prizeArt = actor?.animation.deferredPrize && actor.slot.kind === 11;
        if (
            actor &&
            (actor.preview || actor.resultOpacity !== undefined || actor.bikeOpacity !== undefined)
        ) {
            const reflection = actor.preview?.reflection === true;
            const opacity = actor.bikeOpacity ?? actor.resultOpacity ?? actor.preview!.opacity;
            const layer =
                actor.bikeOpacity !== undefined
                    ? GfxRendererLayer.TRANSLUCENT
                    : GfxRendererLayer.BACKGROUND;
            const order = reflection ? 1 : actor.depthOnly ? 2 : 3;
            const twoSided =
                actor.bikeOpacity !== undefined &&
                this.doubleSided &&
                (actor.depthOnly || !this.cullOnRepeat);
            const cullFace =
                reflection || actor.resultOpacity !== undefined
                    ? GfxCullMode.Front
                    : GfxCullMode.Back;
            renderInst.sortKey = makeSortKey(layer + order);
            renderInst.setMegaStateFlags({
                ...(reflection
                    ? previewReflectionMode
                    : opacity < 255 && !actor.writeDecalDepth && actor.bikeOpacity === undefined
                      ? previewFadeMode
                      : {}),
                cullMode: !culling || twoSided ? GfxCullMode.None : cullFace,
                depthWrite:
                    reflection || actor.writeDecalDepth || actor.depthOnly || opacity >= 255,
                depthCompare:
                    actor.bikeOpacity !== undefined && actor.framebufferDraws
                        ? GfxCompareMode.Always
                        : actor.depthOnly || reflection
                          ? GfxCompareMode.Greater
                          : GfxCompareMode.GreaterEqual,
                polygonOffset: false,
                ...(actor.depthOnly && actor.bikeOpacity === undefined
                    ? {
                          attachmentsState: [
                              { ...previewFadeMode.attachmentsState![0], channelWriteMask: 0 },
                          ],
                      }
                    : {}),
            });
        }
        if (prizeArt || (actor?.animation.deferredPrize && actor.slot.kind === 38)) {
            renderInst.sortKey = setSortKeyBias(
                makeSortKey(GfxRendererLayer.TRANSLUCENT + 1),
                prizeArt ? 37 : 38,
            );
            if (prizeArt) {
                renderInst.setMegaStateFlags({
                    depthCompare: GfxCompareMode.Always,
                    depthWrite: false,
                });
            }
        } else if (
            actor &&
            (actor.screenSprite ||
                this.billboard ||
                this.cupShell ||
                actor.slot.kind === 61 ||
                actor.slot.kind === 62)
        ) {
            renderInst.sortKey = setSortKeyBias(
                makeSortKey(GfxRendererLayer.TRANSLUCENT + 1),
                actor.slot.kind,
            );
        } else if (actor?.trackModelOpacity !== undefined) {
            renderInst.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT);
        } else if (this.trackScroll) {
            renderInst.sortKey = setSortKeyDepth(
                makeSortKey(GfxRendererLayer.TRANSLUCENT + 1),
                scrollDistance,
            );
        } else if (this.translucent) {
            renderInst.sortKey = setSortKeyDepth(
                renderInst.sortKey,
                -viewerInput.camera.viewMatrix[14],
            );
        }

        const data = renderInst.allocateUniformBufferF32(
            ExtremeGProgram.ub_SceneParams,
            actor?.preview
                ? 128
                : actor
                  ? 124
                  : gridPose
                    ? 60
                    : layer
                      ? 52
                      : this.trackScroll || writeTrackDepth
                        ? 48
                        : 44,
        );
        const at = fillMatrix4x4(data, 0, clipFromModel);
        data[at + 0] = this.swings ? (this.pickupAnimation!.angleX * Math.PI) / 180 : 0;
        data[at + 1] = this.swings ? (this.pickupAnimation!.angleZ * Math.PI) / 180 : 0;
        data[at + 2] = this.alphaMapping !== undefined ? 1 : 0;
        data[at + 3] = 0;
        data[at + 4] = eye[12];
        data[at + 5] = eye[13];
        data[at + 6] = eye[14];
        data[at + 7] = this.swings ? PICKUP_LIFT * LEVEL_SCALE : this.pickupGlow ? 0 : -1;

        if (fog && fog.start < 1000 && !actor?.unlitColor && !prizeArt) {
            const start = fog.start;
            const mult = Math.trunc(128000 / (1000 - start));
            const offset = Math.trunc(((500 - start) * 256) / (1000 - start));
            const near = fog.near * LEVEL_SCALE;
            const far = fog.far * LEVEL_SCALE;
            data[at + 3] = (-mult * 2 * far * near) / ((far - near) * 255);
            data[at + 8] = fog.red / 255;
            data[at + 9] = fog.green / 255;
            data[at + 10] = fog.blue / 255;
            data[at + 11] = ((mult * (far + near)) / (far - near) + offset) / 255;
        } else {
            data.fill(0, at + 8, at + 12);
        }

        const billboardScale = this.billboard && actor ? actor.slot.scale : 1;
        const pickup = this.pickupGlow || this.swings;
        data[at + 12] = pickup
            ? 120 * viewerInput.camera.aspect
            : viewerInput.camera.projectionMatrix[0] * billboardScale;
        data[at + 13] = pickup
            ? viewerInput.backbufferHeight / 480
            : viewerInput.camera.projectionMatrix[5] * billboardScale;
        data[at + 14] = this.billboard ? 1 : 0;
        const tick = Math.floor(time * 0.03);
        data[at + 15] = this.pickupGlow
            ? (Math.ceil(this.pickupAnimation!.scroll / 2) & 127) / 128
            : -1;
        if (actor?.slot.kind === 59) {
            data[at + 15] = (Math.trunc((actor.slot.scale - 1) * 256) & 0xfff) / (4 * this.width);
        }

        data[at + 16] = actor
            ? 4
            : this.vehicle === 'xg1Bike'
              ? 1
              : this.vehicle === 'rider'
                ? 2
                : this.vehicle === 'xg2Bike'
                  ? 3
                  : 0;
        data[at + 17] =
            actor?.unlitColor && actor.slot.kind === 38 ? Math.floor(time * 0.06) & 0xfff : tick;
        data[at + 18] = this.texGen ? (512 * this.texGen[0]) / this.width : 0;
        if (this.trackScroll) {
            const env = this.trackScroll.environment;
            const period = this.width * 4;
            data.set(
                [
                    env >>> 24,
                    (env >>> 16) & 255,
                    (env >>> 8) & 255,
                    (Math.floor(time * 0.06) % period) / period,
                ],
                44,
            );
        }
        if (layer || writeTrackDepth) {
            data[layer ? 48 : 44] = viewerInput.backbufferHeight / 240;
        }
        if (this.pickupAnimation) {
            data[at + 19] = this.pickupAnimation.scale;
        }
        if (this.vehicle) {
            data[at + 19] = this.height;
            if (this.texGen && actor?.canopy) {
                vec3.set(reflectionEye, -eye[12], eye[13], -eye[14]);
                vec3.set(reflectionTarget, -actor.matrix[12], actor.matrix[13], -actor.matrix[14]);
                vec3.set(reflectionUp, eye[4], -eye[5], eye[6]);
                mat4.targetTo(reflectionView, reflectionEye, reflectionTarget, reflectionUp);
                for (let i = 0; i < 3; i++) {
                    data[at + 20 + i] = Math.trunc(Math.min(127, reflectionView[i] * 128)) / 128;
                    data[at + 24 + i] =
                        Math.trunc(Math.min(127, reflectionView[4 + i] * 128)) / 128;
                }
            } else {
                data.set([eye[0], eye[1], eye[2]], at + 20);
                data.set([eye[4], eye[5], eye[6]], at + 24);
            }
            data[at + 23] = this.texGen ? (512 * this.texGen[1]) / this.height : 0;
            data[at + 27] = this.width;
        }
        if (gridPose) {
            fillMatrix4x4(data, 44, gridPose);
        }
        if (actor) {
            fillMatrix4x4(data, 44, actor.matrix);
            for (let i = 0; i < 4; i++) {
                data[60 + i] =
                    (((this.primitiveColor >>> (24 - 8 * i)) & 255) / 255) *
                    (i === 3 ? 1 : actor.brightness);
            }
            data.set(actor.animation.lights, 64);
            if (this.cockpit) {
                data[at + 12] = 120 * viewerInput.camera.aspect;
                data[at + 13] = 240 / viewerInput.backbufferHeight;
                data[71] = actor.bayer ? 1 : 0;
                data[at + 17] = actor.animation.frame;
            }
            if (
                this.cockpit ||
                this.wingProgram ||
                (actor.trackModelOpacity !== undefined && actor.framebufferDraws)
            ) {
                renderInst.setInstanceCount(8);
            }
            if (this.cupShell) {
                data.set(actor.canopy!.tint, 60);
            }
            if (actor.trackModelOpacity !== undefined) {
                data[63] = actor.trackModelOpacity / 255;
                data[67] = 1;
            }
            if (actor.bikeOpacity !== undefined) {
                data[63] = actor.bikeOpacity / 255;
                data[95] = actor.depthOnly ? -1 : 1;
                data[75] = 240 / viewerInput.backbufferHeight;
                data[at + 17] = actor.animation.frame;
            }
            if (actor.resultOpacity !== undefined) {
                data[63] = actor.depthOnly ? -1 : actor.resultOpacity / 255;
                data[95] = 240 / viewerInput.backbufferHeight;
            }
            if (actor.preview) {
                const { reflection, opacity, phase } = actor.preview;
                data[63] = (reflection ? opacity >>> 2 : opacity) / 255;
                for (const [i, period] of [150, 170, 110].entries()) {
                    data[124 + i] = Math.trunc(Math.sin(phase / period) * 127 + 128) / 255;
                }
                data[127] = reflection ? (actor.preview.fog ? 860 - (opacity >> 1) : -1) : 0;
            }
            if (actor.writeDecalDepth || decal) {
                data[79] = ((decal ? -1 : 1) * viewerInput.backbufferHeight) / 240;
            }
            if (actor.slot.kind === 54) {
                data[63] = actor.brightness;
            }
            if (actor.unlitColor) {
                for (let i = 0; i < 3; i++) {
                    data[60 + i] = actor.unlitColor[i] / 255;
                }
                data[63] = actor.brightness;
                data[67] = this.billboard ? 1 : 2;
            }
            if (this.wipe) {
                data[71] = 1;
                data[75] = Math.min(
                    255,
                    Math.max(0, 256 - Math.floor(((actor.animation.frame - 80) * 256) / 26)),
                );
            }
            if (prizeArt) {
                data[67] = 1;
            }
            if (actor.screenSprite) {
                data[67] = 1;
                if (actor.slot.kind !== 51) {
                    data[63] = actor.brightness;
                }
            }
        }
        renderInst.setDrawCount(this.indexCount, 0);
        renderInstManager.submitRenderInst(renderInst);
    }

    /**
     * Releases the GPU resources owned by this mesh renderer instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.vertexBuffer);
        device.destroyBuffer(this.indexBuffer);
    }
}

function applyChunkMotion(dst: mat4, script: Int32Array, tick: number): void {
    const kind = script[0];
    const pivot = kind === 1 ? 3 : 1;
    const radians = 0.017452933;
    tick %= 360;
    const bob = kind === 3 || kind === 99;
    const phase = (bob ? (2 * tick) % 360 : tick) * radians;
    const centre = vec3.fromValues(script[pivot], script[pivot + 1], script[pivot + 2]);
    vec3.scale(centre, centre, LEVEL_SCALE);
    mat4.translate(dst, dst, centre);
    if (bob) {
        const offset = vec3.fromValues(script[10], script[11], script[12]);
        vec3.normalize(offset, offset);
        vec3.scale(offset, offset, (20 * Math.sin(tick * radians) - 10) * LEVEL_SCALE);
        mat4.translate(dst, dst, offset);
    }
    if (kind !== 1) {
        const amplitude = kind === 2 ? 2 : kind === 3 ? 10 : 1.25;
        const angle = Math.sin(Math.sin(phase + 90 * radians) * amplitude * radians);
        mat4.rotate(dst, dst, angle, [script[7], script[8], script[9]]);
    }
    const amplitude = kind === 1 ? script[1] / 2 : kind === 2 ? 5 : kind === 3 ? 4 : 0.5;
    const degrees = Math.sin(phase) * amplitude + (kind === 1 ? script[2] + amplitude : 0);
    mat4.rotate(dst, dst, Math.sin(degrees * radians), [
        script[pivot + 3],
        script[pivot + 4],
        script[pivot + 5],
    ]);
    vec3.negate(centre, centre);
    mat4.translate(dst, dst, centre);
}

/** Per-instance transform, lighting and render overrides for an animated draw. */
export interface AnimatedModel {
    /** Optional replacement shader for the model's default material. */
    program?: GfxProgram;
    /** Current frame and light uniforms from the owning animation. */
    animation: Pick<SceneAnimation, 'frame' | 'lights'> & {
        /** Whether the prize pass is deferred for this animation. */
        deferredPrize?: boolean;
    };
    /** Visibility, effect kind and scale sampled for the actor. */
    slot: Pick<AnimationSlot, 'visible' | 'kind' | 'scale'>;
    /** Optional RGB override for an unlit model. */
    unlitColor?: vec3;
    /** Optional cockpit canopy material settings. */
    canopy?: {
        /** Color components applied to the canopy. */
        tint: number[];
    };
    /** Enables Bayer coverage for the animated draw. */
    bayer?: boolean;
    /** Reverses the front face convention for mirrored geometry. */
    flipWinding?: boolean;
    /** Writes only depth for this instance. */
    depthOnly?: boolean;
    /** Opacity of a rider in the results scene. */
    resultOpacity?: number;
    /** Opacity of the results bike material. */
    bikeOpacity?: number;
    /** Opacity for a placed track model. */
    trackModelOpacity?: number;
    /** Destination for draws that need to sample the framebuffer. */
    framebufferDraws?: GfxRenderInst[];
    /** Vehicle selection preview pass settings. */
    preview?: {
        /** Whether this is the reflected bike pass. */
        reflection: boolean;
        /** Animation phase of the preview effect. */
        phase: number;
        /** Opacity of the preview model. */
        opacity: number;
        /** Whether preview fog is enabled. */
        fog: boolean;
    };
    /** Includes the instance in the decal depth pass. */
    writeDecalDepth?: boolean;
    /** Model-to-world transform for the sampled pose. */
    matrix: mat4;
    /** Multiplier for model lighting. */
    brightness: number;
    /** Whether the model is a screen-facing cinematic sprite. */
    screenSprite: boolean;
}

/** Owns GPU meshes, textures and motion frames for a level or actor. */
export class LevelRenderer {
    private meshes: MeshRenderer[] = [];
    private frames: MeshRenderer[][];
    private textures: GfxTexture[] = [];
    private program: GfxProgram;
    /** Optional depth shader used by track decals. */
    public readonly trackDepthProgram?: GfxProgram;
    private clipFromModel = mat4.create();
    private gridOrigin = vec3.create();
    private mirroredMotion: Int32Array | null = null;

    /** Center of the geometry bounds in viewer coordinates. */
    public center = vec3.create();
    /** Bounding radius used for camera placement and culling. */
    public radius = 1;

    /**
     * Uploads decoded levels or animated models and resolves their render programs.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param meshes Decoded geometry grouped by material.
     * @param textures Decoded textures referenced by the geometry.
     * @param textureHolder Texture viewer registry for uploaded images.
     * @param dialect Level format describing the source game's data layout.
     * @param frames Additional mesh sets in animation frame order.
     * @param motion Packed transform script for the level geometry, when present.
     * @param programType Material family used to select the draw program.
     * @param gridPoses World transforms for the stationary grid instances.
     */
    constructor(
        cache: GfxRenderCache,
        meshes: LevelMesh[],
        textures: LevelTexture[],
        textureHolder: FakeTextureHolder,
        dialect: Dialect,
        frames: LevelMesh[][] = [],
        private motion: Int32Array | null = null,
        programType:
            | 'static'
            | 'animated'
            | 'strip'
            | 'ring'
            | 'scroll'
            | 'prize'
            | 'preview'
            | 'result'
            | 'resultBike'
            | 'countdown'
            | 'cockpit' = 'static',
        private gridPoses?: mat4[],
    ) {
        if (motion) {
            this.mirroredMotion = motion.slice();
            const count = motion[0] === 1 ? 2 : motion[0] === 2 ? 3 : 4;
            for (let i = 0; i < count; i++) {
                this.mirroredMotion[1 + 3 * i] *= -1;
            }
        }
        const device = cache.device;
        this.measure(meshes);
        const program =
            programType === 'cockpit'
                ? new CupCockpitProgram()
                : programType === 'strip'
                  ? new CinematicStripProgram()
                  : programType === 'resultBike'
                    ? new LitParticleProgram()
                    : new ExtremeGProgram();
        program.setDefineBool('SCENE_ANIMATION', programType !== 'static');
        const hasPickups = frames.length > 0 || meshes.some((m) => m.pickupGlow);
        program.setDefineBool('TRACK_PICKUPS', hasPickups);
        program.setDefineBool('CUP_COCKPIT', programType === 'cockpit');
        program.setDefineBool('COUNTDOWN_PANEL', programType === 'countdown');
        program.setDefineBool('GRID_BIKE', gridPoses !== undefined);
        program.setDefineBool('SCROLLING_RING', programType === 'ring');
        program.setDefineBool('SCROLLING_MESH', programType === 'scroll');
        if (programType === 'resultBike') {
            program.frag = 'precision highp float;\nprecision highp int;\n' + program.frag;
            program.setDefineBool('RESULT_BIKE', true);
        }
        program.setDefineBool('RESULT_RIDER', programType === 'result');
        program.setDefineBool('VEHICLE_PREVIEW', programType === 'preview');
        this.program = cache.createProgram(program);
        if (meshes.some((m) => m.trackScroll?.decorationLayer === 'decal')) {
            const depthProgram = new ExtremeGProgram();
            depthProgram.setDefineBool('WRITE_TRACK_DEPTH', true);
            depthProgram.setDefineBool('TRACK_PICKUPS', hasPickups);
            this.trackDepthProgram = cache.createProgram(depthProgram);
        }

        const sampler = cache.createSampler({
            wrapS:
                programType === 'ring' || programType === 'prize'
                    ? GfxWrapMode.Clamp
                    : GfxWrapMode.Repeat,
            wrapT:
                programType === 'ring' || programType === 'prize'
                    ? GfxWrapMode.Clamp
                    : programType === 'strip'
                      ? GfxWrapMode.Mirror
                      : GfxWrapMode.Repeat,
            minFilter: GfxTexFilterMode.Point,
            magFilter: GfxTexFilterMode.Point,
            mipFilter: GfxMipFilterMode.Nearest,
            minLOD: 0,
            maxLOD: 0,
        });

        const mappings = new Map<number, TextureMapping>();
        for (const texture of textures) {
            const gfxTexture = device.createTexture(
                makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, texture.width, texture.height, 1),
            );
            device.uploadTextureData(gfxTexture, 0, [texture.pixels]);
            device.setResourceName(gfxTexture, texture.name);
            textureHolder.viewerTextures.push({ gfxTexture });
            this.textures.push(gfxTexture);

            const mapping = new TextureMapping();
            mapping.gfxTexture = gfxTexture;
            mapping.gfxSampler = sampler;
            mappings.set(texture.key, mapping);
        }

        const white = device.createTexture(
            makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 1, 1, 1),
        );
        device.uploadTextureData(white, 0, [new Uint8Array([0xff, 0xff, 0xff, 0xff])]);
        this.textures.push(white);
        const blank = new TextureMapping();
        blank.gfxTexture = white;
        blank.gfxSampler = sampler;

        for (const mesh of meshes) {
            const texture =
                mesh.texture !== null ? textures.find((t) => t.key === mesh.texture) : undefined;
            const mapping =
                (mesh.texture !== null ? mappings.get(mesh.texture) : undefined) ?? blank;
            this.meshes.push(
                new MeshRenderer(
                    cache,
                    mesh,
                    texture,
                    mesh.billboard || mesh.pickupGlow ? 0.25 : dialect.textureScale,
                    mapping,
                    mesh.translucent === true,
                    mesh.turns === true,
                    false,
                    mesh.alphaTexture !== undefined ? mappings.get(mesh.alphaTexture) : undefined,
                    programType === 'cockpit',
                ),
            );
        }

        this.frames = frames.map((cycle) =>
            cycle.map(
                (frame) =>
                    new MeshRenderer(
                        cache,
                        frame,
                        undefined,
                        dialect.textureScale,
                        blank,
                        false,
                        true,
                        true,
                    ),
            ),
        );
    }

    /**
     * Checks whether any mesh uses animated scenery UVs.
     * @returns True if the level contains scrolling scenery.
     */
    public get hasScrollingScenery(): boolean {
        return this.meshes.some((mesh) => mesh.trackScroll !== undefined);
    }

    private measure(meshes: LevelMesh[]): void {
        const min = vec3.fromValues(Infinity, Infinity, Infinity);
        const max = vec3.fromValues(-Infinity, -Infinity, -Infinity);
        for (const mesh of meshes) {
            for (const vertex of mesh.vertices) {
                vec3.min(min, min, [vertex.x, vertex.y, vertex.z]);
                vec3.max(max, max, [vertex.x, vertex.y, vertex.z]);
            }
        }
        if (!Number.isFinite(min[0])) {
            return;
        }
        vec3.add(this.center, min, max);
        vec3.scale(this.center, this.center, 0.5 * LEVEL_SCALE);
        if (this.gridPoses) {
            vec3.max(max, max, vec3.negate(min, min));
            this.radius = vec3.length(max) * LEVEL_SCALE;
            return;
        }
        this.radius = Math.max(Math.max(max[0] - min[0], max[2] - min[2]) * 0.5 * LEVEL_SCALE, 1);
    }

    /**
     * Applies the track model motion script to the destination matrix.
     * @param dst Destination matrix updated in place.
     * @param tick Current simulation time in native ticks.
     * @param mirrored Whether the track or actor is reflected across X.
     */
    public applyMotion(dst: mat4, tick: number, mirrored: boolean): void {
        const motion = mirrored ? this.mirroredMotion : this.motion;
        if (motion) {
            applyChunkMotion(dst, motion, tick);
        }
    }

    /**
     * Submits the visible meshes for the selected route and render pass.
     * @param renderInstManager Destination render instruction manager.
     * @param viewerInput Viewer frame containing camera, viewport and timing.
     * @param variant Route index, including mirrored variants where supported.
     * @param effects Active render options for this pass.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param actor Optional animated instance supplying transforms and render overrides.
     * @param writeTrackDepth Enables the separate track depth pass.
     */
    public prepareToRender(
        renderInstManager: GfxRenderInstManager,
        viewerInput: ViewerRenderInput,
        variant: number,
        effects: {
            /** Enables backface culling on geometry that requests it. */
            culling: boolean;
            /** Whether to include geometry with scrolling scenery materials. */
            scrollingScenery?: boolean;
        },
        fog?: FogSample,
        actor?: AnimatedModel,
        writeTrackDepth = false,
    ): void {
        const time = viewerInput.time;
        const gridPose = this.gridPoses?.[variant];
        if (
            gridPose &&
            !viewerInput.camera.frustum.containsSphere(
                mat4.getTranslation(this.gridOrigin, gridPose),
                this.radius,
            )
        ) {
            return;
        }
        const mirrored = variant >= 3 && !gridPose;
        const mask = 1 << variant % 3;
        mat4.copy(this.clipFromModel, viewerInput.camera.clipFromWorldMatrix);
        if (gridPose) {
            mat4.mul(this.clipFromModel, this.clipFromModel, gridPose);
        }
        this.applyMotion(this.clipFromModel, Math.floor((time * 60) / 1000), mirrored);
        if (mirrored) {
            mat4.scale(this.clipFromModel, this.clipFromModel, [-1, 1, 1]);
        }
        if (actor) {
            if (!actor.slot.visible || actor.brightness <= 0) {
                return;
            }
            if (actor.screenSprite) {
                const scale = Math.min(1, 4 / (3 * viewerInput.camera.aspect));
                const primitiveZ = actor.slot.kind === 51 ? 0x7000 : 0xfe00;
                const depth = 1 - (primitiveZ & 0x7fff) / 0x7fff;
                const z =
                    viewerInput.camera.clipSpaceNearZ === GfxClipSpaceNearZ.Zero
                        ? depth
                        : depth * 2 - 1;
                mat4.set(
                    this.clipFromModel,
                    scale / (160 * LEVEL_SCALE),
                    0,
                    0,
                    0,
                    0,
                    -1 / (120 * LEVEL_SCALE),
                    0,
                    0,
                    0,
                    0,
                    1,
                    0,
                    -scale,
                    1,
                    z,
                    1,
                );
            } else {
                mat4.mul(this.clipFromModel, this.clipFromModel, actor.matrix);
            }
        }
        const program = writeTrackDepth ? this.trackDepthProgram! : this.program;
        for (const mesh of this.meshes) {
            if (
                mesh.routeMask & mask &&
                (!mesh.trackScroll || effects.scrollingScenery !== false)
            ) {
                mesh.prepareToRender(
                    renderInstManager,
                    viewerInput,
                    this.clipFromModel,
                    program,
                    time,
                    effects.culling,
                    fog,
                    mirrored,
                    actor,
                    writeTrackDepth,
                    gridPose,
                );
            }
        }
        for (const cycle of this.frames) {
            const frame = cycle[0].pickupAnimation!.variant % cycle.length;
            cycle[frame].prepareToRender(
                renderInstManager,
                viewerInput,
                this.clipFromModel,
                program,
                time,
                effects.culling,
                fog,
                mirrored,
                undefined,
                writeTrackDepth,
            );
        }
    }

    /**
     * Releases the GPU resources owned by this level renderer instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const mesh of [...this.meshes, ...this.frames.flat()]) {
            mesh.destroy(device);
        }
        for (const texture of this.textures) {
            device.destroyTexture(texture);
        }
    }
}
