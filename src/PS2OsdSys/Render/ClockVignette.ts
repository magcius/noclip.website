import {
    GfxBuffer,
    GfxInputLayout,
    GfxProgram,
} from "../../gfx/platform/GfxPlatformImpl";
import {GfxRenderCache} from "../../gfx/render/GfxRenderCache";
import {createBufferFromData} from "../../gfx/helpers/BufferHelpers";
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxBufferFrequencyHint,
    GfxBufferUsage, GfxChannelWriteMask, GfxCompareMode,
    GfxCullMode, GfxDevice,
    GfxVertexBufferFrequency
} from "../../gfx/platform/GfxPlatform";
import {GfxFormat} from "../../gfx/platform/GfxPlatformFormat";
import {fillVec4} from "../../gfx/helpers/UniformBufferHelpers";
import IBIOSScene from "../IBIOSScene";
import {BaseProgram} from "./Base";
import {GfxRenderInstList} from "../../gfx/render/GfxRenderInstManager";
import {MathConstants} from "../../MathHelpers";

class ClockVignetteProgram extends BaseProgram {
    public static a_UnitXY = 0;
    public static a_Radius = 1;

    public static ub_ClockVignetteParams = 1;

    public override vert = `
${ClockVignetteProgram.Common}

layout(location = ${ClockVignetteProgram.a_UnitXY}) in vec2 a_UnitXY;
layout(location = ${ClockVignetteProgram.a_Radius}) in float a_Radius;

out float v_Alpha;

void main() {
    float Radius = u_Radius_Alpha.x;
    float Alpha = u_Radius_Alpha.y;

    vec3 t_VertViewPos = (UnpackMatrix(u_ViewFromWorld) * vec4(vec3(0.f), 1.0f)).xyz;
    if (a_Radius >= 2.0) {
        // Outer radius (off the screen edge)
        // The original just boosts the radius 10x to cover the view.
        // Here it is adapted to the view distance relative to the clock.
        t_VertViewPos.xy += -t_VertViewPos.z * 2.0 * a_UnitXY;
        v_Alpha = Alpha;
    } else {
        // Inner or mid radius (vignette fade)
        t_VertViewPos.xy += Radius * (a_Radius != 0.0 ? 1.5 : 1.0) * a_UnitXY;
        v_Alpha = Alpha * a_Radius;
    }

    gl_Position = UnpackMatrix(u_ClipFromView) * vec4(t_VertViewPos, 1.0f);
}
`;

    public override frag = `
${ClockVignetteProgram.Common}

in float v_Alpha;

void main() {
    gl_FragColor.rgb = vec3(0.0);
    gl_FragColor.a = v_Alpha;
}
`;

    public static Common = `
${BaseProgram.BaseCommon}

layout(std140) uniform ub_ClockVignetteParams {
    vec4 u_Radius_Alpha;
};
`;

}

const NUM_SLICES = 16;
const NUM_QUADS = 2;
const NUM_VERTEX_FLOATS = 3;

export default class ClockVignetteGeometry {
    private readonly vertexBuffer: GfxBuffer;
    private readonly indexBuffer: GfxBuffer;
    private readonly indexCount: number;
    private readonly inputLayout: GfxInputLayout;
    private readonly gfxProgram: GfxProgram;

    constructor(cache: GfxRenderCache) {
        const device = cache.device;

        this.gfxProgram = cache.createProgram(new ClockVignetteProgram());

        // Vertex data vignette pie slices (16 slices of 2 radial quads)
        // Format: (unitX, unitY, radius)
        const vertexData = new Float32Array((NUM_SLICES + 1) * (NUM_QUADS + 1) * NUM_VERTEX_FLOATS);

        for (let slice = 0; slice <= NUM_SLICES; ++slice) {
            const unitTheta = slice * 0x1000 / 0x10000;
            const theta = unitTheta * MathConstants.TAU;
            const unitX = Math.sin(theta);
            const unitY = Math.cos(theta);
            const baseSliceVert = slice * (NUM_QUADS + 1) * NUM_VERTEX_FLOATS;
            for (let radius = 0; radius <= NUM_QUADS; ++radius) {
                const baseVert = baseSliceVert + radius * NUM_VERTEX_FLOATS;
                vertexData[baseVert] = unitX;
                vertexData[baseVert + 1] = unitY;
                vertexData[baseVert + 2] = radius;
            }
        }

        this.indexCount = NUM_QUADS * NUM_SLICES * 6;
        const indexData = new Uint16Array(this.indexCount);

        for (let slice = 0; slice < NUM_SLICES; ++slice) {
            const leftBase = slice * (NUM_QUADS + 1);
            const rightBase = (slice + 1) * (NUM_QUADS + 1);
            for (let quad = 0; quad < NUM_QUADS; ++quad) {
                const sliceQuad = slice * NUM_QUADS + quad;
                indexData[sliceQuad * 6] = leftBase + quad;
                indexData[sliceQuad * 6 + 1] = rightBase + quad + 1;
                indexData[sliceQuad * 6 + 2] = leftBase + quad + 1;
                indexData[sliceQuad * 6 + 3] = rightBase + quad + 1;
                indexData[sliceQuad * 6 + 4] = leftBase + quad;
                indexData[sliceQuad * 6 + 5] = rightBase + quad;
            }
        }

        this.vertexBuffer = createBufferFromData(device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, vertexData.buffer);
        device.setResourceName(this.vertexBuffer, "ClockVignette (VB)");

        this.indexBuffer = createBufferFromData(device, GfxBufferUsage.Index, GfxBufferFrequencyHint.Static, indexData.buffer);
        device.setResourceName(this.indexBuffer, "ClockVignette (IB)");

        this.inputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: ClockVignetteProgram.a_UnitXY,
                    format: GfxFormat.F32_RG,
                    bufferByteOffset: 0,
                    bufferIndex: 0,
                },
                {
                    location: ClockVignetteProgram.a_Radius,
                    format: GfxFormat.F32_R,
                    bufferByteOffset: 2 * 4,
                    bufferIndex: 0,
                },
            ],
            vertexBufferDescriptors: [
                {
                    byteStride: NUM_VERTEX_FLOATS * 4,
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

    public draw(biosScene: IBIOSScene,
                instList: GfxRenderInstList,
                radius: number,
                alpha: number){
        const renderInst = biosScene.renderHelper.renderInstManager.newRenderInst();

        renderInst.setGfxProgram(this.gfxProgram);
        renderInst.setBindingLayouts([
            { numSamplers: 0, numUniformBuffers: 2 },
        ]);

        renderInst.setVertexInput(
            this.inputLayout,
            [{ buffer: this.vertexBuffer, byteOffset: 0 }],
            { buffer: this.indexBuffer, byteOffset: 0 },
        );

        renderInst.setDrawCount(this.indexCount);

        const clockBGParams = renderInst.allocateUniformBufferF32(
            ClockVignetteProgram.ub_ClockVignetteParams, 4);
        fillVec4(clockBGParams, 0, radius, alpha);

        renderInst.setMegaStateFlags({
            attachmentsState: [
                {
                    channelWriteMask: GfxChannelWriteMask.AllChannels,
                    rgbBlendState: {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.SrcAlpha,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha
                    },
                    alphaBlendState: {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.SrcAlpha,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha
                    }
                }
            ],
            cullMode: GfxCullMode.None,
            depthCompare: GfxCompareMode.Always,
            depthWrite: false,
        });

        instList.submitRenderInst(renderInst);
    }
}
