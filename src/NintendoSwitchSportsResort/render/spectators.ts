import type { Own, Params } from './types.js';
import {
    BufferAttribute,
    BufferGeometry,
    CanvasTexture,
    DetachedBindMode,
    DoubleSide,
    DynamicDrawUsage,
    Frustum,
    Group,
    InstancedMesh,
    MathUtils,
    Matrix4,
    Mesh,
    MeshStandardMaterial,
    MirroredRepeatWrapping,
    Object3D,
    PerspectiveCamera,
    RepeatWrapping,
    SRGBColorSpace,
    SkinnedMesh,
    Sphere,
    Texture,
    Vector3,
} from './gfx/model.js';
import { flightMotionAt, makeRig, skinGeometry } from './animation.js';
import { levelFor, meshLevels } from './lod.js';
import { flightDistanceSquared, readFlightMotion } from './flight/world.js';

const eyeBase = [
    3, 4, 4, 4, 3, 4, 4, 4, 3, 4, 4, 4, 4, 3, 3, 4, 4, 4, 3, 3, 4, 3, 4, 3, 3, 4, 3, 4, 4, 3, 4, 4, 4, 3, 3, 3, 4, 4, 3,
    3, 3, 4, 4, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 3, 4, 4, 3, 4, 4,
];
const browBase = [6, 6, 5, 7, 6, 7, 6, 7, 4, 7, 6, 8, 5, 5, 6, 6, 7, 7, 6, 6, 5, 6, 7, 5];
const path = 'assets/miis/';

function batchHeadParts(parts: Params[], own: Own) {
    const vertices = parts.reduce((sum, p) => sum + p.geometry.attributes.position.count, 0);
    const indices = parts.reduce((sum, p) => sum + p.geometry.index.count, 0);
    const position = new Float32Array(3 * vertices),
        normal = new Float32Array(3 * vertices),
        color = new Float32Array(3 * vertices);
    const index = vertices <= 65535 ? new Uint16Array(indices) : new Uint32Array(indices);
    let base = 0,
        offset = 0;
    for (const part of parts) {
        const g = part.geometry,
            attributes = g.attributes,
            n = attributes.position.count;
        position.set(attributes.position.array, 3 * base);
        normal.set(attributes.normal.array, 3 * base);
        for (let i = 0; i < n; i++) part.material.color.toArray(color, 3 * (base + i));
        for (const i of g.index.array) index[offset++] = base + i;
        base += n;
    }
    const geometry = own(new BufferGeometry());
    geometry.setAttribute('position', new BufferAttribute(position, 3));
    geometry.setAttribute('normal', new BufferAttribute(normal, 3));
    geometry.setAttribute('color', new BufferAttribute(color, 3));
    geometry.setIndex(new BufferAttribute(index, 1));
    const material = own(parts[0].material.clone());
    material.defines = { ...parts[0].material.defines };
    material.color.set(0xffffff);
    material.vertexColors = true;
    return new Mesh(geometry, material);
}

export async function spectators(
    actors: Params[],
    placementParent: (hash: string) => Object3D,
    assets: Params,
    own: Own,
    signal: AbortSignal,
    lodSettings: Params,
    camera: PerspectiveCamera,
    guides: Params,
    loadTexture: (path: string) => Promise<Texture>,
    people: Params | null | undefined
) {
    if (!actors.length) return () => {};
    const { read } = assets;
    const profiles = actors.some(a => a.profile != null) ? await read(path + 'profiles.json') : [];
    const images = new Map(),
        heads = new Map(),
        bodies = new Map(),
        poses: ((t: number, lodScale: number) => void)[] = [],
        motions = new Map(),
        walkers: ((t: number) => void)[] = [];
    const parents = [];
    const headGroups = new Map();
    if (people) placementParent('').add(people.parent);
    function original(name: string) {
        if (!images.has(name)) images.set(name, loadTexture(path + name).then(own));
        return images.get(name);
    }
    async function modulate(key: string, color: string, kind: string) {
        const src = (await original(key + '.png')).image;
        const c = document.createElement('canvas');
        c.width = src.width;
        c.height = src.height;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('Canvas 2D context unavailable');
        ctx.drawImage(src, 0, 0);
        const pixels = ctx.getImageData(0, 0, c.width, c.height),
            p = pixels.data;
        const rgb = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
        for (let i = 0; i < p.length; i += 4) {
            const r = p[i] / 255,
                g = p[i + 1] / 255,
                b = p[i + 2] / 255;
            if (kind === 'mono') p[i + 3] = p[i];
            if (kind === 'glass') p[i + 3] = p[i + 1];
            for (let j = 0; j < 3; j++) {
                if (kind === 'eye') p[i + j] = 255 * g + rgb[j] * b;
                else if (kind === 'mouth') p[i + j] = rgb[j] * r + 255 * g + rgb[j] * b;
                else p[i + j] = rgb[j];
            }
        }
        ctx.putImageData(pixels, 0, 0);
        return c;
    }
    function canvasMap(c: HTMLCanvasElement) {
        const map = own(new CanvasTexture(c));
        map.flipY = false;
        map.colorSpace = SRGBColorSpace;
        return map;
    }
    async function face(p: Params) {
        const c = document.createElement('canvas');
        c.width = c.height = 256;
        const ctx = c.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable');
        ctx.scale(4, 4);
        const draw = (
            image: CanvasImageSource,
            x: number,
            y: number,
            w: number,
            h: number,
            angle: number,
            mirror = false
        ) => {
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate((angle * Math.PI) / 180);
            ctx.scale(mirror ? -1 : 1, 1);
            ctx.drawImage(image, -w / 2, -h / 2, w, h);
            ctx.restore();
        };
        for (const [field, baseX, baseY, rotation] of [
            ['eye', 5.34375, 18.451524, eyeBase],
            ['brow', 5.0625, 16.549806, browBase],
        ] as const) {
            const [key, color, scale, aspect, rot, x, y, type] = p[field],
                image = await modulate(key, color, field === 'eye' ? 'eye' : 'mono');
            const w = baseX * (1 + scale * 0.4) * 0.889615,
                h = 4.5 * (1 + scale * 0.4) * (0.64 + 0.12 * aspect) * 0.927668;
            const angle = (rot - rotation[type]) * 11.25,
                dx = x * 0.889615;
            draw(image, 32 - dx - w / 2, baseY + y * 1.076094, w, h, angle);
            draw(image, 32 + dx + w / 2, baseY + y * 1.076094, w, h, -angle, true);
        }
        const [key, color, scale, aspect, y] = p.mouth;
        draw(
            await modulate(key, color, 'mouth'),
            32,
            29.25885 + y * 1.076094,
            6.1875 * (1 + 0.4 * scale) * 0.889615,
            4.5 * (1 + 0.4 * scale) * (0.64 + 0.12 * aspect) * 0.927668,
            0
        );
        if (p.moustache) {
            const [key, color, size, y] = p.moustache,
                im = await modulate(key, color, 'mono'),
                w = 4.5 * (1 + 0.4 * size);
            draw(im, 32 - w / 2, 31.76355 + y * 1.076094, w, w * 2, 0);
            draw(im, 32 + w / 2, 31.76355 + y * 1.076094, w, w * 2, 0, true);
        }
        if (p.mole) {
            const [key, size, x, y] = p.mole,
                w = 1 + size * 0.4;
            draw(await modulate(key, '#211810', 'mono'), 17.766 + x * 1.77923, 17.96 + y * 1.076094, w, w, 0);
        }
        return canvasMap(c);
    }
    async function loadHead(id: string) {
        const profile = profiles[id],
            head = new Group();
        head.name = profile.name;
        const [buffer, mask] = await Promise.all([read(path + id + '.bin', 'arrayBuffer', signal), face(profile)]);
        let skinMap;
        if (profile.wrinkle || profile.makeup) {
            const make = profile.makeup ? (await original(profile.makeup + '.png')).image : null;
            const line = profile.wrinkle ? await modulate(profile.wrinkle, '#000000', 'mono') : null;
            const canvas = document.createElement('canvas');
            canvas.width = (make ?? line).width;
            canvas.height = (make ?? line).height;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('Canvas 2D context unavailable');
            ctx.fillStyle = profile.skin;
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            for (const layer of [make, line]) if (layer) ctx.drawImage(layer, 0, 0, canvas.width, canvas.height);
            skinMap = canvasMap(canvas);
        }
        for (const p of profile.parts) {
            const g = own(new BufferGeometry()),
                uv = p.offset + 12 * p.n;
            g.setAttribute('position', new BufferAttribute(new Float32Array(buffer, p.offset, 3 * p.n), 3));
            g.setAttribute('uv', new BufferAttribute(new Float32Array(buffer, uv, 2 * p.n), 2));
            g.setAttribute('normal', new BufferAttribute(new Float32Array(buffer, uv + 8 * p.n, p.n * 3), 3));
            g.setIndex(new BufferAttribute(new Uint16Array(buffer, uv + 20 * p.n, p.count), 1));
            const map =
                p.layer === 'face'
                    ? mask
                    : p.layer === 'skin'
                      ? skinMap
                      : p.layer
                        ? canvasMap(await modulate(p.layer, p.tint, 'glass'))
                        : null;
            if (map && p.layer?.startsWith('6-')) map.wrapS = MirroredRepeatWrapping;
            const mat = own(
                new MeshStandardMaterial({
                    color: map ? 0xffffff : p.tint,
                    map,
                    side: DoubleSide,
                    alphaTest: map ? 0.025 : 0,
                    roughness: 0.85,
                })
            );
            head.add(new Mesh(g, mat));
        }
        const solid = head.children.filter(mesh => mesh instanceof Mesh && !mesh.material.map);
        if (solid.length > 1) {
            head.remove(...solid);
            head.add(batchHeadParts(solid, own));
        }
        return head;
    }
    async function loadBody(model: string) {
        const [meshes, buffer, rig, map] = await Promise.all([
            read(path + model + '.json', 'json', signal),
            read(path + model + '.bin', 'arrayBuffer', signal),
            read(path + model + '.rig.json', 'json', signal),
            original(model + '.webp'),
        ]);
        map.flipY = false;
        map.colorSpace = SRGBColorSpace;
        map.wrapS = map.wrapT = RepeatWrapping;
        const material = own(new MeshStandardMaterial({ map, roughness: 0.83 }));
        return { meshes, buffer, rig, material };
    }
    function attachMii(body: Params, actor: Params, parent: Object3D, skin: Params) {
        const { rig, buffer, meshes, material } = body;
        const clips = new Map();
        const index = new Map(rig.bones.map((b: Params, i: number) => [b.name, i]));
        for (const state of [actor, ...(actor.sequence ?? []), ...(actor.idle ? [actor.idle] : [])]) {
            const raw = motions.get(state.clip);
            const tracks = raw.tracks
                .filter((t: Params) => index.has(t.bone))
                .map((t: Params) => ({ ...t, bone: index.get(t.bone) }));
            clips.set(raw.name, { ...raw, tracks });
        }
        const rigPose = makeRig({ ...rig, clips: [...clips.values()] }, new Matrix4(), own, '', null, { speed: 0 });
        const headIndex = rig.bones.findIndex((b: Params) => b.name === 'Head'),
            rest = rigPose.bindWorld[headIndex];
        const correction = rest
            .clone()
            .invert()
            .multiply(new Matrix4().makeTranslation(new Vector3().setFromMatrixPosition(rest)))
            .multiply(new Matrix4().makeTranslation(0, -0.044, 0))
            .scale(new Vector3().setScalar(0.0071875));
        const geometry = (body.geometry ??= meshes.map((m: Params) => {
            const g = own(new BufferGeometry());
            g.setAttribute(
                'position',
                new BufferAttribute(new Float32Array(buffer, m.offset, 3 * m.vertices).slice(), 3)
            );
            g.setAttribute(
                'normal',
                new BufferAttribute(new Float32Array(buffer, m.normals, 3 * m.vertices).slice(), 3)
            );
            g.setAttribute(
                'uv',
                new BufferAttribute(
                    new Float32Array(buffer, m.offset + 12 * m.vertices + 4 * m.indices, 2 * m.vertices),
                    2
                )
            );
            g.setIndex(new BufferAttribute(new Uint32Array(buffer, m.offset + 12 * m.vertices, m.indices), 1));
            skinGeometry(g, m, buffer, rigPose.bindWorld);
            return meshLevels(g, m, buffer, own);
        }));
        const skinMaterial = own(material.clone());
        skinMaterial.color.set(skin);
        const instances = geometry.map((levels: BufferGeometry[], i: number) => {
            const mesh = new SkinnedMesh(levels[0], i === 0 ? skinMaterial : material);
            mesh.bindMode = DetachedBindMode;
            mesh.bind(rigPose.skeleton, new Matrix4());
            mesh.boundingSphere = new Sphere(new Vector3(0, 1, 0), 2);
            parent.add(mesh);
            return { mesh, levels };
        });
        const anchor = new Group();
        anchor.matrixAutoUpdate = false;
        parent.add(anchor);
        const centerBone = rigPose.skeleton.bones[rig.bones.findIndex((b: Params) => b.name === 'Skl_Root')],
            center = new Vector3();
        poses.push((t: number, lodScale: number) => {
            if (!parent.visible) return;
            const { motion, seconds } = flightMotionAt(actor, t);
            const current = clips.get(motion.clip);
            const phase = current.loop && !actor.sequence && !actor.durations ? (actor.phase * current.frames) / 60 : 0;
            rigPose.update(seconds + phase, true, current);
            rigPose.root.updateMatrixWorld(true);
            if (lodSettings) {
                parent.updateWorldMatrix(true, false);
                center.setFromMatrixPosition(centerBone.matrixWorld).applyMatrix4(parent.matrixWorld);
            }
            for (const { mesh, levels } of instances) {
                mesh.boundingSphere.center.setFromMatrixPosition(centerBone.matrixWorld);
                if (lodSettings)
                    mesh.geometry = levels[levelFor(center, camera.position, lodSettings, levels.length, lodScale)];
            }
            anchor.matrix.multiplyMatrices(rigPose.skeleton.bones[headIndex].matrixWorld, correction);
            anchor.matrixWorldNeedsUpdate = true;
        });
        return anchor;
    }
    for (const a of actors) {
        if (a.body) continue;
        if (!heads.has(a.profile)) heads.set(a.profile, loadHead(a.profile));
        const g = profiles[a.profile].gender,
            model = 'Npc_IntegrationMii' + (g ? 'Female' : 'Male') + String(a.style).padStart(2, '0');
        if (!bodies.has(model)) bodies.set(model, loadBody(model));
        for (const state of [a, ...(a.sequence ?? []), ...(a.idle ? [a.idle] : [])])
            if (!motions.has(state.clip)) motions.set(state.clip, readFlightMotion(state.clip, assets));
    }
    await Promise.all([...heads.values(), ...bodies.values(), ...motions.values()]);
    for (const [key, loaded] of motions) motions.set(key, await loaded);
    if (signal.aborted) return () => {};
    for (const a of actors) {
        const parent = new Group(),
            group = placementParent(a.hash);
        parent.position.fromArray(a.position);
        parent.rotation.set(...(a.rotation as [number, number, number]), 'ZYX');
        parent.scale.fromArray(a.scale);
        parent.userData.displayRadius = a.display;
        if (a.attachPosition && group.parent) parent.userData.carrier = group.parent;
        parents.push(parent);
        const fixed = !a.path && a.kind !== 'AnnaNpcSportsActor' && group === placementParent('');
        if (fixed) {
            parent.updateMatrix();
            parent.matrixAutoUpdate = false;
            parent.matrixWorld.copy(parent.matrix);
        }
        parent.userData.fixed = fixed;
        if (!a.body || !fixed) group.add(parent);
        if (guides.has(a.path)) walkers.push(guides.get(a.path).follow(parent, a));
        if (a.body) continue;
        const g = profiles[a.profile].gender,
            model = 'Npc_IntegrationMii' + (g ? 'Female' : 'Male') + String(a.style).padStart(2, '0');
        parent.name = 'Mii ' + profiles[a.profile].name;
        const anchor = attachMii(await bodies.get(model), a, parent, profiles[a.profile].skin);
        if (!headGroups.has(group)) headGroups.set(group, new Map());
        const profilesInGroup = headGroups.get(group),
            head = await heads.get(a.profile);
        if (!profilesInGroup.has(head)) profilesInGroup.set(head, []);
        profilesInGroup.get(head).push(anchor);
    }
    const batches: Params[] = [];
    for (const [group, profilesInGroup] of headGroups)
        for (const [head, anchors] of profilesInGroup) {
            if (anchors.length === 1) {
                anchors[0].add(head.clone());
                continue;
            }
            const bounds = new Sphere();
            const meshes = head.children.map((part: Params) => {
                part.geometry.computeBoundingSphere();
                bounds.union(part.geometry.boundingSphere);
                const mesh = own(new InstancedMesh(part.geometry, part.material, anchors.length));
                mesh.name = 'Mii ' + head.name;
                mesh.frustumCulled = false;
                mesh.instanceMatrix.setUsage(DynamicDrawUsage);
                group.add(mesh);
                return mesh;
            });
            batches.push({ group, anchors, meshes, bounds });
        }
    const frustum = new Frustum(),
        matrix = new Matrix4(),
        sphere = new Sphere(),
        eyePoint = new Vector3();
    const crowds = new Map();
    for (const [index, actor] of actors.entries()) {
        if (!crowds.has(actor.kind)) crowds.set(actor.kind, { limit: actor.limit, cells: new Map(), visible: [] });
        const crowd = crowds.get(actor.kind),
            parent = parents[index],
            fixed = parent.userData.fixed;
        parent.visible = false;
        const key = fixed
            ? [Math.floor(actor.position[0] / 128), Math.floor(actor.position[2] / 128)].join('/')
            : 'moving';
        let cell = crowd.cells.get(key);
        if (!cell) crowd.cells.set(key, (cell = { bounds: fixed ? new Sphere() : null, members: [] }));
        if (fixed) {
            sphere.center.fromArray(actor.cullOffset ?? [0, 0, 0]).applyMatrix4(parent.matrixWorld);
            sphere.radius = (actor.cullRadius ?? 3) * parent.matrixWorld.getMaxScaleOnAxis();
            cell.bounds.union(sphere);
        }
        cell.members.push({ index, parent, distance: 0, detailDistance: 0 });
    }
    function updateCrowd(t: number, height: number) {
        people?.begin(t, camera, height);
        frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
        for (const { limit, cells, visible } of crowds.values()) {
            for (const member of visible) member.parent.visible = false;
            visible.length = 0;
            for (const cell of cells.values()) {
                if (cell.bounds && !frustum.intersectsSphere(cell.bounds)) continue;
                for (const member of cell.members) {
                    const actor = member.parent;
                    if (actor.userData.carrier?.visible === false) continue;
                    if (!actor.userData.fixed) actor.updateWorldMatrix(true, false);
                    const record = actors[member.index];
                    sphere.center.setFromMatrixPosition(actor.matrixWorld);
                    const range = actor.userData.displayRadius;
                    if (
                        range > 0 &&
                        flightDistanceSquared(sphere.center, camera.position, record.displayDistanceType) >
                            range * range
                    )
                        continue;
                    member.distance = sphere.center.distanceTo(camera.position);
                    member.detailDistance = Math.sqrt(
                        flightDistanceSquared(sphere.center, camera.position, record.detailMetric)
                    );
                    sphere.radius = (record.cullRadius ?? 3) * actor.matrixWorld.getMaxScaleOnAxis();
                    if (record.cullOffset) sphere.center.fromArray(record.cullOffset).applyMatrix4(actor.matrixWorld);
                    if (record.kind === 'AnnaNpcSportsActor' || frustum.intersectsSphere(sphere)) visible.push(member);
                }
            }
            if (limit > 0 && visible.length > limit) {
                visible.sort((a: Params, b: Params) => a.distance - b.distance);
                visible.length = limit;
            }
            for (const { parent, index, distance, detailDistance } of visible) {
                parent.visible = !actors[index].body;
                if (!parent.visible) {
                    const record = actors[index],
                        range = record.display;
                    const displayDistance =
                        record.displayDistanceType === record.detailMetric
                            ? detailDistance
                            : Math.sqrt(
                                  flightDistanceSquared(
                                      eyePoint.setFromMatrixPosition(parent.matrixWorld),
                                      camera.position,
                                      record.displayDistanceType
                                  )
                              );
                    const coverage = range > 0 ? 1 - MathUtils.smoothstep(displayDistance, 0.88 * range, range) : 1;
                    people!.add(record, parent.matrixWorld, distance, detailDistance, coverage);
                }
            }
        }
        people?.finish();
    }
    let start;
    return (t: number, profile: Params, height: number, probe: boolean) => {
        start ??= t;
        for (const walk of walkers) walk(t - start);
        camera.updateMatrixWorld();
        updateCrowd(t, height);
        for (const tick of poses) tick(t, profile.lodScale);
        for (const { group, anchors, meshes, bounds } of batches) {
            if (!group.visible) continue;
            group.updateWorldMatrix(true, false);
            let count = 0;
            for (const anchor of anchors) {
                if (!anchor.parent.visible) continue;
                anchor.parent.updateMatrix();
                matrix.multiplyMatrices(anchor.parent.matrix, anchor.matrix);
                sphere.copy(bounds).applyMatrix4(matrix).applyMatrix4(group.matrixWorld);
                if (!probe && !frustum.intersectsSphere(sphere)) continue;
                for (const mesh of meshes) mesh.setMatrixAt(count, matrix);
                count++;
            }
            for (const mesh of meshes) {
                mesh.count = count;
                mesh.visible = count > 0;
                if (count) mesh.instanceMatrix.needsUpdate = true;
            }
        }
    };
}
