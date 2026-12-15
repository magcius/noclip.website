import type { Own, Params } from './types.js';
import { BufferAttribute, BufferGeometry, Vector3 } from './gfx/model.js';

export function meshLevels(base: BufferGeometry, mesh: Params, buffer: ArrayBuffer, own: Own) {
    return [
        base,
        ...(mesh.lods ?? []).map(({ offset, count }: Params) => {
            const level = own(new BufferGeometry());
            for (const [name, attribute] of Object.entries(base.attributes)) level.setAttribute(name, attribute);
            level.setIndex(new BufferAttribute(new Uint32Array(buffer, offset, count), 1));
            level.boundingBox = base.boundingBox;
            level.boundingSphere = base.boundingSphere;
            return level;
        }),
    ];
}

export function levelFor(position: Vector3, eye: Vector3, settings: Params, count: number, scale = 1) {
    let level = 0;
    const distance = position.distanceTo(eye),
        height = Math.abs(position.y - eye.y);
    while (
        level + 1 < count &&
        (distance >= settings.distance[level] * scale || height >= settings.height?.[level] * scale)
    )
        level++;
    return level;
}
