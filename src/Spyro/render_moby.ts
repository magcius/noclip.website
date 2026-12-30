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
import { getMatrixAxisX, getMatrixAxisY, getMatrixAxisZ, getMatrixTranslation, transformVec3Mat4w0 } from "../MathHelpers";
import { ViewerRenderInput } from "../viewer";
import { SpyroMobyAnimation, SPYRO_MOBY_ATTR_STRIDE, SpyroMobyDrawGroup, SpyroMobyFrame, SpyroMobyInstance, SpyroMobyMesh, SpyroMobyModel, SpyroShinyMode } from "./bin_moby";
import { createIndexBuffer, fillSceneParams, makeDrawPass, submitDrawPass, translatePositionToNoclip, SpyroDrawPass, SpyroTexture } from "./render";
import { getShaderFlags, SpyroShader, SpyroShaderFlags } from "./shader";
import { SpyroBlendMode } from "./bin_texture";
import { SpyroTextureData } from "./texture";

const BINDING_LAYOUTS: GfxBindingLayoutDescriptor[] = [{ numUniformBuffers: 3, numSamplers: 1 }];
const MEGA_STATE_OPAQUE: Partial<GfxMegaStateDescriptor> = { cullMode: GfxCullMode.Back, frontFace: GfxFrontFaceMode.CCW };
const MEGA_STATE_SPRITE: Partial<GfxMegaStateDescriptor> = { cullMode: GfxCullMode.None };
const POSITION_STRIDE = 12;
const SPRITE_ASPECT = 512 / 320;
const SCRATCH_AXIS = vec3.create();
const SCRATCH_DIR = vec3.create();
const SHINY_LIGHTS = [
    vec3.fromValues(-2517 / 4096, 2848 / 4096, 2458 / 4096),
    vec3.fromValues(-2848 / 4096, 2458 / 4096, 2517 / 4096),
    vec3.fromValues(-1916 / 4096, 3065 / 4096, 3072 / 4096)
];

interface MobyDraw {
    buffers: MobyMeshBuffers;
    passes: SpyroDrawPass[][];
    shinyMode: SpyroShinyMode;
    shinyBase: vec4;
    shinyHigh: vec4;
    shinyLight: number;
    metalPhase: number;
    animation: SpyroMobyAnimation;
    startTime: number;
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

        const indexBufferFormat = mesh.cornerCount <= 0x10000 ? GfxFormat.U16_R : GfxFormat.U32_R;
        this.indexBuffer = createIndexBuffer(device, mesh.indices, indexBufferFormat);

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
    public meshes: (MobyMeshBuffers | null)[];
    private samplerBindings: GfxSamplerBinding[] | null = null;
    private passes = new Map<SpyroShinyMode, SpyroDrawPass[][][]>();

    constructor(private cache: GfxRenderCache, private model: SpyroMobyModel, gfxSampler: GfxSampler,
                private metalSamplerBindings: GfxSamplerBinding[] | null, private megaStateBlend: Partial<GfxMegaStateDescriptor>[],
                private megaStateSpriteBlend: Partial<GfxMegaStateDescriptor>[]) {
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

    public getPasses(mode: SpyroShinyMode): SpyroDrawPass[][][] {
        let passes = this.passes.get(mode);
        if (passes === undefined) {
            passes = this.model.meshes.map((mesh) => mesh.variants.map((variant) => variant.groups.flatMap((group) => {
                if (!group.shiny || mode === SpyroShinyMode.NONE) {
                    return this.buildTexturedPasses(group, SpyroShaderFlags.NONE);
                }
                if (mode === SpyroShinyMode.SPECULAR) {
                    return this.buildTexturedPasses(group, SpyroShaderFlags.SPECULAR | (group.back ? SpyroShaderFlags.SPECULAR_BACK : SpyroShaderFlags.NONE));
                }
                let flags = SpyroShaderFlags.TEXTURED | SpyroShaderFlags.METAL;
                if (mode === SpyroShinyMode.METAL_POLAR) {
                    flags |= SpyroShaderFlags.METAL_POLAR;
                } else if (mode === SpyroShinyMode.ENV_MAP) {
                    flags |= SpyroShaderFlags.METAL_POLAR | SpyroShaderFlags.ENV_MAP;
                }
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
            passes.push(this.makePass(shinyFlags | getShaderFlags(texture, group.blendMode, false, false), samplers, group, megaState));
        }
        if (!isOpaque && texture.hasStpTexels) {
            passes.push(this.makePass(shinyFlags | getShaderFlags(texture, group.blendMode, true, false), samplers, group, megaStateBlend[group.blendMode]));
        }
        return passes;
    }

    private makePass(flags: SpyroShaderFlags, samplerBindings: GfxSamplerBinding[] | null, group: SpyroMobyDrawGroup, megaState: Partial<GfxMegaStateDescriptor>): SpyroDrawPass {
        flags |= SpyroShaderFlags.MOBY;
        if (group.sprite) {
            flags |= SpyroShaderFlags.SPRITE;
        }
        return makeDrawPass(this.cache, flags, samplerBindings, megaState, group.count, group.offset);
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
    private cameraYaw = 0;

    constructor(cache: GfxRenderCache, instances: SpyroMobyInstance[], levelModels: Map<number, SpyroMobyModel>, sharedModels: Map<number, SpyroMobyModel>,
        metalTexture: SpyroTextureData | null, sampler: GfxSamplerDescriptor, megaStateBlend: Partial<GfxMegaStateDescriptor>[]) {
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
            const animation = model?.animations[instance.animation];
            if (model === undefined || animation === undefined || animation === null || animation.frames.length === 0) {
                // console.warn(`Moby instance couldn't find model or animation: ${instance}`);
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

            const buffers = renderer.meshes[animation.meshIndex];
            if (buffers === null) {
                continue;
            }

            const position = translatePositionToNoclip(vec3.create(), [instance.x, instance.y, instance.z]);
            const modelMatrix = mat4.fromTranslation(mat4.create(), position);
            const [roll, pitch, yaw] = instance.rotation;
            mat4.rotateY(modelMatrix, modelMatrix, (yaw - 64) / 256 * Math.PI * 2);
            mat4.rotateX(modelMatrix, modelMatrix, pitch / 256 * Math.PI * 2);
            mat4.rotateZ(modelMatrix, modelMatrix, -roll / 256 * Math.PI * 2);
            mat4.scale(modelMatrix, modelMatrix, [animation.scale, animation.scale, animation.scale]);
            const bounds = new AABB();
            bounds.transform(renderer.bounds[animation.meshIndex], modelMatrix);
            const shiny = instance.shiny;
            const shinyMode = shiny.mode >= SpyroShinyMode.METAL && metalTexture === null ? SpyroShinyMode.NONE : shiny.mode;
            const [r, g, b] = shiny.base;
            const [hr, hg, hb, knee] = shiny.high;
            const shinyBase = vec4.fromValues(r / 255, g / 255, b / 255, 0);
            const shinyHigh = vec4.fromValues(hr / 255, hg / 255, hb / 255, knee / 255);
            const startTime = animation.frames[instance.frame % animation.frames.length].start;
            this.draws.push({ buffers, passes: renderer.getPasses(shinyMode)[animation.meshIndex], shinyMode, shinyBase, shinyHigh, shinyLight: shiny.light,
                metalPhase: shiny.phase, animation: animation, startTime, modelMatrix, position, bounds });
        }
    }

    public hasVisibleMobys(): boolean {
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
        fillSceneParams(template, camera.clipFromWorldMatrix, 0);
        getMatrixTranslation(this.cameraPos, camera.worldMatrix);
        getMatrixAxisZ(SCRATCH_AXIS, camera.worldMatrix);
        this.cameraYaw = Math.atan2(SCRATCH_AXIS[2], -SCRATCH_AXIS[0]) / (Math.PI * 2) * 512;

        let offs = template.allocateUniformBuffer(SpyroShader.ub_MobyParams, 24);
        const d = template.mapUniformBufferF32(SpyroShader.ub_MobyParams);
        // u_SpriteRight (4)
        getMatrixAxisX(SCRATCH_AXIS, camera.worldMatrix);
        offs += fillVec3v(d, offs, SCRATCH_AXIS);
        // u_SpriteUp (4)
        getMatrixAxisY(SCRATCH_AXIS, camera.worldMatrix);
        offs += fillVec3v(d, offs, vec3.scale(SCRATCH_AXIS, SCRATCH_AXIS, SPRITE_ASPECT));
        // u_ShinyLight (12)
        for (const light of SHINY_LIGHTS) {
            transformVec3Mat4w0(SCRATCH_AXIS, camera.worldMatrix, light);
            offs += fillVec3v(d, offs, SCRATCH_AXIS);
        }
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
        const animation = draw.animation;
        const frames = animation.frames;
        const time = (ticks + draw.startTime) % animation.duration;
        let frameIndex = 0;
        while (frameIndex + 1 < frames.length && frames[frameIndex + 1].start <= time) {
            frameIndex++;
        }
        const frame = frames[frameIndex];
        const next = frames[(frameIndex + 1) % frames.length];
        const end = frameIndex + 1 < frames.length ? next.start : animation.duration;

        const template = renderInstManager.pushTemplate();
        let offs = template.allocateUniformBuffer(SpyroShader.ub_DrawParams, 28);
        const d = template.mapUniformBufferF32(SpyroShader.ub_DrawParams);
        // u_Model (16)
        offs += fillMatrix4x4(d, offs, draw.modelMatrix);
        // u_ShinyBase (4)
        offs += fillVec4v(d, offs, draw.shinyBase);
        // u_ShinyHigh (4)
        offs += fillVec4v(d, offs, draw.shinyHigh);
        // u_Blend (1)
        d[offs++] = (time - frame.start) / (end - frame.start);
        const depth = computeViewSpaceDepthFromWorldSpacePoint(viewMatrix, draw.position);
        // u_MetalPhase (1)
        vec3.sub(SCRATCH_DIR, draw.position, this.cameraPos);
        const yaw = draw.shinyMode === SpyroShinyMode.ENV_MAP ? this.cameraYaw : Math.atan2(-SCRATCH_DIR[2], SCRATCH_DIR[0]) / (Math.PI * 2) * 512;
        const phase = Math.abs(depth) / 4 + draw.metalPhase + yaw;
        d[offs++] = draw.shinyMode >= SpyroShinyMode.METAL ? ((phase % 256) + 256) % 256 : 0;
        // u_SpriteScale (1)
        d[offs++] = animation.scale;
        // u_ShinyLightIndex (1)
        d[offs++] = draw.shinyLight;
        draw.buffers.setOnRenderInst(template, frame, next);

        for (const pass of draw.passes[frame.variantIndex]) {
            submitDrawPass(renderInstManager, pass, depth);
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
