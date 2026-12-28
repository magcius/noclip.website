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
import {fillVec4} from "../../gfx/helpers/UniformBufferHelpers";
import {BIOSROM} from "../BIOSROM";
import {assertExists} from "../../util";
import {ResourceID} from "../ResourceIDs";

export const NUM_WARNING_TEXTURE_FLARES = 7;

class WarningTextureFlaresProgram extends BaseProgram {
    public static a_Position = 0;
    public static a_TexCoord = 1;
    public static a_fIdx = 2;

    public static ub_WarningTextureFlaresParams = 1;

    public override vert = `
${WarningTextureFlaresProgram.Common}

layout(location = ${WarningTextureFlaresProgram.a_Position}) in vec2 a_Position;
layout(location = ${WarningTextureFlaresProgram.a_TexCoord}) in vec2 a_TexCoord;
layout(location = ${WarningTextureFlaresProgram.a_fIdx}) in float a_fIdx;

out vec3 v_Color;
out vec2 v_TexCoord;

void main() {
    float t_GrowFactor = u_GrowFactor_AspectCorrect.x;
    float t_ClampedGrowFactor = min(8.0, trunc(t_GrowFactor / 16.0));
    float t_AspectCorrect = u_GrowFactor_AspectCorrect.y;

    vec3 t_FlarePos = vec3(0.0, 0.0, 1160.0);
    vec4 t_FlareClipPos = UnpackMatrix(u_ClipFromWorld) * vec4(t_FlarePos, 1.0f);
    vec2 t_PositionDelta = (a_fIdx >= 4.0 ? ((t_GrowFactor / 8.0 + 420.0) / 224.0) : 1.0) * a_Position;
    t_PositionDelta.x *= t_AspectCorrect;
    t_FlareClipPos.xy += t_PositionDelta * t_FlareClipPos.w;
    gl_Position = t_FlareClipPos;

    vec3 t_FlareBaseColor = a_fIdx >= 4.0 ? vec3(1.0, 0.875, 0.75) : vec3(1.0, 0.5, 0.5);
    float t_FlareBaseAlpha = a_fIdx >= 4.0 ? clamp(t_ClampedGrowFactor * 3.0 + t_GrowFactor * 0.5, 0.0, 255.0) : (t_ClampedGrowFactor + 2.0);
    v_Color = t_FlareBaseColor * t_FlareBaseAlpha / 128.0;

    v_TexCoord = a_TexCoord;
}
`;

    public override frag = `
${WarningTextureFlaresProgram.Common}

in vec3 v_Color;
in vec2 v_TexCoord;

void main() {
    vec4 TexSample = texture(SAMPLER_2D(u_Texture), v_TexCoord.xy);
    gl_FragColor = vec4(v_Color * TexSample.rgb, 1.0);
}
`;

    public static Common = `
${BaseProgram.BaseCommon}

layout(std140) uniform ub_WarningTextureFlaresParams {
    vec4 u_GrowFactor_AspectCorrect;
};

uniform sampler2D u_Texture;
`;

}

const NUM_VERT_FLOATS = 5;

const VERT_BASE_XY = [
    [-1, 1],
    [-1, -1],
    [1, -1],
    [1, 1],
];

const FLARE_SCREEN_HEIGHTS = [
    112 / 224,
    170 / 224,
    256 / 224,
    338 / 224,
    1
];

const VERT_BASE_UV = [
    [0, 0],
    [0, 1],
    [1, 1],
    [1, 0],
];

export default class WarningTextureFlaresGeometry {
    private readonly vertexBuffer: GfxBuffer;
    private readonly indexBuffer: GfxBuffer;
    private readonly indexCount: number;
    private readonly inputLayout: GfxInputLayout;
    private readonly gfxProgram: GfxProgram;
    private readonly flareTexture: GfxTexture;

    constructor(cache: GfxRenderCache, biosROM: BIOSROM) {
        const device = cache.device;

        this.gfxProgram = cache.createProgram(new WarningTextureFlaresProgram());

        this.flareTexture = assertExists(biosROM.textures.get(ResourceID.TEXOFLAR)).gfxTexture;

        // Vertex format [XY], [UV], [FIDX]
        const vertexData = new Float32Array(NUM_WARNING_TEXTURE_FLARES * 4 * NUM_VERT_FLOATS);

        for (let f = 0; f < NUM_WARNING_TEXTURE_FLARES; ++f) {
            const baseVert = 4 * NUM_VERT_FLOATS * f;
            for (let quadVert = 0; quadVert < 4; ++quadVert) {
                const quadBase = baseVert + NUM_VERT_FLOATS * quadVert;
                vertexData[quadBase] = VERT_BASE_XY[quadVert][0] * FLARE_SCREEN_HEIGHTS[f];
                vertexData[quadBase + 1] = VERT_BASE_XY[quadVert][1] * FLARE_SCREEN_HEIGHTS[f];
                vertexData[quadBase + 2] = VERT_BASE_UV[quadVert][0];
                vertexData[quadBase + 3] = VERT_BASE_UV[quadVert][1];
                vertexData[quadBase + 4] = f;
            }
        }

        this.indexCount = NUM_WARNING_TEXTURE_FLARES * 6;
        const indexData = new Uint16Array(this.indexCount);

        for (let f = 0; f < NUM_WARNING_TEXTURE_FLARES; ++f) {
            const baseIdx = f * 6;
            const baseVert = f * 4;
            indexData[baseIdx] = baseVert;
            indexData[baseIdx + 1] = baseVert + 1;
            indexData[baseIdx + 2] = baseVert + 2;
            indexData[baseIdx + 3] = baseVert + 2;
            indexData[baseIdx + 4] = baseVert + 3;
            indexData[baseIdx + 5] = baseVert;
        }

        this.vertexBuffer = createBufferFromData(device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, vertexData.buffer);
        device.setResourceName(this.vertexBuffer, "WarningTextureFlares (VB)");

        this.indexBuffer = createBufferFromData(device, GfxBufferUsage.Index, GfxBufferFrequencyHint.Static, indexData.buffer);
        device.setResourceName(this.indexBuffer, "WarningTextureFlares (IB)");

        this.inputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: WarningTextureFlaresProgram.a_Position,
                    format: GfxFormat.F32_RG,
                    bufferByteOffset: 0,
                    bufferIndex: 0,
                },
                {
                    location: WarningTextureFlaresProgram.a_TexCoord,
                    format: GfxFormat.F32_RG,
                    bufferByteOffset: 2 * 4,
                    bufferIndex: 0,
                },
                {
                    location: WarningTextureFlaresProgram.a_fIdx,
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

    public draw(biosScene: IBIOSScene, instList: GfxRenderInstList, growFactor: number){
        const renderInst = biosScene.renderHelper.renderInstManager.newRenderInst();

        renderInst.setGfxProgram(this.gfxProgram);
        renderInst.setBindingLayouts([
            { numSamplers: 1, numUniformBuffers: 2 },
        ]);

        renderInst.setSamplerBindings(0, [
            {gfxTexture: this.flareTexture, gfxSampler: biosScene.linearSampler},
        ]);

        renderInst.setVertexInput(
            this.inputLayout,
            [{buffer: this.vertexBuffer}],
            {buffer: this.indexBuffer, byteOffset: 0},
        );

        renderInst.setDrawCount(this.indexCount);

        const warningFlareParams = renderInst.allocateUniformBufferF32(
            WarningTextureFlaresProgram.ub_WarningTextureFlaresParams, 4);

        let offs = 0;
        offs += fillVec4(warningFlareParams, offs, growFactor, 1.0 / biosScene.cameraAspect);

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
