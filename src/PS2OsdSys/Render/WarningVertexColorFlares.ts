import {GfxBuffer, GfxInputLayout, GfxProgram} from "../../gfx/platform/GfxPlatformImpl";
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

export const NUM_WARNING_FLARES = 7;
export const NUM_HISTORY_FRAMES = 20;

class WarningVertexColorFlaresProgram extends BaseProgram {
    public static a_Position = 0;
    public static a_Color = 1;
    public static a_fIdx = 2;

    public static ub_WarningVertexColorFlaresParams = 1;

    public override vert = `
${WarningVertexColorFlaresProgram.Common}

layout(location = ${WarningVertexColorFlaresProgram.a_Position}) in vec3 a_Position;
layout(location = ${WarningVertexColorFlaresProgram.a_Color}) in vec3 a_Color;
layout(location = ${WarningVertexColorFlaresProgram.a_fIdx}) in float a_fIdx;

out vec3 v_Color;

void main() {
    int t_BaseFrame = int(u_GrowFactor_BaseFrame.y);
    float t_Frame = float((t_BaseFrame + gl_InstanceID) % 201);
    float t_BaseZRot = a_fIdx * ${0.925 * Math.PI * 2 / NUM_WARNING_FLARES};

    vec3 t_Position = a_Position;

    float t_XAngle = (a_fIdx + 1.0) * 0.2 * t_Frame;
    float t_XSin = sin(t_XAngle);
    float t_XCos = cos(t_XAngle);
    t_Position = mat3(1,  0,      0,
                      0,  t_XCos, t_XSin,
                      0, -t_XSin, t_XCos) * t_Position;

    float t_YAngle = (a_fIdx + 1.0) * 0.27 * t_Frame;
    float t_YSin = sin(t_YAngle);
    float t_YCos = cos(t_YAngle);
    t_Position = mat3(t_YCos, 0, -t_YSin,
                      0,      1,  0,
                      t_YSin, 0,  t_YCos) * t_Position;

    float t_ZAngle = t_BaseZRot + (a_fIdx + 1.0) * 0.35 * t_Frame;
    float t_ZSin = sin(t_ZAngle);
    float t_ZCos = cos(t_ZAngle);
    t_Position = mat3( t_ZCos, t_ZSin, 0,
                      -t_ZSin, t_ZCos, 0,
                       0,      0,      1) * t_Position;

    float fVar10 = t_Frame / 32.0 - ${Math.PI};
    float revIdx = ${NUM_WARNING_FLARES}.0 - a_fIdx;
    float fVar4 = (revIdx * revIdx) * ${Math.PI};
    float fVar7 = (fVar4 + fVar4) / 64.0;
    float angle = fVar7 + fVar10;
    t_Position += vec3(
        cos(angle) * fVar7 * 0.5,
        sin(angle) * fVar7 * 0.5,
        1160.0);

    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(t_Position, 1.0f);

    v_Color = a_Color * pow(0.875, ${NUM_HISTORY_FRAMES - 1}.0 - float(gl_InstanceID));
}
`;

    public override frag = `
${WarningVertexColorFlaresProgram.Common}

in vec3 v_Color;

void main() {
    float t_GrowFactor = u_GrowFactor_BaseFrame.x;
    vec3 Color = clamp(v_Color * t_GrowFactor / 64.0 / 255.0, vec3(0.0), vec3(1.0));
    gl_FragColor = vec4(Color, 1.0);
}
`;

    public static Common = `
${BaseProgram.BaseCommon}

layout(std140) uniform ub_WarningVertexColorFlaresParams {
    vec4 u_GrowFactor_BaseFrame;
};
`;

}

const NUM_FLARE_FAN_VERTS = 17;
const NUM_FLARE_FAN_BLADES = NUM_FLARE_FAN_VERTS - 1;
const NUM_VERT_FLOATS = 7;

const INNER_FLARE_CENTER_COLOR: number[] = [ 0x80, 0x10, 0x28 ];
const INNER_FLARE_RIM_COLOR: number[] = [ 0x0, 0x0, 0x0 ];
const OUTER_FLARE_CENTER_COLOR: number[] = [ 0x30, 0x8, 0xc ];
const OUTER_FLARE_RIM_COLOR: number[] = [ 0x0, 0x0, 0x0 ];

export default class WarningVertexColorFlaresGeometry {
    private readonly vertexBuffer: GfxBuffer;
    private readonly indexBuffer: GfxBuffer;
    private readonly indexCount: number;
    private readonly inputLayout: GfxInputLayout;
    private readonly gfxProgram: GfxProgram;

    constructor(cache: GfxRenderCache) {
        const device = cache.device;

        this.gfxProgram = cache.createProgram(new WarningVertexColorFlaresProgram());

        // Vertex format [XYZ], [RGB], [FIDX]
        const outerOffset = NUM_WARNING_FLARES * NUM_FLARE_FAN_VERTS * NUM_VERT_FLOATS;
        const vertexData = new Float32Array(outerOffset * 2);

        for (let f = 0; f < NUM_WARNING_FLARES; ++f) {
            const baseVert = NUM_FLARE_FAN_VERTS * NUM_VERT_FLOATS * f;
            vertexData[baseVert] = 0;
            vertexData[baseVert + 1] = 0;
            vertexData[baseVert + 2] = 0;
            vertexData[baseVert + 3] = INNER_FLARE_CENTER_COLOR[0];
            vertexData[baseVert + 4] = INNER_FLARE_CENTER_COLOR[1];
            vertexData[baseVert + 5] = INNER_FLARE_CENTER_COLOR[2];
            vertexData[baseVert + 6] = f;
            vertexData[outerOffset + baseVert] = 0;
            vertexData[outerOffset + baseVert + 1] = 0;
            vertexData[outerOffset + baseVert + 2] = 0;
            vertexData[outerOffset + baseVert + 3] = OUTER_FLARE_CENTER_COLOR[0];
            vertexData[outerOffset + baseVert + 4] = OUTER_FLARE_CENTER_COLOR[1];
            vertexData[outerOffset + baseVert + 5] = OUTER_FLARE_CENTER_COLOR[2];
            vertexData[outerOffset + baseVert + 6] = f;
            for (let v = 1; v < NUM_FLARE_FAN_VERTS; ++v) {
                const vertOff = baseVert + v * NUM_VERT_FLOATS;
                const theta = v * Math.PI * 2 * 0.0625;
                vertexData[vertOff] = Math.cos(theta) * 8;
                vertexData[vertOff + 1] = Math.sin(theta) * 8;
                vertexData[vertOff + 2] = 0;
                vertexData[vertOff + 3] = INNER_FLARE_RIM_COLOR[0];
                vertexData[vertOff + 4] = INNER_FLARE_RIM_COLOR[1];
                vertexData[vertOff + 5] = INNER_FLARE_RIM_COLOR[2];
                vertexData[vertOff + 6] = f;
                const mag = f * 8 + 28;
                vertexData[outerOffset + vertOff] = Math.cos(theta) * mag;
                vertexData[outerOffset + vertOff + 1] = Math.sin(theta) * mag;
                vertexData[outerOffset + vertOff + 2] = 0;
                vertexData[outerOffset + vertOff + 3] = OUTER_FLARE_RIM_COLOR[0];
                vertexData[outerOffset + vertOff + 4] = OUTER_FLARE_RIM_COLOR[1];
                vertexData[outerOffset + vertOff + 5] = OUTER_FLARE_RIM_COLOR[2];
                vertexData[outerOffset + vertOff + 6] = f;
            }
        }

        const outerIndexOffset = NUM_WARNING_FLARES * NUM_FLARE_FAN_BLADES * 3;
        this.indexCount = outerIndexOffset * 2;
        const indexData = new Uint16Array(this.indexCount);
        const outerVertexOffset = NUM_WARNING_FLARES * NUM_FLARE_FAN_VERTS;

        for (let f = 0; f < NUM_WARNING_FLARES; ++f) {
            const baseIdx = NUM_FLARE_FAN_BLADES * 3 * f;
            const outerBaseIdx = outerIndexOffset + baseIdx;
            const baseVert = NUM_FLARE_FAN_VERTS * f;
            for (let b = 0; b < NUM_FLARE_FAN_BLADES; ++b) {
                indexData[baseIdx + b * 3] = baseVert;
                indexData[baseIdx + b * 3 + 1] = baseVert + 1 + b;
                indexData[baseIdx + b * 3 + 2] = b < (NUM_FLARE_FAN_BLADES - 1) ? baseVert + 2 + b : baseVert + 1;
                indexData[outerBaseIdx + b * 3] = indexData[baseIdx + b * 3] + outerVertexOffset;
                indexData[outerBaseIdx + b * 3 + 1] = indexData[baseIdx + b * 3 + 1] + outerVertexOffset;
                indexData[outerBaseIdx + b * 3 + 2] = indexData[baseIdx + b * 3 + 2] + outerVertexOffset;
            }
        }

        this.vertexBuffer = createBufferFromData(device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, vertexData.buffer);
        device.setResourceName(this.vertexBuffer, "WarningVertexColorFlares (VB)");

        this.indexBuffer = createBufferFromData(device, GfxBufferUsage.Index, GfxBufferFrequencyHint.Static, indexData.buffer);
        device.setResourceName(this.indexBuffer, "WarningVertexColorFlares (IB)");

        this.inputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: WarningVertexColorFlaresProgram.a_Position,
                    format: GfxFormat.F32_RGB,
                    bufferByteOffset: 0,
                    bufferIndex: 0,
                },
                {
                    location: WarningVertexColorFlaresProgram.a_Color,
                    format: GfxFormat.F32_RGB,
                    bufferByteOffset: 3 * 4,
                    bufferIndex: 0,
                },
                {
                    location: WarningVertexColorFlaresProgram.a_fIdx,
                    format: GfxFormat.F32_R,
                    bufferByteOffset: 6 * 4,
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

    public draw(biosScene: IBIOSScene, instList: GfxRenderInstList, growFactor: number, baseFrame: number){
        const renderInst = biosScene.renderHelper.renderInstManager.newRenderInst();

        renderInst.setGfxProgram(this.gfxProgram);
        renderInst.setBindingLayouts([
            { numSamplers: 0, numUniformBuffers: 2 },
        ]);

        renderInst.setVertexInput(
            this.inputLayout,
            [{buffer: this.vertexBuffer}],
            {buffer: this.indexBuffer, byteOffset: 0},
        );

        renderInst.setDrawCount(this.indexCount);
        renderInst.setInstanceCount(NUM_HISTORY_FRAMES);

        const warningFlareParams = renderInst.allocateUniformBufferF32(
            WarningVertexColorFlaresProgram.ub_WarningVertexColorFlaresParams, 4);

        let offs = 0;
        offs += fillVec4(warningFlareParams, offs, growFactor, baseFrame);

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
