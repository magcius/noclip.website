import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import { floats, Params, range, save, Scene, unpack, words, xyz } from './common.js';

function collisionMesh(raw: Buffer, bounds: Params) {
    const u = (p: number) => raw.readUInt32LE(p);
    const start = u(12) + 32,
        table = start + 0x88;
    if (raw.toString('ascii', start - 28, start - 24) !== 'TAG0' || raw.toString('ascii', start - 4, start) !== 'DATA')
        throw new Error('Invalid collision mesh header');
    const scale = floats(raw, start + 80, 3);
    const positions: number[] = [],
        indices: number[] = [];
    const min = [Infinity, Infinity, Infinity],
        max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < u(table + 4); i++) {
        const p = table + u(table) + i * 64,
            offset = p + 16 + u(p + 16),
            size = u(p + 20);
        const origin = range(3, k => raw.readInt32LE(p + 32 + 4 * k));
        const packed = !origin.every(n => n === 0x7fffffff);
        const base = positions.length / 3,
            count = Math.floor(size / (packed ? 6 : 12));
        for (let j = 0; j < count * 3; j++) {
            const axis = j % 3;
            const v = packed
                ? (raw.readUInt16LE(offset + 2 * j) + origin[axis]) * scale[axis]
                : raw.readFloatLE(offset + 4 * j);
            min[axis] = Math.min(min[axis], v);
            max[axis] = Math.max(max[axis], v);
            positions.push(v);
        }
        const quads: number[] = [];
        for (let j = 0, t = p + 8 + u(p + 8); j < u(p + 12); j++, t += 4) {
            const a = raw[t],
                b = raw[t + 1],
                c = raw[t + 2],
                d = raw[t + 3];
            if (Math.max(a, b, c, d) >= count) throw new Error('Invalid collision index');
            indices.push(base + a, base + b, base + c);
            if (d !== a && d !== b && d !== c) quads.push(base + a, base + c, base + d);
        }
        for (const index of quads) indices.push(index);
    }
    for (const [actual, expected] of [
        [min, xyz(bounds.Min)],
        [max, xyz(bounds.Max)],
    ])
        if (actual.some((v, i) => Math.abs(v - expected[i]) > 0.01 + 0.00001 * Math.abs(expected[i])))
            throw new Error('Collision bounds mismatch');
    return [Buffer.from(new Float32Array(positions).buffer), Buffer.from(new Uint32Array(indices).buffer)];
}

function primitive(type: string, item: Params) {
    const shape: Params = { type };
    switch (type) {
        case 'Polytope':
            shape.vertices = item.Vertices.map(xyz);
            break;
        case 'Box':
            Object.assign(shape, { center: xyz(item.Center), half: xyz(item.HalfExtents) });
            break;
        case 'Sphere':
            Object.assign(shape, { center: xyz(item.Center), radius: item.Radius ?? 1 });
            break;
        case 'Cone':
            Object.assign(shape, { a: xyz(item.Bottom), b: xyz(item.Top), radius: item.Radius, sides: item.NumSides });
            break;
        case 'Cylinder':
        case 'Capsule':
            Object.assign(shape, {
                a: xyz(item.CenterA ?? { Y: 0.5 }),
                b: xyz(item.CenterB ?? { Y: -0.5 }),
                radius: item.Radius,
            });
            break;
        default:
            throw new Error('Unsupported actor shape ' + type);
    }
    if (item.OffsetTranslation) shape.translation = xyz(item.OffsetTranslation);
    if (item.OffsetRotation) shape.rotation = xyz(item.OffsetRotation);
    return shape;
}

export function physics(s: Scene, names: Record<string, string>, output: string) {
    const actors: Params = {},
        meshes: Params = {},
        payload: Buffer[] = [];
    let length = 0;
    function mesh(ref: string, bounds: Params) {
        if (!meshes[ref]) {
            const path = join(s.rom, ref.replace(/^Work\//, '').replace(/\.phsh$/, ''));
            const file = readdirSync(dirname(path)).find(
                n => n.startsWith(basename(path) + '.') && n.endsWith('.bphsh.zs')
            );
            if (!file) throw new Error('Missing collision data for ' + ref);
            const [vertices, indices] = collisionMesh(unpack(dirname(path), file), bounds);
            meshes[ref] = [length, vertices.length / 12, indices.length / 4];
            payload.push(vertices, indices);
            length += vertices.length + indices.length;
        }
        return { mesh: meshes[ref] };
    }
    for (const actor of Object.keys(names).sort()) {
        s.register(actor);
        const components = s.params('Actor/' + actor + '.engine__actor__ActorParam.bgyml').Components;
        const controller = s.params(s.params(components?.PhysicsRef).ControllerSetPath);
        const shapes = Object.fromEntries(
            (controller.ShapeNamePathAry ?? []).map((e: Params) => [e.Name, s.params(e.FilePath)])
        );
        const key = names[actor],
            definition: Params = {};
        for (const [role, category] of [
            ['Entity', 'collision'],
            ['Sensor', 'sensors'],
        ]) {
            for (const entry of controller['RigidBody' + role + 'NamePathAry'] ?? []) {
                const shape = shapes[s.params(entry.FilePath).ShapeName];
                for (const kind in shape) {
                    if (kind === 'AutoCalc') continue;
                    for (const item of shape[kind])
                        (definition[category] ??= []).push(
                            kind === 'PhshMesh' ? mesh(item.PhshMeshPath, shape.AutoCalc) : primitive(kind, item)
                        );
                }
            }
        }
        if (actors[key] && !isDeepStrictEqual(actors[key], definition))
            throw new Error('Conflicting physics for ' + key);
        actors[key] = definition;
    }
    for (const key in actors) if (!Object.keys(actors[key]).length) delete actors[key];
    const bytes = Buffer.from(JSON.stringify(actors)),
        padding = Buffer.alloc(-bytes.length & 3, 32);
    save(
        output,
        gzipSync(Buffer.concat([words(bytes.length + padding.length), bytes, padding, ...payload]), { level: 5 })
    );
}
