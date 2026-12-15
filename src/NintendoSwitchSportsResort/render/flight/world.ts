import type { AddModel, Own, Params, Placement, Progress, ReadAsset, Release, Shader } from '../types.js';
import { browser } from '../platform.js';
import {
    Box3,
    BufferGeometry,
    Color,
    DynamicDrawUsage,
    Euler,
    FrontSide,
    Frustum,
    InstancedBufferAttribute,
    InstancedMesh,
    Material,
    MathUtils,
    Matrix4,
    Object3D,
    PerspectiveCamera,
    PlaneGeometry,
    Quaternion,
    Ray,
    ShaderMaterial,
    Skeleton,
    Sphere,
    Texture,
    Vector3,
} from '../gfx/model.js';
import { modelVisibility, nextLod, selectActorLod, splitFlightLevels } from './lod.js';
import { meshLevels } from '../lod.js';
import { islandDepth } from './depth.js';
import { TerrainOcclusion } from './occlusion.js';
import { hazeShader } from '../atmosphere.js';
import { cloudCoordinates } from '../lighting.js';
import { applyDistanceExposure, leafLighting, leafUniforms } from './material.js';

const horizontalMetric = 3978523647;

export function flightTransparentSort(a: Params, b: Params) {
    const order = a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || b.z - a.z;
    if (order) return order;
    const left = a.object.userData,
        right = b.object.userData;
    return (
        (left.translucentAssembly?.id ?? a.id) - (right.translucentAssembly?.id ?? b.id) ||
        (left.overlay ?? 0) - (right.overlay ?? 0) ||
        (left.shapeOffset ?? 0) - (right.shapeOffset ?? 0) ||
        a.id - b.id
    );
}

export function flightDistanceSquared(a: Vector3, b: Vector3, type?: number) {
    const dx = a.x - b.x,
        dz = a.z - b.z,
        dy = type === horizontalMetric ? 0 : a.y - b.y;
    return dx * dx + dy * dy + dz * dz;
}

export function setupFlightCamera(camera: PerspectiveCamera, course: Params) {
    const start = course.cameraStart;
    if (!start?.eye || !start.at) {
        const opening = course.introCamera;
        camera.position.fromArray(opening.Position);
        camera.lookAt(new Vector3(...opening.Rotation));
        camera.fov = MathUtils.radToDeg(opening.fov);
        return;
    }
    const origin = new Vector3(...start.position);
    const rotation = new Euler(...(start.rotation as [number, number, number]), 'ZYX');
    const world = (offset: number[]) => new Vector3(...offset).applyEuler(rotation).add(origin);
    camera.position.copy(world(start.eye));
    camera.lookAt(world(start.at));
    camera.fov = start.fov;
}

export function readFlightMotion(name: string, shared: Params) {
    const path = 'assets/flight/people/' + name + '.json.gz';
    return shared.once(path, () => shared.read(path, 'gzipJson'));
}

export async function readFlightModel(name: string, read: ReadAsset) {
    const bytes = await read('assets/flight/models/' + name + '.mesh.gz', 'arrayBuffer');
    const blob = new Blob([bytes]);
    const data = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    const length = new DataView(data).getUint32(0, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, length)));
    return { ...header, buffer: data.slice(4 + Math.ceil(length / 4) * 4) };
}

export function flightSkinBounds(g: BufferGeometry, skeleton: Skeleton) {
    const boxes = new Map(),
        p = new Vector3(),
        local = new Vector3();
    const { position, skinIndex, skinWeight } = g.attributes;
    for (let i = 0; i < position.count; i++) {
        p.fromBufferAttribute(position, i);
        for (let j = 0; j < 4; j++)
            if (skinWeight.getComponent(i, j) > 0) {
                const bone = skinIndex.getComponent(i, j);
                if (!boxes.has(bone)) boxes.set(bone, new Box3());
                boxes.get(bone).expandByPoint(local.copy(p).applyMatrix4(skeleton.boneInverses[bone]));
            }
    }
    return Array.from(boxes, ([index, bounds]) => [index, bounds.getBoundingSphere(new Sphere())]);
}

export function metresPerUV(geometry: BufferGeometry) {
    const { position, uv } = geometry.attributes,
        index = geometry.index;
    if (!uv || !index) return 0;
    const a = new Vector3(),
        ab = new Vector3(),
        ac = new Vector3(),
        tangent = new Vector3();
    let footprint = 0,
        area = 0;
    const stride = 3 * Math.max(1, Math.ceil(index.count / (3 * 128)));
    for (let i = 0; i + 2 < index.count; i += stride) {
        const ia = index.getX(i),
            ib = index.getX(i + 1),
            ic = index.getX(i + 2);
        const u = uv.getX(ia),
            v = uv.getY(ia);
        const ub = uv.getX(ib) - u,
            vb = uv.getY(ib) - v,
            uc = uv.getX(ic) - u,
            vc = uv.getY(ic) - v;
        const weight = Math.abs(ub * vc - uc * vb);
        if (weight < 1e-8) continue;
        a.fromBufferAttribute(position, ia);
        ab.fromBufferAttribute(position, ib).sub(a);
        ac.fromBufferAttribute(position, ic).sub(a);
        const uLength = tangent.copy(ab).multiplyScalar(vc).addScaledVector(ac, -vb).length();
        const vLength = tangent.copy(ac).multiplyScalar(ub).addScaledVector(ab, -uc).length();
        footprint += Math.max(uLength, vLength);
        area += weight;
    }
    return area > 0 ? footprint / area : 0;
}

export function insetTerrainBake(geometry: BufferGeometry, sx: number, sy: number) {
    if (!(sx > 0 && sy > 0)) return;
    const source = geometry.getAttribute('bakeUv'),
        index = geometry.index!.array;
    const inward = new Float32Array(3 * source.count);
    function accumulate(i: number, dx: number, dy: number, area: number) {
        inward[3 * i] += dx;
        inward[3 * i + 1] += dy;
        inward[3 * i + 2] += area;
    }
    for (let i = 0; i < index.length; i += 3) {
        const a = index[i],
            b = index[i + 1],
            c = index[i + 2];
        const bx = (source.getX(b) - source.getX(a)) * sx,
            by = (source.getY(b) - source.getY(a)) * sy;
        const cx = (source.getX(c) - source.getX(a)) * sx,
            cy = (source.getY(c) - source.getY(a)) * sy;
        const cross = bx * cy - cx * by,
            sign = Math.sign(cross),
            area = Math.abs(cross);
        accumulate(a, (cy - by) * sign, (bx - cx) * sign, area);
        accumulate(b, -cy * sign, cx * sign, area);
        accumulate(c, by * sign, -bx * sign, area);
    }
    const uv = source.clone();
    for (let i = 0; i < source.count; i++) {
        const dx = inward[3 * i],
            dy = inward[3 * i + 1],
            length = Math.hypot(dx, dy);
        if (length < 1e-5) continue;
        const offset = Math.min(0.85, (0.2 * inward[3 * i + 2]) / length) / length;
        uv.setXY(i, source.getX(i) + (dx * offset) / sx, source.getY(i) + (dy * offset) / sy);
    }
    geometry.setAttribute('bakeUv', uv);
}

export function flightWorld(
    course: Params,
    bounds: Params,
    textureManager: Params,
    camera: PerspectiveCamera,
    next: Params,
    own: Own,
    layerMaterial: (name: string, material: Material) => void,
    release: Release,
    signal: AbortSignal,
    bindings: Params,
    shared: Params
) {
    const frustum = new Frustum(),
        vp = new Matrix4(),
        matrix = new Matrix4(),
        sphere = new Sphere();
    const point = new Vector3(),
        temp = new Vector3(),
        spin = new Matrix4();
    const worldBounds = new Box3();
    const box = new Box3(),
        near = new Map(
            Object.entries<Params>(course.farPlacements).map(([hash, p]) => [p.near, { ...p, farHash: hash }])
        );
    const cells: Params[] = [],
        sources = new Map(),
        drawing = new Set<Params>(),
        rigs = new Set<[Object3D, Params, number, Params[]]>(),
        billboards = new Map();
    const fadeSteps = Array.from(
        { length: 65 },
        (_, i) => new InstancedBufferAttribute(new Float32Array([(i - 32) / 32]), 1)
    );
    function setFade(geometry: BufferGeometry, name: string, step: number) {
        const attribute = fadeSteps[32 + step];
        if (geometry.getAttribute(name) !== attribute) geometry.setAttribute(name, attribute);
    }
    const lastEye = new Vector3(),
        lastDirection = new Vector3();
    const sight = new Ray(),
        ahead = new Frustum(),
        lead = new Vector3(),
        predicted = new Vector3();
    const predictedView = new Matrix4();
    const lastView = new Matrix4(),
        lodEye = new Vector3();
    const pairedItems = new Map();
    const visibilitySensors: Params[] = [];
    const spawnGroups = new Map();
    const keepWorld = (browser?.deviceMemory ?? 8) > 4;
    const occlusion = new TerrainOcclusion();
    let lastSchedule = -Infinity,
        geometryChanged = true,
        addModel: AddModel,
        loading = 0;
    function build(
        model: string,
        placements: Placement[],
        parent: Object3D,
        modelWeight: { value: number } | null = null,
        assembly: Params | null = null
    ) {
        const variants = course.rules[placements[0][6]!].visibilityModels;
        if (variants && !modelWeight && placements.length > 1) {
            for (const placement of placements) build(model, [placement], parent);
            return;
        }
        let group = sources.get(model);
        if (!group) sources.set(model, (group = { model, batches: [], cells: [], ready: false, busy: false }));
        const bb = bounds[model];
        box.min.fromArray(bb[0]);
        box.max.fromArray(bb[1]);
        const center = box.getCenter(new Vector3()),
            radius = box.getSize(temp).length() * 0.5;
        const items: Params[] = placements.map(([p, r, s, hash, , , actor], index) => {
            const rule = course.rules[actor!],
                moving = parent !== next;
            const m = new Matrix4().compose(
                new Vector3(...p),
                new Quaternion().setFromEuler(new Euler(...(r as [number, number, number]), 'ZYX')),
                new Vector3(...s)
            );
            const position = center.clone().applyMatrix4(m),
                origin = new Vector3(...p);
            if (moving) {
                parent.updateWorldMatrix(true, false);
                position.applyMatrix4(parent.matrixWorld);
            }
            const extent = radius * m.getMaxScaleOnAxis();
            const worldMatrix = moving ? matrix.multiplyMatrices(parent.matrixWorld, m) : m;
            const placedBounds = box.clone().applyMatrix4(worldMatrix);
            worldBounds.union(placedBounds);
            const span = placedBounds.getSize(temp);
            return {
                index,
                origin,
                position,
                center: center.clone().applyMatrix4(m),
                extent,
                horizontalExtent: moving ? extent : Math.hypot(span.x, span.z) * 0.5,
                rule,
                hash,
                near: near.get(hash),
                far: course.farPlacements[hash!],
                distance: Infinity,
                level: -1,
                coverage: 32,
                lodFade: 0,
                distantStep: 0,
                m,
            };
        });
        const cell: Params = {
            items,
            placements,
            parent,
            model,
            modelWeight,
            textureGroups: new Map(),
            resources: new Set(),
            rigMotion: [],
            previousLevels: new Int16Array(items.length).fill(-8),
            previousCoverage: new Int8Array(items.length).fill(-1),
            visibilitySteps:
                items[0].rule.DisplayRadius > 0 && !items.some(i => i.near || i.far)
                    ? new Int8Array(items.length).fill(-1)
                    : null,
            revision: 0,
            min: Infinity,
            moving: parent !== next,
            ready: false,
        };
        if (
            !cell.moving &&
            items.every(
                ({ rule, near, far }) =>
                    !near &&
                    !far &&
                    !rule.impostor &&
                    rule.LoadRadius != null &&
                    rule.DisplayRadius != null &&
                    rule.LoadRadiusDistanceType !== horizontalMetric &&
                    rule.DisplayRadiusDistanceType !== horizontalMetric &&
                    rule.LoadRadius >= 0 &&
                    rule.DisplayRadius >= 0
            )
        ) {
            const bounds = new Box3();
            let radius = 0;
            for (const item of items) {
                bounds.expandByPoint(item.position);
                const r = item.rule;
                const reach =
                    item.extent +
                    (keepWorld
                        ? r.DisplayRadius
                        : Math.max(r.LoadRadius + Math.max(0, r.UnloadRadiusOffset ?? 0), r.DisplayRadius));
                item.rangeSq = reach * reach;
                radius = Math.max(radius, reach);
            }
            cell.range = bounds.getBoundingSphere(new Sphere());
            cell.range.radius += radius;
        }
        group.batches.push([model, placements, parent, cell]);
        group.cells.push(cell);
        for (const item of items)
            if (item.near || item.far) {
                cell.transition = { weight: { value: 1 }, far: !!item.far };
                pairedItems.set(item.hash, { item, cell });
            }
        const actor = placements[0][6],
            limit = items[0].rule.maxSpawn;
        if (limit > 0) {
            let group = spawnGroups.get(actor);
            if (!group) spawnGroups.set(actor, (group = { limit, candidates: [], count: 0, moving: false }));
            group.count += items.length;
            group.moving ||= cell.moving;
            cell.spawnGroup = group;
        }
        if (keepWorld && !cell.moving && !cell.transition && !cell.spawnGroup && items.length >= 12)
            cell.candidates = [];
        cells.push(cell);
        if (!modelWeight && variants) {
            const combined = box.clone();
            for (const variant of [variants.near, variants.far]) {
                const [lo, hi] = bounds[variant];
                combined.expandByPoint(temp.fromArray(lo));
                combined.expandByPoint(temp.fromArray(hi));
            }
            assembly = { sphere: combined.getBoundingSphere(new Sphere()).applyMatrix4(items[0].m) };
            for (const [i, placement] of placements.entries()) {
                const sensor = modelVisibility(variants, items[i].m);
                visibilitySensors.push(sensor);
                build(variants.near, [placement], parent, sensor.near, assembly);
                build(variants.far, [placement], parent, sensor.far, assembly);
            }
        }
        cell.assembly = assembly;
        return cell;
    }
    const selectionEye = new Vector3(),
        selectionView = new Frustum();
    selectionView.planes.length = 4;
    const travelMargin = 16,
        turnMargin = 0.08;
    function needsCandidateRefresh() {
        for (let i = 0; i < selectionView.planes.length; i++) {
            const a = selectionView.planes[i],
                b = frustum.planes[i];
            if ((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2 > turnMargin ** 2) return true;
        }
        return selectionEye.distanceToSquared(camera.position) > travelMargin ** 2;
    }
    function selectCandidates(cell: Params) {
        const candidates = cell.candidates;
        candidates.length = 0;
        for (const item of cell.items) {
            item.level = -1;
            const distance = Math.sqrt(flightDistanceSquared(item.position, selectionEye));
            if (cell.range && distance > Math.sqrt(item.rangeSq) + travelMargin) continue;
            const reach = item.extent + travelMargin;
            if (distance < reach + 150 || selectionView.intersectsBall(item.position, reach + 8 + turnMargin * distance))
                candidates.push(item);
        }
    }
    function measure(cell: Params, probe?: Params) {
        cell.min = Infinity;
        cell.impostorDistance = Infinity;
        cell.wanted = false;
        cell.retain = false;
        if (cell.model.endsWith('_CubemapOnly') && !probe) {
            for (const item of cell.items) item.level = -1;
            cell.retain = cell.wanted = true;
            return;
        }
        const eye = probe?.origin ?? camera.position;
        if (cell.range) {
            const outside = !cell.range.containsPoint(eye);
            cell.skipItems = outside && cell.outside;
            cell.outside = outside;
            if (outside) {
                if (!cell.skipItems) for (const item of cell.items) item.level = -1;
                return;
            }
        }
        if (cell.moving) cell.parent.updateWorldMatrix(true, false);
        for (const item of cell.selection ?? cell.items) {
            if (cell.moving) item.position.copy(item.center).applyMatrix4(cell.parent.matrixWorld);
            item.level = -1;
            const distanceSq = flightDistanceSquared(item.position, eye);
            if (cell.range && distanceSq > item.rangeSq) continue;
            const distance = Math.sqrt(distanceSq);
            const edge = Math.max(0, distance - item.extent);
            const rule = item.rule;
            const horizontal =
                rule.LoadRadiusDistanceType === horizontalMetric || rule.DisplayRadiusDistanceType === horizontalMetric
                    ? Math.max(
                          0,
                          Math.sqrt(flightDistanceSquared(item.position, eye, horizontalMetric)) - item.horizontalExtent
                      )
                    : edge;
            const loadEdge = rule.LoadRadiusDistanceType === horizontalMetric ? horizontal : edge;
            const displayEdge = rule.DisplayRadiusDistanceType === horizontalMetric ? horizontal : edge;
            if (
                rule.LoadRadius == null ||
                rule.LoadRadius < 0 ||
                loadEdge <= rule.LoadRadius + Math.max(0, rule.UnloadRadiusOffset ?? 0)
            )
                cell.retain = true;
            const origin = cell.moving ? point.setFromMatrixPosition(cell.parent.matrixWorld) : item.origin;
            if (cell.spawnGroup) item.distance = Math.sqrt(flightDistanceSquared(origin, eye));
            const max = item.near?.radius ?? rule.DisplayRadius;
            const residentFallback = item.near && cell.ready && !pairedItems.get(item.near.farHash)?.cell.ready;
            const drawRadius = residentFallback ? max * 1.12 : max;
            const inRange =
                max == null ||
                max < 0 ||
                (item.near
                    ? flightDistanceSquared(origin, eye, item.near.distanceType) < drawRadius * drawRadius
                    : displayEdge <= max);
            if (
                !inRange &&
                !rule.impostor &&
                !item.near &&
                !(rule.LoadRadius > 0 && loadEdge < rule.LoadRadius) &&
                !(cell.moving && rule.LoadRadius < 0)
            )
                continue;
            const visible = probe ? edge <= probe.far : frustum.intersectsBall(item.position, item.extent + 8);
            if (!visible && edge >= 150) continue;
            if (inRange && (visible || edge < 75)) {
                selectActorLod(item, origin, eye, distance);
                if (item.level >= 0) cell.min = Math.min(cell.min, edge);
            }
            if (
                item.near &&
                visible &&
                flightDistanceSquared(origin, eye, item.near.distanceType) < (max * 1.12) ** 2
            ) {
                cell.wanted = cell.retain = true;
                cell.min = Math.min(cell.min, edge);
            }
            if (
                (inRange && (visible || edge < 150)) ||
                (visible &&
                    ((rule.LoadRadius > 0 && loadEdge < rule.LoadRadius) || (cell.moving && rule.LoadRadius < 0)))
            )
                cell.wanted = true;
            if (cell.modelWeight?.value === 0) item.level = -1;
            if (cell.visibilitySteps)
                item.distantStep = Math.max(
                    item.lodFade ?? 0,
                    Math.round(32 * MathUtils.smoothstep(displayEdge, max * 0.88, max))
                );
            if (rule.impostor) {
                if (visible && (!inRange || item.lodFade === 32)) item.level = -2;
                if (item.level !== -1 && (!cell.ready || item.level === -2 || item.distantStep > 0))
                    cell.impostorDistance = Math.min(
                        cell.impostorDistance,
                        Math.sqrt(flightDistanceSquared(origin, eye))
                    );
            }
        }
    }
    function addGeometry(
        obj: InstancedMesh,
        m: Params,
        buffer: ArrayBuffer,
        cell: Params,
        track: Own,
        shapeBounds: Box3 | null,
        bakeScale?: [number, number]
    ) {
        const source = obj.geometry;
        if (m.shader.decal && m.material === 'Fld_Tns_CourtHardRough_M') {
            obj.renderOrder = -1;
            obj.material.depthWrite = false;
        }
        const rectangles = ['bakeRect', 'giRect']
            .filter(name => source.hasAttribute(name))
            .map(name => [name, source.getAttribute(name).array] as const);
        const single = cell.items.length === 1;
        const smooth = !!obj.material.userData.fadeGeometry;
        const reuse = !cell.moving && !m.shader.turfPaint && cell.items[0].rule.flowerTile == null;
        const key =
            reuse &&
            JSON.stringify([
                cell.items.map((i: Params) => i.hash),
                Object.keys(source.attributes),
                smooth,
                !!cell.visibilitySteps,
                bakeScale,
            ]);
        let levels = reuse && m.batches?.get(key);
        if (!levels) {
            const retain = reuse ? sources.get(cell.model).handle.own : track;
            source.computeBoundingSphere();
            levels = meshLevels(retain(source), m, buffer, retain);
            if (levels.length > 1) splitFlightLevels(levels);
            for (const g of levels) {
                if (bakeScale) insetTerrainBake(g, ...bakeScale);
                const fade = () =>
                    single
                        ? fadeSteps[64]
                        : new InstancedBufferAttribute(new Float32Array(cell.items.length).fill(1), 1).setUsage(
                              DynamicDrawUsage
                          );
                if (smooth) g.setAttribute('meshCoverage', fade());
                if (cell.visibilitySteps) g.setAttribute('instanceDetail', fade());
                for (const [name, originalRect] of rectangles) {
                    const attr = new InstancedBufferAttribute(originalRect.slice(), 4);
                    g.setAttribute(name, single ? attr : attr.setUsage(DynamicDrawUsage));
                }
            }
            if (reuse) (m.batches ??= new Map()).set(key, levels);
        }
        const base = (obj.geometry = levels[0]);
        const rotation = course.windmills[cell.model];
        if (obj.material.uniforms?.hiZRows && !cell.moving && !rotation) {
            const bounds = shapeBounds ?? new Box3();
            if (!single) for (const item of cell.items) bounds.union(box.copy(base.boundingBox).applyMatrix4(item.m));
            obj.material.userData.reflectionBounds = bounds;
        }
        const meshes = (single ? [base] : levels).map((g: BufferGeometry, level: number) => {
            const o = level ? track(new InstancedMesh(g, obj.material, cell.items.length)) : obj;
            if (level) {
                o.name = obj.name;
                Object.assign(o.userData, obj.userData);
            }
            o.castShadow = obj.castShadow;
            o.receiveShadow = obj.receiveShadow;
            o.layers.mask = obj.layers.mask;
            o.renderOrder = obj.renderOrder;
            o.frustumCulled = !rotation;
            if (cell.assembly && o.material.transparent) {
                const assembly = cell.assembly;
                assembly.id ??= o.id;
                o.boundingSphere = assembly.sphere;
                o.userData.translucentAssembly = assembly;
                o.userData.overlay = Number(!!cell.modelWeight);
                o.userData.shapeOffset = m.offset;
            } else if (single && !rotation)
                o.boundingSphere = base.boundingSphere.clone().applyMatrix4(cell.items[0].m);
            o.matrixAutoUpdate = false;
            if (!cell.moving) o.matrixWorldAutoUpdate = false;
            o.visible = false;
            if (single && !rotation) o.setMatrixAt(0, cell.items[0].m);
            else o.instanceMatrix.setUsage(DynamicDrawUsage);
            cell.parent.add(o);
            return o;
        });
        const material = obj.material;
        const prepass =
            course.modelScene?.ZPrePass &&
            shapeBounds &&
            !material.defines.ISLAND_OCEAN_FLOOR &&
            !cell.transition &&
            !cell.modelWeight &&
            !cell.visibilitySteps &&
            obj.layers.mask === 1 &&
            m.shader.mode === 'opaque' &&
            !m.shader.turfWind?.wave &&
            !m.shader.decal &&
            material.depthWrite &&
            material.depthTest &&
            !material.transparent &&
            !material.alphaTest &&
            !material.polygonOffset &&
            material.side === FrontSide;
        drawing.add({
            cell,
            prepass,
            meshes,
            rectangles,
            single,
            levels,
            smooth,
            track,
            revision: -1,
            rotation,
            cullBounds: m.shader.waterSurface || m.shader.waterfall ? null : shapeBounds,
        });
    }
    const targets: Params[] = [],
        occluders: Params[] = [];
    function updateDrawing(t: number, viewChanged: boolean) {
        targets.length = 0;
        for (const entry of drawing) {
            const { cell, meshes, rectangles, single, levels, rotation } = entry;
            if (!viewChanged && !cell.moving && !rotation && entry.revision === cell.revision) continue;
            const first = cell.items[0];
            if (single && first.level < 0 && entry.revision === cell.revision) continue;
            const singleLevel =
                single && entry.smooth && first.level >= 0 && first.coverage === 0
                    ? nextLod(first.rule, first.level)
                    : first.level;
            if (single && singleLevel >= 0 && singleLevel < levels.length) {
                const lod = singleLevel;
                meshes[0].geometry = levels[lod];
                if (entry.smooth && entry.revision !== cell.revision) {
                    const coverage = lod === first.level ? first.coverage / 32 : 1;
                    const main = meshes[0];
                    setFade(main.geometry, 'meshCoverage', coverage * 32);
                    const target = coverage < 1 ? levels[nextLod(first.rule, lod)] : null;
                    if (target) {
                        if (!entry.secondary) {
                            const other = entry.track(new InstancedMesh(target, main.material, 1));
                            other.name = main.name;
                            other.instanceMatrix = main.instanceMatrix;
                            other.layers.mask = main.layers.mask;
                            other.receiveShadow = main.receiveShadow;
                            other.boundingSphere = main.boundingSphere;
                            Object.assign(other.userData, main.userData);
                            other.frustumCulled = main.frustumCulled;
                            other.renderOrder = main.renderOrder;
                            entry.secondary = other;
                        }
                        entry.secondary.geometry = target;
                        setFade(entry.secondary.geometry, 'meshCoverage', coverage * 32 - 32);
                        if (!entry.secondary.parent) cell.parent.add(entry.secondary);
                    } else entry.secondary?.removeFromParent();
                }
            } else if (single) {
                entry.secondary?.removeFromParent();
            }
            if (entry.cullBounds && !meshes[0].castShadow && (viewChanged || entry.revision !== cell.revision)) {
                entry.inView = capturing || frustum.intersectsBox(entry.cullBounds);
                if (entry.inView && singleLevel >= 0 && singleLevel < levels.length && meshes[0].material.visible)
                    targets.push(entry);
            }
            if (entry.secondary) entry.secondary.visible = cell.items[0].level >= 0 && entry.inView !== false;
            if (entry.revision === cell.revision && !rotation) {
                if (entry.inView !== undefined) meshes[0].visible = meshes[0].count > 0 && entry.inView;
                continue;
            }
            entry.revision = cell.revision;
            for (const o of meshes) o.count = 0;
            if (rotation) spin.makeRotationZ(t * rotation * Math.PI * 2);
            for (let i = 0; i < cell.items.length; i++) {
                const item = cell.items[i];
                const selected = single ? singleLevel : item.level;
                if (selected < 0 || selected >= levels.length) continue;
                const lod = single ? 0 : item.level;
                const amount = !single && entry.smooth ? item.coverage / 32 : 1;
                const end = amount < 1 ? nextLod(item.rule, lod) : lod;
                const step = Math.max(1, end - lod);
                for (let j = lod; j <= end && j < meshes.length; j += step) {
                    if (j === lod && !amount) continue;
                    const o = meshes[j],
                        index = o.count++,
                        m = cell.items[i].m;
                    if (!single || rotation) o.setMatrixAt(index, rotation ? matrix.multiplyMatrices(m, spin) : m);
                    if (cell.visibilitySteps) {
                        if (single) setFade(o.geometry, 'instanceDetail', 32 - item.distantStep);
                        else o.geometry.getAttribute('instanceDetail').setX(index, 1 - item.distantStep / 32);
                    }
                    if (!single && entry.smooth)
                        o.geometry.getAttribute('meshCoverage').setX(index, j === lod ? amount : amount - 1);
                    if (!single)
                        for (const [name, originalRect] of rectangles)
                            o.geometry.getAttribute(name).array.set(originalRect.subarray(i * 4, i * 4 + 4), index * 4);
                }
            }
            for (const o of meshes) {
                o.visible = !!o.count && entry.inView !== false;
                if (!o.count) {
                    o.removeFromParent();
                    continue;
                }
                if (!o.parent) cell.parent.add(o);
                if (!single && !rotation) o.computeBoundingSphere();
                if (!single || rotation) o.instanceMatrix.needsUpdate = true;
                if (!single && entry.smooth) o.geometry.getAttribute('meshCoverage').needsUpdate = true;
                if (!single && cell.visibilitySteps) o.geometry.getAttribute('instanceDetail').needsUpdate = true;
                if (!single) for (const [name] of rectangles) o.geometry.getAttribute(name).needsUpdate = true;
            }
        }
    }
    function canopy(cell: Params, rule: Params, { haze, cloud, drift, probe, sun }: Params) {
        const name = rule.impostor,
            tex = name + '_Array_Alb',
            bb = bounds[cell.model];
        const positions = cell.items.filter((item: Params) => item.rule.impostor === name);
        const refs = [tex, name + '_Array_NrmWrd', name + '_Array_PackA'];
        const [atlas, normals, packed] = refs.map(name => textureManager.get(name)) as Texture[];
        const [id] = Object.values<string>(bindings?.models?.[name] ?? {});
        const binding = bindings?.materials?.[id];
        const leaf = binding?.leafResponse;
        const grid = Math.ceil(Math.sqrt(atlas.userData.layers));
        const env = course.lighting,
            lat = MathUtils.degToRad(env.MainLightDirLatitude),
            lon = MathUtils.degToRad(env.MainLightDirLongitude);
        const radiance = (c: Params, p: number) => new Color(c.R, c.G, c.B).multiplyScalar(p / Math.PI);
        const material = own(
            new ShaderMaterial({
                uniforms: {
                    ...haze,
                    ...probe?.uniforms,
                    ...sun?.uniforms,
                    cloudShadow: { value: cloud },
                    cloudDrift: drift,
                    cloudProjector: { value: drift.projector },
                    density: { value: env.ProjShadowDensity },
                    ...(leaf ? leafUniforms(leaf, leaf) : {}),
                    atlas: { value: atlas },
                    tiles: { value: grid },
                    normalAtlas: { value: normals },
                    packedAtlas: { value: packed },
                    direction: {
                        value: new Vector3(Math.sin(lon) * Math.cos(lat), Math.sin(lat), Math.cos(lon) * Math.cos(lat)),
                    },
                    sunlight: { value: radiance(env.MainLightDiffuseColor, env.MainLightIntensity) },
                    sky: { value: radiance(env.BakeHemisphereLightSkyColor, env.BakeHemisphereLightIntensity) },
                    ground: { value: radiance(env.BakeHemisphereLightGroundColor, env.BakeHemisphereLightIntensity) },
                },
                vertexShader: `
                uniform float tiles;
                attribute float billboardCoverage;
                varying float cover;
                varying vec3 axisX,axisZ,world,weights;
                varying vec3 planeDepth,inverseCos,towardEye;
                varying vec4 view0,view1,view2;
                varying vec2 tile0,tile1,tile2;
                vec4 projectView(vec2 tile,vec3 offset,vec3 eye,out float plane,out float k){
                    vec2 q=tile/(tiles-1.)-.5;
                    vec2 xz=vec2(q.x-q.y,q.x+q.y);
                    vec3 front=normalize(vec3(xz.x,1.-abs(xz.x)-abs(xz.y),xz.y));
                    vec3 right=normalize(vec3(front.z,0.,-front.x));
                    vec3 down=cross(right,front);
                    plane=dot(offset,front);
                    k=1./max(.1,dot(eye,front));
                    vec2 slope=vec2(dot(eye,right),dot(eye,down))*k;
                    vec2 base=vec2(dot(offset,right),dot(offset,down))-plane*slope;
                    return vec4(.5+base,slope);
                }
                void main() {
                    vec3 center=instanceMatrix[3].xyz;
                    cover=billboardCoverage;
                    axisX=normalize(instanceMatrix[0].xyz);axisZ=normalize(instanceMatrix[2].xyz);
                    mat3 toLocal=transpose(mat3(axisX,normalize(instanceMatrix[1].xyz),axisZ));
                    vec3 viewDir=normalize(cameraPosition-center);
                    vec3 eye=toLocal*viewDir;
                    vec2 hemi=eye.xz/(abs(eye.x)+abs(eye.z)+abs(eye.y));
                    vec2 tile=clamp((vec2(hemi.x+hemi.y,hemi.y-hemi.x)*.5+.5)*(tiles-1.),0.,tiles-1.);
                    tile0=min(floor(tile),vec2(tiles-2.));
                    vec2 f=tile-tile0;
                    tile1=tile0+(f.x>f.y ? vec2(1.,0.) : vec2(0.,1.));
                    tile2=tile0+1.;
                    weights=vec3(1.-max(f.x,f.y),abs(f.x-f.y),min(f.x,f.y));
                    vec3 offset=transpose(mat3(viewMatrix))*vec3(position.xy,0.);
                    float span=length(instanceMatrix[0].xyz);
                    world=center+offset*span;
                    towardEye=viewDir*span;
                    vec3 localOffset=toLocal*offset;
                    view0=projectView(tile0,localOffset,eye,planeDepth.x,inverseCos.x);
                    view1=projectView(tile1,localOffset,eye,planeDepth.y,inverseCos.y);
                    view2=projectView(tile2,localOffset,eye,planeDepth.z,inverseCos.z);
                    gl_Position=projectionMatrix*viewMatrix*vec4(world,1.);
                }`,
                fragmentShader: `
                #include <common>
                #include <lights_physical_pars_fragment>
                ${probe?.lookup ?? ''}
                ${sun?.lookup ?? ''}
                ${leaf ? leafLighting(leaf.invert) : ''}
                uniform sampler2D atlas,normalAtlas,packedAtlas,cloudShadow;
                uniform vec3 direction,sunlight,sky,ground;
                uniform float tiles;
                varying float cover;
                varying vec3 axisX,axisZ,world,weights;
                varying vec3 planeDepth,inverseCos,towardEye;
                varying vec4 view0,view1,view2;
                varying vec2 tile0,tile1,tile2;
                vec2 atlasUV(vec2 tile,vec2 uv){
                    vec2 inset=.5*tiles/vec2(textureSize(atlas,0));
                    return (tile+clamp(uv,inset,1.-inset))/tiles;
                }
                vec2 parallaxUV(vec2 tile,vec4 view){
                    float depth=texture2D(normalAtlas,atlasUV(tile,view.xy)).a;
                    return atlasUV(tile,view.xy+view.zw*(depth-.5));
                }
                uniform vec2 cloudDrift;uniform float density;
                ${drift.projector ? 'uniform mat4 cloudProjector;' + cloudCoordinates : ''}
                ${haze ? hazeShader : ''}
                void main(){
                vec2 pixel=floor(gl_FragCoord.xy);
                float sampleLod=fract(52.9829189*fract(dot(pixel,vec2(.06711056,.00583715))));
                vec2 a=parallaxUV(tile0,view0),b=parallaxUV(tile1,view1),c=parallaxUV(tile2,view2);
                vec2 dx=dFdx(view0.xy)/tiles,dy=dFdy(view0.xy)/tiles;
                vec4 ca=textureGrad(atlas,a,dx,dy),cb=textureGrad(atlas,b,dx,dy),cc=textureGrad(atlas,c,dx,dy);
                vec3 w=weights*vec3(ca.a,cb.a,cc.a);
                float alpha=w.x+w.y+w.z;
                if(alpha<.5 || sampleLod<1.-cover)discard;
                w/=alpha;
                vec3 albedo=ca.rgb*w.x+cb.rgb*w.y+cc.rgb*w.z;
                vec4 na=textureGrad(normalAtlas,a,dx,dy),nb=textureGrad(normalAtlas,b,dx,dy),nc=textureGrad(normalAtlas,c,dx,dy);
                vec3 local=na.rgb*w.x+nb.rgb*w.y+nc.rgb*w.z;
                vec3 n=normalize(mat3(axisX,normalize(cross(axisZ,axisX)),axisZ)*(local*2.-1.));
                vec3 delta=(vec3(na.a,nb.a,nc.a)-.5-planeDepth)*inverseCos;
                vec3 point=world+towardEye*dot(w,delta);
                vec2 packedRG=textureGrad(packedAtlas,a,dx,dy).rg*w.x+textureGrad(packedAtlas,b,dx,dy).rg*w.y+textureGrad(packedAtlas,c,dx,dy).rg*w.z;
                vec3 hemi=mix(ground,sky,n.y*.5+.5);
                ${
                    probe
                        ? `vec4 bounce=islandIrradiance(point,n);
                hemi=mix(hemi,bounce.rgb*RECIPROCAL_PI,bounce.a);`
                        : ''
                }
                float shadow=${drift.projector ? '1.-(1.-texture2D(cloudShadow,cloudUV(point,cloudDrift)).r)*density' : '1.'};
                ${sun ? 'shadow*=islandSun(point);' : ''}
                vec3 eye=normalize(cameraPosition-point);
                float incidence=max(dot(n,direction),0.);
                float diffuse=incidence;
                ${
                    leaf
                        ? `
                float phase=leafScatter(-dot(eye,direction),clamp(dot(n,eye),0.,1.));
                diffuse=diffuse*(1.-leafTransmission.x)+PI*leafTransmission.x*phase;`
                        : ''
                }
                PhysicalMaterial leafMaterial;
                leafMaterial.roughness=clamp(packedRG.r,.0525,1.);
                leafMaterial.specularColor=vec3(.04*.5);
                leafMaterial.specularF90=1.;
                vec3 specular=PI*incidence*BRDF_GGX(direction,eye,n,leafMaterial);
                vec3 lit=packedRG.g*(albedo*hemi+sunlight*shadow*(albedo*diffuse+specular));
                ${haze ? 'lit=surfaceHaze(lit,point);' : ''}
                gl_FragColor=vec4(lit,1.);
                #include <colorspace_fragment>
                }`,
            })
        );
        applyDistanceExposure(material, env, binding?.distanceExposure ?? 1, 'point', 'lit');
        layerMaterial('Scenery', material);
        const obj = own(new InstancedMesh(own(new PlaneGeometry(1, 1)), material, positions.length));
        obj.geometry.setAttribute(
            'billboardCoverage',
            new InstancedBufferAttribute(new Float32Array(positions.length), 1).setUsage(DynamicDrawUsage)
        );
        obj.instanceMatrix.setUsage(DynamicDrawUsage);
        obj.frustumCulled = false;
        obj.count = 0;
        next.add(obj);
        const center = new Vector3().fromArray(bb[0]).lerp(new Vector3().fromArray(bb[1]), 0.5);
        const size = Math.max(...bb[1].map((n: number, i: number) => n - bb[0][i]));
        const extent = new Matrix4().makeScale(size, size, size).setPosition(center);
        billboards.set(cell, {
            obj,
            revision: -1,
            ready: false,
            positions,
            atlasSpan: grid * size * Math.max(...positions.map((item: Params) => item.m.getMaxScaleOnAxis())),
            transforms: positions.map((item: Params) => item.m.clone().multiply(extent)),
            refs,
        });
    }
    function schedule() {
        const queue = [],
            now = performance.now();
        for (const source of sources.values()) {
            if (source.ready || source.busy || source.retry > now) continue;
            source.priority = Infinity;
            let wanted = false;
            for (const cell of source.cells) {
                source.priority = Math.min(source.priority, cell.min);
                wanted ||= cell.wanted;
            }
            if (wanted) queue.push(source);
        }
        return queue.sort((a, b) => a.priority - b.priority);
    }
    let fixedProbe: Params | null = null,
        probeDirty = false,
        queued = false;
    function invalidateProbe(source: Params) {
        if (!fixedProbe || probeDirty) return;
        const { origin, far } = fixedProbe;
        probeDirty = source.cells.some(
            (cell: Params) =>
                !cell.moving &&
                cell.items.some((item: Params) => item.position.distanceToSquared(origin) <= (far + item.extent) ** 2)
        );
    }
    async function install(s: Params) {
        s.busy = true;
        loading++;
        try {
            s.handle = own(shared.acquireModel(s.model, () => readFlightModel(s.model, shared.read)));
            const packed = await s.handle.data;
            for (const batch of s.batches) {
                if (signal.aborted) return;
                await addModel(batch, packed);
                batch[3].ready = true;
            }
            s.ready = true;
            invalidateProbe(s);
            geometryChanged = true;
        } catch (error) {
            if (!signal.aborted) {
                unload(s);
                s.retry = performance.now() + 15000;
            }
            throw error;
        } finally {
            s.busy = false;
            loading--;
        }
    }
    function unload(source: Params) {
        if (source.ready) invalidateProbe(source);
        for (const entry of drawing)
            if (entry.cell.model === source.model) {
                for (const mesh of entry.meshes) mesh.removeFromParent();
                entry.secondary?.removeFromParent();
                drawing.delete(entry);
            }
        for (const entry of rigs)
            if (entry[1].model === source.model) {
                entry[0].removeFromParent();
                rigs.delete(entry);
            }
        for (const cell of source.cells) {
            for (const resource of cell.resources) release(resource);
            cell.resources.clear();
            cell.textureGroups.clear();
            cell.rigMotion.length = 0;
            cell.ready = false;
        }
        if (source.handle) release(source.handle);
        source.handle = null;
        source.ready = false;
        geometryChanged = true;
    }
    let capturing = false,
        depth: ReturnType<typeof islandDepth>;
    function updateOcclusion() {
        occlusion.begin(vp);
        if (!depth || camera.isOrthographicCamera || camera.near >= 1 || targets.length < 200) return;
        occluders.length = 0;
        for (const entry of targets) {
            const mesh = entry.meshes[0];
            if (!mesh.depthPrepass || !mesh.count || (mesh.geometry.index?.count ?? 0) < 150) continue;
            entry.distance = entry.cullBounds.distanceToPoint(camera.position);
            if (entry.distance < 64) occluders.push(entry);
        }
        if (!occluders.length) return;
        occluders.sort((a, b) => a.distance - b.distance);
        for (const entry of occluders) {
            if (occlusion.full) break;
            occlusion.add(entry.meshes[0].geometry, entry.cell.items[0].m);
        }
        for (const entry of targets) {
            if (!occlusion.hidden(entry.cullBounds)) continue;
            entry.inView = entry.meshes[0].visible = false;
            if (entry.secondary) entry.secondary.visible = false;
        }
    }
    function measureAll(probe?: Params) {
        capturing = !!probe;
        vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        const changed = !!probe || geometryChanged || !lastView.equals(vp);
        if (changed) frustum.setFromProjectionMatrix(vp);
        const filter = keepWorld && !probe && !camera.isOrthographicCamera;
        const rebuild = changed && (geometryChanged || !filter || needsCandidateRefresh());
        if (rebuild && filter) {
            selectionEye.copy(camera.position);
            for (let i = 0; i < selectionView.planes.length; i++) selectionView.planes[i].set(frustum.planes[i]);
        }
        geometryChanged = !!probe;
        lastView.copy(vp);
        lodEye.copy(probe?.origin ?? camera.position);
        for (const group of spawnGroups.values()) group.candidates.length = 0;
        for (const c of cells) {
            const update = changed || c.moving;
            if (rebuild && c.candidates) {
                c.selection = filter && c.ready ? c.candidates : null;
                if (c.selection) selectCandidates(c);
            }
            if (update) measure(c, probe);
            const group = c.spawnGroup;
            if (!group || c.skipItems || (!changed && !group.moving) || group.count <= group.limit) continue;
            for (const item of c.items) {
                if (update) item.candidateLevel = item.level;
                else item.level = item.candidateLevel;
                if (item.level >= 0) group.candidates.push(item);
            }
        }
        for (const { candidates, limit } of spawnGroups.values()) {
            if (candidates.length <= limit) continue;
            candidates.sort((a: Params, b: Params) => a.distance - b.distance);
            for (let i = limit; i < candidates.length; i++) candidates[i].level = -1;
        }
        if (changed)
            for (const [hash, record] of Object.entries<Params>(course.farPlacements)) {
                const near = pairedItems.get(record.near),
                    far = pairedItems.get(hash);
                if (!near || !far) continue;
                const distance = Math.sqrt(
                    flightDistanceSquared(temp.fromArray(record.origin), lodEye, record.distanceType)
                );
                const overlap = Math.max(1, record.radius * 0.12);
                let weight = MathUtils.smoothstep(record.radius - distance, 0, overlap);
                if (!near.cell.ready || near.item.level < 0) weight = 0;
                else if (!far.cell.ready || far.item.level < 0) weight = 1;
                near.cell.transition.weight.value = far.cell.transition.weight.value = weight;
                if (weight === 1) far.item.level = -1;
                else if (weight === 0 && far.cell.ready && far.item.level >= 0) near.item.level = -1;
            }
        for (const cell of cells) {
            if (cell.moving) cell.parent.visible = cell.ready && cell.items[0].level >= 0;
            if (cell.skipItems || (!changed && !cell.moving && !cell.spawnGroup?.moving)) continue;
            let dirty = false;
            for (const item of !rebuild && cell.selection ? cell.selection : cell.items) {
                const i = item.index;
                if (item.level === -1 && cell.previousLevels[i] === -1) continue;
                const coverage = item.level >= 0 ? (item.coverage ?? 32) : 32;
                const step = item.distantStep ?? 0;
                if (
                    cell.previousLevels[i] === item.level &&
                    cell.previousCoverage[i] === coverage &&
                    (!cell.visibilitySteps || cell.visibilitySteps[i] === step)
                )
                    continue;
                if (cell.visibilitySteps) cell.visibilitySteps[i] = step;
                cell.previousLevels[i] = item.level;
                cell.previousCoverage[i] = coverage;
                dirty = true;
            }
            if (dirty) cell.revision++;
        }
        return changed;
    }
    return {
        worldBounds,
        build,
        addGeometry,
        resume() {
            geometryChanged = true;
            lastSchedule = -Infinity;
            for (const entry of drawing) entry.revision = -1;
        },
        fadeVisibility(material: Material) {
            const compile = material.onBeforeCompile,
                key = material.customProgramCacheKey;
            material.customProgramCacheKey = () => key.call(material) + '/instance-visibility';
            material.onBeforeCompile = (shader: Shader) => {
                compile(shader);
                shader.vertexShader =
                    'attribute float instanceDetail;varying float visibleDetail;\n' +
                    shader.vertexShader.replace(
                        '#include <begin_vertex>',
                        '#include <begin_vertex>\n visibleDetail=instanceDetail;'
                    );
                shader.fragmentShader =
                    'varying float visibleDetail;\n' +
                    shader.fragmentShader.replace(
                        '#include <clipping_planes_fragment>',
                        `#include <clipping_planes_fragment>
                        if(fract(52.9829189*fract(dot(floor(gl_FragCoord.xy),vec2(.06711056,.00583715))))>=visibleDetail)discard;`
                    );
            };
        },
        fadeMaterial(material: Material, transition: Params) {
            const compile = material.onBeforeCompile,
                key = material.customProgramCacheKey;
            material.customProgramCacheKey = () => key.call(material) + '/lod-fade/' + transition.far;
            material.onBeforeCompile = (shader: Shader) => {
                compile(shader);
                shader.uniforms.nearCoverage = transition.weight;
                shader.fragmentShader =
                    'uniform float nearCoverage;\n' +
                    shader.fragmentShader.replace(
                        '#include <clipping_planes_fragment>',
                        `#include <clipping_planes_fragment>
                    float sampleLod=fract(52.9829189*fract(dot(floor(gl_FragCoord.xy),vec2(.06711056,.00583715))));
                    if (sampleLod ${transition.far ? '<' : '>='} nearCoverage) discard;`
                    );
            };
        },
        textureBounds(cell: Params, shape: Params, geometry: BufferGeometry) {
            let group = cell.textureGroups.get(shape.material);
            if (!group) cell.textureGroups.set(shape.material, (group = { bounds: new Box3(), refs: new Set() }));
            group.levelCount = Math.max(group.levelCount ?? 0, 1 + (shape.lods?.length ?? 0));
            group.bounds.union(geometry.boundingBox);
            if (shape.shader.albedoWorld) {
                const axes = shape.shader.uvScale0.map(Math.abs).filter((x: number) => x > 0);
                if (axes.length) group.worldRepeat = 1 / Math.min(...axes);
            } else if (shape.shader.albedo) {
                group.localRepeat = Math.max(group.localRepeat ?? 0, (shape.localRepeat ??= metresPerUV(geometry)));
            }
            group.worldBounds = null;
            for (const ref of shape.refs) group.refs.add(ref);
        },
        *residentGeometry(): Generator<[Params, BufferGeometry]> {
            if (!keepWorld) return;
            let more = true;
            for (let step = 0; more; step++) {
                more = false;
                for (const { levels, meshes, single } of drawing) {
                    const i = levels.length - 1 - step;
                    if (i < 0) continue;
                    if (i > 0) more = true;
                    yield [single ? meshes[0] : meshes[i], levels[i]];
                }
            }
        },
        async compileResident(compile: () => Promise<void>) {
            const detached = [];
            for (const { cell, meshes, secondary } of drawing) {
                for (const mesh of secondary ? [...meshes, secondary] : meshes) {
                    if (mesh.parent) continue;
                    cell.parent.add(mesh);
                    detached.push(mesh);
                }
            }
            for (const [root, cell] of rigs) {
                if (root.parent) continue;
                cell.parent.add(root);
                detached.push(root);
            }
            try {
                await compile();
            } finally {
                for (const mesh of detached) mesh.removeFromParent();
            }
        },
        get needsProbe() {
            return probeDirty && !queued && loading === 0;
        },
        capture(point: Params, time: number, render: () => Texture, refresh: boolean) {
            const p = point.Position;
            const volume = { origin: new Vector3(p.X, p.Y, p.Z), far: point.Far };
            if (refresh) fixedProbe = volume;
            probeDirty = false;
            measureAll(volume);
            updateDrawing(time, true);
            depth?.(false);
            try {
                return render();
            } finally {
                measureAll();
                updateDrawing(time, true);
                depth?.();
                updateOcclusion();
            }
        },
        rig(root: Object3D, cell: Params, index: number) {
            const parts: Params[] = [];
            rigs.add([root, cell, index, parts]);
            return parts;
        },
        prepareRigs() {
            for (const [root, cell, i, parts] of rigs)
                if (root.visible) {
                    for (const { mesh, levels, bones, detail } of parts) {
                        if (detail) {
                            const amount = 1 - cell.items[i].distantStep / 32;
                            if (detail.getX(0) !== amount) {
                                detail.setX(0, amount);
                                detail.needsUpdate = true;
                            }
                        }
                        if (!mesh.visible) continue;
                        mesh.geometry = levels[Math.min(cell.items[i].level, levels.length - 1)];
                        mesh.boundingSphere.makeEmpty();
                        for (const [index, bound] of bones) {
                            matrix.multiplyMatrices(mesh.bindMatrixInverse, mesh.skeleton.bones[index].matrixWorld);
                            mesh.boundingSphere.union(sphere.copy(bound).applyMatrix4(matrix));
                        }
                    }
                }
        },
        async start(add: AddModel, lighting: Params, progress: Progress) {
            addModel = add;
            for (const c of cells) {
                const rule = c.items[0].rule;
                if (rule.impostor) canopy(c, rule, lighting);
            }
            measureAll();
            schedule();
            const top = [...sources.values()].filter(
                s =>
                    keepWorld ||
                    s.cells.some((c: Params) => c.items.some((a: Params) => a.rule.DisplayRadius < 0)) ||
                    s.priority < 450 ||
                    s.model.endsWith('_FarModel')
            );
            let i = 0,
                ready = 0;
            await Promise.all(
                Array.from({ length: 6 }, async () => {
                    while (i < top.length && !signal.aborted) {
                        await install(top[i++]);
                        progress(++ready / top.length);
                    }
                })
            );
            if (!signal.aborted && course.modelScene?.ZPrePass) depth = islandDepth(drawing, own);
        },
        tick(t: number, height: number) {
            const cameraTime = performance.now() * 0.001;
            for (const sensor of visibilitySensors)
                if (sensor.update(camera.position, cameraTime)) geometryChanged = true;
            const viewChanged = measureAll();
            updateDrawing(t, viewChanged);
            depth?.();
            if (viewChanged) updateOcclusion();
            for (const [root, cell, i] of rigs) {
                root.visible = cell.items[i].level >= 0;
                if (root.visible && !root.parent) cell.parent.add(root);
                else if (!root.visible) root.removeFromParent();
            }
            for (const cell of cells) if (cell.min < Infinity) for (const step of cell.rigMotion) step(t);
            const focal = height * camera.projectionMatrix.elements[5] * 0.5;
            for (const [cell, board] of billboards) {
                const { obj, positions, transforms, refs } = board;
                if (cell.revision !== board.revision || cell.ready !== board.ready) {
                    const attr = obj.geometry.getAttribute('billboardCoverage');
                    obj.count = 0;
                    for (let i = 0; i < positions.length; i++) {
                        const p = positions[i];
                        if (p.level === -1) continue;
                        const cover = cell.ready && p.level >= 0 ? (p.distantStep ?? 0) / 32 : 1;
                        if (!cover) continue;
                        obj.setMatrixAt(obj.count, transforms[i]);
                        attr.setX(obj.count++, cover);
                    }
                    obj.visible = !!obj.count;
                    if (obj.visible) obj.instanceMatrix.needsUpdate = attr.needsUpdate = true;
                    board.revision = cell.revision;
                    board.ready = cell.ready;
                }
                if (obj.visible) {
                    const d = cell.impostorDistance;
                    textureManager.mark(refs, d, (4 * focal * board.atlasSpan) / Math.max(1, d));
                }
            }
            const now = performance.now() * 0.001;
            const elapsed = now - lastSchedule;
            sight.origin.copy(camera.position);
            camera.getWorldDirection(sight.direction);
            const travel = lastEye.distanceToSquared(camera.position);
            const turned = lastDirection.dot(sight.direction) < 0.99;
            if (elapsed > 0.12 || travel > 100 || turned || (elapsed > 0.05 && travel > 4)) {
                const moving = travel > 0.01 && travel < 10000 && elapsed > 0;
                if (moving) {
                    lead.subVectors(camera.position, lastEye)
                        .multiplyScalar(0.35 / elapsed)
                        .clampLength(0, 40);
                    predicted.copy(camera.position).add(lead);
                    predictedView.makeTranslation(-lead.x, -lead.y, -lead.z).premultiply(vp);
                    ahead.setFromProjectionMatrix(predictedView);
                }
                lastSchedule = now;
                lastEye.copy(camera.position);
                lastDirection.copy(sight.direction);
                if (!keepWorld) {
                    for (const s of sources.values())
                        if (s.ready && !s.busy && s.cells.every((c: Params) => !c.wanted && !c.retain && !c.persistent))
                            unload(s);
                    queued = loading >= 4;
                    if (!queued)
                        for (const s of schedule()) {
                            if (loading >= 4) {
                                queued = true;
                                break;
                            }
                            install(s).catch(err => {
                                if (!signal.aborted) console.error('Flight model ' + s.model, err);
                            });
                        }
                }
                for (const c of cells)
                    if (c.ready && c.min < Infinity) {
                        for (const group of c.textureGroups.values()) {
                            group.worldBounds ??= c.items.map((item: Params) =>
                                group.bounds.clone().applyMatrix4(item.m)
                            );
                            let nearest = Infinity,
                                pixels = 0,
                                focus = 0,
                                forecast = 0;
                            for (let i = 0; i < c.items.length; i++) {
                                if (c.items[i].level < 0 || c.items[i].level >= group.levelCount) continue;
                                const bounds = group.worldBounds[i];
                                const world = c.moving ? box.copy(bounds).applyMatrix4(c.parent.matrixWorld) : bounds;
                                const visible = frustum.intersectsBox(world) && !occlusion.hidden(world);
                                if (!visible && (!moving || !ahead.intersectsBox(world))) continue;
                                const distance = world.distanceToPoint(visible ? camera.position : predicted);
                                const span =
                                    group.worldRepeat ??
                                    (group.localRepeat
                                        ? group.localRepeat * c.items[i].m.getMaxScaleOnAxis()
                                        : world.getSize(temp).length());
                                const approaching = moving && visible && distance < 120 && ahead.intersectsBox(world);
                                const nextDistance = approaching
                                    ? Math.min(distance, world.distanceToPoint(predicted))
                                    : distance;
                                const viewScale = camera.isOrthographicCamera
                                    ? focal
                                    : focal / Math.max(1, nextDistance, distance * 0.67);
                                if (visible) {
                                    nearest = Math.min(nearest, distance);
                                    pixels = Math.max(pixels, viewScale * span);
                                    focus = Math.max(
                                        focus,
                                        1 + (sight.intersectsBox(world) ? 5 : 2) / (1 + nextDistance / 40)
                                    );
                                } else if (distance < 75) forecast = Math.max(forecast, viewScale * span);
                            }
                            if (Number.isFinite(nearest))
                                textureManager.mark(group.refs, nearest, Math.min(32 * height, pixels), focus);
                            else if (forecast > 0) textureManager.mark(group.refs, 0, forecast, 0);
                        }
                    }
                textureManager.mark([course.lighting.ProjShadowResName.split('/').pop().split('.')[0]], 0);
                textureManager.flush();
            } else textureManager.pump();
        },
    };
}
