import { mat4, vec3, vec4 } from "gl-matrix";
import { Camera, computeViewSpaceDepthFromWorldSpacePoint } from "../Camera";
import { AABB } from "../Geometry";
import { createBufferFromData } from "../gfx/helpers/BufferHelpers";
import { fillMatrix4x4, fillVec3v, fillVec4v } from "../gfx/helpers/UniformBufferHelpers";
import { GfxBindingLayoutDescriptor, GfxBuffer, GfxBufferFrequencyHint, GfxBufferUsage, GfxCullMode, GfxDevice, GfxFormat, GfxFrontFaceMode, GfxIndexBufferDescriptor, GfxMegaStateDescriptor, GfxSamplerBinding, GfxVertexBufferFrequency, GfxWrapMode } from "../gfx/platform/GfxPlatform";
import { GfxInputLayout, GfxProgram } from "../gfx/platform/GfxPlatformImpl";
import { GfxRenderCache } from "../gfx/render/GfxRenderCache";
import { GfxRenderHelper } from "../gfx/render/GfxRenderHelper";
import { GfxRenderInst, GfxRenderInstManager, setSortKeyDepth } from "../gfx/render/GfxRenderInstManager";
import { getMatrixAxisX, getMatrixAxisY, getMatrixTranslation, transformVec3Mat4w0 } from "../MathHelpers";
import { ViewerRenderInput } from "../viewer";
import { SpyroMobyAnimation, SPYRO_MOBY_ATTR_STRIDE, SpyroMobyDrawGroup, SpyroMobyFrame, SpyroMobyInstance, SpyroMobyMesh, SpyroMobyModel } from "./bin_moby";
import { fillSpyroSceneParams, getSpyroPosInNCSpace, getSpyroShaderFlags, getSpyroSortKey, SPYRO_MEGA_STATE_BLEND, SPYRO_MOBY_POS_SCALE, SpyroShader, SpyroShaderFlags, SPYRO_SORT_MAX_DEPTH, SPYRO_SAMPLER } from "./render";
import { SpyroBlendMode, SpyroTexture, SpyroTextureData } from "./texture";

// Credit to https://github.com/TheMobyCollective/spyro-1 for most of the moby logic

interface DrawPass {
    program: GfxProgram;
    sortKey: number;
    megaState: Partial<GfxMegaStateDescriptor>;
    samplerBindings: GfxSamplerBinding[] | null;
    count: number;
    offset: number;
    blended: boolean;
}

const enum ShinyMode {
    NONE = -1,
    SPECULAR = 0,
    METAL = 1,
    METAL_POLAR = 2
}

interface MobyDraw {
    model: MobyModelRenderer;
    shinyMode: ShinyMode;
    shinyColor: vec4;
    metalPhase: number;
    animation: SpyroMobyAnimation;
    startFrame: number;
    modelMatrix: mat4;
    position: vec3;
    bounds: AABB;
}

const BINDING_LAYOUTS: GfxBindingLayoutDescriptor[] = [{ numUniformBuffers: 2, numSamplers: 1 }];
const MEGA_STATE_OPAQUE: Partial<GfxMegaStateDescriptor> = { cullMode: GfxCullMode.Back, frontFace: GfxFrontFaceMode.CCW };
const MEGA_STATE_BLEND = SPYRO_MEGA_STATE_BLEND.map((megaState) => ({ ...megaState, ...MEGA_STATE_OPAQUE }));
const MEGA_STATE_SPRITE: Partial<GfxMegaStateDescriptor> = { cullMode: GfxCullMode.None };
const MEGA_STATE_SPRITE_BLEND = SPYRO_MEGA_STATE_BLEND.map((megaState) => ({ ...megaState, ...MEGA_STATE_SPRITE }));
const POSITION_STRIDE = 12;
const SPRITE_ASPECT = 512 / 320;
const SCRATCH_RIGHT = vec3.create();
const SCRATCH_UP = vec3.create();
const SCRATCH_CAMERA = vec3.create();
const SCRATCH_DIR = vec3.create();
const SPECULAR_LIGHT = vec3.fromValues(-2517 / 4096, 2848 / 4096, 2458 / 4096);
const METAL_SAMPLER = { ...SPYRO_SAMPLER, wrapS: GfxWrapMode.Repeat };
const TICKS_PER_SECOND = 30;
const FRAME_PROGRESS = 64;

class MobyMeshBuffers {
    private positionBuffer: GfxBuffer;
    private attributeBuffer: GfxBuffer;
    private indexBuffer: GfxIndexBufferDescriptor;
    private inputLayout: GfxInputLayout;

    constructor(cache: GfxRenderCache, private mesh: SpyroMobyMesh) {
        const device = cache.device;
        const positions = new Float32Array(mesh.positions.length * mesh.cornerCount * 3);
        mesh.positions.forEach((p, i) => positions.set(p, i * mesh.cornerCount * 3));
        this.positionBuffer = createBufferFromData(device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, positions.buffer);

        const attributes = new Uint8Array(mesh.variants.length * mesh.cornerCount * SPYRO_MOBY_ATTR_STRIDE);
        mesh.variants.forEach((v, i) => attributes.set(v.attributes, i * mesh.cornerCount * SPYRO_MOBY_ATTR_STRIDE));
        this.attributeBuffer = createBufferFromData(device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, attributes.buffer);

        const indexBufferFormat = mesh.cornerCount <= 0x10000 ? GfxFormat.U16_R : GfxFormat.U32_R;
        let indices: Uint16Array | Uint32Array;
        if (indexBufferFormat === GfxFormat.U16_R) {
            indices = new Uint16Array(mesh.indices.length + (mesh.indices.length & 1));
            indices.set(mesh.indices);
        } else {
            indices = new Uint32Array(mesh.indices);
        }
        this.indexBuffer = { buffer: createBufferFromData(device, GfxBufferUsage.Index, GfxBufferFrequencyHint.Static, indices.buffer), byteOffset: 0 };

        this.inputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                { location: 0, bufferIndex: 0, format: GfxFormat.F32_RGB, bufferByteOffset: 0 },
                { location: 1, bufferIndex: 1, format: GfxFormat.U8_RGBA_NORM, bufferByteOffset: 0 },
                { location: 2, bufferIndex: 1, format: GfxFormat.U16_RG_NORM, bufferByteOffset: 4 },
                { location: 3, bufferIndex: 2, format: GfxFormat.F32_RGB, bufferByteOffset: 0 },
                { location: 4, bufferIndex: 1, format: GfxFormat.S16_RG, bufferByteOffset: 8 }
            ],
            vertexBufferDescriptors: [
                { byteStride: POSITION_STRIDE, frequency: GfxVertexBufferFrequency.PerVertex },
                { byteStride: SPYRO_MOBY_ATTR_STRIDE, frequency: GfxVertexBufferFrequency.PerVertex },
                { byteStride: POSITION_STRIDE, frequency: GfxVertexBufferFrequency.PerVertex }
            ],
            indexBufferFormat
        });
    }

    public setOnRenderInst(renderInst: GfxRenderInst, frame: SpyroMobyFrame, next: SpyroMobyFrame): void {
        const cornerCount = this.mesh.cornerCount;
        renderInst.setVertexInput(this.inputLayout, [
            { buffer: this.positionBuffer, byteOffset: frame.positionIndex * cornerCount * POSITION_STRIDE },
            { buffer: this.attributeBuffer, byteOffset: frame.attributeIndex * cornerCount * SPYRO_MOBY_ATTR_STRIDE },
            { buffer: this.positionBuffer, byteOffset: next.positionIndex * cornerCount * POSITION_STRIDE }
        ], this.indexBuffer);
    }

    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.positionBuffer);
        device.destroyBuffer(this.attributeBuffer);
        device.destroyBuffer(this.indexBuffer.buffer);
    }
}

function getMeshBounds(mesh: SpyroMobyMesh): AABB {
    const bounds = new AABB();
    for (const positions of mesh.positions) {
        for (let i = 0; i < positions.length; i += 3) {
            bounds.unionPoint(positions.subarray(i, i + 3));
        }
    }
    let spriteRadius = 0;
    for (const variant of mesh.variants) {
        const offsets = new Int16Array(variant.attributes.buffer, variant.attributes.byteOffset, variant.attributes.byteLength / 2);
        for (let i = 4; i < offsets.length; i += SPYRO_MOBY_ATTR_STRIDE / 2) {
            spriteRadius = Math.max(spriteRadius, Math.hypot(offsets[i], offsets[i + 1] * SPRITE_ASPECT));
        }
    }
    bounds.expandByExtent(bounds, [spriteRadius, spriteRadius, spriteRadius]);
    return bounds;
}

function getShinyMode(instance: SpyroMobyInstance, hasMetal: boolean): ShinyMode {
    if (!instance.shiny || instance.specMetalType > ShinyMode.METAL_POLAR) {
        return ShinyMode.NONE;
    }
    if (instance.specMetalType !== ShinyMode.SPECULAR && !hasMetal) {
        return ShinyMode.NONE;
    }
    return instance.specMetalType;
}

function getSpecularColor(w: number): vec4 {
    return vec4.fromValues(((w >> 10) & 0xFF) / 255, ((w >> 4) & 0xFF) / 255, ((w << 2) & 0xFC) / 255, 4 * ((w >> 18) & 63) / 255);
}

function getMetalPhase(draw: MobyDraw, cameraPos: vec3, depth: number): number {
    vec3.sub(SCRATCH_DIR, draw.position, cameraPos);
    const yaw = Math.atan2(-SCRATCH_DIR[2], SCRATCH_DIR[0]) / (Math.PI * 2) * 512;
    const phase = Math.abs(depth) / SPYRO_MOBY_POS_SCALE / 64 + draw.metalPhase + yaw;
    return ((phase % 256) + 256) % 256;
}

class MobyModelRenderer {
    public texture: SpyroTexture | null = null;
    public bounds: AABB[];
    private samplerBindings: GfxSamplerBinding[] | null = null;
    private meshes: (MobyMeshBuffers | null)[];
    private passes = new Map<ShinyMode, DrawPass[][][]>();

    constructor(cache: GfxRenderCache, private model: SpyroMobyModel, private getProgram: (flags: SpyroShaderFlags) => GfxProgram, private metalSamplerBindings: GfxSamplerBinding[] | null) {
        if (model.texture !== null) {
            this.texture = new SpyroTexture(cache.device, model.texture, `moby_${model.classId}`, false);
            this.samplerBindings = [{ gfxTexture: this.texture.gfxTexture, gfxSampler: cache.createSampler(SPYRO_SAMPLER) }];
        }
        this.meshes = model.meshes.map((mesh) => mesh.indices.length > 0 ? new MobyMeshBuffers(cache, mesh) : null);
        this.bounds = model.meshes.map((mesh) => getMeshBounds(mesh));
    }

    private getPasses(mode: ShinyMode): DrawPass[][][] {
        let passes = this.passes.get(mode);
        if (passes === undefined) {
            passes = this.model.meshes.map((mesh) => mesh.variants.map((variant) => variant.groups.flatMap((group) => this.buildPasses(group, mode))));
            this.passes.set(mode, passes);
        }
        return passes;
    }

    private buildPasses(group: SpyroMobyDrawGroup, mode: ShinyMode): DrawPass[] {
        if (!group.shiny || mode === ShinyMode.NONE) {
            return this.buildTexturedPasses(group, SpyroShaderFlags.NONE);
        }
        if (mode === ShinyMode.SPECULAR) {
            return this.buildTexturedPasses(group, SpyroShaderFlags.SPECULAR | (group.back ? SpyroShaderFlags.SPECULAR_BACK : SpyroShaderFlags.NONE));
        }
        const flags = SpyroShaderFlags.TEXTURED | SpyroShaderFlags.METAL | (mode === ShinyMode.METAL_POLAR ? SpyroShaderFlags.METAL_POLAR : SpyroShaderFlags.NONE);
        return [this.makePass(flags, this.metalSamplerBindings, group, MEGA_STATE_OPAQUE)];
    }

    private buildTexturedPasses(group: SpyroMobyDrawGroup, shinyFlags: SpyroShaderFlags): DrawPass[] {
        const texture = this.texture;
        const samplers = this.samplerBindings;
        const megaState = group.sprite ? MEGA_STATE_SPRITE : MEGA_STATE_OPAQUE;
        const megaStateBlend = group.sprite ? MEGA_STATE_SPRITE_BLEND : MEGA_STATE_BLEND;
        if (!group.textured || texture === null) {
            return [this.makePass(shinyFlags, null, group, megaState)];
        }
        const isOpaque = group.blendMode === SpyroBlendMode.OPAQUE;
        const passes: DrawPass[] = [];
        if (isOpaque || texture.hasOpaqueTexels) {
            passes.push(this.makePass(shinyFlags | getSpyroShaderFlags(texture, group.blendMode, false, false), samplers, group, megaState));
        }
        if (!isOpaque && texture.hasStpTexels) {
            passes.push(this.makePass(shinyFlags | getSpyroShaderFlags(texture, group.blendMode, true, false), samplers, group, megaStateBlend[group.blendMode]));
        }
        return passes;
    }

    private makePass(flags: SpyroShaderFlags, samplerBindings: GfxSamplerBinding[] | null, group: SpyroMobyDrawGroup, megaState: Partial<GfxMegaStateDescriptor>): DrawPass {
        flags |= SpyroShaderFlags.MOBY;
        if (group.sprite) {
            flags |= SpyroShaderFlags.SPRITE;
        }
        return {
            program: this.getProgram(flags),
            sortKey: getSpyroSortKey(flags),
            megaState,
            samplerBindings,
            count: group.count,
            offset: group.offset,
            blended: (flags & SpyroShaderFlags.BLENDED) !== 0
        };
    }

    public prepareToRender(renderInstManager: GfxRenderInstManager, camera: Camera, draw: MobyDraw, ticks: number, light: vec3): void {
        const anim = draw.animation;
        const buffers = this.meshes[anim.meshIndex];
        if (buffers === null) {
            return;
        }

        const progress = ticks * anim.progressPerTick + draw.startFrame * FRAME_PROGRESS;
        const frameIndex = Math.floor(progress / FRAME_PROGRESS) % anim.frames.length;
        const frame = anim.frames[frameIndex];
        const next = anim.frames[(frameIndex + 1) % anim.frames.length];

        const template = renderInstManager.pushTemplate();
        let offs = template.allocateUniformBuffer(SpyroShader.ub_DrawParams, 38);
        const d = template.mapUniformBufferF32(SpyroShader.ub_DrawParams);
        // u_Model (16)
        offs += fillMatrix4x4(d, offs, draw.modelMatrix);
        // u_SpriteRight (4)
        getMatrixAxisX(SCRATCH_RIGHT, camera.worldMatrix);
        offs += fillVec3v(d, offs, vec3.scale(SCRATCH_RIGHT, SCRATCH_RIGHT, anim.scale));
        // u_SpriteUp (4)
        getMatrixAxisY(SCRATCH_UP, camera.worldMatrix);
        offs += fillVec3v(d, offs, vec3.scale(SCRATCH_UP, SCRATCH_UP, anim.scale * SPRITE_ASPECT));
        // u_ShinyColor (4)
        offs += fillVec4v(d, offs, draw.shinyColor);
        // u_ShinyLight (4)
        offs += fillVec3v(d, offs, light);
        // u_CameraPos (4)
        getMatrixTranslation(SCRATCH_CAMERA, camera.worldMatrix);
        offs += fillVec3v(d, offs, SCRATCH_CAMERA);
        // u_Blend (1)
        d[offs++] = (progress % FRAME_PROGRESS) / FRAME_PROGRESS;
        const depth = computeViewSpaceDepthFromWorldSpacePoint(camera.viewMatrix, draw.position);
        // u_MetalPhase (1)
        d[offs++] = draw.shinyMode === ShinyMode.METAL || draw.shinyMode === ShinyMode.METAL_POLAR ? getMetalPhase(draw, SCRATCH_CAMERA, depth) : 0;
        buffers.setOnRenderInst(template, frame, next);

        for (const pass of this.getPasses(draw.shinyMode)[anim.meshIndex][frame.attributeIndex]) {
            const renderInst = renderInstManager.newRenderInst();
            renderInst.setGfxProgram(pass.program);
            renderInst.setMegaStateFlags(pass.megaState);
            renderInst.sortKey = pass.blended ? setSortKeyDepth(pass.sortKey, depth, SPYRO_SORT_MAX_DEPTH) : pass.sortKey;
            if (pass.samplerBindings !== null) {
                renderInst.setSamplerBindingsFromTextureMappings(pass.samplerBindings);
            }
            renderInst.setDrawCount(pass.count, pass.offset);
            renderInstManager.submitRenderInst(renderInst);
        }
        renderInstManager.popTemplate();
    }

    public destroy(device: GfxDevice): void {
        for (const mesh of this.meshes) {
            mesh?.destroy(device);
        }
        if (this.texture !== null) {
            device.destroyTexture(this.texture.gfxTexture);
        }
    }
}

export class SpyroMobyRenderer {
    public visible: boolean = true;
    public textures: SpyroTexture[] = [];
    private models = new Map<number, MobyModelRenderer>();
    private programs = new Map<SpyroShaderFlags, GfxProgram>();
    private draws: MobyDraw[] = [];
    private modelInstances = new Set<SpyroMobyInstance>();
    private metalTexture: SpyroTexture | null = null;
    private metalSamplerBindings: GfxSamplerBinding[] | null = null;
    private light = vec3.create();

    constructor(private cache: GfxRenderCache, instances: SpyroMobyInstance[], levelModels: Map<number, SpyroMobyModel>, sharedModels: Map<number, SpyroMobyModel>, metalTexture: SpyroTextureData | null) {
        if (metalTexture !== null) {
            this.metalTexture = new SpyroTexture(cache.device, metalTexture, "metal", false);
            this.metalSamplerBindings = [{ gfxTexture: this.metalTexture.gfxTexture, gfxSampler: cache.createSampler(METAL_SAMPLER) }];
            this.textures.push(this.metalTexture);
        }
        for (const instance of instances) {
            const model = levelModels.get(instance.classId) ?? sharedModels.get(instance.classId);
            const anim = model?.animations[instance.animation];
            if (model === undefined || anim === undefined || anim === null || anim.frames.length === 0) {
                continue;
            }

            let renderer = this.models.get(instance.classId);
            if (renderer === undefined) {
                renderer = new MobyModelRenderer(cache, model, (flags) => this.getProgram(flags), this.metalSamplerBindings);
                this.models.set(instance.classId, renderer);
                if (renderer.texture !== null) {
                    this.textures.push(renderer.texture);
                }
            }

            const position = getSpyroPosInNCSpace(vec3.create(), instance.x * SPYRO_MOBY_POS_SCALE, instance.y * SPYRO_MOBY_POS_SCALE, instance.z * SPYRO_MOBY_POS_SCALE);
            const modelMatrix = mat4.fromTranslation(mat4.create(), position);
            mat4.rotateY(modelMatrix, modelMatrix, (instance.yaw - 64) / 256 * Math.PI * 2);
            mat4.scale(modelMatrix, modelMatrix, [anim.scale, anim.scale, anim.scale]);
            const bounds = new AABB();
            bounds.transform(renderer.bounds[anim.meshIndex], modelMatrix);
            const shinyMode = getShinyMode(instance, metalTexture !== null);
            const shinyColor = shinyMode === ShinyMode.SPECULAR ? getSpecularColor(instance.specMetalColor) : vec4.create();
            this.draws.push({ model: renderer, shinyMode, shinyColor, metalPhase: instance.specMetalColor & 0x1FF, animation: anim, startFrame: instance.frame % anim.frames.length, modelMatrix, position, bounds });
            this.modelInstances.add(instance);
        }
    }

    public hasModel(instance: SpyroMobyInstance): boolean {
        return this.modelInstances.has(instance);
    }

    public get hasMobys(): boolean {
        return this.draws.length > 0;
    }

    private getProgram(flags: SpyroShaderFlags): GfxProgram {
        let program = this.programs.get(flags);
        if (program === undefined) {
            program = this.cache.createProgram(new SpyroShader(flags));
            this.programs.set(flags, program);
        }
        return program;
    }

    public prepareToRender(renderHelper: GfxRenderHelper, viewerInput: ViewerRenderInput): void {
        if (!this.visible) {
            return;
        }
        const renderInstManager = renderHelper.renderInstManager;
        const template = renderInstManager.pushTemplate();
        template.setBindingLayouts(BINDING_LAYOUTS);
        template.setUniformBuffer(renderHelper.uniformBuffer);
        fillSpyroSceneParams(template, viewerInput, 0);
        const ticks = viewerInput.time * TICKS_PER_SECOND / 1000;
        transformVec3Mat4w0(this.light, viewerInput.camera.worldMatrix, SPECULAR_LIGHT);
        for (const draw of this.draws) {
            if (!viewerInput.camera.frustum.contains(draw.bounds)) {
                continue;
            }
            draw.model.prepareToRender(renderInstManager, viewerInput.camera, draw, ticks, this.light);
        }
        renderInstManager.popTemplate();
    }

    public destroy(device: GfxDevice): void {
        for (const model of this.models.values()) {
            model.destroy(device);
        }
        if (this.metalTexture !== null) {
            device.destroyTexture(this.metalTexture.gfxTexture);
        }
    }
}
