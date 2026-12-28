import type { Params } from './types.js';
import { Frustum, Matrix4 } from './gfx/model.js';
import type { InstancedMesh, PerspectiveCamera } from './gfx/model.js';

export function courseInstanceCulling() {
    const batches: Params[] = [],
        frustum = new Frustum(),
        clip = new Matrix4(),
        previous = new Matrix4();
    let active = false;
    return {
        add(mesh: InstancedMesh, matrices: Matrix4[]) {
            batches.push({ mesh, matrices });
        },
        update(camera: PerspectiveCamera, enabled: boolean) {
            if (!enabled && !active) return;
            if (enabled) {
                camera.updateMatrixWorld();
                clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
                if (active && previous.equals(clip)) return;
                frustum.setFromProjectionMatrix(clip);
                previous.copy(clip);
            }
            active = enabled;
            for (const batch of batches) {
                const { mesh, matrices } = batch,
                    rectangles = [mesh.geometry.attributes.bakeRect, mesh.geometry.attributes.giRect].filter(Boolean);
                if (!batch.bounds) {
                    mesh.computeBoundingSphere();
                    const local = mesh.geometry.boundingSphere;
                    batch.bounds = matrices.map((matrix: Matrix4) => local.clone().applyMatrix4(matrix));
                    batch.slots = Int32Array.from(matrices, (_, i) => i);
                    batch.rects = rectangles.map(rect => rect.array.slice());
                }
                let count = 0,
                    changed = false;
                for (let i = 0; i < matrices.length; i++) {
                    if (enabled && !frustum.intersectsSphere(batch.bounds[i])) continue;
                    if (batch.slots[count] !== i) {
                        mesh.setMatrixAt(count, matrices[i]);
                        for (const [j, rect] of rectangles.entries())
                            rect.array.set(batch.rects[j].subarray(i * 4, i * 4 + 4), count * 4);
                        batch.slots[count] = i;
                        changed = true;
                    }
                    count++;
                }
                mesh.count = count;
                if (changed) {
                    mesh.instanceMatrix.needsUpdate = true;
                    for (const rect of rectangles) rect.needsUpdate = true;
                }
            }
        },
    };
}
