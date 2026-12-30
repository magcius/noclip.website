import { vec3 } from "gl-matrix";
import { Camera, computeViewSpaceDepthFromWorldSpacePoint } from "../../Camera";
import { AABB } from "../../Geometry";
import { GfxDevice, GfxMegaStateDescriptor, GfxSamplerBinding, GfxSamplerDescriptor } from "../../gfx/platform/GfxPlatform";
import { GfxRenderCache } from "../../gfx/render/GfxRenderCache";
import { GfxRenderInstManager } from "../../gfx/render/GfxRenderInstManager";
import { SpyroBlendMode } from "../bin/texture";
import { SpyroGroundPart, SpyroGroundTriangle } from "../bin/ground";
import { makeDrawPass, submitDrawPass, translatePositionToNoclip, SpyroBuffers, SpyroDrawPass, SpyroMesh, SpyroTexture } from "../render";
import { getShaderFlags, SpyroShaderFlags } from "../shader";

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

export class SpyroGroundRenderer {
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
