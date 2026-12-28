import type { Own, Params } from '../types.js';
import { ShaderMaterial } from '../gfx/model.js';

export function islandDepth(drawing: Iterable<Params>, own: Own) {
    const material = own(
        new ShaderMaterial({
            colorWrite: false,
            vertexShader: `
            void main() {
                vec4 mvPosition = instanceMatrix * vec4(position, 1.);
                mvPosition = modelViewMatrix * mvPosition;
                gl_Position = projectionMatrix * mvPosition;
            }`,
            fragmentShader: 'void main() { gl_FragColor = vec4(0.); }',
        })
    );
    const parts: Params[] = [];
    for (const { prepass, cell, meshes, smooth } of drawing) {
        if (!prepass || cell.items.length !== 1) continue;
        const item = cell.items[0];
        if (item.rule.LoadRadius < 0 && item.rule.DisplayRadius < 0) parts.push({ mesh: meshes[0], item, smooth });
    }
    return function update(enabled = true) {
        for (const { mesh, item, smooth } of parts) {
            const solid =
                enabled &&
                mesh.visible &&
                mesh.material.visible &&
                !mesh.material.wireframe &&
                (!smooth || item.coverage === 32);
            mesh.depthPrepass = solid ? material : null;
        }
    };
}
