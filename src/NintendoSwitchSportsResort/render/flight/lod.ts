import type { Params, Shader } from '../types.js';
import { BufferAttribute, Euler, Line3, Material, MathUtils, Matrix4, Quaternion, Vector3 } from '../gfx/model.js';

export function modelVisibility(sensor: Params, matrix: Matrix4) {
    const closest = new Vector3();
    const scale = matrix.getMaxScaleOnAxis();
    const capsules = sensor.capsules.map((c: Params) => {
        const rotation = new Quaternion().setFromEuler(new Euler(...(c.rotation as [number, number, number]), 'ZYX'));
        const offset = new Vector3(...c.offset);
        const point = (xyz: number[]) => new Vector3(...xyz).applyQuaternion(rotation).add(offset).applyMatrix4(matrix);
        return {
            line: new Line3(point(c.start), point(c.end)),
            radiusSq: (c.radius * scale + sensor.cameraRadius) ** 2,
        };
    });
    const near = { value: 1 },
        far = { value: 0 };
    let previousTime: number;
    return {
        near,
        far,
        update(eye: Vector3, time: number) {
            const inside = capsules.some(
                ({ line, radiusSq }: Params) =>
                    line.closestPointToPoint(eye, true, closest).distanceToSquared(eye) <= radiusSq
            );
            const step =
                previousTime === undefined || sensor.fadeSeconds <= 0
                    ? 1
                    : Math.max(0, time - previousTime) / sensor.fadeSeconds;
            previousTime = time;
            const weight = inside ? Math.min(1, near.value + step) : Math.max(0, near.value - step);
            const visibilityChanged = (weight === 0) !== (near.value === 0) || (weight === 1) !== (near.value === 1);
            near.value = weight;
            far.value = 1 - weight;
            return visibilityChanged;
        },
    };
}

export function usesHeightLod(rule: Params) {
    return rule.calcType === 0xd6fd96c2 && !!rule.height?.length;
}

export function selectActorLod(item: Params, origin: Vector3, eye: Vector3, distance: number) {
    const rule = item.rule,
        separate = usesHeightLod(rule);
    const height = Math.abs(eye.y - origin.y);
    if (separate) distance = Math.hypot(eye.x - origin.x, eye.z - origin.z);
    const count = rule.distance?.length ?? 0;
    const limit = rule.neverCull && count ? count - 1 : count;
    let level = limit;
    while (level > 0 && distance <= rule.distance[level - 1] && (!separate || height <= rule.height[level - 1]))
        level--;
    item.level = count && level === count ? -1 : level;
    const terminal = count && !rule.neverCull && nextLod(rule, level) === count;
    const weight = level < limit ? Math.round(levelCoverage(rule, level, distance, separate ? height : 0) * 32) : 32;
    item.coverage = terminal ? 32 : weight;
    item.lodFade = item.level < 0 ? 32 : terminal ? 32 - weight : 0;
}

export function nextLod(rule: Params, level: number) {
    const count = rule.distance?.length ?? 0;
    const limit = rule.neverCull ? count - 1 : count;
    let next = level + 1;
    while (
        next < limit &&
        rule.distance[next] === rule.distance[level] &&
        (!usesHeightLod(rule) || rule.height[next] === rule.height[level])
    )
        next++;
    return next;
}

function levelCoverage(rule: Params, level: number, distance: number, height: number) {
    const d = rule.distance?.[level],
        h = rule.height?.[level];
    const t = Math.max(d > 0 ? distance / d : 0, h > 0 ? height / h : 0);
    return 1 - MathUtils.smoothstep(t, 0.88, 1);
}

export function splitFlightLevels(levels: Params[]) {
    for (const geometry of levels) {
        const src = geometry.index.array;
        if (!src.length) continue;
        let first = src[0],
            last = first;
        for (let i = 1; i < src.length; i++) {
            first = Math.min(first, src[i]);
            last = Math.max(last, src[i]);
        }
        if (last - first >= 0xffff) continue;
        const indices = new Uint16Array(src.length);
        for (let i = 0; i < src.length; i++) indices[i] = src[i] - first;
        geometry.setIndex(new BufferAttribute(indices, 1));
        if (!first && last + 1 === geometry.attributes.position.count) continue;

        const views = new Map();
        for (const [name, attr] of Object.entries<BufferAttribute>(geometry.attributes)) {
            if (attr.isInstancedBufferAttribute) continue;
            if (!views.has(attr)) {
                const size = attr.itemSize;
                const view = new BufferAttribute(
                    attr.array.subarray(first * size, (last + 1) * size),
                    size,
                    attr.normalized
                );
                views.set(attr, view);
            }
            geometry.setAttribute(name, views.get(attr));
        }
    }
}

export function fadeGeometry(material: Material) {
    const compile = material.onBeforeCompile,
        key = material.customProgramCacheKey;
    material.customProgramCacheKey = () => key.call(material) + '/mesh-fade';
    material.onBeforeCompile = (shader: Shader) => {
        compile(shader);
        shader.vertexShader =
            'attribute float meshCoverage;varying float lodAmount;\n' +
            shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n lodAmount=meshCoverage;');
        shader.fragmentShader =
            'varying float lodAmount;\n' +
            shader.fragmentShader.replace(
                '#include <clipping_planes_fragment>',
                `
            #include <clipping_planes_fragment>
            float lodSample=fract(52.9829189*fract(dot(floor(gl_FragCoord.xy)+vec2(13.,31.),vec2(.06711056,.00583715))));
            if(lodAmount>=0. ? lodSample>=lodAmount : lodSample<1.+lodAmount)discard;`
            );
    };
}
