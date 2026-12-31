import { ReadonlyMat4, ReadonlyVec4, vec3, vec4, mat4 } from "gl-matrix";
import { setAttachmentStateSimple } from "../gfx/helpers/GfxMegaStateDescriptorHelpers";
import { fillMatrix4x4, fillVec4v } from "../gfx/helpers/UniformBufferHelpers";
import { GfxDevice, GfxBufferUsage, GfxBufferFrequencyHint, GfxFormat, GfxVertexBufferFrequency, GfxBindingLayoutDescriptor, GfxTexFilterMode, GfxWrapMode, GfxMipFilterMode, GfxIndexBufferDescriptor, GfxVertexBufferDescriptor, GfxMegaStateDescriptor, GfxSamplerBinding, GfxBlendMode, GfxBlendFactor, GfxSamplerDescriptor, GfxTextureDimension, GfxTextureUsage, GfxCompareMode } from "../gfx/platform/GfxPlatform";
import { GfxInputLayout, GfxProgram, GfxTexture, GfxBuffer } from "../gfx/platform/GfxPlatformImpl";
import { GfxRenderHelper } from "../gfx/render/GfxRenderHelper";
import { ViewerRenderInput } from "../viewer";
import { SpyroGround, SpyroPortal, SpyroSky, SpyroGroundPart, SpyroGroundTriangle } from "./bin";
import { SpyroMobyInstance, SpyroMobyModel } from "./bin_moby";
import { GfxRendererLayer, GfxRenderInst, GfxRenderInstManager, makeSortKey, setSortKeyDepth } from "../gfx/render/GfxRenderInstManager";
import { GfxRenderCache } from "../gfx/render/GfxRenderCache";
import { createBufferFromData } from "../gfx/helpers/BufferHelpers";
import { SpyroTextureData, SpyroTexelClass } from "./texture";
import { SpyroPortalRenderer } from "./render_portal";
import { SpyroMobyRenderer } from "./render_moby";
import { SpyroShader, SpyroShaderFlags, getShaderFlags } from "./shader";
import { Destroyable } from "../SceneBase";
import { Camera, computeViewSpaceDepthFromWorldSpacePoint, computeViewMatrixSkybox } from "../Camera";
import { AABB } from "../Geometry";
import { SpyroBlendMode } from "./bin_texture";

interface GroundPass extends SpyroDrawPass {
    center: vec3 | null;
    bounds: AABB | null;
}

interface PartBounds {
    center: vec3;
    bounds: AABB;
}

interface DrawGroup {
    textureIndex: number | null;
    blendMode: SpyroBlendMode;
    isWater: boolean;
    partIndex: number | null;
    indices: number[];
}

export interface SpyroLevelData {
    ground: SpyroGround;
    textures: SpyroTextureData[];
    sky: SpyroSky;
    portals: SpyroPortal[];
    mobyInstances: SpyroMobyInstance[];
    mobyModels: Map<number, SpyroMobyModel>;
    sharedMobyModels: Map<number, SpyroMobyModel>;
    metalTexture: SpyroTextureData | null;
}

export interface SpyroDrawPass {
    program: GfxProgram;
    sortKey: number;
    megaState: Partial<GfxMegaStateDescriptor> | null;
    samplerBindings: GfxSamplerBinding[] | null;
    count: number;
    offset: number;
    blended: boolean;
}

const SORT_MAX_DEPTH = 0x40000;
const MEGA_STATE_BLEND: Partial<GfxMegaStateDescriptor>[] = [
    makeBlendMegaState(GfxBlendFactor.OneMinusSrcAlpha), // average
    makeBlendMegaState(GfxBlendFactor.One), // additive
    makeBlendMegaState(GfxBlendFactor.One), // subtractive (stub, same as additive)
    makeBlendMegaState(GfxBlendFactor.One) // quarter (stub, same as additive)
];
const MEGA_STATE_SKY: Partial<GfxMegaStateDescriptor> = { depthCompare: GfxCompareMode.Always, depthWrite: false };
const SAMPLER: GfxSamplerDescriptor = {
    minFilter: GfxTexFilterMode.Point,
    magFilter: GfxTexFilterMode.Point,
    mipFilter: GfxMipFilterMode.Nearest,
    wrapS: GfxWrapMode.Clamp,
    wrapT: GfxWrapMode.Clamp
};
const UV_NONE = [0, 0];
const BINDING_LAYOUTS: GfxBindingLayoutDescriptor[] = [{ numUniformBuffers: 1, numSamplers: 1 }];
const FADE_NONE = vec4.create();
const SCRATCH_POSITION = vec3.create();
const SCRATCH_VIEW = mat4.create();
const TILE_SCROLL_MAP: Record<number, Record<number, number[]>> = {
    1: {
        11: [23], 13: [31], 17: [1], 27: [31], 35: [51], 37: [35],
        49: [54], 55: [66], 59: [12], 63: [77], 67: [55], 69: [29],
        75: [5], 79: [24]
    },
    2: {
        16: [72], 20: [44], 36: [44], 38: [48], 44: [35], 48: [0],
        50: [2], 58: [0, 1, 2], 72: [12, 13]
    },
    3: {
        98: [93], 100: [97], 110: [2], 112: [6], 116: [80], 120: [1],
        124: [77], 138: [72], 152: [27], 156: [7], 158: [80], 170: [29]
    }
};

function makeBlendMegaState(blendDstFactor: GfxBlendFactor): Partial<GfxMegaStateDescriptor> {
    const megaState: Partial<GfxMegaStateDescriptor> = { depthWrite: false };
    setAttachmentStateSimple(megaState, { blendMode: GfxBlendMode.Add, blendSrcFactor: GfxBlendFactor.SrcAlpha, blendDstFactor });
    return megaState;
}

function getPartBounds(vertices: number[][]): PartBounds {
    const center = vec3.create();
    const bounds = new AABB();
    if (vertices.length === 0) {
        return { center, bounds };
    }
    const min = vec3.fromValues(Infinity, Infinity, Infinity);
    const max = vec3.fromValues(-Infinity, -Infinity, -Infinity);
    for (const v of vertices) {
        vec3.min(min, min, v as vec3);
        vec3.max(max, max, v as vec3);
    }
    vec3.lerp(center, min, max, 0.5);
    bounds.unionPoint(translatePositionToNoclip(min, min));
    bounds.unionPoint(translatePositionToNoclip(max, max));
    bounds.expandByExtent(bounds, [5, 5, 5]);
    return { center: translatePositionToNoclip(center, center), bounds };
}

function getGroup(groups: Map<string, DrawGroup>, partIndex: number | null, blendMode: SpyroBlendMode, textureIndex: number | null, isWater: boolean): number[] {
    const key = `${partIndex}_${textureIndex}_${isWater}_${blendMode}`;
    let group = groups.get(key);
    if (group === undefined) {
        group = { textureIndex, blendMode, isWater, partIndex, indices: [] };
        groups.set(key, group);
    }
    return group.indices;
}

export function translatePositionToNoclip(dst: vec3, p: ArrayLike<number>): vec3 {
    return vec3.set(dst, p[0], p[2], -p[1]); // convert from z-up to y-up
}

export function fillSceneParams(renderInst: GfxRenderInst, clip: ReadonlyMat4, time: number, fade: ReadonlyVec4 = FADE_NONE): void {
    let offs = renderInst.allocateUniformBuffer(SpyroShader.ub_SceneParams, 24);
    const d = renderInst.mapUniformBufferF32(SpyroShader.ub_SceneParams);
    // u_Clip (16)
    offs += fillMatrix4x4(d, offs, clip);
    // u_Fade (4)
    offs += fillVec4v(d, offs, fade);
    // u_Time (1)
    d[offs++] = time;
}

export function makeDrawPass(cache: GfxRenderCache, flags: SpyroShaderFlags, samplerBindings: GfxSamplerBinding[] | null, megaState: Partial<GfxMegaStateDescriptor> | null, count: number, offset: number): SpyroDrawPass {
    const blended = (flags & SpyroShaderFlags.BLENDED) !== 0;
    const layer = (flags & SpyroShaderFlags.ALPHA_TEST) ? GfxRendererLayer.OPAQUE + 1 : GfxRendererLayer.OPAQUE;
    return {
        program: cache.createProgram(new SpyroShader(flags)),
        sortKey: blended ? makeSortKey(GfxRendererLayer.TRANSLUCENT) : makeSortKey(layer, flags),
        megaState,
        samplerBindings,
        count,
        offset,
        blended
    };
}

export function submitDrawPass(renderInstManager: GfxRenderInstManager, pass: SpyroDrawPass, depth: number): void {
    const renderInst = renderInstManager.newRenderInst();
    renderInst.setGfxProgram(pass.program);
    if (pass.megaState !== null) {
        renderInst.setMegaStateFlags(pass.megaState);
    }
    renderInst.sortKey = pass.blended ? setSortKeyDepth(pass.sortKey, depth, SORT_MAX_DEPTH) : pass.sortKey;
    if (pass.samplerBindings !== null) {
        renderInst.setSamplerBindingsFromTextureMappings(pass.samplerBindings);
    }
    renderInst.setDrawCount(pass.count, pass.offset);
    renderInstManager.submitRenderInst(renderInst);
}

export function createIndexBuffer(device: GfxDevice, indices: ArrayLike<number>, format: GfxFormat): GfxIndexBufferDescriptor {
    const data = format === GfxFormat.U16_R ? new Uint16Array(indices.length + (indices.length & 1)) : new Uint32Array(indices.length);
    data.set(indices);
    return { buffer: createBufferFromData(device, GfxBufferUsage.Index, GfxBufferFrequencyHint.Static, data.buffer), byteOffset: 0 };
}

class GroundRenderer implements Destroyable {
    private buffers: SpyroBuffers;
    private passesHigh: GroundPass[];
    private passesLow: GroundPass[];

    constructor(private cache: GfxRenderCache, parts: SpyroGroundPart[], textures: SpyroTexture[], hiddenTriangles: Set<SpyroGroundTriangle>,
        sampler: GfxSamplerDescriptor, private megaStateBlend: Partial<GfxMegaStateDescriptor>[]) {
        // for now, all parts are combined into a single mesh
        const mesh = new SpyroMesh(true);
        const gfxSampler = cache.createSampler(sampler);
        const samplerBindings: GfxSamplerBinding[][] = textures.map((t) => [{ gfxTexture: t.gfxTexture, gfxSampler }]);
        const highBounds = parts.map((part) => getPartBounds(part.vertices));
        const lowBounds = parts.map((part) => getPartBounds(part.lowVertices));

        this.passesHigh = this.buildPasses(mesh, this.buildHighGroups(mesh, parts, textures, hiddenTriangles), textures, samplerBindings, highBounds);
        this.passesLow = this.buildPasses(mesh, this.buildLowGroups(mesh, parts), textures, samplerBindings, lowBounds);

        this.buffers = mesh.buildBuffers(cache);
    }

    private buildPasses(mesh: SpyroMesh, groups: DrawGroup[], textures: SpyroTexture[], samplerBindings: GfxSamplerBinding[][], partBounds: PartBounds[]): GroundPass[] {
        const indices = mesh.indices;
        return groups.map((group) => {
            const offset = indices.length;
            const count = group.indices.length;
            for (const i of group.indices) {
                indices.push(i);
            }
            const blended = group.partIndex !== null;
            let flags = blended ? SpyroShaderFlags.BLENDED : SpyroShaderFlags.NONE;
            let samplers: GfxSamplerBinding[] | null = null;
            if (group.textureIndex !== null) {
                flags = getShaderFlags(textures[group.textureIndex], group.blendMode, blended, group.isWater);
                samplers = samplerBindings[group.textureIndex];
            }
            if (group.partIndex === null) {
                return this.makePass(flags, samplers, count, offset, null);
            }
            const { center, bounds } = partBounds[group.partIndex];
            return this.makePass(flags, samplers, count, offset, this.megaStateBlend[group.blendMode], center, bounds);
        });
    }

    private buildHighGroups(mesh: SpyroMesh, parts: SpyroGroundPart[], textures: SpyroTexture[], hiddenTriangles: Set<SpyroGroundTriangle>): DrawGroup[] {
        // opaque triangles are grouped across all parts, blended triangles per part
        const groups = new Map<string, DrawGroup>();
        for (let partIndex = 0; partIndex < parts.length; partIndex++) {
            const part = parts[partIndex];
            for (const triangle of part.triangles) {
                if (hiddenTriangles.has(triangle)) {
                    continue;
                }
                const texture = triangle.textureIndex !== null ? textures[triangle.textureIndex] : null;
                const isOpaque = triangle.blendMode === SpyroBlendMode.OPAQUE;
                const opaqueGroup = (isOpaque || texture === null || texture.hasOpaqueTexels) ? getGroup(groups, null, triangle.blendMode, triangle.textureIndex, triangle.isWater) : null;
                const blendedGroup = (!isOpaque && texture !== null && texture.hasStpTexels) ? getGroup(groups, partIndex, triangle.blendMode, triangle.textureIndex, triangle.isWater) : null;
                for (let i = 0; i < 3; i++) {
                    const vi = triangle.vertices[i], ci = triangle.colors[i];
                    const index = mesh.addVertex(partIndex, vi, ci, part.vertices[vi], part.colors[ci], triangle.uvs[i]);
                    opaqueGroup?.push(index);
                    blendedGroup?.push(index);
                }
            }
        }
        return [...groups.values()];
    }

    private buildLowGroups(mesh: SpyroMesh, parts: SpyroGroundPart[]): DrawGroup[] {
        const groups = new Map<string, DrawGroup>();
        for (let partIndex = 0; partIndex < parts.length; partIndex++) {
            const part = parts[partIndex];
            for (const triangle of part.lowTriangles) {
                const isOpaque = triangle.blendMode === SpyroBlendMode.OPAQUE;
                const group = getGroup(groups, isOpaque ? null : partIndex, triangle.blendMode, null, false);
                for (let i = 0; i < 3; i++) {
                    const vi = triangle.vertices[i], ci = triangle.colors[i];
                    group.push(mesh.addVertex(parts.length + partIndex, vi, ci, part.lowVertices[vi], part.lowColors[ci]));
                }
            }
        }
        return [...groups.values()];
    }

    private makePass(flags: SpyroShaderFlags, samplerBindings: GfxSamplerBinding[] | null, count: number, offset: number, megaState: Partial<GfxMegaStateDescriptor> | null, center: vec3 | null = null, bounds: AABB | null = null): GroundPass {
        return { ...makeDrawPass(this.cache, flags, samplerBindings, megaState, count, offset), center, bounds };
    }

    public hasLowLOD(): boolean {
        return this.passesLow.length > 0;
    }

    public prepareToRender(renderInstManager: GfxRenderInstManager, camera: Camera, useLowLOD: boolean) {
        const template = renderInstManager.pushTemplate();
        this.buffers.setOnRenderInst(template);
        const passes = useLowLOD ? this.passesLow : this.passesHigh;
        for (const pass of passes) {
            if (pass.bounds !== null && !camera.frustum.contains(pass.bounds)) {
                continue;
            }
            submitDrawPass(renderInstManager, pass, pass.center !== null ? computeViewSpaceDepthFromWorldSpacePoint(camera.viewMatrix, pass.center) : 0);
        }
        renderInstManager.popTemplate();
    }

    public destroy(device: GfxDevice) {
        this.buffers.destroy(device);
    }
}

class SkyRenderer implements Destroyable {
    private program: GfxProgram;
    private buffers: SpyroSkyBuffers;

    constructor(cache: GfxRenderCache, sky: SpyroSky) {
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

export class SpyroTexture {
    public gfxTexture: GfxTexture;
    public hasOpaqueTexels: boolean;
    public hasStpTexels: boolean;
    public hasTransparentTexels: boolean;

    constructor(device: GfxDevice, data: SpyroTextureData, name: string, public isScrolling: boolean) {
        this.hasOpaqueTexels = (data.texelClass & SpyroTexelClass.OPAQUE) !== 0;
        this.hasStpTexels = (data.texelClass & SpyroTexelClass.STP) !== 0;
        this.hasTransparentTexels = (data.texelClass & SpyroTexelClass.TRANSPARENT) !== 0;

        this.gfxTexture = device.createTexture({
            width: data.width, height: data.height,
            numLevels: data.mips.length,
            pixelFormat: GfxFormat.U8_RGBA_NORM,
            usage: GfxTextureUsage.Sampled,
            dimension: GfxTextureDimension.n2D,
            depthOrArrayLayers: 1
        });
        device.setResourceName(this.gfxTexture, name);
        device.uploadTextureData(this.gfxTexture, 0, data.mips);
    }
}

export class SpyroBuffers implements Destroyable {
    constructor(private inputLayout: GfxInputLayout, private vertexBuffer: GfxVertexBufferDescriptor, private indexBuffer: GfxIndexBufferDescriptor) {
        
    }

    public setOnRenderInst(renderInst: GfxRenderInst): void {
        renderInst.setVertexInput(this.inputLayout, [this.vertexBuffer], this.indexBuffer);
    }

    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.vertexBuffer.buffer);
        device.destroyBuffer(this.indexBuffer.buffer);
    }
}

export class SpyroSkyBuffers implements Destroyable {
    private drawCount: number;
    private vertexBuffers: GfxVertexBufferDescriptor[];
    private indexBuffer: GfxIndexBufferDescriptor;
    private inputLayout: GfxInputLayout;

    constructor(cache: GfxRenderCache, mesh: SpyroSky) {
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

export class SpyroMesh {
    public indices: number[] = [];
    private positions: number[] = [];
    private colors: number[] = [];
    private uvs: number[] = [];
    private vertexMap = new Map<number, number>();
    private stride: number;

    constructor(private textured: boolean) {
        this.stride = this.textured ? 20 : 16;
    }

    public addVertex(partKey: number, vi: number, ci: number, v: number[], c: number[], uv: number[] = UV_NONE): number {
        const key = (((partKey * 1024 + vi) * 1024 + ci) * 2 + uv[0]) * 2 + uv[1];
        let index = this.vertexMap.get(key);
        if (index === undefined) {
            index = this.positions.length / 3;
            const p = translatePositionToNoclip(SCRATCH_POSITION, v);
            this.positions.push(p[0], p[1], p[2]);
            this.colors.push(c[0], c[1], c[2]);
            this.uvs.push(uv[0], uv[1]);
            this.vertexMap.set(key, index);
        }
        return index;
    }

    public buildBuffers(cache: GfxRenderCache): SpyroBuffers {
        // assumes data has already been added and ready to go
        const vertexCount = this.positions.length / 3;
        const indexBufferFormat = vertexCount <= 0x10000 ? GfxFormat.U16_R : GfxFormat.U32_R;
        const indexBuffer = createIndexBuffer(cache.device, this.indices, indexBufferFormat);

        let vertexBuffer: GfxVertexBufferDescriptor;
        const vData = new ArrayBuffer(vertexCount * this.stride);
        const f32 = new Float32Array(vData);
        const u8 = new Uint8Array(vData);
        for (let i = 0; i < vertexCount; i++) {
            const f = i * this.stride / 4;
            f32[f] = this.positions[i * 3];
            f32[f + 1] = this.positions[i * 3 + 1];
            f32[f + 2] = this.positions[i * 3 + 2];
            const b = i * this.stride + 12;
            u8[b] = this.colors[i * 3];
            u8[b + 1] = this.colors[i * 3 + 1];
            u8[b + 2] = this.colors[i * 3 + 2];
            u8[b + 3] = 255;
            if (this.textured) {
                u8[b + 4] = this.uvs[i * 2] * 255;
                u8[b + 5] = this.uvs[i * 2 + 1] * 255;
            }
        }
        vertexBuffer = { buffer: createBufferFromData(cache.device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, vData), byteOffset: 0 };

        let inputLayout: GfxInputLayout;
        const vertexAttributeDescriptors = [
            { location: 0, bufferIndex: 0, format: GfxFormat.F32_RGB, bufferByteOffset: 0 },
            { location: 1, bufferIndex: 0, format: GfxFormat.U8_RGBA_NORM, bufferByteOffset: 12 }
        ];
        if (this.textured) {
            vertexAttributeDescriptors.push({ location: 2, bufferIndex: 0, format: GfxFormat.U8_RG_NORM, bufferByteOffset: 16 });
        }
        inputLayout = cache.createInputLayout({ vertexAttributeDescriptors,
            vertexBufferDescriptors: [{ byteStride: this.stride, frequency: GfxVertexBufferFrequency.PerVertex }],
            indexBufferFormat
        });

        return new SpyroBuffers(inputLayout, vertexBuffer, indexBuffer);
    }
}

export class SpyroLevelRenderer implements Destroyable {
    public useLowLOD: boolean = false;
    public textures: SpyroTexture[];
    public mobyRenderer: SpyroMobyRenderer;
    public portalRenderer: SpyroPortalRenderer | null = null;
    private scrollSpeed: number;
    private groundRenderer: GroundRenderer;
    private skyRenderer: SkyRenderer;

    constructor(cache: GfxRenderCache, data: SpyroLevelData, gameNumber: number, id: number) {
        const scrolling = new Set(TILE_SCROLL_MAP[gameNumber][id] ?? []);
        this.textures = data.textures.map((texture, i) => new SpyroTexture(cache.device, texture, `tile_${i}`, scrolling.has(i)));

        // speed is hardcoded for now to roughly match appearance in game
        // it's also not constant throughout each game, so these are averages
        this.scrollSpeed = 0.001 * (gameNumber === 1 ? 2.6 : 1.6);

        if (data.portals.length > 0) {
            this.portalRenderer = new SpyroPortalRenderer(cache, data.ground, data.portals, this.textures, SAMPLER);
        }
        this.groundRenderer = new GroundRenderer(cache, data.ground.parts, this.textures, this.portalRenderer?.hiddenTriangles ?? new Set(), SAMPLER, MEGA_STATE_BLEND);
        this.skyRenderer = new SkyRenderer(cache, data.sky);
        this.mobyRenderer = new SpyroMobyRenderer(cache, data.mobyInstances, data.mobyModels, data.sharedMobyModels, data.metalTexture, SAMPLER, MEGA_STATE_BLEND);
    }

    public hasLowLOD(): boolean {
        return this.groundRenderer.hasLowLOD();
    }

    public prepareToRender(renderHelper: GfxRenderHelper, viewerInput: ViewerRenderInput) {
        const template = renderHelper.renderInstManager.pushTemplate();
        template.setBindingLayouts(BINDING_LAYOUTS);
        template.setUniformBuffer(renderHelper.uniformBuffer);
        fillSceneParams(template, viewerInput.camera.clipFromWorldMatrix, viewerInput.time * this.scrollSpeed);
 
        const ticks = viewerInput.time * 30 / 1000;
        this.skyRenderer.prepareToRender(renderHelper.renderInstManager, viewerInput);
        this.groundRenderer.prepareToRender(renderHelper.renderInstManager, viewerInput.camera, this.useLowLOD);
        this.portalRenderer?.prepareToRender(renderHelper.renderInstManager, viewerInput, ticks, this.useLowLOD);
        renderHelper.renderInstManager.popTemplate();

        this.mobyRenderer.prepareToRender(renderHelper, viewerInput, ticks);
    }

    public destroy(device: GfxDevice) {
        this.skyRenderer.destroy(device);
        this.portalRenderer?.destroy(device);
        this.mobyRenderer.destroy(device);
        this.groundRenderer.destroy(device);
        for (const t of this.textures) {
            device.destroyTexture(t.gfxTexture);
        }
    }
}
