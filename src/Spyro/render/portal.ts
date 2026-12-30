import { mat4, vec3, vec4 } from "gl-matrix";
import { computeViewMatrixSkybox, computeViewSpaceDepthFromWorldSpacePoint } from "../../Camera";
import { AABB } from "../../Geometry";
import { setAttachmentStateSimple } from "../../gfx/helpers/GfxMegaStateDescriptorHelpers";
import { GfxChannelWriteMask, GfxCompareMode, GfxDevice, GfxMegaStateDescriptor, GfxSamplerDescriptor, GfxStencilOp } from "../../gfx/platform/GfxPlatform";
import { GfxProgram } from "../../gfx/platform/GfxPlatformImpl";
import { GfxRenderCache } from "../../gfx/render/GfxRenderCache";
import { GfxRendererLayer, GfxRenderInst, GfxRenderInstManager, makeSortKey } from "../../gfx/render/GfxRenderInstManager";
import { clamp, getMatrixTranslation } from "../../MathHelpers";
import { Destroyable } from "../../SceneBase";
import { ViewerRenderInput } from "../../viewer";
import { SpyroPortalMode } from "../bin/portal";
import { SpyroGround, SpyroGroundTriangle } from "../ground";
import { SpyroPortal } from "../portal";
import { fillSceneParams, makeDrawPass, translatePositionToNoclip, SpyroBuffers, SpyroDrawPass, SpyroMesh, SpyroTexture } from "../render";
import { SpyroSkyBuffers } from "./sky";
import { getShaderFlags, SpyroShader, SpyroShaderFlags } from "../shader";
import { SpyroBlendMode } from "../bin/texture";

const enum Step {
    STENCIL,
    UNDER,
    SKY,
    OVER,
    DEPTH,
    COUNT
}

interface Triangle {
    origin: number[];
    normal: number[];
    tangent: number[];
    bitangent: number[];
    outline: number[][];
    winding: number;
    bottomEdge: number;
}

interface Straddler {
    portalIndex: number;
    partIndex: number;
    triangles: SpyroGroundTriangle[];
    corners: vec3[];
}

interface StraddlerPass extends SpyroDrawPass {
    portalIndex: number;
    corners: vec3[];
    depthBias: number;
}

interface Draw {
    mode: SpyroPortalMode;
    sky: SpyroSkyBuffers;
    bounds: AABB;
    center: vec3;
    depthPoint: vec3;
    apex: vec3;
    edgeAngle: number;
    twoSided: boolean;
    range: number;
    backgroundColor: vec3;
    farColor: vec3 | null;
    outlineOffset: number;
    outlineCount: number;
    depthKey: number;
}

const MEGA_STATE_STENCIL: Partial<GfxMegaStateDescriptor> = { depthWrite: false, stencilCompare: GfxCompareMode.Always, stencilWrite: true, stencilPassOp: GfxStencilOp.Replace };
const MEGA_STATE_SKY: Partial<GfxMegaStateDescriptor> = { depthCompare: GfxCompareMode.Always, depthWrite: false, stencilCompare: GfxCompareMode.Equal };
const MEGA_STATE_UNDER: Partial<GfxMegaStateDescriptor> = { stencilCompare: GfxCompareMode.NotEqual };
const MEGA_STATE_DEPTH: Partial<GfxMegaStateDescriptor> = setAttachmentStateSimple({ depthWrite: true }, { channelWriteMask: GfxChannelWriteMask.None });
const PLANE_TOLERANCE = 0.5;
const FADE_START = 768;
const FADE_END = 1024;
const FAR_FADE_END = 2048;
const EDGE_ON_MIN = 64 / 4096;
const EDGE_ON_MAX = 1983 / 4096;
const PLANE_MIN_DISTANCE = 10;
const SCREEN_NEAR = -2047 / 16;
const SCREEN_CLOSED_RANGE = 2688;
const SCREEN_FADE_START = 1024;
const SCREEN_FADE_END = 1280;
const SCREEN_FADE_MAX = 4095 / 4096;
const SHIMMER_BASE = 224;
const SHIMMER_AMPLITUDE = 16;
const SHIMMER_BLUE = 192;
const SCREEN_CENTER_X = 256;
const SCREEN_CENTER_Y = 120;
const SCREEN_SCALE_X = 341;
const SCREEN_SCALE_Y = 213;
const SCRATCH_VIEW = mat4.create();
const SCRATCH_SCREEN = mat4.create();
const SCRATCH_CAMERA = vec3.create();
const SCRATCH_FILL = vec4.create();
const SCRATCH_SKY = vec4.create();

function getSortKey(index: number, step: Step): number {
    return makeSortKey(GfxRendererLayer.OPAQUE + 2, index * Step.COUNT + step);
}

function dotOffset(p: number[], origin: number[], axis: number[]): number {
    return (p[0] - origin[0]) * axis[0] + (p[1] - origin[1]) * axis[1] + (p[2] - origin[2]) * axis[2];
}

function getPlaneCoords(triangle: Triangle, p: number[]): number[] {
    return [dotOffset(p, triangle.origin, triangle.tangent), dotOffset(p, triangle.origin, triangle.bitangent)];
}

export class SpyroPortalRenderer implements Destroyable {
    public distanceEffects: boolean = true;
    public showClosed: boolean = false;
    public hasClosedPortals: boolean;
    public hiddenTriangles = new Set<SpyroGroundTriangle>();
    private program: GfxProgram;
    private draws: Draw[] = [];
    private outlineBuffers: SpyroBuffers;
    private straddlerBuffers: SpyroBuffers | null = null;
    private straddlerPasses: StraddlerPass[] = [];

    constructor(cache: GfxRenderCache, level: SpyroGround, portals: SpyroPortal[], textures: SpyroTexture[], sampler: GfxSamplerDescriptor) {
        this.program = cache.createProgram(new SpyroShader(SpyroShaderFlags.FADE));
        const mesh = new SpyroMesh(false);
        for (let i = 0; i < portals.length; i++) {
            const portal = portals[i];
            const points = portal.points;
            const bounds = new AABB();
            const center = vec3.create();
            for (const p of points) {
                const point = translatePositionToNoclip(vec3.create(), p);
                bounds.unionPoint(point);
                vec3.scaleAndAdd(center, center, point, 1 / points.length);
            }
            const vertices = points.map((p, index) => mesh.addVertex(i, index, 0, p, portal.sky.background));
            const outlineOffset = mesh.indices.length;
            for (let j = 1; j < vertices.length - 1; j++) {
                mesh.indices.push(vertices[0], vertices[j], vertices[j + 1]);
            }
            this.draws.push({
                mode: portal.mode,
                sky: new SpyroSkyBuffers(cache, portal.sky),
                bounds,
                center,
                depthPoint: translatePositionToNoclip(vec3.create(), portal.depthPoint),
                apex: translatePositionToNoclip(vec3.create(), points[2]),
                edgeAngle: Math.atan2(points[points.length - 1][1] - points[0][1], points[points.length - 1][0] - points[0][0]),
                twoSided: portal.twoSided,
                range: portal.range ?? 0,
                backgroundColor: vec3.fromValues(portal.sky.background[0] / 255, portal.sky.background[1] / 255, portal.sky.background[2] / 255),
                farColor: portal.farColor !== null ? vec3.fromValues(portal.farColor[0] / 255, portal.farColor[1] / 255, portal.farColor[2] / 255) : null,
                outlineOffset,
                outlineCount: mesh.indices.length - outlineOffset,
                depthKey: 0
            });
        }
        this.outlineBuffers = mesh.buildBuffers(cache);
        this.hasClosedPortals = portals.some((portal) => portal.range === 0);

        const shapes = portals.map((portal) => {
            if (portal.mode !== SpyroPortalMode.SKYBOX) {
                return [];
            }
            const points = portal.points;
            const count = points.length;
            let bottomEdge = 0;
            for (let i = 1; i < count; i++) {
                if (points[i][2] + points[(i + 1) % count][2] < points[bottomEdge][2] + points[(bottomEdge + 1) % count][2]) {
                    bottomEdge = i;
                }
            }
            const triangles: Triangle[] = [];
            for (let i = 1; i < count - 1; i++) {
                const indices = [0, i, i + 1];
                const [p0, p1, p2] = indices.map((c) => points[c]);
                const normal = vec3.cross(vec3.create(), vec3.sub(vec3.create(), p1 as vec3, p0 as vec3), vec3.sub(vec3.create(), p2 as vec3, p0 as vec3));
                vec3.normalize(normal, normal);
                const tangent = vec3.normalize(vec3.create(), vec3.fromValues(-normal[1], normal[0], 0));
                const bitangent = vec3.cross(vec3.create(), normal, tangent);
                const triangle: Triangle = {
                    origin: p0, normal: [...normal], tangent: [...tangent], bitangent: [...bitangent], outline: [], winding: 1,
                    bottomEdge: indices.findIndex((c, k) => c === bottomEdge && (c + 1) % count === indices[(k + 1) % 3])
                };
                triangle.outline = [p0, p1, p2].map((p) => getPlaneCoords(triangle, p));
                const [a, b, c] = triangle.outline;
                triangle.winding = Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]));
                triangles.push(triangle);
            }
            return triangles;
        });

        const straddlerMap = new Map<number[], Straddler>();
        for (let partIndex = 0; partIndex < level.parts.length; partIndex++) {
            const part = level.parts[partIndex];
            for (const polygon of part.triangles) {
                if (polygon.blendMode !== SpyroBlendMode.OPAQUE) {
                    continue;
                }
                let straddler = straddlerMap.get(polygon.corners);
                if (straddler === undefined) {
                    const corners = polygon.corners.map((vi) => part.vertices[vi]);
                    const portalIndex = shapes.findIndex((triangles) => triangles.some((triangle) => {
                        const distances = corners.map((c) => dotOffset(c, triangle.origin, triangle.normal));
                        const cut: number[][] = [];
                        for (let i = 0; i < corners.length; i++) {
                            const j = (i + 1) % corners.length;
                            const di = distances[i], dj = distances[j];
                            if (Math.abs(di) <= PLANE_TOLERANCE) {
                                cut.push(getPlaneCoords(triangle, corners[i]));
                            }
                            if ((di > PLANE_TOLERANCE && dj < -PLANE_TOLERANCE) || (di < -PLANE_TOLERANCE && dj > PLANE_TOLERANCE)) {
                                const t = di / (di - dj);
                                cut.push(getPlaneCoords(triangle, corners[i].map((v, k) => v + (corners[j][k] - v) * t)));
                            }
                        }
                        const outline = triangle.outline;
                        return cut.some((a, k) => {
                            const b = cut[(k + 1) % cut.length];
                            let t0 = 0, t1 = 1;
                            for (let l = 0; l < outline.length; l++) {
                                const p = outline[l], q = outline[(l + 1) % outline.length];
                                const ex = q[0] - p[0], ey = q[1] - p[1];
                                const length = Math.hypot(ex, ey);
                                const nx = -ey / length * triangle.winding, ny = ex / length * triangle.winding;
                                const inset = l === triangle.bottomEdge ? PLANE_TOLERANCE : -PLANE_TOLERANCE;
                                const fa = (a[0] - p[0]) * nx + (a[1] - p[1]) * ny - inset;
                                const fb = (b[0] - p[0]) * nx + (b[1] - p[1]) * ny - inset;
                                if (fa < 0 && fb < 0) {
                                    return false;
                                } else if (fa < 0) {
                                    t0 = Math.max(t0, fa / (fa - fb));
                                } else if (fb < 0) {
                                    t1 = Math.min(t1, fa / (fa - fb));
                                }
                            }
                            return t0 <= t1;
                        });
                    }));
                    if (portalIndex < 0) {
                        continue;
                    }
                    straddler = { portalIndex, partIndex, triangles: [], corners: corners.map((c) => translatePositionToNoclip(vec3.create(), c)) };
                    straddlerMap.set(polygon.corners, straddler);
                }
                straddler.triangles.push(polygon);
                this.hiddenTriangles.add(polygon);
            }
        }
        const straddlers = [...straddlerMap.values()];
        if (straddlers.length > 0) {
            const mesh = new SpyroMesh(true);
            const gfxSampler = cache.createSampler(sampler);
            for (const straddler of straddlers) {
                const part = level.parts[straddler.partIndex];
                const offset = mesh.indices.length;
                for (const polygon of straddler.triangles) {
                    for (let i = 0; i < 3; i++) {
                        const vi = polygon.vertices[i], ci = polygon.colors[i];
                        mesh.indices.push(mesh.addVertex(straddler.partIndex, vi, ci, part.vertices[vi], part.colors[ci], polygon.uvs[i]));
                    }
                }
                const polygon = straddler.triangles[0];
                const texture = polygon.textureIndex !== null ? textures[polygon.textureIndex] : null;
                const flags = texture !== null ? getShaderFlags(texture, polygon.blendMode, false, polygon.isWater) : SpyroShaderFlags.NONE;
                this.straddlerPasses.push({
                    ...makeDrawPass(cache, flags, null, null, mesh.indices.length - offset, offset),
                    samplerBindings: texture !== null ? [{ gfxTexture: texture.gfxTexture, gfxSampler }] : null,
                    portalIndex: straddler.portalIndex,
                    corners: straddler.corners,
                    depthBias: polygon.depthBias
                });
            }
            this.straddlerBuffers = mesh.buildBuffers(cache);
        }
    }

    public prepareToRender(renderInstManager: GfxRenderInstManager, viewerInput: ViewerRenderInput, ticks: number, useLowLOD: boolean) {
        const camera = viewerInput.camera;
        const template = renderInstManager.pushTemplate();
        template.setGfxProgram(this.program);

        computeViewMatrixSkybox(SCRATCH_VIEW, camera);
        mat4.rotateY(SCRATCH_VIEW, SCRATCH_VIEW, -ticks * 2 / 4096 * Math.PI * 2);
        mat4.mul(SCRATCH_VIEW, camera.projectionMatrix, SCRATCH_VIEW);

        const tanY = Math.tan(camera.fovY / 2);
        const scaleX = 1 / (SCREEN_SCALE_X * tanY * camera.aspect);
        const scaleY = -1 / (SCREEN_SCALE_Y * tanY);
        mat4.set(SCRATCH_SCREEN, scaleX, 0, 0, 0, 0, scaleY, 0, 0, 0, 0, 0, 0, -SCREEN_CENTER_X * scaleX, -SCREEN_CENTER_Y * scaleY, 0.5, 1);
        getMatrixTranslation(SCRATCH_CAMERA, camera.worldMatrix);

        for (let i = 0; i < this.draws.length; i++) {
            const draw = this.draws[i];
            if (draw.mode === SpyroPortalMode.SCREEN && draw.range === 0 && !this.showClosed) {
                continue;
            }
            const depth = computeViewSpaceDepthFromWorldSpacePoint(camera.viewMatrix, draw.depthPoint);
            if (!camera.frustum.contains(draw.bounds) || (draw.mode === SpyroPortalMode.SCREEN && !this.isScreenVisible(draw, depth))) {
                continue;
            }
            const drawSky = draw.mode === SpyroPortalMode.SKYBOX ? this.getSkyboxFade(draw, i, ticks) : this.getScreenFade(i, ticks, depth);
            const fill = this.getOutline(renderInstManager, draw, i, Step.STENCIL, MEGA_STATE_STENCIL);
            fillSceneParams(fill, camera.clipFromWorldMatrix, 0, SCRATCH_FILL);
            renderInstManager.submitRenderInst(fill);
            if (drawSky) {
                const renderInst = renderInstManager.newRenderInst();
                renderInst.setMegaStateFlags(MEGA_STATE_SKY);
                renderInst.setStencilRef(i + 1);
                renderInst.sortKey = getSortKey(i, Step.SKY);
                draw.sky.setOnRenderInst(renderInst, draw.mode === SpyroPortalMode.SKYBOX ? SCRATCH_VIEW : SCRATCH_SCREEN, SCRATCH_SKY);
                renderInstManager.submitRenderInst(renderInst);
            }
            renderInstManager.submitRenderInst(this.getOutline(renderInstManager, draw, i, Step.DEPTH, MEGA_STATE_DEPTH));
        }

        if (this.straddlerBuffers !== null && !useLowLOD) {
            for (const draw of this.draws) {
                let key = Math.floor(computeViewSpaceDepthFromWorldSpacePoint(camera.viewMatrix, draw.center) / 8);
                if (key > 255) {
                    key += 64;
                }
                draw.depthKey = Math.min(key, 2047);
            }
            for (const pass of this.straddlerPasses) {
                let sum = 0;
                for (const corner of pass.corners) {
                    sum += clamp(computeViewSpaceDepthFromWorldSpacePoint(camera.viewMatrix, corner) * 4, 0, 65535);
                }
                const under = Math.floor(sum / 128) + pass.depthBias >= this.draws[pass.portalIndex].depthKey;
                const renderInst = renderInstManager.newRenderInst();
                renderInst.setGfxProgram(pass.program);
                if (under) {
                    renderInst.setMegaStateFlags(MEGA_STATE_UNDER);
                }
                renderInst.setStencilRef(pass.portalIndex + 1);
                renderInst.sortKey = getSortKey(pass.portalIndex, under ? Step.UNDER : Step.OVER);
                this.straddlerBuffers.setOnRenderInst(renderInst);
                if (pass.samplerBindings !== null) {
                    renderInst.setSamplerBindingsFromTextureMappings(pass.samplerBindings);
                }
                renderInst.setDrawCount(pass.count, pass.offset);
                renderInstManager.submitRenderInst(renderInst);
            }
        }
        renderInstManager.popTemplate();
    }

    private getSkyboxFade(draw: Draw, index: number, ticks: number): boolean {
        const distance = vec3.distance(SCRATCH_CAMERA, draw.depthPoint);
        const fade = this.distanceEffects ? clamp((distance - FADE_START) / (FADE_END - FADE_START), 0, 1) : 0;
        const pulse = Math.abs(Math.cos((ticks * 16 + index * 512) / 4096 * Math.PI * 2)) / 2;
        const far = this.distanceEffects && draw.farColor !== null ? clamp((distance - FADE_END) / (FAR_FADE_END - FADE_END), 0, 1) : 0;
        const background = draw.backgroundColor;
        const farColor = draw.farColor ?? background;
        for (let k = 0; k < 3; k++) {
            const pulseColor = background[k] + (1 - background[k]) * pulse;
            SCRATCH_FILL[k] = pulseColor + (farColor[k] - pulseColor) * far;
            SCRATCH_SKY[k] = background[k] + (pulseColor - background[k]) * fade;
        }
        SCRATCH_FILL[3] = fade;
        SCRATCH_SKY[3] = fade;
        return fade < 1;
    }

    private isScreenVisible(draw: Draw, depth: number): boolean {
        if (this.distanceEffects && (depth <= SCREEN_NEAR || depth >= (draw.range > 0 ? draw.range : SCREEN_CLOSED_RANGE))) {
            return false;
        }
        const cx = SCRATCH_CAMERA[0] - draw.apex[0];
        const cy = draw.apex[2] - SCRATCH_CAMERA[2];
        let diff = (draw.edgeAngle - Math.atan2(cy, cx)) / (Math.PI * 2);
        diff -= Math.floor(diff + 0.5);
        if (Math.abs(diff) <= EDGE_ON_MIN || Math.abs(diff) > EDGE_ON_MAX) {
            return false;
        }
        if (Math.hypot(cx, cy) * Math.abs(Math.sin(diff * Math.PI * 2)) < PLANE_MIN_DISTANCE) {
            return false;
        }
        return diff > 0 || draw.twoSided;
    }

    private getScreenFade(index: number, ticks: number, depth: number): boolean {
        const fade = this.distanceEffects ? clamp((depth - SCREEN_FADE_START) / (SCREEN_FADE_END - SCREEN_FADE_START), 0, SCREEN_FADE_MAX) : 0;
        const shimmer = SHIMMER_BASE + SHIMMER_AMPLITUDE * Math.cos(((Math.floor(ticks) * 4 + index * 64) & 255) / 256 * Math.PI * 2);
        vec4.set(SCRATCH_FILL, shimmer / 255, shimmer / 255, SHIMMER_BLUE / 255, fade);
        vec4.copy(SCRATCH_SKY, SCRATCH_FILL);
        return !this.distanceEffects || depth < SCREEN_FADE_END;
    }

    private getOutline(renderInstManager: GfxRenderInstManager, draw: Draw, index: number, step: Step, megaState: Partial<GfxMegaStateDescriptor>): GfxRenderInst {
        const renderInst = renderInstManager.newRenderInst();
        renderInst.setMegaStateFlags(megaState);
        renderInst.setStencilRef(index + 1);
        renderInst.sortKey = getSortKey(index, step);
        this.outlineBuffers.setOnRenderInst(renderInst);
        renderInst.setDrawCount(draw.outlineCount, draw.outlineOffset);
        return renderInst;
    }

    public destroy(device: GfxDevice) {
        this.outlineBuffers.destroy(device);
        this.straddlerBuffers?.destroy(device);
        for (const draw of this.draws) {
            draw.sky.destroy(device);
        }
    }
}
