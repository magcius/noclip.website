import { SPYRO_POSITION_SCALE } from "./bin";
import { SpyroPortalMode, SpyroPortalRecord } from "./bin/portal";
import { buildSkyMesh, SpyroSkyMesh } from "./sky";

export interface SpyroPortal {
    mode: SpyroPortalMode;
    points: number[][];
    depthPoint: number[];
    twoSided: boolean;
    range: number | null;
    farColor: number[] | null;
    sky: SpyroSkyMesh;
}

const DEPTH_OFFSET = 0x540;

export function buildPortals(records: SpyroPortalRecord[], farColor: number[] | null): SpyroPortal[] {
    const portals: SpyroPortal[] = [];
    for (const record of records) {
        if (record.mode === SpyroPortalMode.SKYBOX) {
            const points = record.points.map((p) => p.map((v) => v * SPYRO_POSITION_SCALE));
            portals.push({ mode: record.mode, points, depthPoint: points[0], twoSided: true, range: null, farColor, sky: buildSkyMesh(record.sky) });
            continue;
        }
        if (record.points.every((p) => p.every((v) => v === 0))) {
            continue;
        }
        const center = [record.points[2][0], record.points[2][1], record.points[2][2] - DEPTH_OFFSET];
        const points = record.points.map((p) => p.map((v, k) => {
            const d = v - center[k];
            return (v + Math.sign(d) * (Math.abs(d) >> 6)) * SPYRO_POSITION_SCALE;
        }));
        const picture = record.picture;
        const positions = new Float32Array(picture.faces.length * 9);
        const colors = new Uint8Array(picture.faces.length * 9);
        const indices = new Uint32Array(picture.faces.length * 3);
        picture.faces.forEach((face, i) => {
            for (let j = 0; j < 3; j++) {
                const index = i * 3 + j;
                const v = picture.vertices[face.vertices[j]];
                positions[index * 3] = v[0] / 32;
                positions[index * 3 + 1] = v[1] / 32;
                colors.set(picture.colors[face.colors[j]], index * 3);
                indices[index] = index;
            }
        });
        portals.push({
            mode: record.mode,
            points,
            depthPoint: center.map((v) => v * SPYRO_POSITION_SCALE),
            twoSided: record.twoSided,
            range: record.range * 1024 * SPYRO_POSITION_SCALE,
            farColor: null,
            sky: { background: record.background.colors[0], positions, colors, indices }
        });
    }
    return portals;
}
