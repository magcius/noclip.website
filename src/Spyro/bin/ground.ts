import ArrayBufferSlice from "../../ArrayBufferSlice";
import { parseColors } from "../bin";
import { SpyroBlendMode } from "./texture";

export const enum SpyroGroundFlag {
    WATER = 0x1000,
    NO_LOW = 0x2000,
    NO_HIGH = 0x4000,
    NEAR_LOW = 0x8000
}

interface SpyroGroundFace {
    vertices: number[];
    colors: number[];
    texture: number | null;
    translucent: boolean;
    rotation: number;
    sort: number;
    otherSide: boolean;
    twoSided: boolean;
}

interface SpyroGroundLowFace {
    vertices: number[];
    colors: number[];
    twoSided: boolean;
    depth: number;
    sort: number;
    translucent: boolean;
    blendMode: SpyroBlendMode;
}

interface SpyroGroundPartRecord {
    center: number[];
    radius: number;
    flags: number;
    origin: number[];
    firstFace: number;
    options: number;
    lowVertices: number[][];
    lowColors: number[][];
    lowFaces: SpyroGroundLowFace[];
    vertices: number[][];
    nearColors: number[][];
    farColors: number[][];
    faces: SpyroGroundFace[];
}

interface SpyroGroundMovingPart {
    part: number;
    group: number;
    origin: number[];
    center: number[];
}

export interface SpyroGroundRecord {
    movingParts: SpyroGroundMovingPart[];
    parts: SpyroGroundPartRecord[];
}

function parseVertices(data: DataView, offset: number, count: number): number[][] {
    const vertices: number[][] = Array(count);
    for (let i = 0; i < count; i++, offset += 4) {
        const w = data.getUint32(offset, true);
        vertices[i] = [w >>> 21, (w >>> 10) & 0x7FF, w & 0x3FF];
    }
    return vertices;
}

export function parseGround(section: ArrayBufferSlice, gameNumber: number): SpyroGroundRecord {
    const data = section.createDataView();
    const movingParts: SpyroGroundMovingPart[] = [];
    let listOffset = 0;
    if (gameNumber > 1) {
        listOffset = data.getUint32(0, true);
        for (let offset = 4; offset < listOffset; offset += 28) {
            movingParts.push({
                part: data.getInt16(offset, true),
                group: data.getInt16(offset + 0x02, true),
                origin: [0, 4, 8].map((k) => data.getInt32(offset + 0x04 + k, true)),
                center: [0, 4, 8].map((k) => data.getInt32(offset + 0x10 + k, true))
            });
        }
    }

    const parts: SpyroGroundPartRecord[] = [];
    const count = data.getUint32(listOffset, true);
    for (let i = 0; i < count; i++) {
        const start = data.getUint32(listOffset + 4 + i * 4, true);
        const radius = data.getUint16(start + 0x04, true);
        const radiusMask = gameNumber === 1 ? 0x1FFF : 0x0FFF;
        const lowVertexCount = data.getUint8(start + 0x10);
        const lowColorCount = data.getUint8(start + 0x11);
        const lowFaceCount = data.getUint8(start + 0x12);
        const vertexCount = data.getUint8(start + 0x14);
        const colorCount = data.getUint8(start + 0x15);
        const faceCount = data.getUint8(start + 0x16);
        let offset = start + 0x1C;

        const lowVertices = parseVertices(data, offset, lowVertexCount);
        offset += lowVertexCount * 4;
        const lowColors = parseColors(data, offset, lowColorCount);
        offset += lowColorCount * 4;
        const lowFaces: SpyroGroundLowFace[] = [];
        for (let j = 0; j < lowFaceCount; j++, offset += 8) {
            const w0 = data.getUint32(offset, true);
            const w1 = data.getUint32(offset + 4, true);
            if (gameNumber === 1) {
                lowFaces.push({
                    vertices: [26, 20, 14, 8].map((shift) => (w0 >>> shift) & 0x3F),
                    colors: [26, 20, 14, 8].map((shift) => (w1 >>> shift) & 0x3F),
                    twoSided: (w0 & 0x80) !== 0,
                    depth: w0 & 0x1F,
                    sort: (w1 >>> 3) & 0x1F,
                    translucent: (w1 & 0x04) !== 0,
                    blendMode: w1 & 3
                });
            } else {
                lowFaces.push({
                    vertices: [24, 17, 10, 3].map((shift) => (w0 >>> shift) & 0x7F),
                    colors: [25, 18, 11, 4].map((shift) => (w1 >>> shift) & 0x7F),
                    twoSided: (w0 >>> 31) !== 0,
                    depth: 0,
                    sort: w1 & 0x0F,
                    translucent: false,
                    blendMode: 0
                });
            }
        }

        const vertices = parseVertices(data, offset, vertexCount);
        offset += vertexCount * 4;
        const nearColors = parseColors(data, offset, colorCount);
        offset += colorCount * 4;
        const farColors = parseColors(data, offset, colorCount);
        offset += colorCount * 4;
        const faces: SpyroGroundFace[] = [];
        for (let j = 0; j < faceCount; j++, offset += 16) {
            const w08 = data.getUint32(offset + 0x08, true);
            const w0C = data.getUint32(offset + 0x0C, true);
            const corners = [3, 2, 1, 0].map((k) => data.getUint8(offset + k));
            const colors = [3, 2, 1, 0].map((k) => data.getUint8(offset + 0x04 + k));
            if (gameNumber === 1) {
                const texture = (w08 & 0xFF) === 0xFF ? null : w08 & 0x7F;
                faces.push({
                    vertices: corners, colors, texture,
                    translucent: texture !== null && (w08 & 0x80) !== 0,
                    rotation: (w08 >>> 8) & 3,
                    sort: (w0C >>> 3) & 7,
                    otherSide: (w0C & 0x02) !== 0,
                    twoSided: (w0C & 0x04) !== 0
                });
            } else {
                faces.push({
                    vertices: corners, colors,
                    texture: w0C & 0x7F,
                    translucent: false,
                    rotation: (w0C >>> 12) & 3,
                    sort: (w0C >>> 7) & 7,
                    otherSide: (w0C & 0x400) !== 0,
                    twoSided: (w0C & 0x800) !== 0
                });
            }
        }

        parts.push({
            center: [data.getInt16(start + 0x02, true), data.getInt16(start, true), data.getInt16(start + 0x06, true)],
            radius: radius & radiusMask,
            flags: radius & ~radiusMask,
            origin: [data.getInt16(start + 0x0A, true), data.getInt16(start + 0x08, true), data.getInt16(start + 0x0E, true)],
            firstFace: data.getUint16(start + 0x0C, true),
            options: data.getUint8(start + 0x13),
            lowVertices, lowColors, lowFaces, vertices, nearColors, farColors, faces
        });
    }
    return { movingParts, parts };
}
