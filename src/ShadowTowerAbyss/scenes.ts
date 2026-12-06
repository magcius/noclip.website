import { mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { CameraController, computeViewSpaceDepthFromWorldSpaceAABB } from '../Camera.js';
import { White } from '../Color.js';
import { AABB } from '../Geometry.js';
import { DeviceProgram } from '../Program.js';
import { SceneContext, SceneDesc, SceneGroup } from '../SceneBase.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';
import { LayerPanel, Panel } from '../ui.js';
import { createBufferFromData } from '../gfx/helpers/BufferHelpers.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import { makeBackbufferDescSimple, opaqueBlackFullClearRenderPassDescriptor } from '../gfx/helpers/RenderGraphHelpers.js';
import { makeSolidColorTexture2D } from '../gfx/helpers/TextureHelpers.js';
import { fillMatrix4x4 } from '../gfx/helpers/UniformBufferHelpers.js';
import { GfxBlendFactor, GfxBlendMode, GfxBuffer, GfxBufferFrequencyHint, GfxBufferUsage, GfxCullMode, GfxDevice, GfxFormat, GfxInputLayout, GfxMipFilterMode, GfxProgram, GfxSampler, GfxTexFilterMode, GfxTexture, GfxVertexBufferFrequency, GfxWrapMode, makeTextureDescriptor2D } from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import { GfxrAttachmentSlot, GfxrResolveTextureID } from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import { GfxRendererLayer, GfxRenderInst, GfxRenderInstList, makeSortKey, setSortKeyDepth } from '../gfx/render/GfxRenderInstManager.js';
import { parseStage, placeStages, Stage, vertexStride } from './map.js';
import { AnimatedTexture } from './textureAnimation.js';

class StageProgram extends DeviceProgram {
    public override both = `
precision highp float;
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_SceneParams {
    Mat4x4 u_ClipFromWorld;
};
uniform sampler2D u_Texture;
varying vec2 v_TexCoord;
varying vec4 v_Color;
#ifdef VERT
layout(location = 0) in vec3 a_Position;
layout(location = 1) in vec2 a_TexCoord;
layout(location = 2) in vec4 a_Color;
void mainVS() {
    gl_Position = UnpackMatrix(u_ClipFromWorld) * vec4(a_Position, 1.0);
    v_TexCoord = a_TexCoord;
    v_Color = a_Color;
}
#endif
#ifdef FRAG
void mainPS() {
    vec4 texel = texture(SAMPLER_2D(u_Texture), v_TexCoord);
#ifdef TEXTURE_MIX
    gl_FragColor = vec4(texel.rgb * v_Color.rgb, texel.a * v_Color.a);
#else
    if (texel.a < 0.25) discard;
    gl_FragColor = vec4(texel.rgb * v_Color.rgb, 1.0);
#endif
}
#endif
`;
}

class StageLayer {
    public visible = true;
    public bounds = new AABB();
    public world = mat4.create();
    public vertices: GfxBuffer;
    public indices: GfxBuffer;
    public textures = new Map<string, GfxTexture>();
    public animations = new Map<string, AnimatedTexture>();
    public draws: Stage['draws'];

    constructor(device: GfxDevice, cache: GfxRenderCache, sampler: GfxSampler, public number: number, public name: string, stage: Stage) {
        this.draws = stage.draws;
        const point = vec3.create();
        for (let i = 0; i < stage.vertices.length; i += vertexStride) {
            vec3.set(point, stage.vertices[i], stage.vertices[i + 1], stage.vertices[i + 2]);
            this.bounds.unionPoint(point);
        }
        this.vertices = createBufferFromData(device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, stage.vertices.buffer);
        this.indices = createBufferFromData(device, GfxBufferUsage.Index, GfxBufferFrequencyHint.Static, stage.indices.buffer);
        for (const [key, image] of stage.textures) {
            const texture = device.createTexture(makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, image.width, image.height, 1));
            device.uploadTextureData(texture, 0, [image.pixels]);
            this.textures.set(key, texture);
        }
        for (const [name, layers] of stage.animations)
            this.animations.set(name, new AnimatedTexture(cache, name, layers, stage.textures, this.textures, sampler));
    }

    public setVisible(visible: boolean): void {
        this.visible = visible;
    }

    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.vertices);
        device.destroyBuffer(this.indices);
        for (const texture of this.textures.values())
            device.destroyTexture(texture);
    }
}

const surfaceBlend = setAttachmentStateSimple({ depthWrite: false }, {
    blendMode: GfxBlendMode.Add, blendSrcFactor: GfxBlendFactor.SrcAlpha, blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
});

class StageRenderer implements SceneGfx {
    private helper: GfxRenderHelper;
    private list = new GfxRenderInstList();
    private program: GfxProgram;
    private animatedSurface: GfxProgram;
    private layout: GfxInputLayout;
    private sampler: GfxSampler;
    private white: GfxTexture;
    private camera = mat4.create();
    private clipFromStage = mat4.create();
    private layers: StageLayer[] = [];

    constructor(device: GfxDevice, files: { number: number, name: string, buffer: ArrayBufferSlice }[]) {
        this.helper = new GfxRenderHelper(device);
        const cache = this.helper.renderCache;
        this.program = cache.createProgram(new StageProgram());
        const animatedSurface = new StageProgram();
        animatedSurface.setDefineBool('TEXTURE_MIX', true);
        this.animatedSurface = cache.createProgram(animatedSurface);
        this.layout = cache.createInputLayout({
            indexBufferFormat: GfxFormat.U32_R,
            vertexBufferDescriptors: [{ byteStride: vertexStride * 4, frequency: GfxVertexBufferFrequency.PerVertex }],
            vertexAttributeDescriptors: [
                { location: 0, bufferIndex: 0, bufferByteOffset: 0, format: GfxFormat.F32_RGB },
                { location: 1, bufferIndex: 0, bufferByteOffset: 12, format: GfxFormat.F32_RG },
                { location: 2, bufferIndex: 0, bufferByteOffset: 20, format: GfxFormat.F32_RGBA },
            ],
        });
        this.sampler = cache.createSampler({
            wrapS: GfxWrapMode.Repeat, wrapT: GfxWrapMode.Repeat,
            minFilter: GfxTexFilterMode.Bilinear, magFilter: GfxTexFilterMode.Bilinear, mipFilter: GfxMipFilterMode.Nearest,
        });
        this.white = makeSolidColorTexture2D(device, White);
        try {
            const graph = new Map<number, Stage['links']>();
            for (const file of files) {
                const stage = parseStage(file.buffer);
                this.layers.push(new StageLayer(device, cache, this.sampler, file.number, file.name, stage));
                graph.set(file.number, stage.links);
                this.camera = stage.camera;
            }
            if (this.layers.length > 1) {
                const origins = placeStages(graph), bounds = new AABB();
                for (const layer of this.layers) {
                    const origin = origins.get(layer.number)!;
                    mat4.fromTranslation(layer.world, origin);
                    layer.bounds.offset(layer.bounds, origin);
                    bounds.unionPoint(origin);
                }
                const center = vec3.create();
                bounds.centerPoint(center);
                vec3.scale(center, center, 0.75);
                const eye = vec3.scaleAndAdd(vec3.create(), center, [1.3, 1, 0.15], bounds.boundingSphereRadius());
                mat4.targetTo(this.camera, eye, center, [0, 1, 0]);
            }
        } catch (e) {
            this.destroy(device);
            throw e;
        }
    }

    public createPanels(): Panel[] {
        return this.layers.length > 1 ? [new LayerPanel(this.layers)] : [];
    }

    public getDefaultWorldMatrix(dst: mat4): void {
        mat4.copy(dst, this.camera);
    }

    public adjustCameraController(controller: CameraController): void {
        controller.setSceneMoveSpeedMult(this.layers.length > 1 ? 6 : 0.25);
    }

    public render(device: GfxDevice, input: ViewerRenderInput): void {
        const builder = this.helper.renderGraph.newGraphBuilder();
        const mixed: { inst: GfxRenderInst, texture: GfxrResolveTextureID }[] = [];
        const manager = this.helper.renderInstManager;
        manager.setCurrentList(this.list);
        const template = this.helper.pushTemplateRenderInst();
        template.setGfxProgram(this.program);
        template.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
        template.setMegaStateFlags({ cullMode: GfxCullMode.None });
        for (const layer of this.layers) {
            if (!layer.visible || !input.camera.frustum.contains(layer.bounds))
                continue;
            template.setVertexInput(this.layout, [{ buffer: layer.vertices }], { buffer: layer.indices });
            const offs = template.allocateUniformBuffer(0, 16);
            mat4.mul(this.clipFromStage, input.camera.clipFromWorldMatrix, layer.world);
            fillMatrix4x4(template.mapUniformBufferF32(0), offs, this.clipFromStage);
            for (const draw of layer.draws) {
                const inst = manager.newRenderInst();
                const animation = layer.animations.get(draw.texture);
                if (animation) {
                    mixed.push({ inst, texture: animation.render(builder, this.helper, input.time) });
                    inst.setGfxProgram(this.animatedSurface);
                    inst.setMegaStateFlags(surfaceBlend);
                    inst.sortKey = setSortKeyDepth(makeSortKey(GfxRendererLayer.TRANSLUCENT), computeViewSpaceDepthFromWorldSpaceAABB(input.camera.viewMatrix, layer.bounds));
                } else {
                    inst.setSamplerBindingsFromTextureMappings([{ gfxTexture: layer.textures.get(draw.texture) ?? this.white, gfxSampler: this.sampler }]);
                }
                inst.setDrawCount(draw.count, draw.first);
                manager.submitRenderInst(inst);
            }
        }
        manager.popTemplate();

        const clear = opaqueBlackFullClearRenderPassDescriptor;
        const color = builder.createRenderTargetID(makeBackbufferDescSimple(GfxrAttachmentSlot.Color0, input, clear), 'Main Color');
        const depth = builder.createRenderTargetID(makeBackbufferDescSimple(GfxrAttachmentSlot.DepthStencil, input, clear), 'Main Depth');
        builder.pushPass((pass) => {
            pass.setDebugName('Map');
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, color);
            pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, depth);
            for (const { texture } of mixed)
                pass.attachResolveTexture(texture);
            pass.exec((renderer, scope) => {
                for (const { inst, texture } of mixed)
                    inst.setSamplerBindingsFromTextureMappings([{ gfxTexture: scope.getResolveTextureForID(texture), gfxSampler: this.sampler }]);
                this.list.drawOnPassRenderer(this.helper.renderCache, renderer);
            });
        });
        this.helper.antialiasingSupport.pushPasses(builder, input, color);
        builder.resolveRenderTargetToExternalTexture(color, input.onscreenTexture);
        this.helper.prepareToRender();
        builder.execute();
        this.list.reset();
    }

    public destroy(device: GfxDevice): void {
        this.helper.destroy();
        device.destroyTexture(this.white);
        for (const layer of this.layers)
            layer.destroy(device);
    }
}

class MapDesc implements SceneDesc {
    public id: string;
    public name: string;

    constructor(public number: number, area: string) {
        this.id = 'm' + number.toString().padStart(4, '0');
        this.name = `${area} (${this.id})`;
    }

    public async fetchStage(context: SceneContext) {
        const buffer = await context.dataFetcher.fetchData(`ShadowTowerAbyss/${this.id}m.stm`);
        return { number: this.number, name: this.name, buffer };
    }

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        return new StageRenderer(device, [await this.fetchStage(context)]);
    }
}

const areas: [string, number[]][] = [
    ['Shrine Below the Forest', [10, 11, 12, 13]],
    ['Quiet Shore', [22]],
    ['Blue Light Area', [33]],
    ['Insect Area', [40, 41, 42, 43]],
    ['Red Sand Spire', [50, 51, 52, 53]],
    ['White Wall Area', [60, 61, 62, 63, 64]],
    ['Poison Area', [70, 71]],
    ['Scouring Rush', [80, 81, 82, 83]],
    ['Waterfall World', [90, 91, 92]],
    ['Fog Area', [100, 101]],
    ['Cliff World', [110, 111, 112]],
    ['Illusion World', [120, 121, 122, 123]],
    ['Moving Platform Area', [130, 131, 132]],
    ['Bridge Area', [140]],
    ['Dazzling Globe Area', [150]],
];

const maps = areas.flatMap(([area, ids]) => ids.map((id) => new MapDesc(id, area)));

const world: SceneDesc = {
    id: 'world', name: 'Entire Tower',
    async createScene(device, context) {
        return new StageRenderer(device, await Promise.all(maps.map((map) => map.fetchStage(context))));
    },
};

export const sceneGroup: SceneGroup = {
    id: 'ShadowTowerAbyss', name: 'Shadow Tower Abyss',
    sceneDescs: [world, ...maps],
};
