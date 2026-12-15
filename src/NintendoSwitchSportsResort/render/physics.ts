import type { Own, Params, Shader } from './types.js';
import {
    BufferAttribute,
    BufferGeometry,
    Euler,
    Group,
    InstancedMesh,
    MathUtils,
    Matrix4,
    MeshBasicMaterial,
    Quaternion,
    Vector3,
} from './gfx/model.js';
import { axial, box, hull } from './primitives.js';

function primitive(s: Params) {
    let g;
    if (s.type === 'Polytope') {
        g = hull(s.vertices.map((p: number[]) => new Vector3(...p)));
    } else if (s.type === 'Box') {
        g = box(s.half);
        g.translate(...(s.center as [number, number, number]));
    } else if (s.type === 'Sphere') {
        g = axial(s.radius, 0, s.type);
        g.translate(...(s.center as [number, number, number]));
    } else {
        const a = new Vector3(...s.a),
            b = new Vector3(...s.b);
        const axis = b.clone().sub(a);
        const length = axis.length();
        g = axial(s.radius, length, s.type, s.sides);
        g.applyQuaternion(new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), axis.normalize()));
        a.lerp(b, 0.5);
        g.translate(a.x, a.y, a.z);
    }
    if (s.rotation)
        g.applyQuaternion(
            new Quaternion().setFromEuler(
                new Euler(...(s.rotation.map(MathUtils.degToRad) as [number, number, number]), 'ZYX')
            )
        );
    if (s.translation) g.translate(...(s.translation as [number, number, number]));
    return g;
}

export function coursePhysics(
    buffer: ArrayBuffer,
    batches: import('./types.js').ModelBatch[],
    own: Own,
    golf: Params | null = null
) {
    const size = new DataView(buffer).getUint32(0, true);
    const actors = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, size)));
    const geometries = new Map();
    function geometry(shape: Params) {
        const key = shape.mesh ? shape.mesh[0] : shape;
        if (!geometries.has(key)) {
            if (shape.mesh) {
                const [offset, vertices, count] = shape.mesh;
                const start = 4 + size + offset;
                const g = own(new BufferGeometry());
                g.setAttribute('position', new BufferAttribute(new Float32Array(buffer, start, vertices * 3), 3));
                g.setIndex(new BufferAttribute(new Uint32Array(buffer, start + vertices * 12, count), 1));
                geometries.set(key, g);
            } else {
                geometries.set(key, own(primitive(shape)));
            }
        }
        return geometries.get(key);
    }

    function overlay(name: string, color: number) {
        const material = own(
            new MeshBasicMaterial({
                wireframe: true,
                color,
                transparent: true,
                opacity: 0.85,
                depthWrite: false,
            })
        );
        material.onBeforeCompile = (shader: Shader) => {
            shader.vertexShader = shader.vertexShader.replace(
                '#include <project_vertex>',
                `
                #include <project_vertex>
                mvPosition.z += min(.25, .02 + abs(mvPosition.z)*.001);
                gl_Position.z = (projectionMatrix * mvPosition).z;
            `
            );
        };
        const groups = new Map(),
            transform = new Matrix4(),
            rotation = new Quaternion();
        const position = new Vector3(),
            scale = new Vector3(),
            euler = new Euler();
        for (const [model, placements, groupRoot] of batches) {
            if (golf && model.endsWith('_HoleCover' + golf.selectedPin)) continue;
            const parent = golf && model === 'Obj_Glf_Pin' ? golf.pin : groupRoot;
            const shapes = actors[golf ? model : placements[0][6]!]?.[name];
            if (!shapes || !parent) continue;
            if (!groups.has(parent)) groups.set(parent, new Group());
            const group = groups.get(parent);
            for (const shape of shapes) {
                const mesh = own(new InstancedMesh(geometry(shape), material, placements.length));
                for (const [i, [p, r, s]] of placements.entries()) {
                    rotation.setFromEuler(euler.set(...(r as [number, number, number]), 'ZYX'));
                    mesh.setMatrixAt(i, transform.compose(position.fromArray(p), rotation, scale.fromArray(s)));
                }
                mesh.layers.set(2);
                mesh.renderOrder = 10000;
                group.add(mesh);
            }
        }
        return groups;
    }

    const overlays = new Map(),
        active = new Set();
    return (name: string, enabled: boolean) => {
        if (enabled && !overlays.has(name))
            overlays.set(name, overlay(name, name === 'collision' ? 0x00ffff : 0xff46b6));
        for (const [parent, group] of overlays.get(name) ?? []) {
            if (enabled) parent.add(group);
            else group.removeFromParent();
        }
        if (enabled) active.add(name);
        else active.delete(name);
        return active.size > 0;
    };
}
