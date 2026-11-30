import { mat4, vec3, vec4 } from 'gl-matrix';
import { AABB } from '../Geometry.js';
import { rayTriangleIntersect } from '../MathHelpers.js';
import { DeviceProgram } from '../Program.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { fillVec4 } from '../gfx/helpers/UniformBufferHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxCompareMode,
    GfxCullMode,
    GfxProgram,
    GfxSampler,
    GfxTexture,
} from '../gfx/platform/GfxPlatform.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import {
    GfxRenderInstList,
    GfxRendererLayer,
    makeSortKey,
} from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { type SixRenderMesh, worldToPartSpace } from './SixMesh.js';
import { terrainTileIndex } from './Terrain.js';

const bindings = [{ numUniformBuffers: 1, numSamplers: 2 }];
const additive = setAttachmentStateSimple(
    { depthWrite: false, depthCompare: GfxCompareMode.Always, cullMode: GfxCullMode.None },
    {
        blendMode: GfxBlendMode.Add,
        blendSrcFactor: GfxBlendFactor.One,
        blendDstFactor: GfxBlendFactor.One,
    },
);

/** Draws screen-space halos and lens reflection sprites. */
class FlareProgram extends DeviceProgram {
    /** Halo and reflection textures and flare uniforms shared by both shader stages. */
    public override both = `
layout(std140) uniform ub_Flare {
    vec4 u_Center;
    vec4 u_Size;
    vec4 u_Color;
};
layout(location = 0) uniform sampler2D u_Halo;
layout(location = 1) uniform sampler2D u_Reflection;
`;
    /** Places halo and reflection quads in screen space and calculates sprite tint. */
    public override vert = `
out vec2 v_UV;
out vec3 v_Color;
flat out int v_Sprite;
void main() {
    int i = int(uint(gl_VertexID) / 6u);
    v_Sprite = i;
    int k = int(uint(gl_VertexID) % 6u);
    v_UV = vec2((k == 1 || k == 2 || k == 4) ? 1.0 : 0.0, (k == 2 || k >= 4) ? 1.0 : 0.0);
    vec2 corner = v_UV * 2.0 - 1.0;
    vec2 p;
    vec3 tint = u_Color.rgb;
    float gain = u_Color.a;
    if (i == 0) {
        float angle = u_Center.x * 3.14;
        float c = cos(angle), s = sin(angle);
        p = u_Center.xy + u_Size.xy
            * vec2(c * corner.x + s * corner.y, s * corner.x - c * corner.y);
        gain *= clamp((88.0 - u_Center.w) / 16.0, 0.0, 1.0);
    } else {
        float offset[7] = float[7](2.0, 1.5, 0.75, 0.25, -0.75, -1.0, -2.0);
        float width[7] = float[7](8.0, 16.0, 21.44, 32.0, 16.0, 16.0, 8.0);
        p = u_Center.xy * offset[i-1] + vec2(corner.x, -corner.y) * width[i-1] * u_Size.zw;
        int channel[7] = int[7](2, 1, 0, 2, 0, 2, 1);
        vec3 filterColor = vec3(0.75);
        filterColor[channel[i-1]] = 1.0;
        tint *= filterColor;
        gain *= clamp((32.0 - u_Center.w) / 16.0, 0.0, 1.0);
    }
    v_Color = roundEven(roundEven(tint * gain * 255.0 * 2048.0) / 2048.0) / 255.0;
    gl_Position = vec4(p, 0.0, 1.0);
}
`;
    /** Tints each sprite with its halo or reflection texture. */
    public override frag = `
precision highp float;
in vec2 v_UV;
in vec3 v_Color;
flat in int v_Sprite;
void main() {
    vec3 texel = v_Sprite == 0 ? textureLod(SAMPLER_2D(u_Halo), v_UV, 0.0).rgb
        : textureLod(SAMPLER_2D(u_Reflection), v_UV, 0.0).rgb;
    gl_FragColor = vec4(v_Color * texel, 1.0);
}
`;
}

const pos = vec3.create(),
    eye = vec3.create(),
    clip = vec4.create();
const from = vec3.create(),
    dir = vec3.create(),
    localFrom = vec3.create(),
    localDir = vec3.create();
const triA = vec3.create(),
    triB = vec3.create(),
    triC = vec3.create();
const partWorld = mat4.create(),
    segmentBounds = new AABB();
const colors = [
    [1, 0.2, 0.2],
    [1, 0.85, 0],
    [0, 1, 0],
];

function readVertex(dst: vec3, vertices: Float32Array, offset: number): void {
    vec3.set(dst, vertices[offset], vertices[offset + 1], vertices[offset + 2]);
}

function hitsTriangles(
    start: vec3,
    delta: vec3,
    verts: Float32Array,
    stride: number,
    indices: Uint32Array,
    first: number,
    count: number,
    edgeTolerance = 0,
): boolean {
    for (let i = first; i < first + count; i += 3) {
        readVertex(triA, verts, indices[i] * stride);
        readVertex(triB, verts, indices[i + 1] * stride);
        readVertex(triC, verts, indices[i + 2] * stride);
        const t = rayTriangleIntersect(null, start, delta, triA, triB, triC, edgeTolerance);
        if (t > 0 && t < 1) {
            return true;
        }
    }
    return false;
}

/** Collects traffic signals, lamps and occluding meshes for lens flare rendering. */
export class LensFlares {
    private heads: { model: mat4; owner: mat4; phase: number }[] = [];
    private lamps: { position: vec3; color: vec3; owner: mat4 }[] = [];
    private objects: { model: mat4; mesh: SixRenderMesh; bounds: AABB }[] = [];
    private program: GfxProgram;

    /**
     * Prepares flare rendering and terrain visibility tests.
     * @param helper Render helper for programs and draw submissions.
     * @param halo Lamp halo texture.
     * @param reflection Reflection sprite texture.
     * @param terrainVerts Packed terrain vertices for visibility tests.
     * @param terrainIndices Terrain triangle indices.
     * @param subDim Number of terrain subtiles along each axis.
     * @param step Subtile width in world units.
     * @param batched Whether indices follow cell-batched draw order.
     */
    constructor(
        private helper: GfxRenderHelper,
        private halo: GfxTexture,
        private reflection: GfxTexture,
        private terrainVerts: Float32Array,
        private terrainIndices: Uint32Array,
        private subDim: number,
        private step: number,
        private batched: boolean,
    ) {
        this.program = helper.renderCache.createProgram(new FlareProgram());
    }

    /**
     * Registers traffic signal heads and selects their cycle phase from the signal orientation.
     * @param model Signal model-to-world transform.
     * @param mounts Head transforms relative to the signal.
     */
    public addSignal(model: mat4, mounts: mat4[]): void {
        const phase = Math.abs(model[8]) > Math.abs(model[10]) ? 0 : 18;
        for (const mount of mounts) {
            this.heads.push({ model: mat4.mul(mat4.create(), model, mount), owner: model, phase });
        }
    }

    /**
     * Registers a colored lamp flare.
     * @param model Lamp model-to-world transform.
     * @param position Lamp center in model coordinates.
     * @param color RGB flare color.
     */
    public addLamp(model: mat4, position: vec3, color: vec3): void {
        this.lamps.push({
            position: vec3.transformMat4(vec3.create(), position, model),
            color,
            owner: model,
        });
    }

    /**
     * Registers a mesh for flare visibility tests.
     * @param mesh Mesh triangles in model coordinates.
     * @param model Model-to-world transform.
     * @param localBounds Axis-aligned bounds in model coordinates.
     */
    public addOccluder(mesh: SixRenderMesh, model: mat4, localBounds: AABB): void {
        const bounds = new AABB();
        bounds.transform(localBounds, model);
        this.objects.push({ mesh, model, bounds });
    }

    private occluded(source: vec3, camera: vec3, owner: mat4, seconds: number): boolean {
        vec3.sub(dir, source, camera);
        vec3.min(segmentBounds.min, source, camera);
        vec3.max(segmentBounds.max, source, camera);
        const maxX = Math.min(this.subDim - 1, Math.floor(segmentBounds.max[0] / this.step));
        const maxZ = Math.min(this.subDim - 1, Math.floor(segmentBounds.max[2] / this.step));
        for (let x = Math.max(0, Math.floor(segmentBounds.min[0] / this.step)); x <= maxX; x++) {
            for (
                let z = Math.max(0, Math.floor(segmentBounds.min[2] / this.step));
                z <= maxZ;
                z++
            ) {
                const i = terrainTileIndex(x, z, this.subDim, this.batched);
                if (hitsTriangles(camera, dir, this.terrainVerts, 9, this.terrainIndices, i, 6)) {
                    return true;
                }
            }
        }
        for (const { mesh, model, bounds } of this.objects) {
            if (model === owner || (!mesh.pose && !AABB.intersect(segmentBounds, bounds))) {
                continue;
            }
            mesh.pose?.sample(seconds);
            for (const draw of mesh.draws) {
                const part =
                    draw.part !== undefined ? mesh.pose!.matrices[draw.part] : draw.transform;
                const transform = part ? mat4.mul(partWorld, model, part) : model;
                worldToPartSpace(localFrom, camera, transform);
                worldToPartSpace(localDir, source, transform);
                vec3.sub(localDir, localDir, localFrom);
                if (
                    hitsTriangles(
                        localFrom,
                        localDir,
                        mesh.vertices,
                        5,
                        mesh.indices,
                        draw.start,
                        draw.count,
                        0.01,
                    )
                ) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Submits visible flares for the current camera and signal cycle.
     * @param list Render list for flare draws.
     * @param input Frame time, camera and viewport.
     * @param nativeClip Clip transform for native world coordinates.
     * @param worldScale Scale from game units to viewer units.
     * @param sampler Sampler for flare textures.
     */
    public draw(
        list: GfxRenderInstList,
        input: ViewerRenderInput,
        nativeClip: mat4,
        worldScale: number,
        sampler: GfxSampler,
    ): void {
        const wm = input.camera.worldMatrix;
        const seconds = input.time / 1000;
        const cycle = seconds - Math.floor(seconds / 36) * 36;
        vec3.set(from, wm[12] / worldScale, wm[13] / worldScale, wm[14] / worldScale);
        for (const { model, phase, owner } of this.heads) {
            const time = (cycle + phase) % 36;
            const lamp = time < 15 ? 2 : time < 18 ? 1 : 0;
            vec3.set(pos, 0, (1 - lamp) * 0.8, 0.1);
            vec3.transformMat4(pos, pos, model);
            vec3.sub(eye, from, pos);
            const facing =
                (eye[0] * model[8] + eye[1] * model[9] + eye[2] * model[10]) / vec3.length(eye);
            if (facing > 0) {
                this.drawFlare(
                    list,
                    input,
                    nativeClip,
                    worldScale,
                    sampler,
                    pos,
                    owner,
                    colors[lamp],
                    facing,
                    3,
                );
            }
        }
        for (const lamp of this.lamps) {
            this.drawFlare(
                list,
                input,
                nativeClip,
                worldScale,
                sampler,
                lamp.position,
                lamp.owner,
                lamp.color,
                1,
                5,
            );
        }
    }

    private drawFlare(
        list: GfxRenderInstList,
        input: ViewerRenderInput,
        nativeClip: mat4,
        worldScale: number,
        sampler: GfxSampler,
        position: vec3,
        owner: mat4,
        rgb: ArrayLike<number>,
        gain: number,
        halfSize: number,
    ): void {
        const wm = input.camera.worldMatrix,
            proj = input.camera.projectionMatrix;
        vec4.set(clip, position[0], position[1], position[2], 1);
        vec4.transformMat4(clip, clip, nativeClip);
        vec3.sub(eye, from, position);
        const z = eye[0] * wm[8] + eye[1] * wm[9] + eye[2] * wm[10];
        if (
            z < 2 ||
            z > 88 ||
            Math.abs(clip[0]) > clip[3] ||
            Math.abs(clip[1]) > clip[3] ||
            this.occluded(position, from, owner, input.time / 1000)
        ) {
            return;
        }
        const inst = this.helper.renderInstManager.newRenderInst();
        inst.setGfxProgram(this.program);
        inst.setBindingLayouts(bindings);
        inst.setSamplerBindings(0, [
            { gfxTexture: this.halo, gfxSampler: sampler },
            { gfxTexture: this.reflection, gfxSampler: sampler },
        ]);
        const u = inst.allocateUniformBufferF32(0, 12);
        fillVec4(u, 0, clip[0] / clip[3], clip[1] / clip[3], clip[2] / clip[3], z);
        const radius = (halfSize * worldScale) / clip[3];
        fillVec4(
            u,
            4,
            proj[0] * radius,
            proj[5] * radius,
            1 / input.backbufferWidth,
            1 / input.backbufferHeight,
        );
        fillVec4(u, 8, rgb[0], rgb[1], rgb[2], gain);
        inst.setVertexInput(null, null, null);
        inst.setMegaStateFlags(additive);
        inst.setDrawCount(z < 32 ? 48 : 6);
        inst.sortKey = makeSortKey(GfxRendererLayer.TRANSLUCENT + 1);
        list.submitRenderInst(inst);
    }
}
