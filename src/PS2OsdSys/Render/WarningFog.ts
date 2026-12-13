import {GfxBuffer, GfxInputLayout, GfxProgram, GfxTexture} from "../../gfx/platform/GfxPlatformImpl";
import {GfxRenderCache} from "../../gfx/render/GfxRenderCache";
import {createBufferFromData} from "../../gfx/helpers/BufferHelpers";
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxChannelWriteMask, GfxCompareMode,
    GfxCullMode,
    GfxDevice,
    GfxVertexBufferFrequency
} from "../../gfx/platform/GfxPlatform";
import {GfxFormat} from "../../gfx/platform/GfxPlatformFormat";
import IBIOSScene from "../IBIOSScene";
import {BaseProgram} from "./Base";
import {GfxRenderInstList} from "../../gfx/render/GfxRenderInstManager";
import {fillVec4v} from "../../gfx/helpers/UniformBufferHelpers";
import {BIOSROM} from "../BIOSROM";
import {assert, assertExists} from "../../util";
import {ResourceID} from "../ResourceIDs";
import {vec4} from "gl-matrix";

export const NUM_WARNING_FOGS = 128;

class WarningFogProgram extends BaseProgram {
    public static a_Position = 0;
    public static a_TexCoord = 1;
    public static a_ColorMul = 2;

    public static ub_WarningFogParams = 1;

    public override vert = `
${WarningFogProgram.Common}

layout(location = ${WarningFogProgram.a_Position}) in vec2 a_Position;
layout(location = ${WarningFogProgram.a_TexCoord}) in vec2 a_TexCoord;
layout(location = ${WarningFogProgram.a_ColorMul}) in float a_ColorMul;

out vec3 v_Color;
out vec2 v_TexCoord;

void main() {
    float t_ZAngle = u_FogRot[gl_InstanceID / 4][gl_InstanceID % 4];
    float t_ZSin = sin(t_ZAngle);
    float t_ZCos = cos(t_ZAngle);
    vec2 t_Position = mat2( t_ZCos, t_ZSin,
                           -t_ZSin, t_ZCos) * a_Position;

    vec3 t_FogViewPos = (UnpackMatrix(u_ViewFromWorld) * vec4(u_FogPos[gl_InstanceID].xyz, 1.0f)).xyz;
    vec3 t_VertViewPos = t_FogViewPos + vec3(t_Position, 0.0);
    gl_Position = UnpackMatrix(u_ClipFromView) * vec4(t_VertViewPos, 1.0f);

    vec3 t_VertWorldPos = u_FogPos[gl_InstanceID].xyz + vec3(t_Position, 0.0);
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(t_VertWorldPos, 1.0f);

    vec4 t_FogColor = u_FogColors[gl_InstanceID];
    v_Color = t_FogColor.rgb * (t_FogColor.a / 128.0) * a_ColorMul / 128.0;
    v_TexCoord = a_TexCoord;
}
`;

    public override frag = `
${WarningFogProgram.Common}

in vec3 v_Color;
in vec2 v_TexCoord;

void main() {
    vec4 TexSample = texture(SAMPLER_2D(u_Texture), v_TexCoord.xy);
    gl_FragColor = vec4(v_Color * TexSample.rgb, 1.0);
}
`;

    public static Common = `
${BaseProgram.BaseCommon}

layout(std140) uniform ub_WarningFogParams {
    vec4 u_FogPos[${NUM_WARNING_FOGS}];
    vec4 u_FogColors[${NUM_WARNING_FOGS}];
    vec4 u_FogRot[${NUM_WARNING_FOGS / 4}];
};

uniform sampler2D u_Texture;
`;

}

const NUM_VERT_FLOATS = 5;

const INDICES = [
    0, 3, 1,
    1, 3, 4,

    1, 4, 2,
    2, 4, 5,

    3, 6, 4,
    4, 6, 7,

    4, 7, 5,
    5, 7, 8
];

export default class WarningFogGeometry {
    private readonly vertexBuffer: GfxBuffer;
    private readonly indexBuffer: GfxBuffer;
    private readonly indexCount: number;
    private readonly inputLayout: GfxInputLayout;
    private readonly gfxProgram: GfxProgram;
    private readonly fogTexture: GfxTexture;

    constructor(cache: GfxRenderCache, biosROM: BIOSROM) {
        const device = cache.device;

        this.gfxProgram = cache.createProgram(new WarningFogProgram());

        this.fogTexture = assertExists(biosROM.textures.get(ResourceID.TEXOFOG0)).gfxTexture;

        // Vertex format [XY], [UV], [CMUL]
        const vertexData = new Float32Array(3 * 3 * NUM_VERT_FLOATS);

        for (let y = 0; y < 3; ++y) {
            const baseVertY = y * 3 * NUM_VERT_FLOATS;
            for (let x = 0; x < 3; ++x) {
                const baseVert = baseVertY + x * NUM_VERT_FLOATS;
                vertexData[baseVert] = (x - 1) * 15;
                vertexData[baseVert + 1] = (y - 1) * 15;
                vertexData[baseVert + 2] = x * 0.5;
                vertexData[baseVert + 3] = y * 0.5;
                vertexData[baseVert + 4] = (x == 1 && y == 1) ? 1 : 0;
            }
        }

        this.indexCount = INDICES.length;
        const indexData = new Uint16Array(INDICES);

        this.vertexBuffer = createBufferFromData(device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, vertexData.buffer);
        device.setResourceName(this.vertexBuffer, "WarningFog (VB)");

        this.indexBuffer = createBufferFromData(device, GfxBufferUsage.Index, GfxBufferFrequencyHint.Static, indexData.buffer);
        device.setResourceName(this.indexBuffer, "WarningFog (IB)");

        this.inputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: WarningFogProgram.a_Position,
                    format: GfxFormat.F32_RG,
                    bufferByteOffset: 0,
                    bufferIndex: 0,
                },
                {
                    location: WarningFogProgram.a_TexCoord,
                    format: GfxFormat.F32_RG,
                    bufferByteOffset: 2 * 4,
                    bufferIndex: 0,
                },
                {
                    location: WarningFogProgram.a_ColorMul,
                    format: GfxFormat.F32_R,
                    bufferByteOffset: 4 * 4,
                    bufferIndex: 0,
                },
            ],

            vertexBufferDescriptors: [
                {
                    byteStride: NUM_VERT_FLOATS * 4,
                    frequency: GfxVertexBufferFrequency.PerVertex,
                },
            ],

            indexBufferFormat: GfxFormat.U16_R,
        });
    }

    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.vertexBuffer);
        device.destroyBuffer(this.indexBuffer);
    }

    public draw(biosScene: IBIOSScene, instList: GfxRenderInstList, fogPos: vec4[], fogRot: number[], fogColors: vec4[]){
        assert(fogPos.length == NUM_WARNING_FOGS);
        assert(fogRot.length == NUM_WARNING_FOGS);
        assert(fogColors.length == NUM_WARNING_FOGS);

        const renderInst = biosScene.renderHelper.renderInstManager.newRenderInst();

        renderInst.setGfxProgram(this.gfxProgram);
        renderInst.setBindingLayouts([
            { numSamplers: 1, numUniformBuffers: 2 },
        ]);

        renderInst.setSamplerBindings(0, [
            {gfxTexture: this.fogTexture, gfxSampler: biosScene.linearSampler},
        ]);

        renderInst.setVertexInput(
            this.inputLayout,
            [{buffer: this.vertexBuffer}],
            {buffer: this.indexBuffer, byteOffset: 0},
        );

        renderInst.setDrawCount(this.indexCount);
        renderInst.setInstanceCount(NUM_WARNING_FOGS);

        const warningFogParams = renderInst.allocateUniformBufferF32(
            WarningFogProgram.ub_WarningFogParams, NUM_WARNING_FOGS * 9);

        let offs = 0;
        for (let i = 0; i < NUM_WARNING_FOGS; ++i)
            offs += fillVec4v(warningFogParams, offs, fogPos[i]);
        for (let i = 0; i < NUM_WARNING_FOGS; ++i)
            offs += fillVec4v(warningFogParams, offs, fogColors[i]);
        for (let i = 0; i < NUM_WARNING_FOGS; ++i)
            warningFogParams[offs++] = fogRot[i];

        renderInst.setMegaStateFlags({
            attachmentsState: [
                {
                    channelWriteMask: GfxChannelWriteMask.AllChannels,
                    rgbBlendState: {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.One,
                        blendDstFactor: GfxBlendFactor.One
                    },
                    alphaBlendState: {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.One,
                        blendDstFactor: GfxBlendFactor.One
                    }
                }
            ],
            depthWrite: false,
            depthCompare: GfxCompareMode.Always,
            cullMode: GfxCullMode.None
        });

        instList.submitRenderInst(renderInst);
    }
}
