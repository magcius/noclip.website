import { browser } from '../platform.js';
import type { Params, Progress } from '../types.js';
import {
    GfxBlendFactor as Factor,
    GfxBlendMode as Blend,
    GfxChannelWriteMask as Write,
    GfxCompareMode as Compare,
    GfxCullMode as Cull,
    GfxFormat,
    GfxFrontFaceMode as Front,
    GfxPlatform,
    GfxPrimitiveTopology,
} from '../../../gfx/platform/GfxPlatform.js';
import type { GfxDevice, GfxRenderPass } from '../../../gfx/platform/GfxPlatform.js';
import type { BufferAttribute, BufferGeometry, Camera, Material, Scene, Vector2 } from './model.js';
import { GfxRenderCache } from '../../../gfx/render/GfxRenderCache.js';
import { GfxRenderDynamicUniformBuffer } from '../../../gfx/render/GfxRenderDynamicUniformBuffer.js';
import { makeMegaState } from '../../../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { CourseResources } from './resources.js';
import { ShaderFeature, fillDrawBuffer, prepareShader } from './program.js';
import { Color, Frustum, Matrix3, Matrix4, Sphere, Vector3 } from './math.js';
import {
    AdditiveBlending,
    AlwaysDepth,
    BackSide,
    CustomBlending,
    DoubleSide,
    MeshDepthMaterial,
    NeverDepth,
    NoBlending,
    RenderTarget,
} from './surfaces.js';

const factors = [Factor.Zero, Factor.One, Factor.SrcAlpha, Factor.OneMinusSrcAlpha, Factor.Src];
const equations = [Blend.Add, Blend.Subtract, Blend.ReverseSubtract];
const clear = { r: 0, g: 0, b: 0, a: 0 };
const origin = { z: 0, level: 0 };
const attachments = (target: Params, view = origin) => ({
    renderTarget: target.target,
    view,
    resolveTo: target.sampleCount > 1 ? target.gpu : null,
    resolveView: target.sampleCount > 1 ? view : null,
    store: true,
});
const black = new Color(0);
const sorted = (a: Params, b: Params) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder;
const opaqueSort = (a: Params, b: Params) => sorted(a, b) || a.mat.id - b.mat.id || a.z - b.z || a.id - b.id;
const alphaSort = (a: Params, b: Params) => sorted(a, b) || b.z - a.z || a.id - b.id;

function stateFor(m: Material, flipped: boolean, hasDepth: boolean, shadow: boolean) {
    const blend = m.blending;
    const custom = blend === CustomBlending;
    const transparent = blend !== NoBlending && (m.transparent || custom || blend === AdditiveBlending);
    const additive = blend === AdditiveBlending;
    const rgbBlendState = {
        blendMode: custom ? (equations[m.blendEquation] ?? Blend.Add) : Blend.Add,
        blendSrcFactor: custom
            ? factors[m.blendSrc]
            : transparent && !m.premultipliedAlpha
              ? Factor.SrcAlpha
              : Factor.One,
        blendDstFactor: custom
            ? factors[m.blendDst]
            : additive
              ? Factor.One
              : transparent
                ? Factor.OneMinusSrcAlpha
                : Factor.Zero,
    };
    const alphaBlendState = custom
        ? {
              blendMode: equations[m.blendEquationAlpha] ?? rgbBlendState.blendMode,
              blendSrcFactor: factors[m.blendSrcAlpha] ?? rgbBlendState.blendSrcFactor,
              blendDstFactor: factors[m.blendDstAlpha] ?? rgbBlendState.blendDstFactor,
          }
        : { ...rgbBlendState, blendSrcFactor: Factor.One };
    const side = shadow && m.side !== DoubleSide ? 1 - m.side : m.side;
    return makeMegaState({
        attachmentsState: [
            {
                channelWriteMask: m.colorWrite && !shadow ? Write.AllChannels : Write.None,
                rgbBlendState,
                alphaBlendState,
            },
        ],
        cullMode: side === DoubleSide ? Cull.None : side === BackSide ? Cull.Front : Cull.Back,
        frontFace: flipped ? Front.CW : Front.CCW,
        depthCompare:
            !hasDepth || !m.depthTest || m.depthFunc === AlwaysDepth
                ? Compare.Always
                : m.depthFunc === NeverDepth
                  ? Compare.Never
                  : Compare.LessEqual,
        depthWrite: hasDepth && m.depthTest && m.depthWrite,
        polygonOffset: false,
    });
}

function pipelineFor(
    cache: GfxRenderCache,
    shader: Params,
    mesh: Params,
    mat: Material,
    flipped: boolean,
    shadow: boolean,
    color: Params,
    depth: Params
) {
    const last = shader.pipeline;
    const depthFormat = depth?.pixel ?? null;
    if (
        last &&
        last.layout === mesh.layout &&
        last.flipped === flipped &&
        last.shadow === shadow &&
        last.color === color.pixel &&
        last.samples === color.sampleCount &&
        last.depthFormat === depthFormat &&
        last.transparent === mat.transparent &&
        last.wire === mat.wireframe &&
        last.blending === mat.blending &&
        last.depthWrite === mat.depthWrite &&
        last.depthTest === mat.depthTest &&
        last.depthFunc === mat.depthFunc &&
        last.side === mat.side &&
        last.colorWrite === mat.colorWrite &&
        last.premultipliedAlpha === mat.premultipliedAlpha &&
        mat.blending !== CustomBlending
    )
        return last.pipeline;
    const spec = shader.spec;
    const pipeline = cache.createRenderPipeline({
        bindingLayouts: [spec.layout],
        inputLayout: mesh.layout,
        program: spec.program,
        topology: mat.wireframe ? GfxPrimitiveTopology.Lines : GfxPrimitiveTopology.Triangles,
        megaStateDescriptor: stateFor(mat, flipped, !!depth, shadow),
        colorAttachmentFormats: [color.pixel],
        depthStencilAttachmentFormat: depthFormat,
        sampleCount: color.sampleCount,
    });
    shader.pipeline = {
        pipeline,
        layout: mesh.layout,
        color: color.pixel,
        samples: color.sampleCount,
        depthFormat,
        flipped,
        shadow,
        transparent: mat.transparent,
        wire: mat.wireframe,
        blending: mat.blending,
        depthWrite: mat.depthWrite,
        depthTest: mat.depthTest,
        depthFunc: mat.depthFunc,
        side: mat.side,
        colorWrite: mat.colorWrite,
        premultipliedAlpha: mat.premultipliedAlpha,
    };
    return pipeline;
}

const identity = new Matrix4();
const sphere = new Sphere(),
    vp = new Matrix4(),
    frustum = new Frustum();
const mv = new Matrix4(),
    normal = new Matrix3(),
    emission = new Color();

function visibleDraws(
    scene: Scene,
    camera: Camera,
    shadows: boolean,
    transparentSort: typeof alphaSort,
    contents: Params
) {
    const depth: Params[] = [],
        opaque: Params[] = [],
        transparent: Params[] = [],
        suns = [];
    let hemi = null;
    vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(vp);
    function draw(obj: Params, groupOrder: number) {
        if (!obj.material?.visible) return;
        const mat = scene.overrideMaterial ?? obj.material;
        if (obj.frustumCulled || mat.transparent) {
            const src = obj.isInstancedMesh || (obj.isSkinnedMesh && obj.boundingSphere) ? obj : obj.geometry;
            if (!src.boundingSphere) src.computeBoundingSphere();
            sphere.copy(src.boundingSphere).applyMatrix4(obj.matrixWorld);
            if (obj.frustumCulled && !frustum.intersectsSphere(sphere)) return;
        }
        const z = mat.transparent ? sphere.center.applyMatrix4(vp).z : 0;
        if (!shadows && obj.depthPrepass && !scene.overrideMaterial) depth.push({ mat: obj.depthPrepass, object: obj });
        const dest = mat.transparent && !shadows ? transparent : opaque;
        dest.push({ mat, object: obj, groupOrder, renderOrder: obj.renderOrder, z, id: obj.id });
    }
    const mask = camera.layers.mask;
    for (const light of contents.lights) {
        if (!shadows && !(mask & light.layers.mask)) continue;
        if (light.isDirectionalLight) suns.push(light);
        if (light.isHemisphereLight) hemi = light;
    }
    if (shadows) {
        for (const item of contents.casters) draw(item.obj, item.groupOrder);
    } else {
        for (const [layer, items] of contents.layers)
            if (mask & layer) for (const item of items) draw(item.obj, item.groupOrder);
    }
    opaque.sort(opaqueSort);
    transparent.sort(transparentSort);
    return { draws: depth.concat(opaque, transparent), suns, hemi };
}

function passUniforms(camera: Camera, scene: Scene, suns: Params[], hemi: Params) {
    const sun = suns[0],
        fog = scene.fog;
    const values: Params = {
        projectionMatrix: camera.projectionMatrix,
        viewMatrix: camera.matrixWorldInverse,
        cameraPosition: camera.position,
        isOrthographic: !!camera.isOrthographicCamera,
        fogColor: fog?.color ?? black,
        fogDensity: fog?.density ?? 0,
        fogNear: fog?.near ?? 1,
        fogFar: fog?.far ?? 1000,
        sunDirection: sun
            ? new Vector3().subVectors(sun.position, sun.target.position).transformDirection(camera.matrixWorldInverse)
            : [0, 1, 0],
        sunColor: sun ? sun.color.clone().multiplyScalar(sun.intensity) : black,
        hemiGround: hemi ? hemi.groundColor.clone().multiplyScalar(hemi.intensity) : black,
        hemiSky: hemi ? hemi.color.clone().multiplyScalar(hemi.intensity) : black,
        sunBias: [],
        sunOffset: [],
        sunAmount: [],
    };
    for (let i = 0; i < suns.length; i++) {
        const s = suns[i].shadow;
        values['shadow' + i] = s.map?.depthTexture;
        values['sunView' + i] = s.matrix;
        values.sunBias.push(s.bias);
        values.sunOffset.push(s.normalBias);
        values.sunAmount.push(s.intensity ?? 1);
    }
    return values;
}

export class ResortRenderer {
    readonly device: GfxDevice;
    readonly cache: GfxRenderCache;
    readonly uniforms: GfxRenderDynamicUniformBuffer;
    readonly gpu: CourseResources;
    readonly capabilities: { reverseDepthBuffer: boolean; maxSamples: number; getMaxAnisotropy: () => number };
    readonly extensions: Set<string>;

    viewport = { width: 1, height: 1 };
    frame = new RenderTarget(1, 1);
    rt: RenderTarget | null = null;
    layer = 0;
    autoClear = true;
    shadowMap = { autoUpdate: true };
    transparentSort = alphaSort;
    programs = new Map();
    variants = new WeakMap();
    shadowMaterials = new WeakMap();
    updatedSkeletons = new Set();

    constructor(device: GfxDevice) {
        this.device = device;
        this.cache = new GfxRenderCache(device);
        this.uniforms = new GfxRenderDynamicUniformBuffer(device);
        this.gpu = new CourseResources(device, this.cache);
        const supported = (fmt: GfxFormat) => device.queryTextureFormatSupported(fmt, 16, 16);
        this.capabilities = {
            reverseDepthBuffer: false,
            maxSamples: Math.max(...device.queryLimits().supportedSampleCounts),
            getMaxAnisotropy: () => 8,
        };
        const formats = new Set<string>();
        const canvas =
            device.queryVendorInfo().platform === GfxPlatform.WebGL2
                ? (device as GfxDevice & { getCanvas?(): HTMLCanvasElement }).getCanvas?.()
                : null;
        if (
            canvas ? canvas.getContext('webgl2')?.getExtension('EXT_color_buffer_float') : supported(GfxFormat.F16_RGBA)
        )
            formats.add('EXT_color_buffer_float');
        if (supported(GfxFormat.BC7) && supported(GfxFormat.BC6H_UNORM)) formats.add('EXT_texture_compression_bptc');
        if (supported(GfxFormat.BC3) && supported(GfxFormat.BC1_SRGB)) formats.add('WEBGL_compressed_texture_s3tc');
        this.extensions = formats;
    }
    get output() {
        return this.gpu.target(this.frame).color.gpu;
    }
    setDrawingBufferSize(width: number, height: number) {
        Object.assign(this.viewport, { width, height });
        this.frame.setSize(width, height);
    }
    getDrawingBufferSize(v: Vector2) {
        return v.set(this.viewport.width, this.viewport.height);
    }
    getRenderTarget() {
        return this.rt;
    }
    setRenderTarget(target: RenderTarget | null, layer = 0) {
        this.rt = target;
        this.layer = layer;
    }
    initRenderTarget(rt: RenderTarget) {
        this.gpu.target(rt);
    }
    shader(obj: Params, mat: Material, flags: number) {
        let index = flags;
        if (obj.isInstancedMesh) index |= ShaderFeature.Instancing;
        if (obj.isSkinnedMesh) index |= ShaderFeature.Skinning;
        if (obj.geometry.attributes.color?.itemSize === 4) index |= ShaderFeature.VertexAlpha;
        let variants = this.variants.get(mat);
        if (!variants || variants.version !== mat.version) {
            variants = { version: mat.version };
            this.variants.set(mat, variants);
        }
        return (variants[index] ??= prepareShader(this, obj, mat, flags));
    }
    depthMaterial(obj: Params) {
        if (obj.customDepthMaterial) return obj.customDepthMaterial;
        const m = obj.material;
        if (!this.shadowMaterials.has(m))
            this.shadowMaterials.set(
                m,
                new MeshDepthMaterial({ side: m.side, map: m.alphaTest ? m.map : null, alphaTest: m.alphaTest })
            );
        return this.shadowMaterials.get(m);
    }
    flags(scene: Scene, obj: Params, mat: Material, shadows: boolean) {
        let flags = this.rt ? 0 : ShaderFeature.OutputSRGB;
        if (mat.fog && scene.fog) {
            flags |= ShaderFeature.Fog;
            if (scene.fog.density !== undefined) flags |= ShaderFeature.FogExp2;
        }
        if (shadows && mat.isMeshStandardMaterial && obj.receiveShadow) flags |= ShaderFeature.Shadows;
        return flags;
    }
    async compile(scene: Scene, signal: AbortSignal, progress: Progress) {
        const { device } = this;
        const prepare = device.queryVendorInfo().platform === GfxPlatform.WebGL2 && (browser?.deviceMemory ?? 8) > 4;
        const target = prepare && this.gpu.target(this.rt ?? this.frame);
        const pending = new Map();
        scene.traverse((obj: Params) => {
            if (!obj.isMesh || !obj.material) return;
            const mat = obj.material;
            const shader = this.shader(obj, mat, this.flags(scene, obj, mat, true));
            const spec = shader.spec;
            if (!prepare || spec.prepared || pending.has(spec) || !obj.geometry.attributes.position) return;
            const mesh = this.gpu.mesh(obj, spec, mat.wireframe);
            const flipped = obj.matrixWorld.determinant() < 0;
            pending.set(spec, pipelineFor(this.cache, shader, mesh, mat, flipped, false, target.color, target.depth));
        });
        const count = pending.size;
        const deadline = performance.now() + 5000;
        while (pending.size && performance.now() < deadline) {
            signal.throwIfAborted();
            const before = pending.size;
            const start = performance.now();
            let pass: GfxRenderPass | undefined;
            try {
                for (const [spec, pipeline] of pending) {
                    if (!device.pipelineQueryReady(pipeline)) continue;
                    pass ??= device.createRenderPass({
                        colorAttachments: [{ ...attachments(target.color), clearColor: 'load', resolveTo: null }],
                        depthStencilAttachment: target.depth
                            ? {
                                  ...attachments(target.depth),
                                  clearDepth: 'load',
                                  clearStencil: 'load',
                                  resolveTo: null,
                              }
                            : null,
                        occlusionQueryPool: null,
                    });
                    pass.setPipeline(pipeline);
                    spec.prepared = true;
                    pending.delete(spec);
                    if (performance.now() - start > 16) break;
                }
            } finally {
                if (pass) device.submitPass(pass);
            }
            if (pending.size !== before) progress(1 - pending.size / count);
            if (pending.size) await new Promise(resolve => setTimeout(resolve, pass ? 0 : 16));
        }
    }
    preloadGeometry(scene: Scene, geometry: Iterable<[Params, BufferGeometry]>) {
        const memory = browser?.deviceMemory ?? 8;
        if (memory <= 4) return;
        const inputs = function* (renderer: ResortRenderer): Generator<[Params, BufferAttribute | null, boolean]> {
            for (const [obj, g] of geometry) {
                const mat = obj.material;
                const shader = renderer.shader(obj, mat, renderer.flags(scene, obj, mat, true));
                yield [g, g.index, true];
                for (const { name } of shader.spec.attrs) {
                    const attr = g.attributes[name];
                    if (attr) yield [g, attr, false];
                    else if (name === 'instanceMatrix') yield [obj, obj.instanceMatrix, false];
                }
            }
        };
        this.gpu.preloadBuffers(inputs(this), (memory >= 16 ? 384 : 192) * 1024 * 1024);
    }
    collect(scene: Scene) {
        if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
        const layers = new Map(),
            lights: Params[] = [],
            casters: Params[] = [];
        function visit(obj: Params, groupOrder: number) {
            if (!obj.visible) return;
            if (obj.isGroup) groupOrder = obj.renderOrder;
            if (obj.isDirectionalLight || obj.isHemisphereLight) lights.push(obj);
            if (obj.isMesh) {
                const mask = obj.layers.mask;
                let list = layers.get(mask);
                if (!list) layers.set(mask, (list = []));
                const item = { obj, groupOrder };
                list.push(item);
                if (obj.castShadow) casters.push(item);
            }
            for (const child of obj.children) visit(child, groupOrder);
        }
        visit(scene, 0);
        return { layers, lights, casters };
    }
    render(scene: Scene, camera: Camera, objects = this.collect(scene)) {
        this.updatedSkeletons.clear();
        if (!camera.parent && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
        const contents = visibleDraws(scene, camera, false, this.transparentSort, objects);
        if (this.shadowMap.autoUpdate)
            for (const sun of contents.suns) {
                const s = sun.shadow;
                if (!sun.castShadow || (s.map && !s.autoUpdate && !s.needsUpdate)) continue;
                s.map ??= new RenderTarget(s.mapSize.x, s.mapSize.y);
                s.updateMatrices(sun);
                this.pass(
                    scene,
                    s.camera,
                    s.map,
                    0,
                    visibleDraws(scene, s.camera, true, this.transparentSort, objects),
                    true
                );
                s.needsUpdate = false;
            }
        this.pass(scene, camera, this.rt ?? this.frame, this.layer, contents, false);
    }
    pass(
        scene: Scene,
        camera: Camera,
        rt: RenderTarget,
        layer: number,
        { draws, suns, hemi }: Params,
        shadow: boolean
    ) {
        const { device, cache, gpu, uniforms } = this;
        const { color, depth } = gpu.target(rt);
        const data = passUniforms(camera, scene, suns, hemi);
        const activeShadows = !shadow && suns.length === 3 && suns.every((s: Params) => s.shadow.map);
        const commands = [];
        const viewNormal = new Matrix3().getNormalMatrix(camera.matrixWorldInverse);
        const sharedInputs = new Map(),
            templates = new Map();
        for (const item of draws) {
            const obj = item.object,
                g = obj.geometry;
            const count = obj.isInstancedMesh ? obj.count : (g.instanceCount ?? 1);
            if (!count || !g.drawRange.count) continue;
            const mat = shadow ? this.depthMaterial(obj) : item.mat;
            if (obj.isSkinnedMesh && obj.skeleton?.bones?.length && !this.updatedSkeletons.has(obj.skeleton)) {
                this.updatedSkeletons.add(obj.skeleton);
                if (!obj.skeleton.boneTexture) obj.skeleton.computeBoneTexture();
                obj.skeleton.update();
            }
            const flags = shadow ? 0 : this.flags(scene, obj, mat, activeShadows);
            const shader = this.shader(obj, mat, flags);
            const { spec } = shader;
            const wire = mat.wireframe;
            const mesh = gpu.mesh(obj, spec, wire);
            const local = !obj.matrixWorldAutoUpdate && obj.matrixWorld.equals(identity);
            const flipped = !local && obj.matrixWorld.determinant() < 0;
            const pipeline = pipelineFor(cache, shader, mesh, mat, flipped, shadow, color, depth);
            const start = g.drawRange.start,
                available = (g.index ?? g.attributes.position)?.count;
            const size = available === undefined ? g.drawRange.count : Math.min(g.drawRange.count, available - start);
            if (!Number.isFinite(size) || size <= 0) continue;
            const share = local && !obj.isSkinnedMesh;
            const shared = share ? sharedInputs.get(shader) : null;
            let offset, samplers;
            if (shared) {
                offset = shared.offset;
                samplers = shared.samplers;
            } else {
                const lookup = (name: string, ref?: Params) => {
                    if (name.startsWith('fog') && scene.fog && name in data) return data[name];
                    if (ref) return ref.value;
                    switch (name) {
                        case 'modelMatrix':
                            return obj.matrixWorld;
                        case 'modelViewMatrix':
                            return local ? camera.matrixWorldInverse : mv;
                        case 'normalMatrix':
                            return local ? viewNormal : normal;
                        case 'diffuse':
                            return mat.color;
                        case 'emissive':
                            return emission.copy(mat.emissive).multiplyScalar(mat.emissiveIntensity);
                        case 'mapTransform':
                            return mat.map
                                ? [mat.map.repeat.x, mat.map.repeat.y, mat.map.offset.x, mat.map.offset.y]
                                : [1, 1, 0, 0];
                        case 'envMapIntensity':
                            return mat.envMapIntensity ?? 1;
                        case 'envMip':
                            return mat.envMap ? gpu.texture(mat.envMap).levels - 1 : 0;
                        case 'boneTexture':
                            return obj.skeleton?.boneTexture;
                        case 'bindMatrix':
                            return obj.bindMatrix;
                        case 'bindMatrixInverse':
                            return obj.bindMatrixInverse;
                        default:
                            return data[name] ?? mat[name as keyof Material];
                    }
                };
                const template = share && templates.get(spec);
                samplers = new Array(spec.samplers.length);
                for (let i = 0; i < samplers.length; i++) {
                    const s = spec.samplers[i];
                    const ref = shader.textures[i];
                    if (template && (ref || s.shared) && ref === template.textures[i]) {
                        samplers[i] = template.samplers[i];
                        continue;
                    }
                    const texture = ref ? ref.value : lookup(s.name);
                    samplers[i] =
                        texture === rt.texture || texture === rt.depthTexture
                            ? gpu.blank
                            : gpu.binding(texture, s.comparison);
                }
                if (!local) {
                    mv.multiplyMatrices(camera.matrixWorldInverse, obj.matrixWorld);
                    if (spec.needsNormal) normal.getNormalMatrix(mv);
                }
                offset = fillDrawBuffer(uniforms, spec, lookup, shader.uniforms, template);
                if (share) {
                    sharedInputs.set(shader, { offset, samplers });
                    if (!template && spec.words)
                        templates.set(spec, {
                            start: offset / 4,
                            sources: shader.uniforms,
                            textures: shader.textures,
                            samplers,
                        });
                }
            }
            commands.push({
                spec,
                pipeline,
                mesh,
                samplers,
                offset,
                count,
                first: wire ? start * 2 : start,
                n: wire ? size * 2 : size,
            });
        }
        uniforms.prepareToRender();
        const reset = shadow || this.autoClear;
        const pass = device.createRenderPass({
            colorAttachments: [{ ...attachments(color, { level: 0, z: layer }), clearColor: reset ? clear : 'load' }],
            depthStencilAttachment: depth
                ? { ...attachments(depth), clearDepth: reset ? 1 : 'load', clearStencil: 'load' }
                : null,
            occlusionQueryPool: null,
        });
        try {
            pass.setViewport(rt.viewport.x, rt.viewport.y, rt.viewport.z, rt.viewport.w);
            let previousPipeline, previousSamplers, previousOffset;
            const offsets = [0];
            for (const cmd of commands) {
                const { pipeline, spec, mesh, offset, count, first, n } = cmd;
                if (pipeline !== previousPipeline) {
                    device.pipelineForceReady(pipeline);
                    pass.setPipeline(pipeline);
                    previousPipeline = pipeline;
                    previousSamplers = null;
                }
                pass.setVertexInput(mesh.layout, mesh.buffers, mesh.index);
                if (cmd.samplers !== previousSamplers || offset !== previousOffset) {
                    const bindings = cache.createBindings({
                        bindingLayout: spec.layout,
                        samplerBindings: cmd.samplers,
                        uniformBufferBindings: spec.words
                            ? [{ buffer: uniforms.gfxBuffer!, byteSize: spec.words * 4 }]
                            : [],
                    });
                    offsets[0] = offset;
                    pass.setBindings(0, bindings, spec.words ? offsets : []);
                    previousSamplers = cmd.samplers;
                    previousOffset = offset;
                }
                if (mesh.index) pass.drawIndexedInstanced(n, first, count);
                else pass.drawInstanced(n, first, count);
            }
        } finally {
            device.submitPass(pass);
        }
        if (rt.texture.generateMipmaps && layer === rt.depth - 1) color.mips?.generate();
    }
    dispose() {
        this.gpu.destroy();
        this.uniforms.destroy();
        this.cache.destroy();
        this.programs.clear();
    }
}
