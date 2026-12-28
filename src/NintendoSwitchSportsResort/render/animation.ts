import type { Own, Params, Placement, Shader } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import {
    Bone,
    BufferGeometry,
    CubicBezierCurve3,
    Euler,
    Float32BufferAttribute,
    Group,
    LineCurve3,
    Material,
    MathUtils,
    Matrix3,
    Matrix4,
    Mesh,
    Object3D,
    PerspectiveCamera,
    Quaternion,
    Skeleton,
    Uint16BufferAttribute,
    Vector3,
} from './gfx/model.js';

export function flightVehicleBones(material: Material, skeleton: Skeleton) {
    const count = skeleton.bones.length;
    if (!count || count > 8) return;
    const compile = material.onBeforeCompile,
        key = material.customProgramCacheKey;
    material.customProgramCacheKey = () => key.call(material) + '/vehicleBones/' + count;
    material.onBeforeCompile = function (shader: Shader, renderer: ResortRenderer) {
        compile.call(this, shader, renderer);
        if (!skeleton.boneTexture) skeleton.computeBoneTexture();
        shader.uniforms.flightBones = { value: skeleton.boneMatrices.subarray(0, count * 16) };
        shader.vertexShader = shader.vertexShader.replace(
            '#include <skinning_pars_vertex>',
            `
            #ifdef USE_SKINNING
            uniform mat4 bindMatrix, bindMatrixInverse;
            uniform mat4 flightBones[${count}];
            mat4 getBoneMatrix(const in float i) { return flightBones[int(i)]; }
            #endif`
        );
    };
}

export function sample(curve: Params, frame: number) {
    const times = curve.frames;
    let lo = 0,
        hi = times.length - 1;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (times[mid] <= frame) lo = mid;
        else hi = mid - 1;
    }
    if (lo + 1 >= times.length) return curve.values[lo];
    const span = times[lo + 1] - times[lo];
    if (span <= 0) return curve.values[lo];
    const t = MathUtils.clamp((frame - times[lo]) / span, 0, 1),
        t2 = t * t,
        t3 = t2 * t;
    return (
        (2 * t3 - 3 * t2 + 1) * curve.values[lo] +
        (t3 - 2 * t2 + t) * span * curve.slopes[lo] +
        (-2 * t3 + 3 * t2) * curve.values[lo + 1] +
        (t3 - t2) * span * curve.slopes[lo + 1]
    );
}

export function flightMotionAt(actor: Params, now: number) {
    let motion = actor,
        seconds = now;
    if (actor.sequence?.length) {
        const duration = actor.sequence.reduce((t: number, step: Params) => t + step.duration, 0);
        seconds = MathUtils.euclideanModulo(now + actor.phase * duration, duration);
        for (const step of actor.sequence) {
            if (seconds < step.duration) {
                motion = step;
                break;
            }
            seconds -= step.duration;
        }
    } else if (actor.durations) {
        const [gesture, wait] = actor.durations,
            cycle = gesture + wait;
        seconds = MathUtils.euclideanModulo(now + actor.phase * cycle, cycle);
        if (seconds >= gesture) {
            motion = actor.idle;
            seconds -= gesture;
        }
    }
    return { motion, seconds, visibility: motion.vis ?? actor.vis };
}

export function guidePath(data: Params) {
    const points = data.points.map((p: number[]) => new Vector3(...p)),
        distances = [0],
        segments: Params[] = [];
    const tangent = new Vector3();
    for (let i = 0; i < points.length - (data.closed ? 0 : 1); i++) {
        const j = (i + 1) % points.length,
            a = points[i],
            b = points[j];
        const out = data.handles?.[i][1],
            incoming = data.handles?.[j][0];
        const curve =
            out || incoming
                ? new CubicBezierCurve3(a, out ? new Vector3(...out) : a, incoming ? new Vector3(...incoming) : b, b)
                : new LineCurve3(a, b);
        segments.push(curve);
        distances.push(distances[i] + (data.distances[i] || curve.getLength()));
    }
    const length = distances.at(-1)!;
    function pointAt(d: number, position: Vector3, direction?: Vector3) {
        let end = segments.length,
            start = 1;
        while (start < end) {
            const mid = (start + end) >> 1;
            if (distances[mid] <= d) start = mid + 1;
            else end = mid;
        }
        const curve = segments[end - 1],
            u = (d - distances[end - 1]) / Math.max(0.00001, distances[end] - distances[end - 1]);
        curve.getPointAt(u, position);
        if (direction) curve.getTangentAt(u, direction);
        return position;
    }
    function follow(parent: Object3D, actor: Params, locator: string) {
        const truck = locator === 'AnnaNpcTransportLand01Locator';
        const followGrade = locator === 'AnnaNpcMoveTransportLandLocator';
        const probe = truck ? new Vector3() : null;
        if (truck) parent.userData.headlightMatrix = new Matrix4();
        const roadHeight = probe ? (d: number) => pointAt(MathUtils.euclideanModulo(d, length), probe).y : null;
        const node = MathUtils.clamp(actor.start, 0, segments.length),
            index = Math.floor(node);
        const origin = MathUtils.lerp(distances[index], distances[Math.min(index + 1, segments.length)], node - index);
        return (t: number) => {
            if (length <= 0) return;
            const period = actor.roundTrip ? 2 * length : length;
            const travel = MathUtils.euclideanModulo(origin + t * actor.speed + (actor.offset ?? 0), period);
            const reverse = travel > length,
                d = reverse ? period - travel : travel;
            pointAt(d, parent.position, tangent);
            const direction = reverse ? -1 : 1;
            const yaw = Math.atan2(direction * tangent.x, direction * tangent.z);
            let pitch = followGrade ? -Math.atan2(direction * tangent.y, Math.hypot(tangent.x, tangent.z)) : 0;
            if (roadHeight) {
                const halfWheelbase = 2,
                    lens = 2.9,
                    spot = 5.5;
                const rear = roadHeight(d - direction * halfWheelbase),
                    front = roadHeight(d + direction * halfWheelbase);
                parent.position.y = (front + rear) / 2;
                const grade = MathUtils.clamp((front - rear) / (2 * halfWheelbase), -1, 1);
                pitch = -Math.asin(grade);
                const rise = roadHeight(d + direction * spot) - parent.position.y - spot * grade;
                const slope = rise / ((spot - lens) * Math.max(0.001, Math.cos(pitch)));
                parent.userData.headlightMatrix.set(1, 0, 0, 0, 0, 1, slope, -lens * slope, 0, 0, 1, 0, 0, 0, 0, 1);
            }
            if (actor.offsetPos) {
                parent.position.x += actor.offsetPos[0];
                parent.position.y += actor.offsetPos[1];
                parent.position.z += actor.offsetPos[2];
            }
            parent.rotation.set(pitch, yaw, 0, 'YXZ');
        };
    }
    return { segments, follow };
}

function animalClip(rig: Params, name: string) {
    const clip = rig.clips.find((c: Params) => c.name === name);
    if (!clip?.frames) throw Error('Missing animal animation ' + name);
    return clip;
}

function clipSequence(rig: Params, names: string | string[]) {
    let frames = 0;
    const steps = (Array.isArray(names) ? names : [names]).map(name => {
        const clip = animalClip(rig, name);
        const start = frames;
        frames += clip.frames;
        return { clip, start };
    });
    return { steps, frames };
}

function sequenceStep(sequence: Params, frame: number) {
    let i = sequence.steps.length - 1;
    while (i > 0 && sequence.steps[i].start > frame) i--;
    return sequence.steps[i];
}

export function flightAnimalIdle(
    rig: Params,
    actor: Params,
    choices: [string, number][],
    first: string,
    phase: number
) {
    const clips = choices.map(([name]) => animalClip(rig, name));
    const total = choices.reduce((sum, [, weight]) => sum + weight, 0);
    const initial = animalClip(rig, first);
    let seed: number, clip: Params, start: number;
    return (time: number) => {
        const frame = time * 60;
        if (!clip || frame < start) {
            seed = Math.floor(phase * 65536);
            clip = initial;
            start = -phase * initial.frames;
        }
        while (frame >= start + clip.frames) {
            start += clip.frames;
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            let pick = (seed / 0x100000000) * total;
            for (let i = 0; i < choices.length; i++) {
                pick -= choices[i][1];
                if (pick < 0) {
                    clip = clips[i];
                    break;
                }
            }
        }
        actor.update((frame - start) / 60, true, clip);
    };
}

function dolphinPlayback(
    data: Params,
    hash: string,
    rig: Params,
    actor: Params,
    camera: PerspectiveCamera,
    groups: Map<string, Params>
) {
    const spot = data.spots[data.placements[hash]],
        group = data.groups[hash];
    if (!groups.has(spot)) {
        const idle = new Map(),
            reaction = new Map();
        let duration = 0;
        for (const id of new Set(Object.values(data.groups))) {
            idle.set(id, clipSequence(rig, data.commands['Idle_' + id]));
            const jump = clipSequence(rig, data.commands['Reaction_' + id]);
            reaction.set(id, jump);
            duration = Math.max(duration, jump.frames);
        }
        groups.set(spot, {
            idle,
            reaction,
            duration,
            position: new Vector3(...spot.position),
            dive: animalClip(rig, data.commands.ReactionWait),
            previous: -Infinity,
            collected: Infinity,
            start: Infinity,
        });
    }
    const pod = groups.get(spot)!;
    const locators: Params[] = [];
    function bind(sequence: Params) {
        const events = [];
        for (const { clip, start } of sequence.steps) {
            for (const [index, event] of (data.clips[clip.name] ?? []).entries()) {
                if (!locators[index]) {
                    const parent = new Group();
                    actor.root.add(parent);
                    locators[index] = {
                        set: event.set,
                        parent,
                        position: [0, 0, 0],
                        rotation: [0, 0, 0],
                        trigger: { started: -Infinity },
                    };
                }
                events.push({ frame: start + event.frame, event, locator: locators[index] });
            }
        }
        return events;
    }
    const idle = pod.idle.get(group),
        reaction = pod.reaction.get(group);
    const idleEvents = bind(idle),
        reactionEvents = bind(reaction);
    function sample(sequence: Params, events: Params[], frame: number, origin: number) {
        const { clip, start } = sequenceStep(sequence, frame);
        actor.update((frame - start) / 60, true, clip);
        for (const marker of events) {
            if (marker.frame > frame) break;
            const { parent, trigger } = marker.locator;
            const at = (origin + marker.frame) / 60;
            if (trigger.started >= at) continue;
            trigger.started = at;
            parent.position.fromArray(marker.event.offset);
            parent.rotation.set(...(marker.event.rotate as [number, number, number]), 'ZYX');
            parent.scale.setScalar(marker.event.scale);
        }
    }
    let previous = -Infinity;
    return {
        locators,
        update(time: number) {
            const now = time * 60;
            if (now < previous) for (const { trigger } of locators) trigger.started = -Infinity;
            previous = now;
            if (now < pod.previous) pod.start = pod.collected = Infinity;
            pod.previous = now;
            if (pod.collected === Infinity && camera.position.distanceToSquared(pod.position) <= spot.radius ** 2) {
                pod.collected = pod.start = now;
                for (const sequence of pod.idle.values()) {
                    const frame = now % sequence.frames;
                    const { clip, start } = sequenceStep(sequence, frame);
                    if (data.clips[clip.name]) pod.start = Math.max(pod.start, now - frame + start + clip.frames);
                }
            }
            const elapsed = now - pod.start;
            if (elapsed >= 0 && elapsed < reaction.frames) {
                sample(reaction, reactionEvents, elapsed, pod.start);
            } else if (elapsed >= pod.duration || now < pod.collected) {
                const frame = (elapsed >= pod.duration ? elapsed - pod.duration : now) % idle.frames;
                sample(idle, idleEvents, frame, now - frame);
            } else {
                const frame = pod.collected % idle.frames;
                const { clip, start } = sequenceStep(idle, frame);
                const remaining = start + clip.frames - frame;
                if (elapsed < 0 && data.clips[clip.name] && now - pod.collected < remaining)
                    sample(idle, idleEvents, frame + now - pod.collected, pod.collected - frame);
                else actor.update((now - pod.collected) / 60, true, pod.dive);
            }
        },
    };
}

export function flightSpotReaction(
    data: Params,
    hash: string,
    rig: Params,
    actor: Params,
    camera: PerspectiveCamera,
    groups = new Map()
) {
    if (data.groups) return dolphinPlayback(data, hash, rig, actor, camera, groups);
    const profile = data.profile,
        spot = data.spots[data.placements[hash]];
    const spotPosition = new Vector3(...spot.position);
    const clips = new Map(rig.clips.map((clip: Params) => [clip.name, clip]));
    const actions = new Map(),
        locators: Params[] = [];
    for (const [command, name] of Object.entries<string>(data.commands)) {
        const events = (data.clips[name] ?? []).map((event: Params) => {
            const trigger = { started: -Infinity };
            const joint = rig.bones.findIndex((bone: Params) => bone.name === event.bone);
            if (joint < 0) throw Error('Missing effect bone ' + event.bone);
            locators.push({
                set: event.set,
                parent: actor.skeleton.bones[joint],
                position: event.offset,
                rotation: event.rotate,
                scale: Array(3).fill(event.scale),
                trigger,
            });
            return { frame: event.frame, trigger };
        });
        actions.set(command, { clip: clips.get(name), events });
    }
    const delay = () => MathUtils.lerp(profile.AppearRandomDelayTime.X, profile.AppearRandomDelayTime.Y, Math.random());
    let command: string,
        start: number,
        previous: number,
        nextEvent: number,
        waitUntil: number,
        near = false,
        collected = false,
        pending: string | undefined,
        opacity = 1;
    const sourceMaterials = new Map();
    function play(next: string, time: number) {
        command = next;
        start = time;
        nextEvent = 0;
        const seconds = actions.get(next).clip.frames / 60;
        waitUntil = time + seconds + (next === 'Idle_Hide' ? delay() : 0);
    }
    function sample(time: number) {
        const { clip, events } = actions.get(command);
        const frame = (time - start) * 60;
        while (nextEvent < events.length && events[nextEvent].frame <= frame) {
            const event = events[nextEvent++];
            event.trigger.started = start + event.frame / 60;
        }
        actor.update(time - start, true, clip);
    }
    return {
        locators,
        update(time: number) {
            const reset = previous === undefined || time < previous;
            if (reset) {
                for (const { trigger } of locators) trigger.started = -Infinity;
                play('Appear', time);
                near = collected = false;
                pending = undefined;
                opacity = 1;
                previous = time;
            }
            const distance = actor.root.position.distanceTo(camera.position);
            if (!near && distance < profile.HideDistance) {
                near = true;
                if (command !== 'Idle_Hide') pending = 'Hide';
            } else if (near && distance > profile.AppearDistance) {
                near = false;
                pending = 'Appear';
            }
            if (!collected && camera.position.distanceToSquared(spotPosition) <= spot.radius ** 2) {
                collected = true;
                pending = 'Reaction';
            }
            sample(time);
            if (time >= waitUntil) {
                const next =
                    pending ??
                    (command === 'Reaction'
                        ? near
                            ? 'Hide'
                            : 'Appear'
                        : command === 'Appear'
                          ? 'Idle'
                          : command === 'Idle'
                            ? 'Idle_Hide'
                            : command === 'Idle_Hide' && !near
                              ? 'Appear'
                              : null);
                if (next) {
                    play(next, time);
                    pending = undefined;
                    sample(time);
                }
            }
            const step = (time - previous) / profile.ForceHideTime;
            const alpha = MathUtils.clamp(opacity + (distance < profile.ForceHideDistance ? -step : step), 0, 1);
            if (alpha !== opacity || reset) {
                for (const { mesh } of actor.flightParts) {
                    const m = mesh.material;
                    if (!sourceMaterials.has(m))
                        sourceMaterials.set(m, { transparent: m.transparent, opacity: m.opacity });
                    const base = sourceMaterials.get(m);
                    if (m.transparent !== (base.transparent || alpha < 1)) {
                        m.transparent = base.transparent || alpha < 1;
                        m.needsUpdate = true;
                    }
                    m.opacity = base.opacity * alpha;
                    mesh.visible = alpha > 0;
                }
            }
            opacity = alpha;
            previous = time;
        },
    };
}

function rotate(bone: Bone, values: number[], quaternion: boolean) {
    if (quaternion) bone.quaternion.fromArray(values).normalize();
    else bone.rotation.set(values[0], values[1], values[2], 'ZYX');
}

class SegmentScaleBone extends Bone {
    override updateMatrix() {
        super.updateMatrix();
        if (!this.parent?.isBone) return;
        const s = this.parent.scale,
            e = this.matrix.elements;
        for (const column of [0, 4, 8]) {
            if (s.x) e[column] /= s.x;
            if (s.y) e[column + 1] /= s.y;
            if (s.z) e[column + 2] /= s.z;
        }
    }
}

export function placementMatrix([p, r, s]: Placement | [number[], number[], number[]]) {
    return new Matrix4().compose(
        new Vector3(...p),
        new Quaternion().setFromEuler(new Euler(...(r as [number, number, number]), 'ZYX')),
        new Vector3(...s)
    );
}

function bindBone(bone: Bone, data: Params) {
    bone.position.fromArray(data.position);
    bone.scale.fromArray(data.scale);
    rotate(bone, data.rotation, data.quaternion);
    return bone;
}

function bindTrack(t: Params, base: Params, bone: Bone, clip: Params) {
    const track: Params = {
        t,
        b: bone,
        p: [...(t.position ?? base.position)],
        s: [...(t.scale ?? base.scale)],
        r: [...(t.rotation ?? base.rotation)],
    };
    const channels = [];
    for (const curve of t.curves) {
        const offset = curve.offset;
        let values, index;
        if (offset >= 32 && offset <= 44) {
            values = track.r;
            index = (offset - 32) / 4;
        } else if (offset >= 16 && offset <= 24) {
            values = track.p;
            index = (offset - 16) / 4;
        } else if (offset >= 4 && offset <= 12) {
            values = track.s;
            index = (offset - 4) / 4;
        } else continue;
        values[index] = curve.values[0];
        if (curve.frames.length > 1) channels.push({ values, index, curve });
    }
    track.b.position.fromArray(track.p);
    track.b.scale.fromArray(track.s);
    rotate(track.b, track.r, clip.quaternion);
    track.channels = channels;
    track.translate = channels.some(c => c.values === track.p);
    track.resize = channels.some(c => c.values === track.s);
    track.turn = channels.some(c => c.values === track.r);
    return track;
}

function sampleTrack(track: Params, frame: number, clip: Params) {
    for (const { values, index, curve } of track.channels) values[index] = sample(curve, frame);
    if (track.translate) track.b.position.fromArray(track.p);
    if (track.resize) track.b.scale.fromArray(track.s);
    if (track.turn) rotate(track.b, track.r, clip.quaternion);
}

export function boneMotion(base: Params, source: Params | undefined, clip: Params) {
    const bone = bindBone(new Bone(), base);
    const track = source && bindTrack(source, base, bone, clip);
    bone.updateMatrix();
    return (frame: number) => {
        if (track?.channels.length) {
            sampleTrack(track, frame, clip);
            bone.updateMatrix();
        }
        return bone.matrix;
    };
}

export function makeRig(
    rig: Params,
    placement: Matrix4,
    own: Own,
    courseId: string,
    animNum: number | string | null,
    wind: Params,
    isPin = false,
    phase = 0
) {
    const root = new Group();
    const compensated = new Set(rig.mayaCompensated);
    const bones = rig.bones.map((b: Params, i: number) =>
        bindBone(compensated.has(i) ? new SegmentScaleBone() : new Bone(), b)
    );
    rig.bones.forEach((b: Params, i: number) => (b.parent < 0 ? root : bones[b.parent]).add(bones[i]));
    root.updateMatrixWorld(true);
    const skeleton = own(new Skeleton(bones));
    const bindWorld = bones.map((b: Params) => b.matrixWorld.clone());
    placement.decompose(root.position, root.quaternion, root.scale);

    const routes = rig.clips.filter((c: Params) => /^GolfCourse/.test(c.name));
    const preferred = routes.filter((c: Params) => c.name.startsWith('GolfCourse' + courseId));
    const family = preferred.length
        ? preferred
        : routes.filter((c: Params) => c.name.slice(0, 12) === routes.at(-1)?.name.slice(0, 12));
    const route =
        rig.clips.find((c: Params) => c.name === animNum) ??
        family.find((c: Params) => animNum && c.name.endsWith(String(animNum).padStart(2, '0'))) ??
        family[0];
    const fallback = rig.clips.find((c: Params) => c.loop) ?? rig.clips[0];
    const byName = new Map(rig.clips.map((c: Params) => [c.name, c]));
    const visibility = rig.visibility ?? {},
        shapes: [Mesh, string][] = [];
    let clip: Params,
        tracks: Params[] = [],
        elapsed = 0,
        previous: number,
        display: Params;
    function switchTo(next: Params) {
        for (const { t, b } of tracks) bindBone(b, rig.bones[t.bone]);
        clip = next;
        elapsed = next?.loop ? (phase * next.frames) / 60 : 0;
        tracks = (clip?.tracks ?? []).map((t: Params) => bindTrack(t, rig.bones[t.bone], bones[t.bone], clip));
    }
    const windBand = () => (wind.speed < 2 ? 'WaitMin' : wind.speed < 6 ? 'WaitMid' : 'WaitMax');
    function motionClip(band = windBand()) {
        if (isPin && wind.speed === 0) return null;
        return route ?? byName.get(band) ?? byName.get('WaitMid') ?? fallback;
    }
    return {
        root,
        motionClip,
        bindWorld,
        skeleton,
        flightParts: [] as Params[],
        bindShape(mesh: Mesh) {
            const key = mesh.name.split('__')[0];
            if (Object.values<Params>(visibility).some(values => key in values)) shapes.push([mesh, key]);
        },
        update(seconds: number, absolute = false, requestedClip?: Params) {
            const band = windBand();
            const state = visibility[band] ?? visibility.WaitMid;
            if (display !== state) {
                for (const [mesh, key] of shapes) mesh.visible = state[key] ?? true;
                display = state;
            }
            const next = requestedClip ?? motionClip(band);
            const dt = seconds - (previous ?? seconds);
            previous = seconds;
            if (clip !== next) switchTo(next);
            else elapsed += dt;
            if (!clip) return;
            const time = (absolute ? seconds : elapsed) * 60;
            const frame = clip.loop
                ? MathUtils.euclideanModulo(time, Math.max(1, clip.frames))
                : MathUtils.clamp(time, 0, clip.frames);
            for (const track of tracks) sampleTrack(track, frame, clip);
        },
    };
}

export function skinGeometry(g: BufferGeometry, m: Params, buffer: ArrayBuffer, bindWorld: Matrix4[]) {
    const indices = new Uint16BufferAttribute(new Uint16Array(buffer, m.skin, m.vertices * 4), 4);
    const weights = new Float32BufferAttribute(new Float32Array(buffer, m.skin + m.vertices * 8, m.vertices * 4), 4);
    for (let i = 0; i < weights.count; i++) {
        let total = 0;
        for (let j = 0; j < 4; j++) {
            if (j >= Math.max(1, m.skinCount)) weights.setComponent(i, j, 0);
            total += weights.getComponent(i, j);
        }
        if (total > 0 && Math.abs(total - 1) > 0.00001)
            for (let j = 0; j < 4; j++) weights.setComponent(i, j, weights.getComponent(i, j) / total);
    }
    g.setAttribute('skinIndex', indices);
    g.setAttribute('skinWeight', weights);
    if (m.skinCount > 1) return;
    const pos = g.attributes.position,
        normal = g.attributes.normal,
        tangent = g.attributes.tangent,
        v = new Vector3();
    const bases = bindWorld.map((matrix: Matrix4) => ({
        normal: new Matrix3().getNormalMatrix(matrix),
        sign: matrix.determinant() < 0 ? -1 : 1,
    }));
    for (let i = 0; i < pos.count; i++) {
        const matrix = bindWorld[indices.getX(i)];
        v.fromBufferAttribute(pos, i).applyMatrix4(matrix);
        pos.setXYZ(i, v.x, v.y, v.z);
        const basis = bases[indices.getX(i)];
        v.fromBufferAttribute(normal, i).applyNormalMatrix(basis.normal);
        normal.setXYZ(i, v.x, v.y, v.z);
        if (tangent) {
            v.fromBufferAttribute(tangent, i).transformDirection(matrix);
            tangent.setXYZW(i, v.x, v.y, v.z, tangent.getW(i) * basis.sign);
        }
    }
    g.computeBoundingSphere();
}
