import { mat4, vec3 } from 'gl-matrix';

import { DeviceProgram } from '../Program.js';
import * as Viewer from '../viewer.js';
import * as UI from '../ui.js';
import {
    GfxDevice,
    GfxBuffer,
    GfxBufferUsage,
    GfxBufferFrequencyHint,
    GfxFormat,
    GfxInputLayout,
    GfxProgram,
    GfxBindingLayoutDescriptor,
    GfxVertexBufferFrequency,
    GfxVertexAttributeDescriptor,
    GfxInputLayoutBufferDescriptor,
    GfxCullMode,
    GfxFrontFaceMode,
    GfxBlendMode,
    GfxBlendFactor,
    GfxChannelWriteMask,
    GfxVertexBufferDescriptor,
    GfxTexture,
    GfxSampler,
    GfxTexFilterMode,
    GfxMipFilterMode,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import { fillColor, fillMatrix4x3, fillMatrix4x4 } from '../gfx/helpers/UniformBufferHelpers.js';
import {
    makeBackbufferDescSimple,
    standardFullClearRenderPassDescriptor,
} from '../gfx/helpers/RenderGraphHelpers.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import {
    GfxRenderInstList,
    GfxRenderInstManager,
    GfxRendererLayer,
    makeSortKey,
    setSortKeyDepth,
    setSortKeyDepthKey,
} from '../gfx/render/GfxRenderInstManager.js';
import {
    CameraController,
    CameraUpdateResult,
    FPSCameraController,
    computeViewSpaceDepthFromWorldSpacePoint,
} from '../Camera.js';
import type InputManager from '../InputManager.js';
import { GfxrAttachmentSlot } from '../gfx/render/GfxRenderGraph.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { createBufferFromData } from '../gfx/helpers/BufferHelpers.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { colorNewFromRGBA } from '../Color.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { AABB } from '../Geometry.js';
import type { Npm7Mesh } from './npm7.js';
import type { DecodedTexture } from './xmap.js';
import { lightSetFor, type LightSet, type RoomLighting } from './lighting.js';
import { xenosPixelBodies } from './xenosPixelBodies.js';
import type { SkinPose } from './motion.js';
import type { AmbientEffect } from './effects.js';
import { ParticleRenderer } from './particle_renderer.js';
import { PostProcessRenderer } from './postprocess.js';

/** A model to draw in a {@link MonopolyScene3D}. */
export interface MonopolyMesh {
    /** Name shown in the Layers panel, also used to pick the focus mesh and for locale handling. */
    name: string;
    /** Parsed NPM7 geometry and materials. */
    mesh: Npm7Mesh;
    /** World transform for each copy of the mesh. Defaults to one identity copy. */
    instances?: mat4[];
    /** Animated pose used for skinned vertices and rigidly bound submeshes. */
    skinPose?: SkinPose;
}

/** A texture to upload for a {@link MonopolyScene3D}. */
export interface MonopolyTexture {
    /**
     * Name that material texture bindings look up. A `name@locale` copy replaces the
     * base texture on `wm_board_*` meshes when the locale is active.
     */
    name: string;
    /** Decoded texel data, uploaded as RGBA8 with every mip level. */
    tex: DecodedTexture;
}

// Channel write mask per material blend key, as the Xbox 360 game selects it.
const materialWriteMasks: readonly GfxChannelWriteMask[] = [
    15, 15, 15, 7, 8, 15, 7, 15, 15, 7, 7, 15, 7, 7, 7, 15, 7, 15, 7, 15, 7, 15, 7, 0, 15, 15,
];

class MeshProgram extends DeviceProgram {
    public static a_Position = 0;
    public static a_Normal = 1;
    public static a_TexCoord = 2;
    public static a_LightmapCoord = 3;
    public static a_Tangent = 4;
    public static a_Binormal = 5;
    public static a_Color = 6;
    public static a_BlendTexCoord = 7;

    public static ub_SceneParams = 0;
    public static ub_ObjectParams = 1;

    public override both = `
precision highp float;

${GfxShaderLibrary.MatrixLibrary}

layout(std140) uniform ub_SceneParams {
    Mat4x4 u_Projection;
    Mat3x4 u_View;
};

layout(std140) uniform ub_ObjectParams {
    Mat3x4 u_Model;
    vec4 u_Color;
    vec4 u_MaterialFlags;
    vec4 u_AlphaParams;
    vec4 u_EyePosition;
    vec4 u_ReflectionParams;
    vec4 u_SpecularParams;
    vec4 u_WorldParams;
    vec4 u_BlendSpecular;
    vec4 u_LocalEyePosition;
    vec4 u_DefaultColor;
    vec4 u_ColorBlend;
    vec4 u_ColorModulate;
    vec4 u_Ambient;
    vec4 u_LightDirection[4];
    vec4 u_LightColor[4];
    vec4 u_ShaderConstants[5];
};

varying vec3 v_LightColor;
varying vec3 v_Normal;
varying vec3 v_Tangent;
varying vec3 v_Binormal;
varying vec3 v_EyeVector;
varying vec3 v_LocalNormal;
varying vec3 v_LocalTangent;
varying vec3 v_LocalBinormal;
varying vec3 v_LocalEyeVector;
varying vec4 v_Color;
varying vec2 v_TexCoord;
varying vec2 v_BlendTexCoord;
varying vec2 v_LightmapCoord;

#ifdef VERT
layout(location = ${MeshProgram.a_Position}) attribute vec3 a_Position;
layout(location = ${MeshProgram.a_Normal}) attribute vec3 a_Normal;
layout(location = ${MeshProgram.a_TexCoord}) attribute vec2 a_TexCoord;
layout(location = ${MeshProgram.a_LightmapCoord}) attribute vec2 a_LightmapCoord;
layout(location = ${MeshProgram.a_Tangent}) attribute vec3 a_Tangent;
layout(location = ${MeshProgram.a_Binormal}) attribute vec3 a_Binormal;
layout(location = ${MeshProgram.a_Color}) attribute vec4 a_Color;
layout(location = ${MeshProgram.a_BlendTexCoord}) attribute vec2 a_BlendTexCoord;

void mainVS() {
    vec3 t_PositionWorld = UnpackMatrix(u_Model) * vec4(a_Position, 1.0);
    vec3 t_PositionView = UnpackMatrix(u_View) * vec4(t_PositionWorld, 1.0);
    gl_Position = UnpackMatrix(u_Projection) * vec4(t_PositionView, 1.0);
    vec3 t_NormalWorld = normalize(UnpackMatrix(u_Model) * vec4(a_Normal, 0.0));
    // World draws shade in object space against world-space light directions. The World VS
    // passes the mesh normal, tangent, binormal and ObjectEyePosition - position unchanged,
    // and the game's per-draw light setup does not move the lights out of world space.
    bool t_ObjectSpace = u_WorldParams.w > 0.5;
    v_Normal = t_ObjectSpace ? normalize(a_Normal) : t_NormalWorld;
    v_Tangent = normalize(t_ObjectSpace ? a_Tangent : UnpackMatrix(u_Model) * vec4(a_Tangent, 0.0));
    v_Binormal = normalize(t_ObjectSpace ? a_Binormal : UnpackMatrix(u_Model) * vec4(a_Binormal,
        0.0));
    v_EyeVector = t_ObjectSpace ? u_LocalEyePosition.xyz - a_Position : u_EyePosition.xyz -
        t_PositionWorld;
    v_LocalNormal = a_Normal;
    v_LocalTangent = a_Tangent;
    v_LocalBinormal = a_Binormal;
    v_LocalEyeVector = u_LocalEyePosition.xyz - a_Position;
    v_LightColor = u_Ambient.rgb;
    for (int i = 0; i < 4; i++)
        v_LightColor += u_LightColor[i].rgb * u_LightDirection[i].w * max(dot(t_NormalWorld,
            u_LightDirection[i].xyz), 0.0);
    v_Color = u_MaterialFlags.w > 0.5 ? (a_Color * u_ColorBlend.x + u_DefaultColor * u_ColorBlend.y)
        * u_ColorModulate : vec4(v_LightColor, 1.0);
    v_TexCoord = a_TexCoord;
    v_BlendTexCoord = a_BlendTexCoord;
    v_LightmapCoord = a_LightmapCoord;
}
#endif

#ifdef FRAG
uniform sampler2D u_Texture;
uniform sampler2D u_Lightmap;
uniform sampler2D u_NormalMap;
uniform sampler2D u_BlendTexture;
uniform sampler2D u_ReflectionTexture;
uniform sampler2D u_MaskTexture;
#ifndef XENOS_PS
void mainPS() {
    if (u_MaterialFlags.y > 0.5) {
        vec4 t_VertexLit = texture(u_Texture, v_TexCoord) * v_Color;
        if (u_MaterialFlags.z > 0.5 && t_VertexLit.a < u_AlphaParams.x) discard;
        gl_FragColor = vec4(2.0 * t_VertexLit.rgb, t_VertexLit.a);
        return;
    }
    vec2 t_UV = v_TexCoord;
    if (u_MaterialFlags.x > 0.5 && abs(u_AlphaParams.w) > 0.000001) {
        float t_Height = texture(u_NormalMap, t_UV).b * u_AlphaParams.w;
        vec3 t_Eye = normalize(v_EyeVector);
        t_UV += t_Height * vec2(dot(t_Eye, v_Tangent), -dot(t_Eye, v_Binormal));
    }
    vec3 t_Lightmap = u_Color.a > 1.5 ? texture(u_Lightmap, v_LightmapCoord).rgb : vec3(0.0);
    vec3 t_Shade = u_Color.a > 1.5 ? t_Lightmap + u_Ambient.rgb : v_LightColor;
    float t_BlendFactor = 0.0;
    vec4 t_Blend = vec4(0.0);
    if (u_AlphaParams.y > 0.5) {
        t_Blend = texture(u_BlendTexture, v_BlendTexCoord);
        t_BlendFactor = v_Color.a * t_Blend.a;
    }
    vec3 t_Normal = normalize(v_Normal);
    vec2 t_NormalXY = vec2(0.0);
    if (u_MaterialFlags.x > 0.5) {
        t_NormalXY = texture(u_NormalMap, t_UV).gr * 2.0 - 1.0;
        t_Normal = normalize(v_Tangent * t_NormalXY.x + v_Binormal * t_NormalXY.y + v_Normal *
            sqrt(max(1.0 - dot(t_NormalXY, t_NormalXY), 0.0)));
        // World blend variants (0x8a, 0x9a, 0xda) bend the bumped normal toward the vertex normal
        // by the blend factor.
        if (u_WorldParams.w > 0.5)
            t_Normal = normalize(mix(t_Normal, v_Normal, t_BlendFactor));
    }
    if (u_WorldParams.w > 0.5 && u_Color.a < 1.5) {
        // Vertex-colored World variants without a lightmap shade with the vertex color, mixed
        // with slots 1-3 by the flat blend when bumped. Other World variants without a lightmap
        // sum all four slots.
        vec3 t_Directional = vec3(0.0);
        for (int i = u_MaterialFlags.w > 0.5 ? 1 : 0; i < 4; i++) {
            float t_Lit = clamp((dot(t_Normal, u_LightDirection[i].xyz) + u_WorldParams.y) *
                u_WorldParams.x, 0.0, 1.0);
            t_Directional += t_Lit * u_LightColor[i].rgb * u_LightDirection[i].w;
        }
        if (u_MaterialFlags.w < 0.5) {
            t_Shade = u_Ambient.rgb + t_Directional;
        } else if (u_MaterialFlags.x > 0.5) {
            float t_FlatBlend = 1.0 + (clamp(dot(t_Normal, v_Normal), 0.0, 1.0) - 1.0) *
                u_EyePosition.w;
            t_Shade = u_Ambient.rgb + mix(t_Directional * v_Color.rgb, v_Color.rgb, t_FlatBlend);
        } else {
            t_Shade = u_Ambient.rgb + v_Color.rgb;
        }
    } else if (u_MaterialFlags.x > 0.5 && u_Color.a < 1.5) {
        t_Shade = u_Ambient.rgb;
        for (int i = 0; i < 4; i++) {
            float t_Lit = clamp((dot(t_Normal, u_LightDirection[i].xyz) + u_WorldParams.y) *
                u_WorldParams.x, 0.0, 1.0);
            t_Shade += t_Lit * u_LightColor[i].rgb * u_LightDirection[i].w;
        }
    } else if (u_MaterialFlags.x > 0.5 && u_Color.a > 1.5) {
        vec3 t_Directional = vec3(0.0);
        for (int i = 1; i < 4; i++) {
            float t_Lit = clamp((dot(t_Normal, u_LightDirection[i].xyz) + u_WorldParams.y) *
                u_WorldParams.x, 0.0, 1.0);
            t_Directional += t_Lit * u_LightColor[i].rgb * u_LightDirection[i].w;
        }
        float t_FlatBlend = 1.0 + (clamp(dot(t_Normal, normalize(v_Normal)), 0.0, 1.0) - 1.0) *
            u_EyePosition.w;
        t_Shade = mix(t_Lightmap * t_Directional, t_Lightmap, t_FlatBlend) + u_Ambient.rgb;
    }
    vec4 t_Base = u_Color.a > 0.5 ? texture(u_Texture, t_UV) : vec4(u_Color.rgb, 1.0);
    if (u_AlphaParams.y > 0.5)
        t_Base.rgb = mix(t_Base.rgb, t_Blend.rgb, t_BlendFactor);
    if (u_MaterialFlags.z > 0.5 && t_Base.a < u_AlphaParams.x) discard;
    if (u_WorldParams.w < 0.5) {
        if (u_Color.a < 1.5 && u_MaterialFlags.x < 0.5)
            t_Shade = u_Ambient.rgb + (t_Shade - u_Ambient.rgb) * u_WorldParams.x;
        if (u_MaterialFlags.w > 0.5 && u_Color.a < 1.5)
            t_Shade = u_Ambient.rgb + (u_MaterialFlags.x > 0.5 ? (t_Shade - u_Ambient.rgb) *
                v_Color.rgb : v_Color.rgb);
    }
    vec3 t_RGB = t_Base.rgb * t_Shade * 2.0;
    vec3 t_Mask = u_ReflectionParams.z > 0.5 ? texture(u_MaskTexture, t_UV).rgb : vec3(0.0, 1.0,
        1.0);
    t_RGB *= mix(t_Mask.b, 1.0, t_BlendFactor);
    float t_Alpha = u_AlphaParams.z > 0.5 ? t_Base.a * (u_MaterialFlags.w > 0.5 ? v_Color.a : 1.0) :
        1.0;
    if (max(max(u_SpecularParams.w, u_BlendSpecular.w), u_LocalEyePosition.w) > 0.0) {
        vec3 t_ViewDirection = normalize(v_EyeVector);
        vec3 t_Specular = vec3(0.0);
        float t_SpecularPower = mix(u_ReflectionParams.w, u_WorldParams.z, t_BlendFactor);
        for (int i = 0; i < 4; i++) {
            // Lightmapped and vertex-colored World variants take specular from slot 0 alone.
            if (i > 0 && (u_Color.a > 1.5 || (u_WorldParams.w > 0.5 && u_MaterialFlags.w > 0.5)))
                break;
            if (u_LightDirection[i].w <= 0.0) continue;
            vec3 t_LightDirection = normalize(u_LightDirection[i].xyz);
            vec3 t_Half = normalize(t_ViewDirection + t_LightDirection);
            float t_DiffuseGate = min(10.0 * clamp((dot(t_Normal, t_LightDirection) +
                u_WorldParams.y) * u_WorldParams.x, 0.0, 1.0), 1.0);
            float t_Highlight = pow(max(dot(t_Normal, t_Half), 0.0), mix(t_Mask.g, 1.0,
                t_BlendFactor) * t_SpecularPower);
            t_Specular += u_LightColor[i].rgb * u_LightDirection[i].w * t_DiffuseGate * t_Highlight;
        }
        float t_Fresnel = 1.0 - pow(max(abs(dot(t_ViewDirection, t_Normal)), 0.000001), 2.0 *
            u_LocalEyePosition.w);
        t_RGB += 2.0 * (t_Specular * mix(u_SpecularParams.w, u_BlendSpecular.w, t_BlendFactor) +
            t_Fresnel) * mix(u_SpecularParams.rgb, u_BlendSpecular.rgb, t_BlendFactor) *
            (u_ReflectionParams.z > 0.5 ? t_Mask.r * t_Mask.b : 1.0);
        if (u_AlphaParams.z > 0.5)
            t_Alpha += t_Fresnel * (u_ReflectionParams.z > 0.5 ? t_Mask.r * t_Mask.b : 1.0);
    }
    if (u_ReflectionParams.x > 0.0) {
        vec3 t_LocalNormal = normalize(v_LocalNormal);
        if (u_MaterialFlags.x > 0.5)
            t_LocalNormal = normalize(v_LocalTangent * t_NormalXY.x + v_LocalBinormal * t_NormalXY.y
                + v_LocalNormal * sqrt(max(1.0 - dot(t_NormalXY, t_NormalXY), 0.0)));
        vec3 t_Reflected = reflect(-normalize(v_LocalEyeVector), t_LocalNormal);
        vec3 t_ReflectedWorld = UnpackMatrix(u_Model) * vec4(t_Reflected, 0.0);
        vec3 t_ReflectedView = UnpackMatrix(u_View) * vec4(t_ReflectedWorld, 0.0);
        vec2 t_ReflectionUV = vec2(0.5) + t_ReflectedView.xy * vec2(0.5, -0.5);
        vec4 t_Reflection = texture(u_ReflectionTexture, t_ReflectionUV);
        float t_ReflectionWeight = u_ReflectionParams.x * (u_ReflectionParams.z > 0.5 ? t_Mask.r *
            t_Mask.b : 1.0);
        t_RGB += t_Reflection.rgb * t_Reflection.a * t_ReflectionWeight;
        if (u_ReflectionParams.y > 0.5)
            t_Alpha += t_Reflection.a * t_ReflectionWeight;
    }
    gl_FragColor = vec4(t_RGB, t_Alpha);
}
#endif
#endif
`;

    /**
     * @param variant Key of a translated Xenos pixel shader in {@link xenosPixelBodies}, such as
     *     `base_18`; omit for the generic material shader.
     */
    constructor(variant?: string) {
        super();
        if (variant === undefined) {
            return;
        }
        const body = xenosPixelBodies[variant];
        if (body === undefined) {
            throw new Error(`Monopoly2008: no translated pixel shader ${variant}`);
        }
        this.defines.set('XENOS_PS', '1');
        this.frag = `
#define saturate(x) clamp(x, 0.0, 1.0)
#define select(c, a, b) ((c) ? (a) : (b))
#define rcp(x) (1.0 / (x))
#define FLT_MIN uintBitsToFloat(0xff7fffffu)
#define FLT_MAX uintBitsToFloat(0x7f7fffffu)
// Pixel c0-c7 as the light packer uploads them, with the slot directions transposed into
// three rows (lane i is light i).
#define Ambient u_Ambient
#define LightColor(i) u_LightColor[i]
vec4 LightDirection(int i) {
    return vec4(u_LightDirection[0][i], u_LightDirection[1][i], u_LightDirection[2][i],
        u_LightDirection[3][i]);
}
#define shadertype_constants(i) u_ShaderConstants[i]
// Pixel c10/c11 are Mul 1 and Add 0 without a draw-color override. Shipped scenes do not use
// an override (draw-color mode 0).
#define FlatRGBA_Mul vec4(1.0)
#define FlatRGBA_Add vec4(0.0)
// Pixel c9 is the light record's eye slot. The game sets its w (flat blend) to zero.
#define ObjectEyePosition vec4(u_LocalEyePosition.xyz, 0.0)
// Pixel c12-c14 are the object matrix times camera rotation, one row per object axis.
vec4 TextureMatrix(int i) {
    vec3 t_Axis = vec3(i == 0 ? 1.0 : 0.0, i == 1 ? 1.0 : 0.0, i == 2 ? 1.0 : 0.0);
    return vec4(UnpackMatrix(u_View) * vec4(UnpackMatrix(u_Model) * vec4(t_Axis, 0.0), 0.0), 0.0);
}

void mainPS() {
    // The uber vertex shaders interpolate UV sets 0-2 (blend layer, lightmap), object-space
    // tangent, binormal and normal, ObjectEyePosition - position, and the blended vertex color.
    vec4 iTexCoord0 = vec4(v_TexCoord, 0.0, 0.0);
    vec4 iTexCoord1 = vec4(v_BlendTexCoord, 0.0, 0.0);
    vec4 iTexCoord2 = vec4(v_LightmapCoord, 0.0, 0.0);
    vec4 iColor0 = v_Color;
    vec4 iTexCoord3 = vec4(v_LocalTangent, 0.0);
    vec4 iTexCoord4 = vec4(v_LocalBinormal, 0.0);
    vec4 iTexCoord5 = vec4(v_LocalNormal, 0.0);
    vec4 iTexCoord6 = vec4(v_LocalEyeVector, 0.0);
    vec4 oC0 = vec4(0.0);
${body}
    if (u_MaterialFlags.z > 0.5 && oC0.w < u_AlphaParams.x) discard;
    gl_FragColor = oC0;
}
`;
    }
}

class Submesh {
    public colorWriteMask = GfxChannelWriteMask.AllChannels;
    public numVertices: number;
    private center = vec3.create();
    private worldCenter = vec3.create();
    private inverseModel = mat4.create();
    private localEye = vec3.create();
    private bounds: AABB;
    private worldBounds = new AABB();
    private posBuffer: GfxBuffer;
    private nrmBuffer: GfxBuffer;
    private uvBuffer: GfxBuffer;
    private lightmapUvBuffer: GfxBuffer;
    private tangentBuffer: GfxBuffer;
    private binormalBuffer: GfxBuffer;
    private colorBuffer: GfxBuffer;
    private blendUvBuffer: GfxBuffer;
    private vertexBufferDescriptors: GfxVertexBufferDescriptor[];
    private textureMapping = [
        new TextureMapping(),
        new TextureMapping(),
        new TextureMapping(),
        new TextureMapping(),
        new TextureMapping(),
        new TextureMapping(),
    ];
    private skinJoints?: Uint8Array;
    private skinWeights?: Uint8Array;
    private basePositions?: Float32Array;
    private baseNormals?: Float32Array;
    private baseTangents?: Float32Array;
    private baseBinormals?: Float32Array;
    public instances?: mat4[];
    /** Translated Xenos pixel shader program for this material, replacing the generic shader. */
    public program?: GfxProgram;
    /** Material parameter vectors for pixel c32 onward (up to five). */
    public shaderConstants?: Float32Array;
    /**
     * Authored depth write for NPM7 materials, on unless bit 0x20 of the first texture binding's
     * type is set, whatever the blend mode. Unset for generated meshes.
     */
    public authoredDepthWrite?: boolean;
    /**
     * Draw order of an NPM7 submesh, as the game orders material layers. Layer group 0 (bit 0x08
     * of the first texture binding's type clear) sorts by pass, then key, and group 1 sorts by
     * key, then pass. The pass is WORLD, GLASS for render mode 2, or BLOOM for render mode 1,
     * and the key is the descriptor's draw-order byte. Draws with equal order retain submission
     * order.
     */
    public drawOrder?: number;

    constructor(
        device: GfxDevice,
        positions: Float32Array,
        normals: Float32Array,
        tangents: Float32Array | undefined,
        binormals: Float32Array | undefined,
        colors: Float32Array | undefined,
        uvs: Float32Array,
        blendUvs: Float32Array | undefined,
        lightmapUvs: Float32Array | undefined,
        indices: Uint32Array,
        joints: Uint8Array | undefined,
        weights: Uint8Array | undefined,
        private inputLayout: GfxInputLayout,
        texture: GfxTexture | undefined,
        lightmap: GfxTexture | undefined,
        normalMap: GfxTexture | undefined,
        blendTexture: GfxTexture | undefined,
        reflectionTexture: GfxTexture | undefined,
        maskTexture: GfxTexture | undefined,
        samplers: GfxSampler[],
        private renderMode: number,
        private alphaBlend: boolean,
        vertexLit: boolean,
        private shaderAlphaClip: boolean,
        private alphaThreshold: number,
        private vertexAlpha: boolean,
        private parallaxScale: number,
        private reflectionStrength: number,
        private reflectionAddsAlpha: boolean,
        private specularColor: [number, number, number],
        private specularStrength: number,
        private specularPower: number,
        private fresnelPower: number,
        private blendSpecularColor: [number, number, number],
        private blendSpecularStrength: number,
        private blendSpecularPower: number,
        private diffuseScale: number,
        private diffuseBias: number,
        private world: boolean,
        instances?: Float32Array[],
        public rigidBone?: number,
    ) {
        this.instances = instances as mat4[] | undefined;
        const n = indices.length;
        const posData = new Float32Array(n * 3);
        const nrmData = new Float32Array(n * 3);
        const uvData = new Float32Array(n * 2);
        const blendUvData = new Float32Array(n * 2);
        const lightmapUvData = new Float32Array(n * 2);
        const tangentData = new Float32Array(n * 3);
        const binormalData = new Float32Array(n * 3);
        const colorData = new Float32Array(n * 4);
        if (joints && weights) {
            this.skinJoints = new Uint8Array(n * 4);
            this.skinWeights = new Uint8Array(n * 4);
            for (let i = 0; i < n; i++) {
                this.skinJoints.set(joints.subarray(indices[i] * 4, indices[i] * 4 + 4), i * 4);
                this.skinWeights.set(weights.subarray(indices[i] * 4, indices[i] * 4 + 4), i * 4);
            }
        }
        const t = vec3.create();
        const min = vec3.fromValues(Infinity, Infinity, Infinity);
        const max = vec3.fromValues(-Infinity, -Infinity, -Infinity);
        for (let i = 0; i < n; i += 3) {
            const i0 = indices[i],
                i1 = indices[i + 1],
                i2 = indices[i + 2];
            const ax = positions[i0 * 3],
                ay = positions[i0 * 3 + 1],
                az = positions[i0 * 3 + 2];
            const bx = positions[i1 * 3],
                by = positions[i1 * 3 + 1],
                bz = positions[i1 * 3 + 2];
            const cx = positions[i2 * 3],
                cy = positions[i2 * 3 + 1],
                cz = positions[i2 * 3 + 2];
            vec3.min(min, min, [ax, ay, az]);
            vec3.min(min, min, [bx, by, bz]);
            vec3.min(min, min, [cx, cy, cz]);
            vec3.max(max, max, [ax, ay, az]);
            vec3.max(max, max, [bx, by, bz]);
            vec3.max(max, max, [cx, cy, cz]);
            vec3.cross(t, [ax - bx, ay - by, az - bz], [ax - cx, ay - cy, az - cz]);
            vec3.normalize(t, t);
            const o = i * 3;
            posData[o] = ax;
            posData[o + 1] = ay;
            posData[o + 2] = az;
            posData[o + 3] = bx;
            posData[o + 4] = by;
            posData[o + 5] = bz;
            posData[o + 6] = cx;
            posData[o + 7] = cy;
            posData[o + 8] = cz;
            uvData[i * 2] = uvs[i0 * 2];
            uvData[i * 2 + 1] = uvs[i0 * 2 + 1];
            uvData[i * 2 + 2] = uvs[i1 * 2];
            uvData[i * 2 + 3] = uvs[i1 * 2 + 1];
            uvData[i * 2 + 4] = uvs[i2 * 2];
            uvData[i * 2 + 5] = uvs[i2 * 2 + 1];
            if (blendUvs) {
                for (let k = 0; k < 3; k++) {
                    const source = indices[i + k] * 2;
                    blendUvData[i * 2 + k * 2] = blendUvs[source];
                    blendUvData[i * 2 + k * 2 + 1] = blendUvs[source + 1];
                }
            }
            if (lightmapUvs) {
                for (let k = 0; k < 3; k++) {
                    const source = indices[i + k] * 2;
                    lightmapUvData[i * 2 + k * 2] = lightmapUvs[source];
                    lightmapUvData[i * 2 + k * 2 + 1] = lightmapUvs[source + 1];
                }
            }
            if (tangents && binormals) {
                for (let k = 0; k < 3; k++) {
                    const source = indices[i + k] * 3;
                    tangentData.set(tangents.subarray(source, source + 3), o + k * 3);
                    binormalData.set(binormals.subarray(source, source + 3), o + k * 3);
                }
            }
            for (let k = 0; k < 3; k++) {
                const source = indices[i + k] * 4;
                colorData.set(
                    colors ? colors.subarray(source, source + 4) : [1, 1, 1, 1],
                    (i + k) * 4,
                );
            }
            for (let k = 0; k < 3; k++) {
                const source = indices[i + k] * 3;
                const lengthSq =
                    normals[source] ** 2 + normals[source + 1] ** 2 + normals[source + 2] ** 2;
                nrmData[o + k * 3] = lengthSq > 0.01 ? normals[source] : t[0];
                nrmData[o + k * 3 + 1] = lengthSq > 0.01 ? normals[source + 1] : t[1];
                nrmData[o + k * 3 + 2] = lengthSq > 0.01 ? normals[source + 2] : t[2];
            }
        }
        const frequency = this.skinJoints
            ? GfxBufferFrequencyHint.Dynamic
            : GfxBufferFrequencyHint.Static;
        this.posBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            frequency,
            posData.buffer,
        );
        this.nrmBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            frequency,
            nrmData.buffer,
        );
        this.uvBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            GfxBufferFrequencyHint.Static,
            uvData.buffer,
        );
        this.blendUvBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            GfxBufferFrequencyHint.Static,
            blendUvData.buffer,
        );
        this.lightmapUvBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            GfxBufferFrequencyHint.Static,
            lightmapUvData.buffer,
        );
        this.tangentBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            frequency,
            tangentData.buffer,
        );
        this.binormalBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            frequency,
            binormalData.buffer,
        );
        this.colorBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            GfxBufferFrequencyHint.Static,
            colorData.buffer,
        );
        this.vertexBufferDescriptors = [
            { buffer: this.posBuffer },
            { buffer: this.nrmBuffer },
            { buffer: this.uvBuffer },
            { buffer: this.lightmapUvBuffer },
            { buffer: this.tangentBuffer },
            { buffer: this.binormalBuffer },
            { buffer: this.colorBuffer },
            { buffer: this.blendUvBuffer },
        ];
        this.textureMapping[0].gfxTexture = texture ?? null;
        this.textureMapping[0].gfxSampler = samplers[0];
        this.textureMapping[1].gfxTexture = lightmap ?? texture ?? null;
        this.textureMapping[1].gfxSampler = samplers[1];
        this.textureMapping[2].gfxTexture = normalMap ?? texture ?? null;
        this.textureMapping[2].gfxSampler = samplers[2];
        this.textureMapping[3].gfxTexture = blendTexture ?? texture ?? null;
        this.textureMapping[3].gfxSampler = samplers[3];
        this.textureMapping[4].gfxTexture = reflectionTexture ?? texture ?? null;
        this.textureMapping[4].gfxSampler = samplers[4];
        this.textureMapping[5].gfxTexture = maskTexture ?? texture ?? null;
        this.textureMapping[5].gfxSampler = samplers[5];
        this.hasMask = !!maskTexture;
        this.hasLightmap = !!(lightmap && lightmapUvs);
        this.hasNormalMap = !!(normalMap && tangents && binormals);
        this.hasBlend = !!(blendTexture && blendUvs);
        this.hasVertexColors = !!colors;
        this.vertexLit = vertexLit;
        this.numVertices = n;
        if (this.skinJoints) {
            this.basePositions = posData;
            this.baseNormals = nrmData;
            this.baseTangents = tangentData;
            this.baseBinormals = binormalData;
        }
        vec3.scale(this.center, vec3.add(this.center, min, max), 0.5);
        this.bounds = new AABB(min[0], min[1], min[2], max[0], max[1], max[2]);
    }

    private hasLightmap: boolean;
    private hasNormalMap: boolean;
    private hasBlend: boolean;
    private hasMask: boolean;
    private vertexLit: boolean;
    private hasVertexColors: boolean;

    public updateSkin(device: GfxDevice, matrices: mat4[]): void {
        if (!this.skinJoints || !this.skinWeights) {
            return;
        }
        const transform = (source: Float32Array, point: boolean) => {
            const out = new Float32Array(source.length);
            for (let i = 0; i < this.numVertices; i++) {
                const o = i * 3,
                    x = source[o],
                    y = source[o + 1],
                    z = source[o + 2];
                let px = 0,
                    py = 0,
                    pz = 0;
                for (let k = 0; k < 4; k++) {
                    const weight = this.skinWeights![i * 4 + k] / 255;
                    if (!weight) {
                        continue;
                    }
                    const m = matrices[this.skinJoints![i * 4 + k]];
                    px += weight * (m[0] * x + m[4] * y + m[8] * z + (point ? m[12] : 0));
                    py += weight * (m[1] * x + m[5] * y + m[9] * z + (point ? m[13] : 0));
                    pz += weight * (m[2] * x + m[6] * y + m[10] * z + (point ? m[14] : 0));
                }
                if (!point) {
                    const length = Math.hypot(px, py, pz) || 1;
                    px /= length;
                    py /= length;
                    pz /= length;
                }
                out[o] = px;
                out[o + 1] = py;
                out[o + 2] = pz;
            }
            return new Uint8Array(out.buffer);
        };
        const positions = transform(this.basePositions!, true);
        const skinned = new Float32Array(positions.buffer);
        this.bounds.reset();
        for (let i = 0; i < skinned.length; i += 3) {
            for (let axis = 0; axis < 3; axis++) {
                this.bounds.min[axis] = Math.min(this.bounds.min[axis], skinned[i + axis]);
                this.bounds.max[axis] = Math.max(this.bounds.max[axis], skinned[i + axis]);
            }
        }
        if (![...this.bounds.min, ...this.bounds.max].every(Number.isFinite)) {
            throw new Error('Monopoly2008: invalid skinned mesh bounds');
        }
        vec3.scale(this.center, vec3.add(this.center, this.bounds.min, this.bounds.max), 0.5);
        device.uploadBufferData(this.posBuffer, 0, positions);
        device.uploadBufferData(this.nrmBuffer, 0, transform(this.baseNormals!, false));
        if (this.hasNormalMap) {
            device.uploadBufferData(this.tangentBuffer, 0, transform(this.baseTangents!, false));
            device.uploadBufferData(this.binormalBuffer, 0, transform(this.baseBinormals!, false));
        }
    }

    public prepareToRender(
        renderInstManager: GfxRenderInstManager,
        model: mat4,
        viewerInput: Viewer.ViewerRenderInput,
        lights: LightSet,
        layer?: number,
        mortgage = false,
    ): void {
        if (this.numVertices === 0) {
            return;
        }
        this.worldBounds.transform(this.bounds, model);
        if (!viewerInput.camera.frustum.contains(this.worldBounds)) {
            return;
        }
        const renderInst = renderInstManager.newRenderInst();
        const transparent = this.renderMode !== 0 || this.alphaBlend;
        renderInst.sortKey = makeSortKey(
            layer ??
                (transparent
                    ? GfxRendererLayer.TRANSLUCENT + (this.renderMode === 2 ? 1 : 0)
                    : GfxRendererLayer.OPAQUE),
        );
        if (this.drawOrder !== undefined) {
            renderInst.sortKey = setSortKeyDepthKey(
                makeSortKey(layer ?? GfxRendererLayer.TRANSLUCENT),
                this.drawOrder,
            );
        } else if (transparent) {
            vec3.transformMat4(this.worldCenter, this.center, model);
            const view = viewerInput.camera.viewMatrix;
            const depth =
                computeViewSpaceDepthFromWorldSpacePoint(view, this.worldCenter) +
                Math.abs(view[2]) * (this.worldBounds.max[0] - this.worldBounds.min[0]) * 0.5 +
                Math.abs(view[6]) * (this.worldBounds.max[1] - this.worldBounds.min[1]) * 0.5 +
                Math.abs(view[10]) * (this.worldBounds.max[2] - this.worldBounds.min[2]) * 0.5;
            renderInst.sortKey = setSortKeyDepth(renderInst.sortKey, depth);
        }
        const state = renderInst.setMegaStateFlags({
            depthWrite:
                mortgage ||
                (this.authoredDepthWrite ?? (this.renderMode === 0 && !this.alphaBlend)),
        });
        // The sash's quad command has flag 0x20 (no culling).
        if (mortgage) {
            state.cullMode = GfxCullMode.None;
        }
        if (this.renderMode === 0) {
            setAttachmentStateSimple(state, {
                blendMode: GfxBlendMode.Add,
                blendSrcFactor: this.alphaBlend ? GfxBlendFactor.SrcAlpha : GfxBlendFactor.One,
                blendDstFactor: this.alphaBlend
                    ? GfxBlendFactor.OneMinusSrcAlpha
                    : GfxBlendFactor.Zero,
            });
        } else {
            if (this.renderMode === 1) {
                setAttachmentStateSimple(state, {
                    blendMode: GfxBlendMode.Add,
                    blendSrcFactor: GfxBlendFactor.SrcAlpha,
                    blendDstFactor: GfxBlendFactor.One,
                });
            } else {
                setAttachmentStateSimple(state, {
                    blendMode: GfxBlendMode.Add,
                    blendSrcFactor: GfxBlendFactor.SrcAlpha,
                    blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                });
            }
        }
        state.attachmentsState[0].channelWriteMask = this.colorWriteMask;
        renderInst.setVertexInput(this.inputLayout, this.vertexBufferDescriptors, null);
        renderInst.setSamplerBindingsFromTextureMappings(this.textureMapping);
        if (this.program) {
            renderInst.setGfxProgram(this.program);
        }
        let offs = renderInst.allocateUniformBuffer(MeshProgram.ub_ObjectParams, 116);
        const d = renderInst.mapUniformBufferF32(MeshProgram.ub_ObjectParams);
        offs += fillMatrix4x3(d, offs, model);
        offs += fillColor(
            d,
            offs,
            colorNewFromRGBA(
                0.78,
                0.78,
                0.8,
                this.textureMapping[0].gfxTexture ? (this.hasLightmap ? 2 : 1) : 0,
            ),
        );
        d[offs] = this.hasNormalMap ? 1 : 0;
        d[offs + 1] = this.vertexLit ? 1 : 0;
        d[offs + 2] = this.shaderAlphaClip ? 1 : 0;
        d[offs + 3] = this.hasVertexColors ? 1 : 0;
        d[offs + 4] = this.alphaThreshold;
        d[offs + 5] = this.hasBlend ? 1 : 0;
        d[offs + 6] = this.vertexAlpha ? 1 : 0;
        d[offs + 7] = this.parallaxScale;
        d[offs + 8] = viewerInput.camera.worldMatrix[12];
        d[offs + 9] = viewerInput.camera.worldMatrix[13];
        d[offs + 10] = viewerInput.camera.worldMatrix[14];
        d[offs + 11] = 0;
        d[offs + 12] = this.reflectionStrength;
        d[offs + 13] = this.reflectionAddsAlpha ? 1 : 0;
        d[offs + 14] = this.hasMask ? 1 : 0;
        d[offs + 15] = this.specularPower;
        d.set([...this.specularColor, this.specularStrength], offs + 16);
        d[offs + 20] = this.diffuseScale;
        d[offs + 21] = this.diffuseBias;
        d[offs + 22] = this.blendSpecularPower;
        d[offs + 23] = this.world ? 1 : 0;
        d.set([...this.blendSpecularColor, this.blendSpecularStrength], offs + 24);
        d[offs + 28] = 0;
        d[offs + 29] = 0;
        d[offs + 30] = 0;
        d[offs + 31] = this.fresnelPower;
        d.set([128 / 255, 128 / 255, 128 / 255, 128 / 255], offs + 32);
        d.set(this.hasVertexColors ? [1, 0, 0, 0] : [0, 1, 0, 0], offs + 36);
        d.set([1, 1, 1, 1], offs + 40);
        if (!mat4.invert(this.inverseModel, model)) {
            throw new Error('Monopoly2008: noninvertible model matrix');
        }
        vec3.set(
            this.localEye,
            viewerInput.camera.worldMatrix[12],
            viewerInput.camera.worldMatrix[13],
            viewerInput.camera.worldMatrix[14],
        );
        vec3.transformMat4(this.localEye, this.localEye, this.inverseModel);
        d.set(this.localEye, offs + 28);
        // Pixel c0-c8 as the light packer uploads them, with ambient (w copied as 1), then
        // four slot directions (w 1 when present) and colors.
        d.set([...lights.ambient, 1], offs + 44);
        for (let i = 0; i < 4; i++) {
            const slot = lights.slots[i];
            d.set(slot ? [...slot.direction, 1] : [0, 0, 0, 0], offs + 48 + i * 4);
            d.set(slot ? [...slot.color, 0] : [0, 0, 0, 0], offs + 64 + i * 4);
        }
        d.fill(0, offs + 80, offs + 100);
        if (this.shaderConstants) {
            d.set(this.shaderConstants.subarray(0, 20), offs + 80);
        }
        renderInst.setDrawCount(this.numVertices);
        renderInstManager.submitRenderInst(renderInst);
    }

    public setTexture(slot: number, texture: GfxTexture | undefined): void {
        this.textureMapping[slot].gfxTexture = texture ?? null;
    }

    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.posBuffer);
        device.destroyBuffer(this.nrmBuffer);
        device.destroyBuffer(this.uvBuffer);
        device.destroyBuffer(this.blendUvBuffer);
        device.destroyBuffer(this.lightmapUvBuffer);
        device.destroyBuffer(this.tangentBuffer);
        device.destroyBuffer(this.binormalBuffer);
        device.destroyBuffer(this.colorBuffer);
    }
}

class MeshRenderer {
    public visible = true;
    public name: string;
    private submeshes: Submesh[] = [];
    private textureNames: (string | undefined)[][] = [];
    private instances: mat4[];
    private skinPose?: SkinPose;
    constructor(
        private device: GfxDevice,
        m: MonopolyMesh,
        inputLayout: GfxInputLayout,
        textures: Map<string, GfxTexture>,
        samplers: GfxSampler[],
        private lights: LightSet,
        programFor: (variant: string) => GfxProgram,
    ) {
        this.name = m.name;
        this.instances = m.instances ?? [mat4.create()];
        this.skinPose = m.skinPose;
        for (const sm of m.mesh.submeshes) {
            const diffuse = m.mesh.materials[sm.materialIndex].textures.find((t) => t.slot === 0);
            const lightmap = m.mesh.materials[sm.materialIndex].textures.find((t) => t.slot === 4);
            const normalMap = m.mesh.materials[sm.materialIndex].textures.find((t) => t.slot === 1);
            const blendTexture = m.mesh.materials[sm.materialIndex].textures.find(
                (t) => t.slot === 5,
            );
            const reflectionTexture = m.mesh.materials[sm.materialIndex].textures.find(
                (t) => t.slot === 3,
            );
            const maskTexture = m.mesh.materials[sm.materialIndex].textures.find(
                (t) => t.slot === 2,
            );
            const samplerFor = (binding: typeof diffuse) => samplers[(binding?.type ?? 3) & 3];
            if (reflectionTexture && !textures.has(reflectionTexture.name)) {
                throw new Error(
                    `Monopoly2008: missing reflection texture ${reflectionTexture.name} ` +
                        `for ${m.name}`,
                );
            }
            if (maskTexture && !textures.has(maskTexture.name)) {
                throw new Error(
                    `Monopoly2008: missing mask texture ${maskTexture.name} for ${m.name}`,
                );
            }
            const renderMode = m.mesh.materials[sm.materialIndex].renderMode ?? 0;
            const vertexLit = m.mesh.materials[sm.materialIndex].shaderType === 1;
            const alphaTest = m.mesh.materials[sm.materialIndex].alphaTest ?? false;
            const alphaThreshold = m.mesh.materials[sm.materialIndex].alphaThreshold ?? 0.004;
            const flags = m.mesh.materials[sm.materialIndex].featureFlags;
            const pixelUsesVertexColor =
                m.mesh.materials[sm.materialIndex].shaderType !== 10 || !!((flags ?? 0) & 2);
            const reflectionSupported =
                m.mesh.materials[sm.materialIndex].shaderType === 10 && !!reflectionTexture;
            if (sm.indices.length >= 3) {
                this.submeshes.push(
                    new Submesh(
                        device,
                        sm.positions,
                        sm.normals,
                        sm.tangents,
                        sm.binormals,
                        pixelUsesVertexColor ? sm.colors : undefined,
                        sm.uvs,
                        sm.blendUvs,
                        sm.lightmapUvs,
                        sm.indices,
                        sm.joints,
                        sm.weights,
                        inputLayout,
                        textures.get(diffuse?.name ?? ''),
                        textures.get(lightmap?.name ?? ''),
                        textures.get(normalMap?.name ?? ''),
                        textures.get(blendTexture?.name ?? ''),
                        textures.get(reflectionTexture?.name ?? ''),
                        ((flags ?? 0) & 16) !== 0
                            ? textures.get(maskTexture?.name ?? '')
                            : undefined,
                        [
                            samplerFor(diffuse),
                            samplerFor(lightmap),
                            samplerFor(normalMap),
                            samplerFor(blendTexture),
                            samplerFor(reflectionTexture),
                            samplerFor(maskTexture),
                        ],
                        renderMode,
                        alphaTest,
                        vertexLit,
                        m.mesh.materials[sm.materialIndex].shaderType === 10
                            ? !!((flags ?? 0) & 4)
                            : alphaTest,
                        alphaThreshold,
                        !!((flags ?? 0) & 4),
                        m.mesh.materials[sm.materialIndex].parallaxScale ?? 0,
                        reflectionSupported
                            ? (m.mesh.materials[sm.materialIndex].reflectionStrength ?? 0)
                            : 0,
                        reflectionSupported && !!((flags ?? 0) & 4),
                        m.mesh.materials[sm.materialIndex].specularColor ?? [0, 0, 0],
                        m.mesh.materials[sm.materialIndex].specularStrength ?? 0,
                        m.mesh.materials[sm.materialIndex].specularPower ?? 0,
                        m.mesh.materials[sm.materialIndex].fresnelPower ?? 0,
                        m.mesh.materials[sm.materialIndex].blendSpecularColor ??
                            m.mesh.materials[sm.materialIndex].specularColor ?? [0, 0, 0],
                        m.mesh.materials[sm.materialIndex].blendSpecularStrength ??
                            m.mesh.materials[sm.materialIndex].specularStrength ??
                            0,
                        m.mesh.materials[sm.materialIndex].blendSpecularPower ??
                            m.mesh.materials[sm.materialIndex].specularPower ??
                            0,
                        m.mesh.materials[sm.materialIndex].diffuseScale ?? 1,
                        m.mesh.materials[sm.materialIndex].diffuseBias ?? 0,
                        m.mesh.materials[sm.materialIndex].shaderType === 10,
                        sm.instances,
                        sm.rigidBone,
                    ),
                );
                this.submeshes[this.submeshes.length - 1].colorWriteMask =
                    materialWriteMasks[m.mesh.materials[sm.materialIndex].blendMode ?? 0];
                if (m.mesh.format === 'NPM7') {
                    const firstBinding = m.mesh.materials[sm.materialIndex].textures[0];
                    this.submeshes[this.submeshes.length - 1].authoredDepthWrite =
                        !firstBinding || !(firstBinding.type & 0x20);
                    const material = m.mesh.materials[sm.materialIndex];
                    const group = ((firstBinding?.type ?? 0) >> 3) & 1;
                    const pass = material.renderMode === 2 ? 1 : material.renderMode === 1 ? 2 : 0;
                    const key = material.drawOrderKey ?? 0;
                    this.submeshes[this.submeshes.length - 1].drawOrder =
                        group === 0 ? (pass << 8) | key : 0x8000 | (key << 2) | pass;
                }
                // BASE (7), SKIN (9), WORLD (10) and FOLIAGE (12) draw with the translated Xenos
                // pixel shader for their feature flags. VLIT (1) uses the generic path. The
                // generic path computes the same 2 · texture · color.
                const shaderType = m.mesh.materials[sm.materialIndex].shaderType;
                const xenosType = (
                    { 7: 'base', 9: 'skin', 10: 'world', 12: 'foliage' } as Record<number, string>
                )[shaderType ?? -1];
                if (xenosType !== undefined) {
                    const submesh = this.submeshes[this.submeshes.length - 1];
                    submesh.program = programFor(
                        `${xenosType}_${(flags ?? 0).toString(16).padStart(2, '0')}`,
                    );
                    submesh.shaderConstants = m.mesh.materials[sm.materialIndex].parameters;
                }
                this.textureNames.push([
                    diffuse?.name,
                    lightmap?.name,
                    normalMap?.name,
                    blendTexture?.name,
                    reflectionTexture?.name,
                    maskTexture?.name,
                ]);
            }
        }
    }

    public setLocale(locale: string, textures: Map<string, GfxTexture>): void {
        for (let i = 0; i < this.submeshes.length; i++) {
            this.textureNames[i].forEach((name, slot) => {
                if (name) {
                    this.submeshes[i].setTexture(
                        slot,
                        textures.get(`${name}@${locale}`) ?? textures.get(name),
                    );
                }
            });
        }
    }

    public setVisible(v: boolean): void {
        this.visible = v;
    }

    public prepareToRender(
        renderInstManager: GfxRenderInstManager,
        viewerInput: Viewer.ViewerRenderInput,
    ): void {
        if (!this.visible) {
            return;
        }
        if (this.skinPose?.update(viewerInput.time / 1000)) {
            for (const sm of this.submeshes) {
                sm.updateSkin(this.device, this.skinPose.matrices);
            }
        }
        const model = mat4.create();
        for (const instance of this.instances) {
            for (const sm of this.submeshes) {
                const part =
                    this.skinPose && sm.rigidBone !== undefined
                        ? mat4.multiply(model, instance, this.skinPose.matrices[sm.rigidBone])
                        : instance;
                const mortgage = this.name === 'Mortgages';
                // Both draw in group 2 of the Xbox 360 layer order. Group 2 runs passes in
                // registration order, with the sash's WORLD layer before the text's CHARS layer.
                const layer = mortgage
                    ? GfxRendererLayer.TRANSLUCENT + 2
                    : this.name.startsWith('Board names and prices@')
                      ? GfxRendererLayer.TRANSLUCENT + 3
                      : undefined;
                if (sm.instances) {
                    for (const local of sm.instances) {
                        sm.prepareToRender(
                            renderInstManager,
                            mat4.multiply(model, part, local),
                            viewerInput,
                            this.lights,
                            layer,
                            mortgage,
                        );
                    }
                } else {
                    sm.prepareToRender(
                        renderInstManager,
                        part,
                        viewerInput,
                        this.lights,
                        layer,
                        mortgage,
                    );
                }
            }
        }
    }

    public destroy(device: GfxDevice): void {
        for (const sm of this.submeshes) {
            sm.destroy(device);
        }
    }
}

const bindingLayouts: GfxBindingLayoutDescriptor[] = [{ numUniformBuffers: 2, numSamplers: 6 }];
const LANGUAGE_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="20" height="20" ' +
    'fill="none" stroke="white" stroke-width="1.8"><circle cx="12" cy="12" r="9"/>' +
    '<path d="M3 12h18M12 3c-5 5-5 13 0 18M12 3c5 5 5 13 0 18"/></svg>';

class MonopolyCameraController extends FPSCameraController {
    constructor(private overhead: { matrix: mat4; fovY: number }) {
        super();
    }

    public override update(input: InputManager, dt: number): CameraUpdateResult {
        if (
            input.isKeyDownEventTriggered('KeyX') &&
            (input.isKeyDown('ShiftLeft') || input.isKeyDown('ShiftRight'))
        ) {
            this.cameraUpdateForced();
            mat4.copy(this.camera.worldMatrix, this.overhead.matrix);
            this.camera.fovY = this.overhead.fovY;
            this.camera.setClipPlanes(5);
            this.camera.worldMatrixUpdated();
            return CameraUpdateResult.ImportantChange;
        }
        return super.update(input, dt);
    }
}

/** noclip scene that renders Monopoly 2008 meshes with room lighting and a language selector. */
export class MonopolyScene3D implements Viewer.SceneGfx {
    /** Every uploaded texture, sorted by name, for the viewer's texture list. */
    public textureHolder: FakeTextureHolder;
    private inputLayout: GfxInputLayout;
    private program: GfxProgram;
    private renderHelper: GfxRenderHelper;
    private renderInstListMain = new GfxRenderInstList();
    private meshRenderers: MeshRenderer[] = [];
    private gfxTextures: GfxTexture[] = [];
    private textureByName = new Map<string, GfxTexture>();
    private cameraCenter = vec3.create();
    private cameraRadius = 1;
    private particleRenderer: ParticleRenderer;
    private postProcessRenderer: PostProcessRenderer | undefined;

    /**
     * Upload every texture and build GPU resources for every mesh.
     *
     * @param device Graphics device that allocates the resources.
     * @param meshes Meshes to draw.
     * @param textures Textures to upload. If two share a name, the first one wins.
     * @param focusMesh Name of the mesh that the default camera frames. An empty
     *     string, or a name that does not match a mesh, frames every mesh.
     * @param lighting Room lights; each mesh receives the subset its header selects.
     * @param localeChoices `[locale, label]` pairs for the Language panel.
     * @param initialLocaleIndex Index into `localeChoices` to start with.
     * @param overheadCamera Camera matrix and vertical FOV applied by Shift+X.
     * @param ambientEffects Authored room particle and post-process effects.
     * @throws {Error} If a material uses a reflection or mask texture that is not in
     *     `textures`.
     */
    constructor(
        device: GfxDevice,
        meshes: MonopolyMesh[],
        textures: MonopolyTexture[],
        focusMesh: string,
        lighting: RoomLighting,
        private localeChoices: readonly (readonly [string, string])[],
        private initialLocaleIndex = 0,
        private overheadCamera: { matrix: mat4; fovY: number },
        public readonly ambientEffects: readonly AmbientEffect[],
    ) {
        this.renderHelper = new GfxRenderHelper(device);
        this.program = this.renderHelper.renderCache.createProgram(new MeshProgram());

        const vertexAttributeDescriptors: GfxVertexAttributeDescriptor[] = [
            {
                location: MeshProgram.a_Position,
                bufferIndex: 0,
                bufferByteOffset: 0,
                format: GfxFormat.F32_RGB,
            },
            {
                location: MeshProgram.a_Normal,
                bufferIndex: 1,
                bufferByteOffset: 0,
                format: GfxFormat.F32_RGB,
            },
            {
                location: MeshProgram.a_TexCoord,
                bufferIndex: 2,
                bufferByteOffset: 0,
                format: GfxFormat.F32_RG,
            },
            {
                location: MeshProgram.a_LightmapCoord,
                bufferIndex: 3,
                bufferByteOffset: 0,
                format: GfxFormat.F32_RG,
            },
            {
                location: MeshProgram.a_Tangent,
                bufferIndex: 4,
                bufferByteOffset: 0,
                format: GfxFormat.F32_RGB,
            },
            {
                location: MeshProgram.a_Binormal,
                bufferIndex: 5,
                bufferByteOffset: 0,
                format: GfxFormat.F32_RGB,
            },
            {
                location: MeshProgram.a_Color,
                bufferIndex: 6,
                bufferByteOffset: 0,
                format: GfxFormat.F32_RGBA,
            },
            {
                location: MeshProgram.a_BlendTexCoord,
                bufferIndex: 7,
                bufferByteOffset: 0,
                format: GfxFormat.F32_RG,
            },
        ];
        const vertexBufferDescriptors: GfxInputLayoutBufferDescriptor[] = [
            { byteStride: 3 * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 3 * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 2 * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 2 * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 3 * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 3 * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 4 * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 2 * 0x04, frequency: GfxVertexBufferFrequency.PerVertex },
        ];
        this.inputLayout = this.renderHelper.renderCache.createInputLayout({
            vertexAttributeDescriptors,
            vertexBufferDescriptors,
            indexBufferFormat: null,
        });

        if (meshes.length > 0) {
            const min = vec3.fromValues(Infinity, Infinity, Infinity);
            const max = vec3.fromValues(-Infinity, -Infinity, -Infinity);
            const framedMeshes = focusMesh ? meshes.filter((m) => m.name === focusMesh) : meshes;
            for (const { mesh } of framedMeshes.length ? framedMeshes : meshes) {
                vec3.min(min, min, mesh.bmin);
                vec3.max(max, max, mesh.bmax);
            }
            vec3.scale(this.cameraCenter, vec3.add(this.cameraCenter, min, max), 0.5);
            this.cameraRadius = vec3.distance(min, max);
        }

        const viewerTextures: Viewer.Texture[] = [];
        for (const t of textures) {
            const levels = t.tex.mips ?? [t.tex.rgba];
            const gfxTex = device.createTexture(
                makeTextureDescriptor2D(
                    GfxFormat.U8_RGBA_NORM,
                    t.tex.width,
                    t.tex.height,
                    levels.length,
                ),
            );
            device.setResourceName(gfxTex, t.name);
            levels.forEach((rgba, level) => device.uploadTextureData(gfxTex, level, [rgba]));
            this.gfxTextures.push(gfxTex);
            if (!this.textureByName.has(t.name)) {
                this.textureByName.set(t.name, gfxTex);
            }
            const extraInfo = new Map<string, string>();
            extraInfo.set('Size', `${t.tex.width}x${t.tex.height}`);
            viewerTextures.push({ gfxTexture: gfxTex, extraInfo });
        }
        viewerTextures.sort((a, b) =>
            (a.gfxTexture.ResourceName ?? '').localeCompare(b.gfxTexture.ResourceName ?? ''),
        );
        this.textureHolder = new FakeTextureHolder(viewerTextures);
        const samplers = Array.from({ length: 4 }, (_, type) =>
            this.renderHelper.renderCache.createSampler({
                minFilter: GfxTexFilterMode.Bilinear,
                magFilter: GfxTexFilterMode.Bilinear,
                mipFilter: GfxMipFilterMode.Linear,
                minLOD: 0,
                maxLOD: 16,
                maxAnisotropy: 4,
                wrapS: type & 1 ? GfxWrapMode.Repeat : GfxWrapMode.Clamp,
                wrapT: type & 2 ? GfxWrapMode.Repeat : GfxWrapMode.Clamp,
            }),
        );
        const lightSets = new Map<string, LightSet>();
        const variantPrograms = new Map<string, GfxProgram>();
        const programFor = (variant: string) => {
            if (!variantPrograms.has(variant)) {
                variantPrograms.set(
                    variant,
                    this.renderHelper.renderCache.createProgram(new MeshProgram(variant)),
                );
            }
            return variantPrograms.get(variant)!;
        };
        this.meshRenderers = meshes.map((m) => {
            const key = `${m.mesh.lightKind}:${!!m.mesh.ambientLit}`;
            if (!lightSets.has(key)) {
                lightSets.set(key, lightSetFor(lighting, m.mesh.lightKind, !!m.mesh.ambientLit));
            }
            return new MeshRenderer(
                device,
                m,
                this.inputLayout,
                this.textureByName,
                samplers,
                lightSets.get(key)!,
                programFor,
            );
        });
        this.particleRenderer = new ParticleRenderer(
            device,
            this.renderHelper,
            ambientEffects,
            this.textureByName,
        );
        const postProcess = ambientEffects.find((effect) => effect.kind === 'postProcess');
        if (postProcess) {
            this.postProcessRenderer = new PostProcessRenderer(
                device,
                this.renderHelper,
                postProcess.descriptors[0],
            );
        }
        this.switchLocale(this.initialLocaleIndex);
    }

    private switchLocale(index: number): void {
        const locale = this.localeChoices[index][0];
        for (const renderer of this.meshRenderers) {
            if (renderer.name.startsWith('wm_board_')) {
                renderer.setLocale(locale, this.textureByName);
            }
            if (renderer.name.startsWith('Board names and prices@')) {
                renderer.setVisible(renderer.name.endsWith(`@${locale}`));
            }
        }
    }

    /**
     * Slow the camera to 1/60 of its default speed to suit the scene's scale.
     *
     * @param c The camera controller to adjust.
     */
    public adjustCameraController(c: CameraController): void {
        c.setSceneMoveSpeedMult(1 / 60);
    }

    /**
     * Create an FPS camera that also jumps to the overhead view on Shift+X.
     *
     * @returns The camera controller.
     */
    public createCameraController(): CameraController {
        return new MonopolyCameraController(this.overheadCamera);
    }

    /**
     * Write a starting camera matrix that sits up, behind and to the side of the focus
     * bounds, looking at their center.
     *
     * @param dst Matrix that receives the result.
     */
    public getDefaultWorldMatrix(dst: mat4): void {
        const [x, y, z] = this.cameraCenter;
        const r = this.cameraRadius;
        mat4.targetTo(dst, [x + r * 0.4, y + r * 0.7, z + r * 0.7], this.cameraCenter, [0, 1, 0]);
    }

    private prepareToRender(viewerInput: Viewer.ViewerRenderInput): void {
        const template = this.renderHelper.pushTemplateRenderInst();
        template.setBindingLayouts(bindingLayouts);
        template.setGfxProgram(this.program);
        const state = template.setMegaStateFlags({
            cullMode: GfxCullMode.Back,
            frontFace: GfxFrontFaceMode.CW,
        });
        setAttachmentStateSimple(state, {
            blendMode: GfxBlendMode.Add,
            blendSrcFactor: GfxBlendFactor.SrcAlpha,
            blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
        });

        let offs = template.allocateUniformBuffer(MeshProgram.ub_SceneParams, 28);
        const mapped = template.mapUniformBufferF32(MeshProgram.ub_SceneParams);
        offs += fillMatrix4x4(mapped, offs, viewerInput.camera.projectionMatrix);
        offs += fillMatrix4x3(mapped, offs, viewerInput.camera.viewMatrix);

        this.renderHelper.renderInstManager.setCurrentList(this.renderInstListMain);
        for (const r of this.meshRenderers) {
            r.prepareToRender(this.renderHelper.renderInstManager, viewerInput);
        }
        this.renderHelper.renderInstManager.popTemplate();
        this.particleRenderer.prepare(this.renderHelper, viewerInput);
        this.renderHelper.prepareToRender();
    }

    /**
     * Draw one frame. The method advances animated poses, draws every visible mesh, then
     * applies antialiasing and resolves to the onscreen texture.
     *
     * @param device Graphics device to render with. Unused.
     * @param viewerInput This frame's camera, time and output target.
     */
    public render(device: GfxDevice, viewerInput: Viewer.ViewerRenderInput): void {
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

        const builder = this.renderHelper.renderGraph.newGraphBuilder();
        const mainColorTargetID = builder.createRenderTargetID(mainColorDesc, 'Main Color');
        const mainDepthTargetID = builder.createRenderTargetID(mainDepthDesc, 'Main Depth');
        builder.pushPass((pass) => {
            pass.setDebugName('Main');
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, mainColorTargetID);
            pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, mainDepthTargetID);
            pass.exec((passRenderer) => {
                this.renderInstListMain.drawOnPassRenderer(
                    this.renderHelper.renderCache,
                    passRenderer,
                );
            });
        });
        this.postProcessRenderer?.pushPasses(builder, this.renderHelper, mainColorTargetID);
        this.renderHelper.antialiasingSupport.pushPasses(builder, viewerInput, mainColorTargetID);
        builder.resolveRenderTargetToExternalTexture(
            mainColorTargetID,
            viewerInput.onscreenTexture,
        );

        this.prepareToRender(viewerInput);
        builder.execute();
        this.renderInstListMain.reset();
    }

    /**
     * Build the Layers panel (every mesh except the per-locale `Board names and
     * prices@*` overlays) and the Language panel for switching locale.
     *
     * @returns The two panels.
     */
    public createPanels(): UI.Panel[] {
        const layersPanel = new UI.LayerPanel();
        layersPanel.setLayers(
            this.meshRenderers.filter(
                (renderer) => !renderer.name.startsWith('Board names and prices@'),
            ),
        );
        const languagePanel = new UI.Panel();
        languagePanel.setTitle(LANGUAGE_ICON, 'Language');
        const selector = new UI.SingleSelect();
        selector.setStrings(this.localeChoices.map(([, label]) => label));
        selector.onselectionchange = (index: number) => this.switchLocale(index);
        selector.selectItem(this.initialLocaleIndex);
        languagePanel.contents.appendChild(selector.elem);
        return [layersPanel, languagePanel];
    }

    /**
     * Free every mesh buffer, texture and render-helper resource.
     *
     * @param device The device passed to the constructor.
     */
    public destroy(device: GfxDevice): void {
        for (const r of this.meshRenderers) {
            r.destroy(device);
        }
        this.particleRenderer.destroy();
        this.postProcessRenderer?.destroy();
        for (const tex of this.gfxTextures) {
            device.destroyTexture(tex);
        }
        this.renderHelper.destroy();
    }
}
