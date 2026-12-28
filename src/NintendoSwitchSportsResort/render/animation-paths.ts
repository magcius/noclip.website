import type { Own, Params, Placement } from './types.js';
import {
    Color,
    DoubleSide,
    Group,
    InstancedBufferAttribute,
    InstancedBufferGeometry,
    Line3,
    LineCurve3,
    Matrix4,
    Mesh,
    PlaneGeometry,
    Scene,
    ShaderMaterial,
    Vector2,
    Vector3,
} from './gfx/model.js';
import { boneMotion, placementMatrix, sample } from './animation.js';
import { readFlightModel, readFlightMotion } from './flight/world.js';

const chord = new Line3(),
    probe = new Vector3(),
    closest = new Vector3();
const toleranceSquared = 0.02 ** 2;

function deviation(p: Vector3) {
    return p.distanceToSquared(chord.closestPointToPoint(p, true, closest));
}

function trace(
    points: Vector3[],
    at: (t: number, out?: Vector3) => Vector3,
    start: number,
    end: number,
    a: Vector3,
    b: Vector3,
    depth = 0
) {
    chord.start = a;
    chord.end = b;
    const span = end - start;
    if (
        depth < 12 &&
        (deviation(at(start + span / 3, probe)) > toleranceSquared ||
            deviation(at(end - span / 3, probe)) > toleranceSquared)
    ) {
        const mid = start + span / 2,
            m = at(mid);
        trace(points, at, start, mid, a, m, depth + 1);
        trace(points, at, mid, end, m, b, depth + 1);
    } else {
        points.push(b);
    }
}

function guidePoints(segments: Params[]) {
    if (!segments.length) return [];
    const points = [segments[0].a];
    for (const curve of segments) {
        if (curve instanceof LineCurve3) points.push(curve.b);
        else trace(points, (t: number, out = new Vector3()) => curve.point(t, out), 0, 1, curve.a, curve.d);
    }
    return points;
}

export function* guidePaths(course: Params, guides: Params) {
    const used = new Set(),
        cache = new Map();
    function* add(group: string, route: Params) {
        if (!route?.path) return;
        const offset = route.offsetPos ?? [0, 0, 0];
        const key = [group, route.path, ...offset].join('/');
        if (used.has(key)) return;
        used.add(key);
        if (!cache.has(route.path)) cache.set(route.path, guidePoints(guides.get(route.path).segments));
        const points = cache.get(route.path);
        const delta = new Vector3(...offset);
        yield {
            group,
            path: route.path,
            points: offset.some(Boolean) ? points.map((p: Vector3) => p.clone().add(delta)) : points,
        };
    }
    for (const person of course.spectators ?? []) yield* add('People', person);
    for (const placements of Object.values<Placement[]>(course.objects)) {
        for (const placement of placements) {
            const route = course.transportRoutes?.[placement[3] ?? ''];
            if (!route) continue;
            const locator = placement[6] ?? '';
            yield* add(locator.includes('Land') ? 'Land' : /Air|Ball/.test(locator) ? 'Air' : 'Water', route);
        }
    }
}

const translation = (c: Params) => c.offset >= 16 && c.offset <= 24;

function trackPoints(
    track: Params,
    clip: Params,
    transform: Matrix4,
    position: number[],
    parent?: Params,
    parentTrack?: Params
) {
    const curves = track.curves.filter(translation);
    if (!curves.some((c: Params) => c.frames.length > 1)) return [];
    const parentAt = parent && boneMotion(parent, parentTrack, clip);
    const at = (frame: number, point = new Vector3()) => {
        point.fromArray(track.position ?? position);
        for (const curve of curves) point[(curve.offset - 16) / 4] = sample(curve, frame);
        if (parentAt) point.applyMatrix4(parentAt(frame));
        return point.applyMatrix4(transform);
    };
    const times = new Set([0, clip.frames]);
    for (const curve of curves.concat(parentTrack?.curves ?? []))
        for (const frame of curve.frames) if (frame > 0 && frame < clip.frames) times.add(frame);
    const points = [at(0)];
    let prev = 0;
    for (const frame of [...times].sort((a, b) => a - b)) {
        if (frame > prev) trace(points, at, prev, frame, points.at(-1)!, at(frame));
        prev = frame;
    }
    return points;
}

export function* clipPaths(rig: Params, clip: Params, placement: Matrix4) {
    if (!clip) return;
    const tracks = new Map<number, Params>(clip.tracks.map((t: Params) => [t.bone, t]));
    for (const track of clip.tracks) {
        const bone = rig.bones[track.bone],
            parent = rig.bones[bone.parent];
        const parentTrack = tracks.get(bone.parent);
        if (parent && (parent.parent >= 0 || parentTrack?.curves.some(translation))) continue;
        if (bone.name === 'Paddle' || bone.name === 'Chest') continue;
        const points = trackPoints(track, clip, placement, bone.position, parent, parentTrack);
        if (points.length) yield points;
    }
}

async function sportsPaths(course: Params, shared: Params) {
    const athletes = course.spectators.filter((a: Params) => a.sharedAnchor && !a.parent && !a.path);
    return Promise.all(
        athletes.map(async (a: Params) => {
            const clip = await readFlightMotion(a.clip, shared);
            const track = clip.tracks.find((t: Params) => t.bone === 'Skl_Root');
            const matrix = placementMatrix([a.position, a.rotation, a.scale]);
            return track ? trackPoints(track, clip, matrix, [0, 0, 0]) : [];
        })
    );
}

async function animalPaths(model: string, placements: Placement[], data: Params, shared: Params, signal: AbortSignal) {
    const handle = shared.acquireModel(model, () => readFlightModel(model, shared.read));
    try {
        const { rig } = await handle.data;
        if (signal.aborted) return [];
        const paths = [];
        for (const placement of placements) {
            const group = data.groups?.[placement[3] ?? ''];
            const clips =
                group !== undefined
                    ? [data.commands['Idle_' + group], data.commands['Reaction_' + group], data.commands.ReactionWait]
                    : Object.values(data.commands);
            const names = new Set(clips.flat());
            const matrix = placementMatrix(placement);
            for (const clip of rig.clips) if (names.has(clip.name)) paths.push(...clipPaths(rig, clip, matrix));
        }
        return paths;
    } finally {
        handle.dispose();
    }
}

const vertexShader = `
    attribute vec3 pathStart, pathEnd;
    uniform vec2 viewport;
    uniform float nearPlane;
    varying float edge;

    vec4 projectPath(vec3 p) {
        vec4 clip = projectionMatrix * vec4(p, 1.);
        p.z = min(-nearPlane, p.z + .35 - .002 * p.z);
        vec4 biased = projectionMatrix * vec4(p, 1.);
        clip.z = biased.z * clip.w / biased.w;
        return clip;
    }

    void main() {
        vec3 a = (modelViewMatrix * vec4(pathStart, 1.)).xyz;
        vec3 b = (modelViewMatrix * vec4(pathEnd, 1.)).xyz;
        if (min(a.z, b.z) > -nearPlane) {
            gl_Position = vec4(2., 2., 2., 1.);
            return;
        }
        if (a.z > -nearPlane) a = mix(a, b, (-nearPlane - a.z) / (b.z - a.z));
        if (b.z > -nearPlane) b = mix(b, a, (-nearPlane - b.z) / (a.z - b.z));
        vec4 p = projectPath(a), q = projectPath(b);
        vec2 delta = (q.xy / q.w - p.xy / p.w) * viewport;
        vec2 dir = delta / max(.0001, length(delta));
        vec2 normal = vec2(-dir.y, dir.x);
        vec4 clip = position.x < 0. ? p : q;
        clip.xy += (normal * position.y * 4. + dir * position.x) * clip.w / viewport;
        edge = position.y * clip.w;
        gl_Position = clip;
    }
`;

const fragmentShader = `
    uniform vec3 pathColor;
    varying float edge;

    void main() {
        float d = abs(edge * gl_FragCoord.w);
        vec3 color = mix(pathColor, vec3(.008), smoothstep(.36, .76, d));
        gl_FragColor = vec4(color, .94 * (1. - smoothstep(.54, 1., d)));
    }
`;

export function animationPaths(
    scene: Scene,
    own: Own,
    course: Params,
    guides: Params,
    movingRigs: Params[],
    actors: Params,
    shared: Params,
    signal: AbortSignal
) {
    const group = new Group(),
        viewport = new Vector2(),
        nearPlane = { value: 0 };
    const quad = new PlaneGeometry(2, 2);
    let colors: Record<string, number> = {};
    scene.add(group);

    function add(name: string, lines: Vector3[][]) {
        const starts = [],
            ends = [];
        for (const points of lines) {
            for (let i = 1; i < points.length; i++) {
                const a = points[i - 1],
                    b = points[i];
                if (a.distanceToSquared(b) < 1e-10) continue;
                starts.push(a.x, a.y, a.z);
                ends.push(b.x, b.y, b.z);
            }
        }
        if (!starts.length) return;
        const geometry = own(new InstancedBufferGeometry());
        geometry.setIndex(quad.index);
        geometry.setAttribute('position', quad.getAttribute('position'));
        geometry.setAttribute('pathStart', new InstancedBufferAttribute(new Float32Array(starts), 3));
        geometry.setAttribute('pathEnd', new InstancedBufferAttribute(new Float32Array(ends), 3));
        geometry.instanceCount = starts.length / 3;
        const material = own(
            new ShaderMaterial({
                uniforms: { viewport: { value: viewport }, nearPlane, pathColor: { value: new Color() } },
                vertexShader,
                fragmentShader,
                transparent: true,
                depthWrite: false,
                side: DoubleSide,
            })
        );
        const mesh = new Mesh(geometry, material);
        mesh.name = name;
        mesh.frustumCulled = false;
        mesh.layers.set(2);
        mesh.renderOrder = 10001;
        group.add(mesh);
    }

    const groups = new Map();
    function collect(name: string, points: Vector3[]) {
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(points);
    }
    for (const { group, points } of guidePaths(course, guides)) collect(group, points);
    for (const { model, matrix, rig, actor } of movingRigs) {
        const name = /Kayak|Boat|Duck/.test(model) ? 'Water' : 'Air';
        for (const points of clipPaths(rig, actor.motionClip(), matrix)) collect(name, points);
    }
    for (const [name, lines] of groups) add(name, lines);
    groups.clear();

    function refresh() {
        for (const mesh of group.children as Mesh[]) {
            mesh.visible = colors[mesh.name] !== undefined;
            if (mesh.visible) mesh.material.uniforms.pathColor.value.set(colors[mesh.name]);
        }
        group.visible = group.children.some(mesh => mesh.visible);
    }
    async function loadAnimals() {
        const paths = [];
        for (const [model, placements] of Object.entries<Placement[]>(course.objects)) {
            const data = actors[placements[0]?.[6] ?? ''];
            if (data) paths.push(animalPaths(model, placements, data, shared, signal));
        }
        return (await Promise.all(paths)).flat();
    }
    const requested = new Set();
    function include(name: string, load: () => Promise<Vector3[][]>) {
        if (colors[name] === undefined || requested.has(name)) return;
        requested.add(name);
        load()
            .then((lines: Vector3[][]) => {
                if (signal.aborted) return;
                add(name, lines);
                refresh();
            })
            .catch((error: unknown) => {
                requested.delete(name);
                if (!signal.aborted) console.error(error);
            });
    }
    return {
        get visible() {
            return group.visible;
        },
        update(width: number, height: number, near: number) {
            viewport.set(width, height);
            nearPlane.value = near;
        },
        show(selection: Record<string, number>) {
            colors = selection;
            refresh();
            if (actors) {
                include('Water', loadAnimals);
                include('People', () => sportsPaths(course, shared));
            }
        },
    };
}
