import { DeviceProgram } from '../Program.js';
import { makeSolidColorTexture2D } from '../gfx/helpers/TextureHelpers.js';
import {
    fullscreenMegaState,
    setAttachmentStateSimple,
} from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxChannelWriteMask,
    GfxDevice,
    GfxFormat,
    GfxMipFilterMode,
    GfxSampler,
    GfxTexFilterMode,
    GfxTexture,
    GfxTextureDimension,
    GfxTextureUsage,
    GfxWrapMode,
} from '../gfx/platform/GfxPlatform.js';
import {
    GfxrAttachmentSlot,
    GfxrGraphBuilder,
    GfxrRenderTargetID,
} from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import type { PostProDescriptor } from './effects.js';

class BloomProgram extends DeviceProgram {
    public override both = `
layout(std140) uniform ub_Quad { vec4 u_Rect; vec4 u_UV; vec4 u_Color; };
uniform sampler2D u_Texture;
`;
    public override vert = GfxShaderLibrary.fullscreenVS;
    public override frag = `
in vec2 v_TexCoord;
void main() {
    if (any(lessThan(v_TexCoord, u_Rect.xy)) || any(greaterThan(v_TexCoord, u_Rect.zw))) discard;
    vec2 uv = (v_TexCoord - u_Rect.xy) / (u_Rect.zw - u_Rect.xy);
    vec4 sampled = texture(SAMPLER_2D(u_Texture), mix(u_UV.xy, u_UV.zw, uv));
    gl_FragColor = vec4(2.0 * sampled.rgb * u_Color.rgb, sampled.a * u_Color.a);
}`;
}

const initialClear = {
    clearColor: { r: 0, g: 0, b: 0, a: 0 },
    clearDepth: 'load',
    clearStencil: 'load',
} as const;

function vertexColor(word: number): number[] {
    return [
        (word & 0xff) / 255,
        ((word >>> 8) & 0xff) / 255,
        ((word >>> 16) & 0xff) / 255,
        Math.min((word >>> 24) * 2, 255) / 255,
    ];
}

/**
 * Renders a Lion PostPro BLOOM effect. The renderer masks the scene by luminance into a
 * 256×256 target, downsamples it through four stages and adds each stage back over the main
 * color target.
 */
export class PostProcessRenderer {
    private readonly first: GfxTexture;
    private readonly second: GfxTexture;
    private readonly neutral: GfxTexture;
    private readonly sampler: GfxSampler;
    private readonly program: ReturnType<GfxRenderHelper['renderCache']['createProgram']>;
    private initialized = false;

    /**
     * @param device Graphics device that allocates the intermediate textures.
     * @param helper Render helper whose cache creates the sampler and program.
     * @param descriptor The BLOOM descriptor to render.
     */
    constructor(
        private device: GfxDevice,
        helper: GfxRenderHelper,
        private descriptor: PostProDescriptor,
    ) {
        const target = () =>
            device.createTexture({
                dimension: GfxTextureDimension.n2D,
                pixelFormat: GfxFormat.U8_RGBA_NORM,
                width: 256,
                height: 256,
                depthOrArrayLayers: 1,
                numLevels: 1,
                usage: GfxTextureUsage.RenderTarget | GfxTextureUsage.Sampled,
            });
        this.first = target();
        this.second = target();
        this.neutral = makeSolidColorTexture2D(device, {
            r: 16 / 31,
            g: 16 / 31,
            b: 16 / 31,
            a: 1,
        });
        this.sampler = helper.renderCache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            minLOD: 0,
            maxLOD: 0,
            maxAnisotropy: 1,
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
        });
        this.program = helper.renderCache.createProgram(new BloomProgram());
    }

    /**
     * Add the bloom passes to the render graph after the main scene pass.
     *
     * @param builder Render graph builder for this frame.
     * @param helper Render helper that supplies the render inst manager and uniform buffer.
     * @param main The main color target, read as the bloom source and added onto.
     */
    public pushPasses(
        builder: GfxrGraphBuilder,
        helper: GfxRenderHelper,
        main: GfxrRenderTargetID,
    ): void {
        const manager = helper.renderInstManager;
        const cache = helper.renderCache;
        const mainImage = builder.resolveRenderTarget(main);
        const draw = (
            source: GfxTexture | null,
            mode: GfxBlendMode,
            src: GfxBlendFactor,
            dst: GfxBlendFactor,
            rect: readonly number[],
            uv: readonly number[],
            color: readonly number[],
        ) => {
            const inst = manager.newRenderInst();
            inst.setUniformBuffer(helper.uniformBuffer);
            inst.setGfxProgram(this.program);
            inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
            inst.setVertexInput(null, null, null);
            inst.setDrawCount(3);
            const state = inst.setMegaStateFlags(fullscreenMegaState);
            setAttachmentStateSimple(state, {
                blendMode: mode,
                blendSrcFactor: src,
                blendDstFactor: dst,
            });
            state.attachmentsState[0].channelWriteMask = GfxChannelWriteMask.AllChannels;
            state.attachmentsState[0].alphaBlendState.blendMode = GfxBlendMode.Add;
            state.attachmentsState[0].alphaBlendState.blendSrcFactor = GfxBlendFactor.SrcAlpha;
            state.attachmentsState[0].alphaBlendState.blendDstFactor =
                GfxBlendFactor.OneMinusSrcAlpha;
            const offset = inst.allocateUniformBuffer(0, 12);
            const uniforms = inst.mapUniformBufferF32(0);
            uniforms.set(rect, offset);
            uniforms.set(uv, offset + 4);
            uniforms.set(color, offset + 8);
            if (source) {
                inst.setSamplerBindingsFromTextureMappings([
                    { gfxTexture: source, gfxSampler: this.sampler },
                ]);
            }
            return (renderer: Parameters<typeof inst.drawOnPass>[1], texture?: GfxTexture) => {
                if (texture) {
                    inst.setSamplerBindingsFromTextureMappings([
                        { gfxTexture: texture, gfxSampler: this.sampler },
                    ]);
                }
                inst.drawOnPass(cache, renderer);
            };
        };
        const full = [0, 0, 1, 1];
        const luminance = Math.max(0, Math.min(1, this.descriptor.luminance));
        const level = Math.trunc((1 - luminance) * 255) / 255;
        const mask = draw(
            this.neutral,
            GfxBlendMode.Add,
            GfxBlendFactor.SrcAlpha,
            GfxBlendFactor.OneMinusSrcAlpha,
            full,
            full,
            [level, level, level, 128 / 255],
        );
        builder.pushPass((pass) => {
            pass.setDebugName('Monopoly BLOOM base');
            pass.attachTexture(
                GfxrAttachmentSlot.Color0,
                this.first,
                undefined,
                this.initialized ? undefined : initialClear,
            );
            pass.exec((renderer) => mask(renderer));
        });
        const subtract = draw(
            null,
            GfxBlendMode.ReverseSubtract,
            GfxBlendFactor.One,
            GfxBlendFactor.One,
            full,
            full,
            [128 / 255, 128 / 255, 128 / 255, 128 / 255],
        );
        builder.pushPass((pass) => {
            pass.setDebugName('Monopoly BLOOM scene');
            pass.attachTexture(GfxrAttachmentSlot.Color0, this.first);
            pass.attachResolveTexture(mainImage);
            pass.exec((renderer, scope) =>
                subtract(renderer, scope.getResolveTextureForID(mainImage)),
            );
        });
        for (let i = 0; i < 4; i++) {
            const scale = 1 / (1 << i);
            const corner = this.descriptor.corners[i];
            const rect = [0, 0, scale, scale];
            const sample = draw(
                this.first,
                GfxBlendMode.Add,
                GfxBlendFactor.SrcAlpha,
                GfxBlendFactor.OneMinusSrcAlpha,
                rect,
                [corner.u0, corner.v0, corner.u1, corner.v1],
                vertexColor(corner.rgba),
            );
            builder.pushPass((pass) => {
                pass.setDebugName(`Monopoly BLOOM scale ${256 >> i}`);
                pass.attachTexture(
                    GfxrAttachmentSlot.Color0,
                    this.second,
                    undefined,
                    !this.initialized && i === 0 ? initialClear : undefined,
                );
                pass.exec((renderer) => sample(renderer));
            });
            const accumulate = draw(
                this.second,
                GfxBlendMode.Add,
                GfxBlendFactor.One,
                GfxBlendFactor.One,
                full,
                [0, 0, scale, scale],
                [128 / 255, 128 / 255, 128 / 255, 128 / 255],
            );
            builder.pushPass((pass) => {
                pass.setDebugName(`Monopoly BLOOM add ${256 >> i}`);
                pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, main);
                pass.exec((renderer) => accumulate(renderer));
            });
        }
        this.initialized = true;
    }

    /** Free the intermediate textures. */
    public destroy(): void {
        this.device.destroyTexture(this.first);
        this.device.destroyTexture(this.second);
        this.device.destroyTexture(this.neutral);
    }
}
