import type { Params } from './types.js';
import { BufferGeometry, Float32BufferAttribute } from './gfx/geometry.js';
import { Vector3 } from './gfx/math.js';

function solid(vertices: number[], indices: number[]) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
    return geometry.setIndex(indices);
}

export function hull(points: Vector3[]) {
    const a = points[0],
        axis = new Vector3(),
        n = new Vector3(),
        tmp = new Vector3();
    const farthest = (measure: (point: Vector3) => number) =>
        points.reduce((best, p) => (measure(p) > measure(best) ? p : best));
    const b = farthest(p => p.distanceToSquared(a));
    axis.subVectors(b, a);
    const c = farthest(p => tmp.subVectors(p, a).cross(axis).lengthSq());
    n.subVectors(c, a).cross(axis);
    const d = farthest(p => Math.abs(tmp.subVectors(p, a).dot(n)));
    const center = a.clone().add(b).add(c).add(d).multiplyScalar(0.25);
    let faces: Params[] = [];
    function face(i: number, j: number, k: number) {
        const normal = new Vector3()
            .subVectors(points[j], points[i])
            .cross(tmp.subVectors(points[k], points[i]))
            .normalize();
        if (normal.dot(tmp.subVectors(center, points[i])) > 0) {
            [k, j] = [j, k];
            normal.multiplyScalar(-1);
        }
        faces.push({ normal, vertices: [i, j, k] });
    }
    const base = [a, b, c, d].map(p => points.indexOf(p));
    if (new Set(base).size < 4) {
        const fan = [];
        for (let i = 2; i < points.length; i++) fan.push(0, i - 1, i);
        return solid(
            points.flatMap(p => [...p]),
            fan
        );
    }
    for (let i = 0; i < 4; i++) face(...(base.filter((_, j) => j !== i) as [number, number, number]));
    for (let i = 0; i < points.length; i++) {
        if (base.includes(i)) continue;
        const edges = new Map();
        faces = faces.filter(({ normal, vertices: v }) => {
            if (normal.dot(tmp.subVectors(points[i], points[v[0]])) < 1e-6) return true;
            for (let j = 0; j < 3; j++) {
                const s = v[j],
                    t = v[(j + 1) % 3];
                if (!edges.delete(t * points.length + s)) edges.set(s * points.length + t, [s, t]);
            }
            return false;
        });
        for (const [s, t] of edges.values()) face(s, t, i);
    }
    return solid(
        points.flatMap(p => [...p]),
        faces.flatMap(f => f.vertices)
    );
}

export function box(half: number[]) {
    const points = Array.from({ length: 8 }, (_, i) => new Vector3(...half.map((r, j) => ((i >> j) & 1 ? r : -r))));
    return hull(points);
}

export function axial(radius: number, height: number, type: string, sides = 12) {
    const rings = [],
        vertices = [],
        indices = [];
    if (type === 'Sphere' || type === 'Capsule') {
        const count = type === 'Sphere' ? 4 : 3;
        for (const sign of [-1, 1])
            for (let i = 0; i <= count; i++) {
                const angle = Math.PI * 0.5 * (i / count - (sign < 0 ? 1 : 0));
                rings.push([radius * Math.cos(angle), radius * Math.sin(angle) + sign * height * 0.5]);
            }
    } else {
        rings.push([0, -height * 0.5], [radius, -height * 0.5]);
        if (type === 'Cylinder') rings.push([radius, height * 0.5]);
        rings.push([0, height * 0.5]);
    }
    for (const [r, y] of rings) {
        const start = vertices.length / 3;
        for (let i = 0; i < sides; i++) {
            const angle = (Math.PI * 2 * i) / sides;
            vertices.push(r * Math.sin(angle), y, r * Math.cos(angle));
            const j = start + i,
                k = start + ((i + 1) % sides);
            if (start) indices.push(j - sides, k - sides, j, j, k - sides, k);
        }
    }
    const result = solid(vertices, indices);
    result.type = type + 'Geometry';
    return result;
}
