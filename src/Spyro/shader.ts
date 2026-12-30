import { GfxShaderLibrary } from "../gfx/helpers/GfxShaderLibrary";
import { DeviceProgram } from "../Program";
import { SpyroBlendMode } from "./bin/texture";
import type { SpyroTexture } from "./render";

export const enum SpyroShaderFlags {
    NONE = 0,
    TEXTURED = 1 << 0,
    WATER = 1 << 1,
    SCROLL = 1 << 2,
    ALPHA_TEST = 1 << 3, // discard fully transparent texels
    DISCARD_STP = 1 << 4, // also discard STP texels (opaque part of semi-transparent)
    DISCARD_NON_STP = 1 << 5, // also discard non-STP texels (blended part of semi-transparent)
    BLENDED = 1 << 6,
    MOBY = 1 << 7,
    SPRITE = 1 << 8,
    SPECULAR = 1 << 9,
    METAL = 1 << 10,
    METAL_POLAR = 1 << 11,
    SPECULAR_BACK = 1 << 12,
    FADE = 1 << 13,
    ENV_MAP = 1 << 14,
    SPECULAR_PAIR_2 = 1 << 15,
    MATERIAL = 1 << 16
}

const SHADER_DEFINES: [SpyroShaderFlags, string][] = [
    [SpyroShaderFlags.TEXTURED, "TEXTURED"],
    [SpyroShaderFlags.WATER, "WATER"],
    [SpyroShaderFlags.SCROLL, "SCROLL"],
    [SpyroShaderFlags.ALPHA_TEST, "ALPHA_TEST"],
    [SpyroShaderFlags.DISCARD_STP, "DISCARD_STP"],
    [SpyroShaderFlags.DISCARD_NON_STP, "DISCARD_NON_STP"],
    [SpyroShaderFlags.BLENDED, "BLENDED"],
    [SpyroShaderFlags.MOBY, "MOBY"],
    [SpyroShaderFlags.SPRITE, "SPRITE"],
    [SpyroShaderFlags.SPECULAR, "SPECULAR"],
    [SpyroShaderFlags.METAL, "METAL"],
    [SpyroShaderFlags.METAL_POLAR, "METAL_POLAR"],
    [SpyroShaderFlags.SPECULAR_BACK, "SPECULAR_BACK"],
    [SpyroShaderFlags.FADE, "FADE"],
    [SpyroShaderFlags.ENV_MAP, "ENV_MAP"],
    [SpyroShaderFlags.SPECULAR_PAIR_2, "SPECULAR_PAIR_2"],
    [SpyroShaderFlags.MATERIAL, "MATERIAL"]
];
const ENV_RADIUS = [
    128, 127, 127, 126, 125, 125, 124, 124, 123, 122, 122, 121, 120, 120, 119, 118, 118, 117, 117, 116, 115, 115, 114, 113, 113, 112,
    111, 111, 110, 109, 109, 108, 107, 107, 106, 105, 105, 104, 103, 103, 102, 101, 101, 100, 99, 99, 98, 97, 97, 96, 95, 95, 94, 93,
    93, 92, 91, 90, 90, 89, 88, 88, 87, 86, 85, 85, 84, 83, 82, 82, 81, 80, 79, 79, 78, 77, 76, 75, 75, 74, 73, 72, 71, 71, 70, 69,
    68, 67, 66, 65, 64, 64, 63, 62, 61, 60, 59, 58, 57, 56, 55, 54, 53, 52, 51, 50, 48, 47, 46, 45, 44, 42, 41, 40, 38, 37, 36, 34,
    32, 31, 29, 27, 25, 23, 20, 18, 14, 10, 0
];
const METAL_ASIN = [
    4, 6, 8, 10, 11, 12, 13, 14, 15, 16, 17, 17, 18, 19, 20, 20, 21, 22, 22, 23, 23, 24, 25, 25, 26, 26, 27, 27, 28, 28, 29, 29,
    30, 30, 31, 31, 32, 32, 32, 33, 33, 34, 34, 35, 35, 35, 36, 36, 37, 37, 38, 38, 38, 39, 39, 39, 40, 40, 41, 41, 41, 42, 42, 42,
    43, 43, 44, 44, 44, 45, 45, 45, 46, 46, 46, 47, 47, 47, 48, 48, 49, 49, 49, 50, 50, 50, 51, 51, 51, 52, 52, 52, 53, 53, 53, 54,
    54, 54, 55, 55, 55, 56, 56, 56, 56, 57, 57, 57, 58, 58, 58, 59, 59, 59, 60, 60, 60, 61, 61, 61, 62, 62, 62, 63, 63, 63, 64, 64,
    64, 64, 65, 65, 65, 66, 66, 66, 67, 67, 67, 68, 68, 68, 69, 69, 69, 70, 70, 70, 71, 71, 71, 72, 72, 72, 72, 73, 73, 73, 74, 74,
    74, 75, 75, 75, 76, 76, 76, 77, 77, 77, 78, 78, 78, 79, 79, 79, 80, 80, 81, 81, 81, 82, 82, 82, 83, 83, 83, 84, 84, 84, 85, 85,
    86, 86, 86, 87, 87, 87, 88, 88, 89, 89, 89, 90, 90, 90, 91, 91, 92, 92, 93, 93, 93, 94, 94, 95, 95, 96, 96, 96, 97, 97, 98, 98,
    99, 99, 100, 100, 101, 101, 102, 102, 103, 103, 104, 105, 105, 106, 106, 107, 108, 108, 109, 110, 111, 111, 112, 113, 114, 115,
    116, 117, 118, 120, 122, 124
];

export class SpyroShader extends DeviceProgram {
    public static ub_SceneParams = 0;
    public static ub_MobyParams = 1;
    public static ub_DrawParams = 2;

    constructor(flags: SpyroShaderFlags) {
        super();
        for (const [flag, name] of SHADER_DEFINES) {
            this.setDefineBool(name, (flags & flag) !== 0);
        }
    }

    public override both = `
precision highp float;

${GfxShaderLibrary.MatrixLibrary}

layout(std140) uniform ub_SceneParams {
    Mat4x4 u_Clip;
    vec4 u_Fade;
    float u_Time;
};

#ifdef MOBY
layout(std140) uniform ub_MobyParams {
    vec4 u_SpriteRight;
    vec4 u_SpriteUp;
    vec4 u_ShinyLight[4];
    vec4 u_CameraPos;
};

layout(std140) uniform ub_DrawParams {
    Mat4x4 u_Model;
    vec4 u_ShinyBase;
    vec4 u_ShinyHigh;
    vec4 u_ShinyBase2;
    vec4 u_ShinyHigh2;
    vec4 u_Material;
    float u_Blend;
    float u_MetalPhase;
    float u_SpriteScale;
    float u_ShinyLightIndex;
    float u_MaterialLimit;
};
#endif

uniform sampler2D u_Texture;

varying vec3 v_Color;
#ifdef TEXTURED
varying vec2 v_UV;
#endif
#if defined(SPECULAR) || defined(MATERIAL)
varying vec3 v_WorldPos;
#endif
#ifdef METAL
varying vec2 v_MetalUV;
varying float v_MetalU2;
#endif

#ifdef VERT
layout(location = 0) in vec3 a_Position;
layout(location = 1) in vec4 a_Color;
#ifdef TEXTURED
layout(location = 2) in vec2 a_UV;
#endif
#ifdef MOBY
layout(location = 3) in vec3 a_PositionNext;
#endif
#ifdef SPRITE
layout(location = 4) in ivec2 a_SpriteOffset;
#endif
#ifdef ENV_MAP
const float ENV_RADIUS[129] = float[129](${ENV_RADIUS.map((v) => (v >> 1).toFixed(1)).join(", ")});
#elif defined(METAL)
const float METAL_ASIN[256] = float[256](${METAL_ASIN.map((v) => v.toFixed(1)).join(", ")});
#endif

void main() {
    v_Color = a_Color.rgb;
#ifdef TEXTURED
    v_UV = a_UV;
#endif

    vec3 pos = a_Position;
#ifdef MOBY
    vec3 modelPos = mix(a_Position, a_PositionNext, u_Blend);
    pos = (UnpackMatrix(u_Model) * vec4(modelPos, 1.0)).xyz;
#endif
#if defined(SPECULAR) || defined(MATERIAL)
    v_WorldPos = pos;
#endif
#ifdef METAL
    vec3 offset = mat3(UnpackMatrix(u_Model)) * modelPos;
    vec3 dir = vec3(offset.x, -offset.z, offset.y);
    #ifdef ENV_MAP
        float elevation = clamp(floor(128.0 * dir.z / max(length(dir), 0.0001)), 0.0, 128.0);
        float tilt = ENV_RADIUS[int(elevation)];
    #else
        float elevation = clamp(floor(128.0 - 128.0 * dir.z / max(length(dir), 0.0001)), 0.0, 255.0);
        float tilt = METAL_ASIN[int(elevation)];
    #endif
    float turn = (u_MetalPhase + atan(dir.y, dir.x) * 128.0 / 3.14159265) / 256.0;
    #ifdef METAL_POLAR
        float angle = fract(turn) * 6.2831853;
        v_MetalUV = (64.0 + min(tilt, 63.0) * vec2(cos(angle), sin(angle))) / 128.0;
    #else
        v_MetalUV = vec2(fract(turn), tilt / 128.0);
        v_MetalU2 = fract(turn + 0.5) - 0.5;
    #endif
#endif
#ifdef SPRITE
    pos += (u_SpriteRight.xyz * float(a_SpriteOffset.x) + u_SpriteUp.xyz * float(a_SpriteOffset.y)) * u_SpriteScale;
#endif
#ifdef WATER
    float t = u_Time * 0.12;
    float phase = dot(pos.xy, vec2(0.025, 0.03));
    float wave = sin(u_Time + phase) * 3.0 + sin(t + phase * 1.7) * 1.5;
    pos.y += wave * 1.1;
#endif

    gl_Position = UnpackMatrix(u_Clip) * vec4(pos, 1.0);
}
#endif

#ifdef FRAG
#ifdef SPECULAR
const float SHINY_KNEE = 1472.0 / 2032.0;
#endif

void main() {
#if defined(SPECULAR) || defined(MATERIAL)
    vec3 normal = normalize(cross(dFdx(v_WorldPos), dFdy(v_WorldPos)));
    if (dot(normal, u_CameraPos.xyz - v_WorldPos) < 0.0) {
        normal = -normal;
    }
    #ifdef SPECULAR_BACK
        normal = -normal;
    #endif
    float light = dot(u_ShinyLight[int(u_ShinyLightIndex)].xyz, normal);
#endif
#ifdef MATERIAL
    float gain = u_Material.a * light * 127.0 / 8.0;
    vec3 color = u_Material.rgb * 255.0 + gain;
    if (u_MaterialLimit > 0.0) {
        color += max(0.0, 2.0 * (gain - 8.0 * u_MaterialLimit));
    }
    color = clamp(color / 255.0, 0.0, 1.0);
#elif defined(SPECULAR)
    #ifdef SPECULAR_PAIR_2
        vec4 base = u_ShinyBase2, high = u_ShinyHigh2;
    #else
        vec4 base = u_ShinyBase, high = u_ShinyHigh;
    #endif
    vec3 color = clamp(base.rgb + high.rgb * light + high.a * max(0.0, light - SHINY_KNEE), 0.0, 1.0);
#else
    vec3 color = v_Color;
#endif
#ifdef FADE
    color = mix(color, u_Fade.rgb, u_Fade.a);
#endif
#ifdef TEXTURED
    #ifdef METAL
        vec2 uv = v_MetalUV;
        #ifndef METAL_POLAR
            if (fwidth(v_MetalU2) < fwidth(uv.x)) {
                uv.x = v_MetalU2;
            }
        #endif
    #else
        vec2 uv = v_UV;
    #endif
    #ifdef SCROLL
        uv.y = fract(uv.y - u_Time * 0.45);
    #endif
    vec4 texColor = texture(SAMPLER_2D(u_Texture), uv);
    #ifdef ALPHA_TEST
        if (texColor.a < 0.25) {
            discard;
        }
        bool stp = texColor.a < 0.75;
        #ifdef DISCARD_STP
            if (stp) {
                discard;
            }
        #endif
        #ifdef DISCARD_NON_STP
            if (!stp) {
                discard;
            }
        #endif
    #endif
    #ifdef BLENDED
        float alpha = 0.5;
    #else
        float alpha = 1.0;
    #endif
    gl_FragColor = vec4(min(texColor.rgb * color * 2.0, vec3(1.0)), alpha);
#else
    gl_FragColor = vec4(color, 1.0);
#endif
}
#endif
    `;
}

export function getShaderFlags(texture: SpyroTexture, blendMode: SpyroBlendMode, blended: boolean, isWater: boolean): SpyroShaderFlags {
    let flags = SpyroShaderFlags.TEXTURED;
    if (isWater) {
        flags |= SpyroShaderFlags.WATER;
    }
    if (texture.isScrolling) {
        flags |= SpyroShaderFlags.SCROLL;
    }

    if (blendMode === SpyroBlendMode.OPAQUE) {
        if (texture.hasTransparentTexels) {
            flags |= SpyroShaderFlags.ALPHA_TEST;
        }
    } else if (!blended) {
        // opaque texels of a semi-transparent texture
        if (texture.hasTransparentTexels || texture.hasStpTexels) {
            flags |= SpyroShaderFlags.ALPHA_TEST;
        }
        if (texture.hasStpTexels) {
            flags |= SpyroShaderFlags.DISCARD_STP;
        }
    } else {
        // blended texels of a semi-transparent texture
        flags |= SpyroShaderFlags.BLENDED;
        if (texture.hasTransparentTexels || texture.hasOpaqueTexels) {
            flags |= SpyroShaderFlags.ALPHA_TEST | SpyroShaderFlags.DISCARD_NON_STP;
        }
    }
    return flags;
}
