import { mat4, ReadonlyMat4, vec3, vec4 } from "gl-matrix";
import { computeViewSpaceDepthFromWorldSpacePoint } from "../Camera";
import { AABB } from "../Geometry";
import { createBufferFromData } from "../gfx/helpers/BufferHelpers";
import { fillMatrix4x4, fillVec3v, fillVec4v } from "../gfx/helpers/UniformBufferHelpers";
import { GfxBindingLayoutDescriptor, GfxBuffer, GfxBufferFrequencyHint, GfxBufferUsage, GfxCullMode, GfxDevice, GfxFormat, GfxFrontFaceMode, GfxIndexBufferDescriptor, GfxMegaStateDescriptor, GfxSampler, GfxSamplerBinding, GfxSamplerDescriptor, GfxVertexBufferFrequency, GfxWrapMode } from "../gfx/platform/GfxPlatform";
import { GfxInputLayout } from "../gfx/platform/GfxPlatformImpl";
import { GfxRenderCache } from "../gfx/render/GfxRenderCache";
import { GfxRenderHelper } from "../gfx/render/GfxRenderHelper";
import { GfxRenderInst, GfxRenderInstManager } from "../gfx/render/GfxRenderInstManager";
import { getMatrixAxisX, getMatrixAxisY, getMatrixTranslation, transformVec3Mat4w0 } from "../MathHelpers";
import { ViewerRenderInput } from "../viewer";
import { SpyroMobyAnimation, SPYRO_MOBY_ATTR_STRIDE, SpyroMobyDrawGroup, SpyroMobyFrame, SpyroMobyInstance, SpyroMobyMesh, SpyroMobyModel } from "./bin_moby";
import { createSpyroIndexBuffer, fillSpyroSceneParams, getSpyroIndexFormat, makeSpyroDrawPass, submitSpyroDrawPass, translateSpyroPositionToNoclip, SpyroDrawPass } from "./render";
import { getSpyroShaderFlags, SpyroShader, SpyroShaderFlags } from "./shader";
import { SpyroBlendMode, SpyroTexture, SpyroTextureData } from "./texture";

const enum ShinyMode {
    NONE = -1,
    SPECULAR = 0,
    METAL = 1,
    METAL_POLAR = 2
}

const BINDING_LAYOUTS: GfxBindingLayoutDescriptor[] = [{ numUniformBuffers: 3, numSamplers: 1 }];
const MEGA_STATE_OPAQUE: Partial<GfxMegaStateDescriptor> = { cullMode: GfxCullMode.Back, frontFace: GfxFrontFaceMode.CCW };
const MEGA_STATE_SPRITE: Partial<GfxMegaStateDescriptor> = { cullMode: GfxCullMode.None };
const POSITION_STRIDE = 12;
const SPRITE_ASPECT = 512 / 320;
const SCRATCH_AXIS = vec3.create();
const SCRATCH_DIR = vec3.create();
const SPECULAR_LIGHT = vec3.fromValues(-2517 / 4096, 2848 / 4096, 2458 / 4096);
const FRAME_PROGRESS = 64;

interface MobyDraw {
    buffers: MobyMeshBuffers;
    passes: SpyroDrawPass[][];
    shinyMode: ShinyMode;
    shinyColor: vec4;
    metalPhase: number;
    animation: SpyroMobyAnimation;
    startFrame: number;
    modelMatrix: mat4;
    position: vec3;
    bounds: AABB;
}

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

        const indexBufferFormat = getSpyroIndexFormat(mesh.cornerCount);
        this.indexBuffer = createSpyroIndexBuffer(device, mesh.indices, indexBufferFormat);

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
            { buffer: this.attributeBuffer, byteOffset: frame.variantIndex * cornerCount * SPYRO_MOBY_ATTR_STRIDE },
            { buffer: this.positionBuffer, byteOffset: next.positionIndex * cornerCount * POSITION_STRIDE }
        ], this.indexBuffer);
    }

    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.positionBuffer);
        device.destroyBuffer(this.attributeBuffer);
        device.destroyBuffer(this.indexBuffer.buffer);
    }
}

class MobyModelRenderer {
    public texture: SpyroTexture | null = null;
    public bounds: AABB[];
    private samplerBindings: GfxSamplerBinding[] | null = null;
    public meshes: (MobyMeshBuffers | null)[];
    private passes = new Map<ShinyMode, SpyroDrawPass[][][]>();

    constructor(private cache: GfxRenderCache, private model: SpyroMobyModel, gfxSampler: GfxSampler,
                private metalSamplerBindings: GfxSamplerBinding[] | null, private megaStateBlend: Partial<GfxMegaStateDescriptor>[], private megaStateSpriteBlend: Partial<GfxMegaStateDescriptor>[]) {
        if (model.texture !== null) {
            this.texture = new SpyroTexture(cache.device, model.texture, `moby_${model.classId}`, false);
            this.samplerBindings = [{ gfxTexture: this.texture.gfxTexture, gfxSampler }];
        }
        this.meshes = model.meshes.map((mesh) => mesh.indices.length > 0 ? new MobyMeshBuffers(cache, mesh) : null);
        this.bounds = model.meshes.map((mesh) => {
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
        });
    }

    public getPasses(mode: ShinyMode): SpyroDrawPass[][][] {
        let passes = this.passes.get(mode);
        if (passes === undefined) {
            passes = this.model.meshes.map((mesh) => mesh.variants.map((variant) => variant.groups.flatMap((group) => {
                if (!group.shiny || mode === ShinyMode.NONE) {
                    return this.buildTexturedPasses(group, SpyroShaderFlags.NONE);
                }
                if (mode === ShinyMode.SPECULAR) {
                    return this.buildTexturedPasses(group, SpyroShaderFlags.SPECULAR | (group.back ? SpyroShaderFlags.SPECULAR_BACK : SpyroShaderFlags.NONE));
                }
                const flags = SpyroShaderFlags.TEXTURED | SpyroShaderFlags.METAL | (mode === ShinyMode.METAL_POLAR ? SpyroShaderFlags.METAL_POLAR : SpyroShaderFlags.NONE);
                return [this.makePass(flags, this.metalSamplerBindings, group, MEGA_STATE_OPAQUE)];
            })));
            this.passes.set(mode, passes);
        }
        return passes;
    }

    private buildTexturedPasses(group: SpyroMobyDrawGroup, shinyFlags: SpyroShaderFlags): SpyroDrawPass[] {
        const texture = this.texture;
        const samplers = this.samplerBindings;
        const megaState = group.sprite ? MEGA_STATE_SPRITE : MEGA_STATE_OPAQUE;
        const megaStateBlend = group.sprite ? this.megaStateSpriteBlend : this.megaStateBlend;
        if (!group.textured || texture === null) {
            return [this.makePass(shinyFlags, null, group, megaState)];
        }
        const isOpaque = group.blendMode === SpyroBlendMode.OPAQUE;
        const passes: SpyroDrawPass[] = [];
        if (isOpaque || texture.hasOpaqueTexels) {
            passes.push(this.makePass(shinyFlags | getSpyroShaderFlags(texture, group.blendMode, false, false), samplers, group, megaState));
        }
        if (!isOpaque && texture.hasStpTexels) {
            passes.push(this.makePass(shinyFlags | getSpyroShaderFlags(texture, group.blendMode, true, false), samplers, group, megaStateBlend[group.blendMode]));
        }
        return passes;
    }

    private makePass(flags: SpyroShaderFlags, samplerBindings: GfxSamplerBinding[] | null, group: SpyroMobyDrawGroup, megaState: Partial<GfxMegaStateDescriptor>): SpyroDrawPass {
        flags |= SpyroShaderFlags.MOBY;
        if (group.sprite) {
            flags |= SpyroShaderFlags.SPRITE;
        }
        return makeSpyroDrawPass(this.cache, flags, samplerBindings, megaState, group.count, group.offset);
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
    private draws: MobyDraw[] = [];
    private metalTexture: SpyroTexture | null = null;
    private metalSamplerBindings: GfxSamplerBinding[] | null = null;
    private cameraPos = vec3.create();

    constructor(cache: GfxRenderCache, instances: SpyroMobyInstance[], levelModels: Map<number, SpyroMobyModel>, sharedModels: Map<number, SpyroMobyModel>, metalTexture: SpyroTextureData | null,
                sampler: GfxSamplerDescriptor, megaStateBlend: Partial<GfxMegaStateDescriptor>[]) {
        const gfxSampler = cache.createSampler(sampler);
        const megaStateOpaqueBlend = megaStateBlend.map((megaState) => ({ ...megaState, ...MEGA_STATE_OPAQUE }));
        const megaStateSpriteBlend = megaStateBlend.map((megaState) => ({ ...megaState, ...MEGA_STATE_SPRITE }));
        if (metalTexture !== null) {
            this.metalTexture = new SpyroTexture(cache.device, metalTexture, "metal", false);
            this.metalSamplerBindings = [{ gfxTexture: this.metalTexture.gfxTexture, gfxSampler: cache.createSampler({ ...sampler, wrapS: GfxWrapMode.Repeat }) }];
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
                renderer = new MobyModelRenderer(cache, model, gfxSampler, this.metalSamplerBindings, megaStateOpaqueBlend, megaStateSpriteBlend);
                this.models.set(instance.classId, renderer);
                if (renderer.texture !== null) {
                    this.textures.push(renderer.texture);
                }
            }

            const buffers = renderer.meshes[anim.meshIndex];
            if (buffers === null) {
                continue;
            }

            const position = translateSpyroPositionToNoclip(vec3.create(), [instance.x, instance.y, instance.z]);
            const modelMatrix = mat4.fromTranslation(mat4.create(), position);
            mat4.rotateY(modelMatrix, modelMatrix, (instance.yaw - 64) / 256 * Math.PI * 2);
            mat4.scale(modelMatrix, modelMatrix, [anim.scale, anim.scale, anim.scale]);
            const bounds = new AABB();
            bounds.transform(renderer.bounds[anim.meshIndex], modelMatrix);
            let shinyMode = ShinyMode.NONE;
            if (instance.shiny && (instance.specMetalType === ShinyMode.SPECULAR || (metalTexture !== null && instance.specMetalType <= ShinyMode.METAL_POLAR))) {
                shinyMode = instance.specMetalType;
            }
            const w = instance.specMetalColor;
            const shinyColor = shinyMode === ShinyMode.SPECULAR ? vec4.fromValues(((w >> 10) & 0xFF) / 255, ((w >> 4) & 0xFF) / 255, ((w << 2) & 0xFC) / 255, 4 * ((w >> 18) & 63) / 255) : vec4.create();
            this.draws.push({ buffers, passes: renderer.getPasses(shinyMode)[anim.meshIndex], shinyMode, shinyColor, metalPhase: instance.specMetalColor & 0x1FF, animation: anim, startFrame: instance.frame % anim.frames.length, modelMatrix, position, bounds });
        }
    }

    public get hasMobys(): boolean {
        return this.draws.length > 0;
    }

    public prepareToRender(renderHelper: GfxRenderHelper, viewerInput: ViewerRenderInput, ticks: number): void {
        if (!this.visible) {
            return;
        }
        const renderInstManager = renderHelper.renderInstManager;
        const template = renderInstManager.pushTemplate();
        template.setBindingLayouts(BINDING_LAYOUTS);
        template.setUniformBuffer(renderHelper.uniformBuffer);
        const camera = viewerInput.camera;
        fillSpyroSceneParams(template, camera.clipFromWorldMatrix, 0);
        getMatrixTranslation(this.cameraPos, camera.worldMatrix);
        let offs = template.allocateUniformBuffer(SpyroShader.ub_MobyParams, 16);
        const d = template.mapUniformBufferF32(SpyroShader.ub_MobyParams);
        // u_SpriteRight (4)
        getMatrixAxisX(SCRATCH_AXIS, camera.worldMatrix);
        offs += fillVec3v(d, offs, SCRATCH_AXIS);
        // u_SpriteUp (4)
        getMatrixAxisY(SCRATCH_AXIS, camera.worldMatrix);
        offs += fillVec3v(d, offs, vec3.scale(SCRATCH_AXIS, SCRATCH_AXIS, SPRITE_ASPECT));
        // u_ShinyLight (4)
        transformVec3Mat4w0(SCRATCH_AXIS, camera.worldMatrix, SPECULAR_LIGHT);
        offs += fillVec3v(d, offs, SCRATCH_AXIS);
        // u_CameraPos (4)
        offs += fillVec3v(d, offs, this.cameraPos);
        for (const draw of this.draws) {
            if (camera.frustum.contains(draw.bounds)) {
                this.prepareDraw(renderInstManager, camera.viewMatrix, draw, ticks);
            }
        }
        renderInstManager.popTemplate();
    }

    private prepareDraw(renderInstManager: GfxRenderInstManager, viewMatrix: ReadonlyMat4, draw: MobyDraw, ticks: number): void {
        const anim = draw.animation;
        const progress = ticks * anim.progressPerTick + draw.startFrame * FRAME_PROGRESS;
        const frameIndex = Math.floor(progress / FRAME_PROGRESS) % anim.frames.length;
        const frame = anim.frames[frameIndex];
        const next = anim.frames[(frameIndex + 1) % anim.frames.length];

        const template = renderInstManager.pushTemplate();
        let offs = template.allocateUniformBuffer(SpyroShader.ub_DrawParams, 23);
        const d = template.mapUniformBufferF32(SpyroShader.ub_DrawParams);
        // u_Model (16)
        offs += fillMatrix4x4(d, offs, draw.modelMatrix);
        // u_ShinyColor (4)
        offs += fillVec4v(d, offs, draw.shinyColor);
        // u_Blend (1)
        d[offs++] = (progress % FRAME_PROGRESS) / FRAME_PROGRESS;
        const depth = computeViewSpaceDepthFromWorldSpacePoint(viewMatrix, draw.position);
        // u_MetalPhase (1)
        vec3.sub(SCRATCH_DIR, draw.position, this.cameraPos);
        const yaw = Math.atan2(-SCRATCH_DIR[2], SCRATCH_DIR[0]) / (Math.PI * 2) * 512;
        const phase = Math.abs(depth) / 4 + draw.metalPhase + yaw;
        d[offs++] = draw.shinyMode >= ShinyMode.METAL ? ((phase % 256) + 256) % 256 : 0;
        // u_SpriteScale (1)
        d[offs++] = anim.scale;
        draw.buffers.setOnRenderInst(template, frame, next);

        for (const pass of draw.passes[frame.variantIndex]) {
            submitSpyroDrawPass(renderInstManager, pass, depth);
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
