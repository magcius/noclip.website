import { DeviceProgram } from '../Program.js';
import { fullscreenMegaState, setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { fillVec4 } from '../gfx/helpers/UniformBufferHelpers.js';
import { GfxChannelWriteMask, GfxFormat, GfxProgram, GfxSampler, GfxTexture } from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import { GfxrAttachmentSlot, GfxrGraphBuilder, GfxrRenderTargetDescription, GfxrResolveTextureID } from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import { Stage, TextureLayer } from './map.js';

class TextureMixProgram extends DeviceProgram {
    public override vert = GfxShaderLibrary.fullscreenVS;

    constructor(layers: TextureLayer[], rgba: boolean) {
        super();
        this.frag = `
${layers.map((_, i) => `uniform sampler2D u_Layer${i};`).join('\n')}
struct Layer { vec4 rect; vec4 wave; vec4 color; };
layout(std140) uniform ub_Mix {
    Layer u_Layers[${layers.length}];
};
in vec2 v_TexCoord;
vec2 layerUV(Layer layer) {
    vec2 grid = v_TexCoord * 4.0;
    vec2 phase0 = sin(mod(floor(grid), 4.0) + layer.wave.z);
    vec2 phase1 = sin(mod(floor(grid) + 1.0, 4.0) + layer.wave.z);
    vec2 wave = mix(phase0 * phase0, phase1 * phase1, fract(grid));
    return layer.rect.xy * v_TexCoord + layer.rect.zw + layer.wave.xy * wave;
}
void main() {
    vec3 dst = vec3(0.0);
    vec4 src;
    ${layers.map((layer, i) => {
        let rgb = 'src.rgb';
        if (i > 0) {
            if (layer.blend === 0x01) rgb = 'mix(src.rgb, dst, src.a)';
            if (layer.blend === 0x42) rgb = 'dst - src.rgb * src.a';
            if (layer.blend === 0x48) rgb = 'dst + src.rgb * src.a';
        }
        return `src = texture(SAMPLER_2D(u_Layer${i}), layerUV(u_Layers[${i}])) * u_Layers[${i}].color;
    src.rgb = min(src.rgb, vec3(1.0));
    dst = floor(clamp(${rgb}, 0.0, 1.0) * 255.0 + 0.5) / 255.0;`;
    }).join('\n    ')}
    gl_FragColor = vec4(dst, ${rgba ? 'src.a' : '1.0'});
}
`;
    }
}

const mixWriteMask = setAttachmentStateSimple({}, { channelWriteMask: GfxChannelWriteMask.AllChannels });

export class AnimatedTexture {
    private program: GfxProgram;
    private desc = new GfxrRenderTargetDescription(GfxFormat.U8_RGBA_RT);
    private inputs: (TextureLayer & { width: number, height: number, gfxTexture: GfxTexture, gfxSampler: GfxSampler })[];

    constructor(cache: GfxRenderCache, private name: string, layers: TextureLayer[], sources: Stage['textures'], textures: Map<string, GfxTexture>, sampler: GfxSampler) {
        const base = sources.get(layers[0].texture)!;
        this.desc.setDimensions(base.width, base.height, 1);
        this.program = cache.createProgram(new TextureMixProgram(layers, base.rgba));
        this.inputs = layers.map((layer) => {
            const { width, height } = sources.get(layer.texture)!;
            return { ...layer, width, height, gfxTexture: textures.get(layer.texture)!, gfxSampler: sampler };
        });
    }

    public render(builder: GfxrGraphBuilder, helper: GfxRenderHelper, time: number): GfxrResolveTextureID {
        const tick = Math.floor(time * 30 / 1000);
        const inst = helper.renderInstManager.newRenderInst();
        inst.setGfxProgram(this.program);
        inst.setVertexInput(null, null, null);
        inst.setMegaStateFlags(fullscreenMegaState);
        inst.setMegaStateFlags(mixWriteMask);
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: this.inputs.length }]);
        inst.setSamplerBindingsFromTextureMappings(this.inputs);
        const data = inst.allocateUniformBufferF32(0, this.inputs.length * 12);
        let offs = 0;
        for (const layer of this.inputs) {
            const w = 16 * layer.width, h = 16 * layer.height;
            offs += fillVec4(data, offs, layer.sizeU, layer.sizeV, (layer.u + tick * layer.stepU / w) % 1, (layer.v + tick * layer.stepV / h) % 1);
            offs += fillVec4(data, offs, layer.waveU / w, layer.waveV / h, (tick * (0.05 + 0.0005 * layer.waveSpeed)) % (2 * Math.PI));
            data.set(layer.color, offs);
            offs += 4;
        }
        inst.setDrawCount(3);
        const target = builder.createRenderTargetID(this.desc, this.name);
        builder.pushPass((pass) => {
            pass.setDebugName(this.name);
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, target);
            pass.exec((renderer) => inst.drawOnPass(helper.renderCache, renderer));
        });
        return builder.resolveRenderTarget(target);
    }
}
