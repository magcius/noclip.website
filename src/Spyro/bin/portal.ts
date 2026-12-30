import ArrayBufferSlice from "../../ArrayBufferSlice";
import { parseColors } from "../bin";
import { parseSky, SpyroSkyRecord } from "./sky";

export const enum SpyroPortalMode {
    SKYBOX, // s1
    SCREEN // s2 and s3
}

interface SpyroPortalViewFace {
    vertices: number[];
    colors: number[];
}

interface SpyroPortalViewMesh {
    vertices: number[][];
    colors: number[][];
    faces: SpyroPortalViewFace[];
}

interface SpyroSkyboxPortalRecord {
    mode: SpyroPortalMode.SKYBOX;
    normal: number[];
    groundPart: number;
    path: number;
    level: number;
    points: number[][];
    sky: SpyroSkyRecord;
}

interface SpyroScreenPortalRecord {
    mode: SpyroPortalMode.SCREEN;
    points: number[][];
    range: number;
    twoSided: boolean;
    level: number;
    opening: number;
    background: SpyroPortalViewMesh;
    picture: SpyroPortalViewMesh;
}

export type SpyroPortalRecord = SpyroSkyboxPortalRecord | SpyroScreenPortalRecord;

function parseViewMesh(data: DataView, offset: number): [SpyroPortalViewMesh, number] {
    const vertexOffset = offset + data.getUint32(offset + 4, true);
    const vertices: number[][] = [];
    for (let i = 0; i < data.getUint32(offset, true); i++) {
        const w = data.getInt32(vertexOffset + i * 4, true);
        const x = w << 16 >> 16;
        vertices.push([x, (w - x) >> 16]);
    }
    const colors = parseColors(data, offset + data.getUint32(offset + 12, true), data.getUint32(offset + 8, true));
    const faceOffset = offset + data.getUint32(offset + 20, true);
    const faces: SpyroPortalViewFace[] = [];
    for (let i = 0; i < data.getUint32(offset + 16, true); i++) {
        const v = data.getUint32(faceOffset + i * 8, true);
        const c = data.getUint32(faceOffset + i * 8 + 4, true);
        faces.push({
            vertices: [(v >>> 20) & 1023, (v >>> 10) & 1023, v & 1023],
            colors: (c & 0x80000000) ? [0, 0, 0].fill((c >>> 20) & 1023) : [(c >>> 20) & 1023, (c >>> 10) & 1023, c & 1023]
        });
    }
    return [{ vertices, colors, faces }, faceOffset + faces.length * 8];
}

export function parsePortals(data: ArrayBufferSlice, gameNumber: number): SpyroPortalRecord[] {
    const portals: SpyroPortalRecord[] = [];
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
                points.push([view.getInt32(p, true), view.getInt32(p + 4, true), view.getInt32(p + 8, true)]);
            }
            const skyOffset = offset + 0x20 + pointCount * 12 + 20;
            const size = view.getUint32(skyOffset, true);
            portals.push({
                mode: SpyroPortalMode.SKYBOX,
                normal: [view.getInt32(offset + 0x08, true), view.getInt32(offset + 0x0C, true), view.getInt32(offset + 0x10, true)],
                groundPart: view.getInt32(offset + 0x14, true),
                path: view.getInt32(offset + 0x18, true),
                level: view.getInt32(offset + 0x1C, true),
                points,
                sky: parseSky(data.subarray(skyOffset + 4, size - 4), 1)
            });
            offset = skyOffset + size;
        } else {
            const points: number[][] = [];
            for (let j = 0; j < 5; j++) {
                const p = offset + j * 12;
                points.push([view.getInt32(p, true), view.getInt32(p + 4, true), view.getInt32(p + 8, true)]);
            }
            const [background, pictureOffset] = parseViewMesh(view, view.getUint32(offset + 0x3C, true) - 4);
            portals.push({
                mode: SpyroPortalMode.SCREEN,
                points,
                range: view.getUint8(offset + 0x40),
                twoSided: view.getUint8(offset + 0x41) === 1,
                level: view.getUint8(offset + 0x42),
                opening: view.getUint8(offset + 0x43),
                background,
                picture: parseViewMesh(view, pictureOffset)[0]
            });
            offset += 0x44;
        }
    }
    return portals;
}
