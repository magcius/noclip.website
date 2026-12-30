import ArrayBufferSlice from "../../ArrayBufferSlice";
import { parseColors, SPYRO_POSITION_SCALE } from "../bin";
import { parseSky, SpyroSkyMesh } from "./sky";

export const enum SpyroPortalMode {
    SKYBOX, // s1
    SCREEN // s2 and s3
}

export interface SpyroPortal {
    mode: SpyroPortalMode;
    points: number[][];
    depthPoint: number[];
    twoSided: boolean;
    range: number | null;
    farColor: number[] | null;
    sky: SpyroSkyMesh;
}

function parseViewMesh(data: DataView, offset: number): [SpyroSkyMesh, number] {
    const vertexOffset = offset + data.getUint32(offset + 4, true);
    const colors = parseColors(data, offset + data.getUint32(offset + 12, true), data.getUint32(offset + 8, true));
    const faceOffset = offset + data.getUint32(offset + 20, true);
    const faceCount = data.getUint32(offset + 16, true);
    const mesh = { background: colors[0], positions: new Float32Array(faceCount * 9), colors: new Uint8Array(faceCount * 9), indices: new Uint32Array(faceCount * 3) };
    for (let i = 0; i < faceCount; i++) {
        const v = data.getUint32(faceOffset + i * 8, true);
        const c = data.getUint32(faceOffset + i * 8 + 4, true);
        const vertices = [(v >>> 20) & 1023, (v >>> 10) & 1023, v & 1023];
        const faceColors = (c & 0x80000000) ? [0, 0, 0].fill((c >>> 20) & 1023) : [(c >>> 20) & 1023, (c >>> 10) & 1023, c & 1023];
        for (let j = 0; j < 3; j++) {
            const index = i * 3 + j;
            const w = data.getInt32(vertexOffset + vertices[j] * 4, true);
            const x = w << 16 >> 16;
            mesh.positions[index * 3] = x / 32;
            mesh.positions[index * 3 + 1] = ((w - x) >> 16) / 32;
            mesh.colors.set(colors[faceColors[j]], index * 3);
            mesh.indices[index] = index;
        }
    }
    return [mesh, faceOffset + faceCount * 8];
}

export function parsePortals(data: ArrayBufferSlice, gameNumber: number, farColor: number[] | null): SpyroPortal[] {
    const portals: SpyroPortal[] = [];
    if (data.byteLength < 4) {
        return portals;
    }
    const view = data.createDataView();
    const count = view.getUint32(0, true);
    let offset = 4;
    for (let i = 0; i < count; i++) {
        if (gameNumber === 1) {
            const pointCount = view.getUint32(offset + 4, true);
            const points: number[][] = [];
            for (let j = 0; j < pointCount; j++) {
                const p = offset + 0x20 + j * 12;
                points.push([0, 4, 8].map((k) => view.getInt32(p + k, true) * SPYRO_POSITION_SCALE));
            }
            const skyOffset = offset + 0x20 + pointCount * 12 + 20;
            const size = view.getUint32(skyOffset, true);
            const sky = parseSky(data.subarray(skyOffset + 4, size - 4), 1);
            portals.push({ mode: SpyroPortalMode.SKYBOX, points, depthPoint: points[0], twoSided: true, range: null, farColor, sky });
            offset = skyOffset + size;
            continue;
        }

        const points: number[][] = [];
        for (let j = 0; j < 5; j++) {
            const p = offset + j * 12;
            points.push([0, 4, 8].map((k) => view.getInt32(p + k, true)));
        }
        const [{ background }, pictureOffset] = parseViewMesh(view, view.getUint32(offset + 0x3C, true) - 4);
        const range = view.getUint8(offset + 0x40);
        const twoSided = view.getUint8(offset + 0x41) === 1;
        offset += 0x44;
        if (points.every((p) => p.every((v) => v === 0))) {
            continue;
        }
        const center = [points[2][0], points[2][1], points[2][2] - 0x540];
        portals.push({
            mode: SpyroPortalMode.SCREEN,
            points: points.map((p) => p.map((v, k) => {
                const d = v - center[k];
                return (v + Math.sign(d) * (Math.abs(d) >> 6)) * SPYRO_POSITION_SCALE;
            })),
            depthPoint: center.map((v) => v * SPYRO_POSITION_SCALE),
            twoSided,
            range: range * 1024 * SPYRO_POSITION_SCALE,
            farColor: null,
            sky: { ...parseViewMesh(view, pictureOffset)[0], background }
        });
    }
    return portals;
}
