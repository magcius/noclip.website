import {
    GfxChannelWriteMask,
    GfxMipFilterMode,
    GfxPrimitiveTopology,
    GfxSamplerFormatKind,
    GfxTexFilterMode,
    GfxTextureDimension as Dim,
    GfxTextureUsage,
    GfxWrapMode,
} from '../../../gfx/platform/GfxPlatform.js';
import type {
    GfxBindings,
    GfxDevice,
    GfxFormat,
    GfxRenderTarget,
    GfxSampler,
    GfxTexture,
    GfxTextureDimension,
} from '../../../gfx/platform/GfxPlatform.js';
import type { Params } from '../types.js';
import type { GfxRenderCache } from '../../../gfx/render/GfxRenderCache.js';
import { preprocessProgram_GLSL } from '../../../gfx/shaderc/GfxShaderCompiler.js';
import {
    fullscreenMegaState,
    makeMegaState,
    setAttachmentStateSimple,
} from '../../../gfx/helpers/GfxMegaStateDescriptorHelpers.js';

const mipState = makeMegaState(
    setAttachmentStateSimple({}, { channelWriteMask: GfxChannelWriteMask.AllChannels }),
    fullscreenMegaState
);

const vertex = `
varying vec4 v_Tex;
void main(){
    int index=gl_VertexID/3, corner=gl_VertexID%3;
    vec2 uv=vec2(corner==1?2.:0.,corner==2?2.:0.);
    v_Tex=vec4(uv,index/16,index%16);
    gl_Position=vec4(uv*2.-1.,0.,1.);
}`;

const sample = {
    [Dim.n2D]: ['sampler2D', 'v_Tex.xy'],
    [Dim.n2DArray]: ['sampler2DArray', 'v_Tex.xyz'],
    [Dim.n3D]: ['sampler3D', 'vec3(v_Tex.xy,(v_Tex.z+.5)/float(textureSize(u_Texture,int(v_Tex.w)+1).z))'],
    [Dim.Cube]: ['samplerCube', 'direction(v_Tex.xy*2.-1.,int(v_Tex.z))'],
};
const cubeDirection = `
vec3 direction(vec2 p,int face){
    if(face==0)return vec3(1.,-p.y,-p.x);
    if(face==1)return vec3(-1.,-p.y,p.x);
    if(face==2)return vec3(p.x,1.,p.y);
    if(face==3)return vec3(p.x,-1.,-p.y);
    if(face==4)return vec3(p.x,-p.y,1.);
    return vec3(-p.x,-p.y,-1.);
}`;

export class Mipmaps {
    readonly device: GfxDevice;
    readonly cache: GfxRenderCache;
    sampler: GfxSampler;

    programs = new Map();

    constructor(device: GfxDevice, cache: GfxRenderCache) {
        this.device = device;
        this.cache = cache;
        this.sampler = cache.createSampler({
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
            wrapQ: GfxWrapMode.Clamp,
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            minLOD: 0,
            maxLOD: 15,
        });
    }

    makePass(dimension: GfxTextureDimension, format: GfxFormat, gpu: GfxTexture) {
        const { device, cache } = this;
        if (!this.programs.has(dimension)) {
            const [type, coords] = sample[dimension];
            const fs = `
precision highp float;
precision highp int;
precision highp ${type};
uniform ${type} u_Texture;
varying vec4 v_Tex;
${dimension === Dim.Cube ? cubeDirection : ''}
void main(){gl_FragColor=textureLod(u_Texture,${coords},v_Tex.w);}`;
            const program = cache.createProgramSimple(preprocessProgram_GLSL(device.queryVendorInfo(), vertex, fs));
            const layout = {
                numSamplers: 1,
                numUniformBuffers: 0,
                samplerEntries: [{ dimension, formatKind: GfxSamplerFormatKind.Float }],
            };
            this.programs.set(dimension, { program, layout });
        }
        const { program, layout } = this.programs.get(dimension);
        const pipeline = cache.createRenderPipeline({
            bindingLayouts: [layout],
            inputLayout: null,
            program,
            topology: GfxPrimitiveTopology.Triangles,
            megaStateDescriptor: mipState,
            colorAttachmentFormats: [format],
            depthStencilAttachmentFormat: null,
            sampleCount: 1,
        });
        device.pipelineForceReady(pipeline);
        const descriptor = {
            bindingLayout: layout,
            uniformBufferBindings: [],
            samplerBindings: [{ gfxTexture: gpu, gfxSampler: this.sampler }],
        };
        let bindings: GfxBindings;
        return (
            renderTarget: GfxRenderTarget,
            level: number,
            z: number,
            width: number,
            height: number,
            sourceLayer: number,
            sourceLevel: number
        ) => {
            const pass = device.createRenderPass({
                colorAttachments: [
                    {
                        renderTarget,
                        view: { level, z },
                        resolveTo: null,
                        resolveView: null,
                        store: true,
                        clearColor: 'load',
                    },
                ],
                depthStencilAttachment: null,
                occlusionQueryPool: null,
            });
            pass.setViewport(0, 0, width, height);
            pass.setPipeline(pipeline);
            pass.setVertexInput(null, null, null);
            if (sourceLevel === 0 && sourceLayer === 0) bindings = cache.createBindings(descriptor);
            pass.setBindings(0, bindings, []);
            pass.draw(3, 3 * (16 * sourceLayer + sourceLevel));
            device.submitPass(pass);
        };
    }

    create({ dimension, pixel, levels, gpu }: Params, width: number, height: number, layers: number) {
        const { device } = this;
        const dest = device.createRenderTargetFromTexture(gpu);
        const scratch = device.createTexture({
            dimension: Dim.n2D,
            pixelFormat: pixel,
            width: Math.max(1, width >> 1),
            height: Math.max(1, height >> 1),
            depthOrArrayLayers: 1,
            numLevels: levels - 1,
            usage: GfxTextureUsage.Sampled | GfxTextureUsage.RenderTarget,
        });
        const temp = device.createRenderTargetFromTexture(scratch);
        const downsample = this.makePass(dimension, pixel, gpu),
            copy = this.makePass(Dim.n2D, pixel, scratch);
        return {
            generate() {
                for (let l = 1; l < levels; l++) {
                    const w = Math.max(1, width >> l),
                        h = Math.max(1, height >> l);
                    const depth = dimension === Dim.n3D ? Math.max(1, layers >> l) : layers;
                    for (let z = 0; z < depth; z++) {
                        downsample(temp, l - 1, 0, w, h, z, l - 1);
                        copy(dest, l, z, w, h, 0, l - 1);
                    }
                }
            },
            destroy() {
                device.destroyRenderTarget(temp);
                device.destroyRenderTarget(dest);
                device.destroyTexture(scratch);
            },
        };
    }
}
