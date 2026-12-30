import { mat4, ReadonlyMat4, ReadonlyVec4 } from "gl-matrix";
import { computeViewMatrixSkybox } from "../../Camera";
import { createBufferFromData } from "../../gfx/helpers/BufferHelpers";
import { GfxBufferFrequencyHint, GfxBufferUsage, GfxCompareMode, GfxDevice, GfxFormat, GfxIndexBufferDescriptor, GfxMegaStateDescriptor, GfxVertexBufferDescriptor, GfxVertexBufferFrequency } from "../../gfx/platform/GfxPlatform";
import { GfxBuffer, GfxInputLayout, GfxProgram } from "../../gfx/platform/GfxPlatformImpl";
import { GfxRenderCache } from "../../gfx/render/GfxRenderCache";
import { GfxRendererLayer, GfxRenderInst, GfxRenderInstManager, makeSortKey } from "../../gfx/render/GfxRenderInstManager";
import { ViewerRenderInput } from "../../viewer";
import { createIndexBuffer, fillSceneParams } from "../render";
import { SpyroShader, SpyroShaderFlags } from "../shader";
import { SpyroSkyMesh } from "../bin/sky";

const MEGA_STATE_SKY: Partial<GfxMegaStateDescriptor> = { depthCompare: GfxCompareMode.Always, depthWrite: false };
const SCRATCH_VIEW = mat4.create();

export class SpyroSkyBuffers {
    private drawCount: number;
    private vertexBuffers: GfxVertexBufferDescriptor[];
    private indexBuffer: GfxIndexBufferDescriptor;
    private inputLayout: GfxInputLayout;

    constructor(cache: GfxRenderCache, mesh: SpyroSkyMesh) {
        const device = cache.device;
        const vertexCount = mesh.positions.length / 3;
        const colors = new Uint8Array(vertexCount * 4).fill(255);
        for (let i = 0; i < vertexCount; i++) {
            colors.set(mesh.colors.subarray(i * 3, i * 3 + 3), i * 4);
        }
        const buffers: GfxBuffer[] = [mesh.positions, colors].map((data) => createBufferFromData(device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, data.buffer));
        this.vertexBuffers = buffers.map((buffer) => ({ buffer, byteOffset: 0 }));
        const indexBufferFormat = vertexCount <= 0x10000 ? GfxFormat.U16_R : GfxFormat.U32_R;
        this.indexBuffer = createIndexBuffer(device, mesh.indices, indexBufferFormat);
        this.drawCount = mesh.indices.length;
        this.inputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                { location: 0, bufferIndex: 0, format: GfxFormat.F32_RGB, bufferByteOffset: 0 },
                { location: 1, bufferIndex: 1, format: GfxFormat.U8_RGBA_NORM, bufferByteOffset: 0 }
            ],
            vertexBufferDescriptors: [
                { byteStride: 12, frequency: GfxVertexBufferFrequency.PerVertex },
                { byteStride: 4, frequency: GfxVertexBufferFrequency.PerVertex }
            ],
            indexBufferFormat
        });
    }

    public setOnRenderInst(renderInst: GfxRenderInst, clip: ReadonlyMat4, fade?: ReadonlyVec4): void {
        fillSceneParams(renderInst, clip, 0, fade);
        renderInst.setVertexInput(this.inputLayout, this.vertexBuffers, this.indexBuffer);
        renderInst.setDrawCount(this.drawCount);
    }

    public destroy(device: GfxDevice): void {
        for (const descriptor of this.vertexBuffers) {
            device.destroyBuffer(descriptor.buffer);
        }
        device.destroyBuffer(this.indexBuffer.buffer);
    }
}

export class SpyroSkyRenderer {
    private program: GfxProgram;
    private buffers: SpyroSkyBuffers;

    constructor(cache: GfxRenderCache, sky: SpyroSkyMesh) {
        this.program = cache.createProgram(new SpyroShader(SpyroShaderFlags.NONE));
        this.buffers = new SpyroSkyBuffers(cache, sky);
    }

    public prepareToRender(renderInstManager: GfxRenderInstManager, viewerInput: ViewerRenderInput): void {
        const renderInst = renderInstManager.newRenderInst();
        renderInst.setGfxProgram(this.program);
        renderInst.setMegaStateFlags(MEGA_STATE_SKY);
        renderInst.sortKey = makeSortKey(GfxRendererLayer.BACKGROUND);
        computeViewMatrixSkybox(SCRATCH_VIEW, viewerInput.camera);
        mat4.mul(SCRATCH_VIEW, viewerInput.camera.projectionMatrix, SCRATCH_VIEW);
        this.buffers.setOnRenderInst(renderInst, SCRATCH_VIEW);
        renderInstManager.submitRenderInst(renderInst);
    }

    public destroy(device: GfxDevice): void {
        this.buffers.destroy(device);
    }
}
