import { mat4, vec3 } from 'gl-matrix';
import { DeviceProgram } from '../Program.js';
import type * as Viewer from '../viewer.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxChannelWriteMask,
    GfxCompareMode,
    GfxCullMode,
    GfxDevice,
    GfxFormat,
    GfxInputLayout,
    GfxMipFilterMode,
    GfxProgram,
    GfxSampler,
    GfxTexFilterMode,
    GfxTexture,
    GfxVertexBufferDescriptor,
    GfxVertexBufferFrequency,
    GfxWrapMode,
} from '../gfx/platform/GfxPlatform.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { fillMatrix4x4 } from '../gfx/helpers/UniformBufferHelpers.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { reverseDepthForCompareMode } from '../gfx/helpers/ReversedDepthHelpers.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import { GfxRendererLayer, makeSortKey } from '../gfx/render/GfxRenderInstManager.js';
import type { AmbientEffect } from './effects.js';
import {
    ParticleBirthScheduler,
    ParticleRandom,
    particleSample,
    particleVertexColor,
} from './particles.js';

type Emitter = Extract<AmbientEffect, { kind: 'particles' }>['emitters'][number];

class ParticleProgram extends DeviceProgram {
    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_SceneParams { Mat4x4 u_ClipFromWorld; vec4 u_AlphaTest; };
uniform sampler2D u_Texture;
varying vec2 v_UV;
varying vec4 v_Color;
`;
    public override vert = `
layout(location = 0) in vec3 a_Position;
layout(location = 1) in vec2 a_UV;
layout(location = 2) in vec4 a_Color;
void main() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Position, 1.0);
    v_UV = a_UV;
    v_Color = a_Color;
}`;
    public override frag = `
void main() {
    vec4 t_Color = texture(SAMPLER_2D(u_Texture), v_UV) * v_Color;
    if (u_AlphaTest.x > 0.5 && t_Color.a <= u_AlphaTest.y) discard;
    gl_FragColor = vec4(2.0 * t_Color.rgb, t_Color.a);
}`;
}

class EmitterDraw {
    private readonly scheduler: ParticleBirthScheduler;
    private readonly births: { tick: number; seed: number }[] = [];
    private vertexBuffer: ReturnType<GfxDevice['createBuffer']> | null = null;
    private capacity = 0;
    private vertices = new Float32Array(0);
    private readonly center = vec3.create();
    private readonly corner = vec3.create();
    private readonly rotation = mat4.create();
    private readonly endpoint = vec3.create();
    private readonly axis = vec3.create();
    private readonly view = vec3.create();
    private readonly side = vec3.create();
    private readonly base = vec3.create();

    constructor(
        private device: GfxDevice,
        private effect: AmbientEffect,
        private emitter: Emitter,
        private texture: GfxTexture,
        private sampler: GfxSampler,
        private inputLayout: GfxInputLayout,
        seed: number,
    ) {
        this.scheduler = new ParticleBirthScheduler(emitter, 0, seed);
    }

    public prepare(
        helper: GfxRenderHelper,
        viewerInput: Viewer.ViewerRenderInput,
        program: GfxProgram,
    ): void {
        const tick = Math.trunc(viewerInput.time * 3);
        this.scheduler.update(tick, this.effect.startOn, (birthTick, random) => {
            this.births.push({ tick: birthTick, seed: random.advance() });
        });
        const camera = viewerInput.camera.worldMatrix;
        const right = [camera[0], camera[1], camera[2]];
        const up = [camera[4], camera[5], camera[6]];
        let count = 0;
        for (let i = 0; i < this.births.length; ) {
            const birth = this.births[i];
            const sample = particleSample(
                this.emitter.descriptor,
                tick,
                birth.tick,
                false,
                this.emitter.shape,
                new ParticleRandom((birth.seed + birth.tick) >>> 0),
                this.emitter.material,
            );
            if (!sample) {
                this.births.splice(i, 1);
                this.scheduler.particleDied();
                continue;
            }
            i++;
            if (!(sample.color >>> 24) || sample.size[0] <= 0 || sample.size[1] <= 0) {
                continue;
            }
            if ((count + 1) * 54 > this.vertices.length) {
                const grown = new Float32Array(
                    Math.max((count + 1) * 54, this.vertices.length * 2, 54 * 256),
                );
                grown.set(this.vertices);
                this.vertices = grown;
            }
            vec3.transformMat4(this.center, sample.position, this.effect.transform);
            const angle = sample.rotation[2];
            const cosine = Math.cos(angle),
                sine = Math.sin(angle);
            const width = sample.size[0],
                height = sample.size[1];
            const [pivotX, pivotY, pivotZ] = this.emitter.descriptor.pivot;
            if (this.emitter.shape === 1 || this.emitter.shape === 3) {
                mat4.identity(this.rotation);
                mat4.rotateZ(this.rotation, this.rotation, -sample.rotation[2]);
                mat4.rotateY(this.rotation, this.rotation, -sample.rotation[1]);
                mat4.rotateX(this.rotation, this.rotation, -sample.rotation[0]);
            }
            if (this.emitter.shape === 3 || this.emitter.shape === 4) {
                vec3.set(this.endpoint, ...(sample.futurePosition ?? [0, 0, 0]));
                if (this.emitter.shape === 3) {
                    vec3.transformMat4(this.endpoint, this.endpoint, this.rotation);
                }
                vec3.transformMat4(this.endpoint, this.endpoint, this.effect.transform);
                vec3.sub(this.axis, this.endpoint, this.center);
                vec3.scaleAndAdd(this.view, this.center, this.axis, pivotY);
                vec3.set(
                    this.view,
                    camera[12] - this.view[0],
                    camera[13] - this.view[1],
                    camera[14] - this.view[2],
                );
                vec3.normalize(this.view, this.view);
                if (vec3.squaredLength(this.axis) === 0) {
                    vec3.set(this.axis, 0, 1, 0);
                } else {
                    vec3.normalize(this.axis, this.axis);
                }
                vec3.cross(this.side, this.axis, this.view);
                const sideLength = vec3.length(this.side);
                if (this.emitter.descriptor.flags & 0x800000 && sideLength > 0) {
                    vec3.scale(
                        this.side,
                        this.side,
                        Math.max(this.emitter.descriptor.endOnScale, sideLength) / sideLength,
                    );
                }
                vec3.scale(this.side, this.side, width);
                vec3.scaleAndAdd(this.base, this.center, this.axis, -height * pivotY);
            }
            const cellsX = this.emitter.material.framesX,
                cellsY = this.emitter.material.framesY;
            const atlas = !!(this.emitter.material.flags & 1);
            const u0 = atlas ? (sample.frame % cellsX) / cellsX : 0;
            const v0 = atlas ? Math.floor(sample.frame / cellsX) / cellsY : 0;
            const u1 = atlas ? u0 + 1 / cellsX : 1;
            const v1 = atlas ? v0 + 1 / cellsY : 1;
            const flipU =
                this.emitter.material.flipU === 1 ||
                (this.emitter.material.flipU === 2 && !!(sample.cellCode & 1));
            const flipV =
                this.emitter.material.flipV === 1 ||
                (this.emitter.material.flipV === 2 && !!(sample.cellCode & 2));
            const xs = [-pivotX * width, (1 - pivotX) * width];
            const ys = [-pivotY * height, (1 - pivotY) * height];
            let alpha = sample.color >>> 24;
            if (
                (this.emitter.shape === 3 || this.emitter.shape === 4) &&
                this.emitter.descriptor.flags & 0x800000
            ) {
                vec3.scaleAndAdd(this.corner, this.base, this.axis, height * 0.5);
                vec3.set(
                    this.view,
                    camera[12] - this.corner[0],
                    camera[13] - this.corner[1],
                    camera[14] - this.corner[2],
                );
                vec3.normalize(this.view, this.view);
                const alignment = vec3.dot(this.view, this.axis) ** 2;
                const { endOnAlphaFade, endOnStartAngle, endOnEndAngle } = this.emitter.descriptor;
                const fade =
                    endOnEndAngle > endOnStartAngle
                        ? Math.max(
                              0,
                              Math.min(
                                  1,
                                  1 -
                                      (alignment - endOnStartAngle) /
                                          (endOnEndAngle - endOnStartAngle),
                              ),
                          )
                        : +(alignment <= endOnStartAngle);
                alpha = Math.trunc(alpha * Math.max(endOnAlphaFade, fade));
            }
            const gpuColor = particleVertexColor(((alpha << 24) | (sample.color & 0xffffff)) >>> 0);
            const rgba = [
                ((gpuColor >>> 16) & 0xff) / 255,
                ((gpuColor >>> 8) & 0xff) / 255,
                (gpuColor & 0xff) / 255,
                (gpuColor >>> 24) / 255,
            ];
            const corners = [
                [0, 0, flipU ? u1 : u0, flipV ? v0 : v1],
                [1, 0, flipU ? u0 : u1, flipV ? v0 : v1],
                [0, 1, flipU ? u1 : u0, flipV ? v1 : v0],
                [1, 1, flipU ? u0 : u1, flipV ? v1 : v0],
            ];
            const indices = [0, 1, 2, 1, 3, 2];
            for (let j = 0; j < 6; j++) {
                const [cx, cy, u, v] = corners[indices[j]];
                const x = xs[cx],
                    y = ys[cy];
                if (this.emitter.shape === 1) {
                    vec3.set(this.corner, x, y, sample.size[2] * pivotZ);
                    vec3.transformMat4(this.corner, this.corner, this.rotation);
                    vec3.add(this.corner, this.corner, sample.position);
                    vec3.transformMat4(this.corner, this.corner, this.effect.transform);
                } else if (this.emitter.shape === 3 || this.emitter.shape === 4) {
                    vec3.scaleAndAdd(this.corner, this.base, this.axis, cy * height);
                    vec3.scaleAndAdd(this.corner, this.corner, this.side, cx - pivotX);
                } else {
                    const dx = x * cosine + y * sine,
                        dy = y * cosine - x * sine;
                    vec3.set(
                        this.corner,
                        this.center[0] + right[0] * dx + up[0] * dy,
                        this.center[1] + right[1] * dx + up[1] * dy,
                        this.center[2] + right[2] * dx + up[2] * dy,
                    );
                }
                this.vertices.set(
                    [this.corner[0], this.corner[1], this.corner[2], u, v, ...rgba],
                    count * 54 + j * 9,
                );
            }
            count++;
        }
        if (!count) {
            return;
        }
        const vertexCount = count * 6;
        if (vertexCount > this.capacity) {
            if (this.vertexBuffer) {
                this.device.destroyBuffer(this.vertexBuffer);
            }
            this.capacity = Math.max(vertexCount, this.capacity * 2);
            this.vertexBuffer = this.device.createBuffer(
                this.capacity * 36,
                GfxBufferUsage.Vertex,
                GfxBufferFrequencyHint.Dynamic,
            );
        }
        this.device.uploadBufferData(
            this.vertexBuffer!,
            0,
            new Uint8Array(this.vertices.buffer, 0, vertexCount * 36),
        );
        const manager = helper.renderInstManager;
        const template = helper.pushTemplateRenderInst();
        template.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
        template.setGfxProgram(program);
        template.setVertexInput(this.inputLayout, [{ buffer: this.vertexBuffer! }], null);
        template.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT);
        const clip = mat4.multiply(
            mat4.create(),
            viewerInput.camera.projectionMatrix,
            viewerInput.camera.viewMatrix,
        );
        const offset = template.allocateUniformBuffer(0, 20);
        const uniforms = template.mapUniformBufferF32(0);
        fillMatrix4x4(uniforms, offset, clip);
        uniforms.set(
            [+this.emitter.renderState.alphaTest, this.emitter.renderState.alphaReference, 0, 0],
            offset + 16,
        );
        const renderState = this.emitter.renderState;
        const state = template.setMegaStateFlags({
            cullMode: GfxCullMode.None,
            depthWrite: renderState.depthWrite,
            depthCompare: reverseDepthForCompareMode(renderState.depthCompare as GfxCompareMode),
        });
        const blend = this.emitter.material.blendMode;
        setAttachmentStateSimple(state, {
            blendMode: GfxBlendMode.Add,
            blendSrcFactor: GfxBlendFactor.SrcAlpha,
            blendDstFactor: blend === 6 ? GfxBlendFactor.One : GfxBlendFactor.OneMinusSrcAlpha,
        });
        state.attachmentsState[0].channelWriteMask =
            blend === 6 ? GfxChannelWriteMask.RGB : GfxChannelWriteMask.AllChannels;
        state.attachmentsState[0].alphaBlendState.blendSrcFactor = GfxBlendFactor.SrcAlpha;
        state.attachmentsState[0].alphaBlendState.blendDstFactor = GfxBlendFactor.OneMinusSrcAlpha;
        const inst = manager.newRenderInst();
        inst.setSamplerBindingsFromTextureMappings([
            { gfxTexture: this.texture, gfxSampler: this.sampler },
        ]);
        inst.setDrawCount(vertexCount);
        manager.submitRenderInst(inst);
        manager.popTemplate();
    }

    public destroy(): void {
        if (this.vertexBuffer) {
            this.device.destroyBuffer(this.vertexBuffer);
        }
    }
}

/** Draws every particle emitter of a scene's ambient effects as camera-facing quads. */
export class ParticleRenderer {
    private readonly draws: EmitterDraw[];
    private readonly program: GfxProgram;
    private readonly inputLayout: GfxInputLayout;

    /**
     * @param device Graphics device that allocates the vertex buffers.
     * @param helper Render helper whose cache creates the program, layout and sampler.
     * @param effects The scene's ambient effects; only particle effects are drawn.
     * @param textures Scene textures by name.
     * @throws {Error} If an emitter uses an unsupported shape or a missing texture.
     */
    constructor(
        private device: GfxDevice,
        helper: GfxRenderHelper,
        effects: readonly AmbientEffect[],
        textures: Map<string, GfxTexture>,
    ) {
        this.program = helper.renderCache.createProgram(new ParticleProgram());
        this.inputLayout = helper.renderCache.createInputLayout({
            vertexAttributeDescriptors: [
                { location: 0, bufferIndex: 0, bufferByteOffset: 0, format: GfxFormat.F32_RGB },
                { location: 1, bufferIndex: 0, bufferByteOffset: 12, format: GfxFormat.F32_RG },
                { location: 2, bufferIndex: 0, bufferByteOffset: 20, format: GfxFormat.F32_RGBA },
            ],
            vertexBufferDescriptors: [
                { byteStride: 36, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
            indexBufferFormat: null,
        });
        const sampler = helper.renderCache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Linear,
            minLOD: 0,
            maxLOD: 16,
            maxAnisotropy: 4,
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
        });
        this.draws = [];
        for (let i = 0; i < effects.length; i++) {
            const effect = effects[i];
            if (effect.kind !== 'particles') {
                continue;
            }
            for (let j = 0; j < effect.emitters.length; j++) {
                const emitter = effect.emitters[j];
                if (
                    emitter.shape !== 0 &&
                    emitter.shape !== 1 &&
                    emitter.shape !== 3 &&
                    emitter.shape !== 4
                ) {
                    throw new Error(`Monopoly2008: unsupported particle shape ${emitter.shape}`);
                }
                const texture = textures.get(emitter.texture);
                if (!texture) {
                    throw new Error(`Monopoly2008: missing particle texture ${emitter.texture}`);
                }
                this.draws.push(
                    new EmitterDraw(
                        device,
                        effect,
                        emitter,
                        texture,
                        sampler,
                        this.inputLayout,
                        i + j + 1,
                    ),
                );
            }
        }
    }

    /**
     * Advance every emitter to the current time and queue its particles.
     *
     * @param helper Render helper whose render inst manager receives the draws.
     * @param viewerInput This frame's camera and time.
     */
    public prepare(helper: GfxRenderHelper, viewerInput: Viewer.ViewerRenderInput): void {
        for (const draw of this.draws) {
            draw.prepare(helper, viewerInput, this.program);
        }
    }

    /** Free the emitters' vertex buffers. */
    public destroy(): void {
        for (const draw of this.draws) {
            draw.destroy();
        }
    }
}
