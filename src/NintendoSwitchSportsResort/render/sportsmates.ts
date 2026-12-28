import { shaderParts } from './gfx/shaders.js';
import { browser } from './platform.js';
import type { LightActor, MarkTextures, Own, Params, ReadAsset, Release, Shader, TextureLookup } from './types.js';
import {
    Box3,
    BufferAttribute,
    BufferGeometry,
    Color,
    DataTexture,
    DynamicDrawUsage,
    FloatType,
    InstancedBufferAttribute,
    InstancedMesh,
    MathUtils,
    Matrix4,
    MeshDepthMaterial,
    MeshStandardMaterial,
    Object3D,
    PerspectiveCamera,
    RGBADepthPacking,
    RGBAFormat,
    Sphere,
    Vector3,
} from './gfx/model.js';
import { flightMotionAt, makeRig, skinGeometry } from './animation.js';
import { mergeGeometries } from './gfx/geometry.js';
import { metresPerUV, readFlightModel, readFlightMotion } from './flight/world.js';
import { applyDistanceExposure, bindFlightChannels, materialTexture } from './flight/material.js';

export function poseStep(actor: Params, lod: number, clip = actor.clip) {
    if (clip === 'StandYellMiddle02W' || clip === 'StandYellMiddle01M') return 0;
    return lod < 5 || (actor.sharedAnchor && !actor.parent) ? 0 : 1 / 15;
}

const identity = new Matrix4();
const noWind = { speed: 0 };
const farName = 'Npc_FarModel00';
const joint = new Vector3(),
    vertex = new Vector3();

function outfitMaterial(
    shader: Params,
    refs: string[],
    texture: TextureLookup,
    own: Own,
    palette: Params,
    farModel: boolean
) {
    const material = own(
        new MeshStandardMaterial({
            map: texture(shader.albedo),
            normalMap: shader.normal ? texture(shader.normal) : null,
            roughnessMap: shader.rough ? texture(shader.rough) : null,
            metalnessMap: shader.metal ? texture(shader.metal) : null,
            metalness: shader.metal ? 1 : (shader.metalConstant ?? 0),
        })
    );
    material.customProgramCacheKey = () => 'outfit/' + farModel + '/' + shader.metalChannel;
    const dye = texture(refs.find(name => name.endsWith(farModel ? '_Color_Plt' : '_Ext3'))!);
    material.onBeforeCompile = (program: Params) => {
        program.uniforms.dyeMask = { value: dye };
        program.vertexShader = program.vertexShader.replace(
            '#include <common>',
            '#include <common>\nvarying vec3 hairTint, skinTint, clothTint;\n' +
                ['hair', 'skin', 'variation']
                    .map(key => 'uniform vec3 ' + key + 'Palette[' + palette[key].length + '];')
                    .join('\n')
        );
        for (const [k, colors] of Object.entries(palette)) program.uniforms[k + 'Palette'] = { value: colors };
        if (farModel)
            program.vertexShader = 'attribute float outfitIndex;varying float outfit;\n' + program.vertexShader;
        program.vertexShader = program.vertexShader.replace(
            '#include <color_vertex>',
            `
            ${farModel ? 'outfit=outfitIndex;' : ''}
            hairTint=hairPalette[int(instanceColor.r)];
            skinTint=skinPalette[int(instanceColor.g)];
            clothTint=variationPalette[int(instanceColor.b)];
        `
        );
        program.fragmentShader = program.fragmentShader
            .replace(
                '#include <common>',
                '#include <common>\nuniform sampler2D dyeMask; varying vec3 hairTint,skinTint,clothTint;'
            )
            .replace(
                '#include <roughnessmap_fragment>',
                shaderParts.roughnessmap_fragment.replace('texelRoughness.g', 'texelRoughness.r')
            )
            .replace(
                '#include <metalnessmap_fragment>',
                shaderParts.metalnessmap_fragment.replace(
                    'texelMetalness.b',
                    'texelMetalness.' + ('rgba'[Number(shader.metalChannel)] ?? 'b')
                )
            )
            .replace(
                '#include <color_fragment>',
                farModel
                    ? `
                int region=clamp(int(round(textureLod(map,vMapUv,0.).a*10.)),0,textureSize(dyeMask,0).y-1);
                vec4 entry=texelFetch(dyeMask,ivec2(int(outfit),region),0);
                int channel=int(round(entry.a*4.));
                vec3 dye=channel==3?skinTint:channel==2?clothTint:channel==1?hairTint:vec3(1.);
                diffuseColor.rgb*=entry.rgb*dye;
                diffuseColor.a=1.;`
                    : `
                vec3 mask=texture2D(dyeMask,vMapUv).rgb;
                diffuseColor.rgb*=mix(vec3(1.),hairTint,mask.r)*mix(vec3(1.),skinTint,mask.g)*mix(vec3(1.),clothTint,mask.b);
            `
            );
        if (farModel) program.fragmentShader = 'varying float outfit;\n' + program.fragmentShader;
    };
    return material;
}

export function flightPartVisible(track: Params | null, part: string, frame: number) {
    let value = track?.base[part] ?? (part === 'nw4f_root' || part === 'Face00');
    const curve = track?.curves[part];
    if (curve) {
        for (const [time, on] of curve) {
            if (time > frame) break;
            value = on;
        }
    }
    return value;
}

function poseSkinning(shader: Shader) {
    shader.vertexShader =
        'attribute float poseCoverage;varying float crowdCoverage;\n' +
        shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n crowdCoverage=poseCoverage;');
    shader.fragmentShader =
        'varying float crowdCoverage;\n' +
        shader.fragmentShader.replace(
            '#include <clipping_planes_fragment>',
            `#include <clipping_planes_fragment>
            float sampleLod=fract(52.9829189*fract(dot(floor(gl_FragCoord.xy),vec2(.06711056,.00583715))));
            if(crowdCoverage>=0. ? sampleLod>=crowdCoverage : sampleLod<1.+crowdCoverage)discard;`
        );
    shader.vertexShader =
        'attribute float poseRow;\n' +
        shader.vertexShader.replace(
            '#include <skinbase_vertex>',
            shaderParts.skinbase_vertex
                .replace(
                    'mat4 boneMatX',
                    'float firstBone=poseRow*float(textureSize(boneTexture,0).x/4);\n mat4 boneMatX'
                )
                .replaceAll('getBoneMatrix( skinIndex.', 'getBoneMatrix( firstBone + skinIndex.')
        );
}

function poseAtlas(source: Params, own: Own, release: Release) {
    const indices = new Map(source.bones.map((b: Params, i: number) => [b.name, i]));
    const stride = source.bones.length * 16;
    const poses = new Map(),
        unused: number[] = [];
    let slots = 0;
    const skeleton = { boneTexture: null as DataTexture | null, update() {} };
    function reserve() {
        const row = unused.pop() ?? slots++;
        const old = skeleton.boneTexture;
        if (row >= (old?.image.height ?? 0)) {
            const height = MathUtils.ceilPowerOfTwo(row + 1);
            const data = new Float32Array(stride * height);
            if (old) {
                data.set(old.image.data);
                release(old);
            }
            const texture = own(new DataTexture(data, stride / 4, height, RGBAFormat, FloatType));
            texture.needsUpdate = true;
            skeleton.boneTexture = texture;
        }
        return row;
    }
    return {
        skeleton,
        sample(key: string, clip: Params, seconds: number, now: number, step: number) {
            let pose = poses.get(key);
            if (!pose) {
                const tracks = clip.tracks.flatMap((t: Params) =>
                    Number.isInteger(t.bone) ? [t] : indices.has(t.bone) ? [{ ...t, bone: indices.get(t.bone) }] : []
                );
                const rig = makeRig(
                    { ...source, clips: [{ ...clip, tracks }] },
                    identity,
                    own,
                    'wuhu',
                    clip.name,
                    noWind
                );
                poses.set(
                    key,
                    (pose = {
                        rig,
                        row: reserve(),
                        last: -Infinity,
                        sampled: NaN,
                        bounds: new Box3(),
                        sphere: new Sphere(),
                    })
                );
            }
            pose.last = now;
            const time = step ? Math.floor(seconds / step) * step : seconds;
            if (pose.sampled !== time) {
                pose.rig.update(time, true);
                pose.rig.root.updateMatrixWorld(true);
                pose.rig.skeleton.update();
                pose.bounds.makeEmpty();
                for (const bone of pose.rig.skeleton.bones)
                    pose.bounds.expandByPoint(joint.setFromMatrixPosition(bone.matrixWorld));
                pose.bounds.getBoundingSphere(pose.sphere);
                skeleton.boneTexture!.image.data.set(pose.rig.skeleton.boneMatrices, pose.row * stride);
                skeleton.boneTexture!.needsUpdate = true;
                pose.sampled = time;
            }
            return pose;
        },
        expire(now: number) {
            for (const [key, pose] of poses)
                if (Math.abs(now - pose.last) > 15) {
                    release(pose.rig.skeleton);
                    unused.push(pose.row);
                    poses.delete(key);
                }
        },
    };
}

async function prepareBody(
    name: string,
    read: ReadAsset,
    signal: AbortSignal,
    bindings: Params,
    vertexBytes: ArrayBuffer | null
) {
    const { meshes, rig, buffer } = await readFlightModel(name, read);
    signal.throwIfAborted();
    const head = rig.bones.findIndex((b: Params) => b.name === 'Head');
    let faceSpan = 0;
    const bind = makeRig(rig, identity, skeleton => skeleton, 'wuhu', null, noWind);
    const groups = new Map(),
        refs = new Set();
    for (const m of meshes) {
        const key = m.material + '/' + m.shader.shadow;
        let group = groups.get(key);
        if (!group) {
            group = { source: m, castsShadow: m.shader.shadow === '1', parts: [], vertices: 0, reach: 0 };
            groups.set(key, group);
            for (const ref of m.refs) refs.add(ref);
        }
        const g = new BufferGeometry();
        const attr = (offset: number, n: number) =>
            new BufferAttribute(new Float32Array(buffer, offset, m.vertices * n), n);
        const indices = m.offset + m.vertices * 12;
        g.setAttribute('position', attr(m.offset, 3));
        g.setAttribute('normal', attr(m.normals, 3));
        g.setAttribute('uv', attr(indices + m.indices * 4, 2));
        if (vertexBytes)
            bindFlightChannels(
                g,
                bindings.vertices?.[name]?.[m.name],
                buffer,
                vertexBytes,
                m.vertices,
                !!m.shader.normal
            );
        if (g.hasAttribute('tangent') && m.skinCount <= 1) g.setAttribute('tangent', g.attributes.tangent.clone());
        skinGeometry(g, m, buffer, bind.bindWorld);
        if (head >= 0 && m.visibilityBone?.startsWith('Face')) {
            g.setIndex(new BufferAttribute(new Uint32Array(buffer, indices, m.indices), 1));
            faceSpan = Math.max(faceSpan, metresPerUV(g));
            g.setIndex(null);
        }
        const pos = g.attributes.position,
            skin = g.attributes.skinIndex,
            weights = g.attributes.skinWeight;
        for (let i = 0; i < pos.count; i++) {
            vertex.fromBufferAttribute(pos, i);
            for (let j = 0; j < 4; j++)
                if (weights.getComponent(i, j) > 0) {
                    joint.setFromMatrixPosition(bind.bindWorld[skin.getComponent(i, j)]);
                    group.reach = Math.max(group.reach, joint.distanceToSquared(vertex));
                }
        }
        const levels = [{ offset: indices, count: m.indices }, ...(m.lods ?? [])].map(({ offset, count }) =>
            new Uint32Array(buffer, offset, count).map(i => i + group.vertices)
        );
        group.parts.push({ bone: name === farName ? 'nw4f_root' : m.visibilityBone, levels, g });
        group.vertices += m.vertices;
    }
    bind.skeleton.dispose();
    for (const group of groups.values()) {
        group.reach = Math.sqrt(group.reach);
        group.base = mergeGeometries(group.parts.map((part: Params) => part.g));
        for (const part of group.parts) delete part.g;
    }
    return { rig, groups, refs, head, faceSpan };
}

export async function sportsmates(
    actors: Params[],
    colors: Params,
    settings: Params,
    read: ReadAsset,
    texture: TextureLookup,
    mark: MarkTextures,
    own: Own,
    release: Release,
    parent: Object3D,
    signal: AbortSignal,
    illuminate: LightActor,
    bindings: Params,
    vertexBytes: ArrayBuffer | null,
    lighting: Params,
    shared: Params
) {
    const visibility = await shared.once('visibility', () => shared.read('assets/flight/people/visibility.json'));
    const palette = Object.fromEntries(
        Object.entries(colors).map(([k, values]) => [k, values.map((rgb: number[]) => new Color(...rgb))])
    );
    const models = new Map(),
        clips = new Map(),
        families = new Map(),
        counts = new Map();
    for (const a of actors) if (a.body) counts.set(a.body, (counts.get(a.body) ?? 0) + 1);
    counts.set(farName, actors.filter(a => a.body).length);
    const depth = own(new MeshDepthMaterial({ depthPacking: RGBADepthPacking }));
    depth.onBeforeCompile = poseSkinning;
    const tint = new Color();
    const instanceBounds = new Sphere();
    const activeBatches: Params[] = [];
    let now = 0,
        focal = 0;
    const eye = new Vector3();
    async function model(name: string) {
        const {
            rig,
            groups: templates,
            refs,
            head,
            faceSpan,
        } = await (keepBodies
            ? shared.once('body/' + name, () => prepareBody(name, shared.read, shared.signal, bindings, vertexBytes))
            : prepareBody(name, read, signal, bindings, vertexBytes));
        signal.throwIfAborted();
        const familyKey = JSON.stringify(rig.bones);
        if (!families.has(familyKey)) families.set(familyKey, poseAtlas(rig, own, release));
        const family = families.get(familyKey);
        const groups = new Map(),
            resources = new Set();
        const track: Own = resource => {
            resources.add(resource);
            return own(resource);
        };
        for (const [key, template] of templates) {
            const m = template.source;
            const binding = bindings.materials?.[bindings.models[name]?.[m.material]];
            const sample = materialTexture(texture, m, bindings, binding);
            const material = outfitMaterial(m.shader, m.refs, sample, track, palette, name === farName);
            const compile = material.onBeforeCompile;
            material.onBeforeCompile = (shader: Shader) => {
                compile(shader);
                poseSkinning(shader);
            };
            illuminate(material, binding);
            applyDistanceExposure(material, lighting, binding?.distanceExposure);
            const base = track(new BufferGeometry());
            for (const [attr, a] of Object.entries<BufferAttribute>(template.base.attributes))
                base.setAttribute(attr, new BufferAttribute(a.array, a.itemSize, a.normalized));
            groups.set(key, { ...template, base, material, batches: new Map() });
        }
        await Promise.all(
            [...refs]
                .filter(ref => name === farName || ref.endsWith('_Alb3') || ref.endsWith('_Ext3'))
                .map(ref => texture(ref).userData.ready)
        );
        signal.throwIfAborted();
        return {
            name,
            family,
            groups,
            refs,
            resources,
            head,
            faceSpan,
            last: now,
            track,
            clips: new Map(rig.clips.map((c: Params) => [c.name, c])),
        };
    }

    function request(cache: Map<string, Params>, key: string, get: (key: string) => Promise<Params>) {
        let entry = cache.get(key);
        if (!entry || entry.retry <= performance.now()) {
            const pending: Params = {};
            cache.set(key, (entry = pending));
            get(key).then(
                (data: Params) => {
                    pending.data = data;
                },
                (error: unknown) => {
                    if (!signal.aborted) {
                        console.error('Flight character ' + key, error);
                        pending.retry = performance.now() + 10000;
                    }
                }
            );
        }
        return entry.data;
    }

    const keepBodies = (browser?.deviceMemory ?? 8) > 4;
    if (keepBodies) {
        const jobs: (() => Promise<unknown>)[] = [...counts.keys()].map(
            name => async () => models.set(name, { data: await model(name) })
        );
        const motions = new Set(
            actors
                .filter(a => a.body)
                .flatMap(a =>
                    [a.clip, a.idle?.clip, ...(a.sequence ?? []).map((step: Params) => step.clip)].filter(Boolean)
                )
        );
        for (const name of motions)
            jobs.push(async () => {
                clips.set(name, { data: await readFlightMotion(name, shared) });
            });
        let next = 0;
        await Promise.all(
            Array.from({ length: 4 }, async () => {
                while (next < jobs.length) {
                    signal.throwIfAborted();
                    await jobs[next++]();
                }
            })
        );
    }

    function batch(shape: Params, group: Params, state: Params | null, frame: number, lod: number) {
        const visible = [];
        for (let i = 0; i < group.parts.length; i++)
            if (flightPartVisible(state, group.parts[i].bone, frame)) visible.push(i);
        if (!visible.length) return null;
        const key = lod + '/' + visible.join(',');
        let mesh = group.batches.get(key);
        if (mesh) return mesh;
        const indices = visible.map(i => {
            const levels = group.parts[i].levels;
            return levels[Math.min(lod, levels.length - 1)];
        });
        const index = new Uint32Array(indices.reduce((sum, a) => sum + a.length, 0));
        let offset = 0;
        for (const a of indices) {
            index.set(a, offset);
            offset += a.length;
        }
        const capacity = counts.get(shape.name);
        const g = shape.track(new BufferGeometry());
        for (const [name, attr] of Object.entries<BufferAttribute>(group.base.attributes)) g.setAttribute(name, attr);
        g.setIndex(new BufferAttribute(index, 1));
        g.setAttribute(
            'poseRow',
            new InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage)
        );
        g.setAttribute(
            'poseCoverage',
            new InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage)
        );
        if (shape.name === farName)
            g.setAttribute(
                'outfitIndex',
                new InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage)
            );
        mesh = shape.track(new InstancedMesh(g, group.material, capacity));
        mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
        mesh.isSkinnedMesh = true;
        mesh.skeleton = shape.family.skeleton;
        mesh.bindMatrix = mesh.bindMatrixInverse = identity;
        mesh.customDepthMaterial = depth;
        mesh.castShadow = group.castsShadow;
        mesh.receiveShadow = true;
        mesh.boundingSphere = new Sphere();
        mesh.matrixAutoUpdate = mesh.matrixWorldAutoUpdate = false;
        mesh.name = shape.name;
        mesh.instanceMatrix.setUsage(DynamicDrawUsage);
        mesh.count = 0;
        group.batches.set(key, mesh);
        parent.add(mesh);
        return mesh;
    }
    if (keepBodies) {
        for (const { data: shape } of models.values())
            for (const group of shape.groups.values()) {
                const mesh = batch(shape, group, null, 0, 0);
                if (mesh) mesh.visible = false;
            }
    }
    function draw(
        shape: Params,
        pose: Params,
        a: Params,
        transform: Matrix4,
        lod: number,
        distance: number,
        coverage: number,
        state: Params | null,
        frame: number
    ) {
        shape.nearest = Math.min(shape.nearest ?? Infinity, distance);
        if (shape.faceSpan) {
            const position = joint
                .setFromMatrixPosition(pose.rig.skeleton.bones[shape.head].matrixWorld)
                .applyMatrix4(transform);
            const span = shape.faceSpan * transform.getMaxScaleOnAxis();
            shape.facePixels = Math.max(shape.facePixels, (focal * span) / Math.max(1, position.distanceTo(eye)));
        }
        tint.setRGB(...(a.colors as [number, number, number]));
        for (const group of shape.groups.values()) {
            const mesh = batch(shape, group, state, frame, lod);
            if (!mesh) continue;
            const i = mesh.count++;
            instanceBounds.copy(pose.sphere);
            instanceBounds.radius += group.reach;
            instanceBounds.applyMatrix4(transform);
            if (i === 0) {
                mesh.boundingSphere.copy(instanceBounds);
                activeBatches.push(mesh);
            } else mesh.boundingSphere.union(instanceBounds);
            mesh.setMatrixAt(i, transform);
            mesh.setColorAt(i, tint);
            const { poseRow: rows, poseCoverage: fade, outfitIndex: outfit } = mesh.geometry.attributes;
            fade.setX(i, coverage);
            if (outfit) outfit.setX(i, a.farOutfit);
            rows.setX(i, pose.row);
            mesh.visible = true;
        }
    }
    return {
        begin(time: number, camera: PerspectiveCamera, height: number) {
            now = time;
            focal = height * camera.projectionMatrix.elements[5] * 0.5;
            eye.copy(camera.position);
            activeBatches.length = 0;
            for (const family of families.values()) family.expire(now);
            for (const [key, entry] of models) {
                const shape = entry.data;
                if (!shape) continue;
                shape.nearest = Infinity;
                shape.facePixels = 0;
                if (!keepBodies && key !== farName && Math.abs(time - shape.last) > 30) {
                    for (const group of shape.groups.values())
                        for (const mesh of group.batches.values()) mesh.removeFromParent();
                    for (const resource of shape.resources) release(resource);
                    models.delete(key);
                } else
                    for (const group of shape.groups.values())
                        for (const mesh of group.batches.values()) {
                            mesh.count = 0;
                            mesh.visible = false;
                        }
            }
        },
        finish() {
            for (const mesh of activeBatches) {
                const { poseRow, poseCoverage, outfitIndex } = mesh.geometry.attributes;
                for (const attr of [mesh.instanceMatrix, mesh.instanceColor, poseRow, poseCoverage, outfitIndex])
                    if (attr) {
                        attr.clearUpdateRanges();
                        attr.addUpdateRange(0, mesh.count * attr.itemSize);
                        attr.needsUpdate = true;
                    }
            }
            for (const { data: shape } of models.values())
                if (shape?.nearest < Infinity)
                    mark(shape.refs, shape.nearest, shape.facePixels ? 4 * shape.facePixels : undefined);
        },
        add(a: Params, transform: Matrix4, distance: number, detailDistance: number, coverage: number) {
            if (coverage <= 0) return;
            let lod = 0;
            while (lod < settings.length && distance >= settings[lod]) lod++;
            let nearWeight = 1;
            const canBake = a.detailRadius > 0 && a.farOutfit != null && !a.sharedAnchor;
            const farShape = canBake ? request(models, farName, model) : null;
            const farClip = farShape?.clips.get(a.farClip);
            if (farClip) {
                const end = a.detailRadius + Math.max(1, a.detailOverlap ?? 0);
                nearWeight = 1 - MathUtils.smoothstep(detailDistance, a.detailRadius, end);
            }
            const phase = Math.floor(a.phase * 4);
            let nearReady = false;
            if (nearWeight > 0) {
                let { motion, seconds, visibility: vis } = flightMotionAt(a, now);
                const shape = request(models, a.body, model);
                const clip = request(clips, motion.clip, (name: string) =>
                    a.sharedAnchor
                        ? readFlightMotion(name, shared)
                        : read('assets/flight/people/' + name + '.json.gz', 'gzipJson')
                );
                if (shape && clip) {
                    nearReady = true;
                    shape.last = now;
                    if (clip.loop && !a.sequence && !a.durations) seconds = now + ((clip.frames / 60) * phase) / 4;
                    const step = poseStep(a, lod, motion.clip);
                    const key =
                        motion.clip +
                        '/' +
                        (a.sequence || (!clip.loop && a.durations) ? a.hash : phase) +
                        (step ? '/far' : '');
                    const pose = shape.family.sample(key, clip, seconds, now, step);
                    const state = visibility[vis];
                    draw(
                        shape,
                        pose,
                        a,
                        transform,
                        lod,
                        distance,
                        nearWeight * coverage,
                        state,
                        (pose.sampled * 60) % (state?.frames || 1)
                    );
                }
            }
            if (farClip && (!nearReady || nearWeight < 1)) {
                const fixed = a.farFrame >= 0;
                const seconds = fixed ? a.farFrame / 60 : now + ((farClip.frames / 60) * phase) / 4;
                const pose = farShape.family.sample(
                    farClip.name + '/' + (fixed ? a.farFrame : phase),
                    farClip,
                    seconds,
                    now,
                    fixed ? 0 : 1 / 15
                );
                draw(farShape, pose, a, transform, lod, distance, nearReady ? nearWeight - 1 : coverage, null, 0);
            }
        },
    };
}
