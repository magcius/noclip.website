import ArrayBufferSlice from "../../ArrayBufferSlice";
import { parseColors } from "../bin";
import { SpyroBlendMode, SpyroTextureRecord } from "./texture";

interface LowTriangle {
    vertices: number[];
    colors: number[];
    blendMode: SpyroBlendMode;
}

export interface SpyroGroundTriangle extends LowTriangle {
    uvs: number[][];
    textureIndex: number | null;
    isWater: boolean;
    corners: number[];
    depthBias: number;
}

export interface SpyroGroundPart {
    vertices: number[][];
    colors: number[][];
    lowVertices: number[][];
    lowColors: number[][];
    triangles: SpyroGroundTriangle[];
    lowTriangles: LowTriangle[];
}

export interface SpyroGround {
    parts: SpyroGroundPart[];
}

const QUAD_UVS = [[0, 0], [1, 0], [1, 1], [0, 1]];
const TRIANGLE_UVS = [
    [[0, 0], [1, 0], [0, 1]],
    [[1, 0], [1, 1], [0, 0]],
    [[1, 1], [0, 1], [1, 0]],
    [[0, 1], [0, 0], [1, 1]]
];
const UNTEXTURED_UVS = [[0, 0], [0, 0], [0, 0], [0, 0]];

function parseVertices(data: DataView, offset: number, count: number, origin: number[], zScale: number): number[][] {
    const vertices: number[][] = Array(count);
    for (let i = 0; i < count; i++, offset += 4) {
        const w = data.getUint32(offset, true);
        vertices[i] = [(w >>> 21) + origin[0], ((w >>> 10) & 0x7FF) + origin[1], Math.floor((w & 0x3FF) * zScale) + origin[2]];
    }
    return vertices;
}

export function parseGround(section: ArrayBufferSlice, textures: SpyroTextureRecord[], gameNumber: number): SpyroGround {
    const data = section.createDataView();
    const listOffset = gameNumber > 1 ? data.getUint32(0, true) : 0;
    const parts: SpyroGroundPart[] = [];
    const count = data.getUint32(listOffset, true);
    for (let i = 0; i < count; i++) {
        const start = data.getUint32(listOffset + 4 + i * 4, true);
        const isWater = gameNumber > 1 && (data.getUint16(start + 0x04, true) & 0x1000) !== 0;
        const origin = [data.getInt16(start + 0x0A, true), data.getInt16(start + 0x08, true), data.getInt16(start + 0x0E, true)];
        const lowVertexCount = data.getUint8(start + 0x10);
        const lowColorCount = data.getUint8(start + 0x11);
        const lowFaceCount = data.getUint8(start + 0x12);
        const vertexCount = data.getUint8(start + 0x14);
        const colorCount = data.getUint8(start + 0x15);
        const faceCount = data.getUint8(start + 0x16);
        let offset = start + 0x1C;

        const lowVertices = parseVertices(data, offset, lowVertexCount, origin, gameNumber === 1 ? 1 : 2);
        offset += lowVertexCount * 4;
        const lowColors = parseColors(data, offset, lowColorCount);
        offset += lowColorCount * 4;
        const lowTriangles: LowTriangle[] = [];
        for (let j = 0; j < lowFaceCount; j++, offset += 8) {
            const w0 = data.getUint32(offset, true);
            const w1 = data.getUint32(offset + 4, true);
            let v: number[], c: number[], blendMode = SpyroBlendMode.OPAQUE;
            if (gameNumber === 1) {
                v = [26, 20, 14, 8].map((shift) => (w0 >>> shift) & 0x3F);
                c = [26, 20, 14, 8].map((shift) => (w1 >>> shift) & 0x3F);
                if (w1 & 0x04) {
                    blendMode = w1 & 3;
                }
            } else {
                v = [24, 17, 10, 3].map((shift) => (w0 >>> shift) & 0x7F);
                c = [25, 18, 11, 4].map((shift) => (w1 >>> shift) & 0x7F);
            }
            lowTriangles.push({ vertices: [v[0], v[1], v[2]], colors: [c[0], c[1], c[2]], blendMode });
            if (v[2] !== v[3]) {
                lowTriangles.push({ vertices: [v[1], v[3], v[2]], colors: [c[1], c[3], c[2]], blendMode });
            }
        }

        const vertices = parseVertices(data, offset, vertexCount, origin, gameNumber === 1 ? 1 : isWater ? 0.25 : 2);
        offset += vertexCount * 4;
        const colors = parseColors(data, offset, colorCount);
        offset += colorCount * 8;
        const triangles: SpyroGroundTriangle[] = [];
        for (let j = 0; j < faceCount; j++, offset += 16) {
            const w08 = data.getUint32(offset + 0x08, true);
            const w0C = data.getUint32(offset + 0x0C, true);
            const v = [3, 2, 1, 0].map((k) => data.getUint8(offset + k));
            const c = [3, 2, 1, 0].map((k) => data.getUint8(offset + 0x04 + k));
            let textureIndex: number | null, rotation: number, sort: number, otherSide: boolean;
            let blendMode = SpyroBlendMode.OPAQUE;
            if (gameNumber === 1) {
                textureIndex = (w08 & 0xFF) === 0xFF ? null : w08 & 0x7F;
                if (textureIndex !== null && (w08 & 0x80) !== 0) {
                    blendMode = textures[textureIndex].blendMode;
                }
                rotation = (w08 >>> 8) & 3;
                sort = (w0C >>> 3) & 7;
                otherSide = false;
            } else {
                textureIndex = w0C & 0x7F;
                if (textures[textureIndex].translucent) {
                    blendMode = textures[textureIndex].blendMode;
                }
                rotation = (w0C >>> 12) & 3;
                sort = (w0C >>> 7) & 7;
                otherSide = (w0C & 0x400) !== 0;
            }
            const isTriangle = v[2] === v[3];
            const uvs = textureIndex === null ? UNTEXTURED_UVS : isTriangle ? TRIANGLE_UVS[rotation] : QUAD_UVS;
            const triangle = (a: number, b: number, d: number) => triangles.push({
                vertices: [v[a], v[b], v[d]], colors: [c[a], c[b], c[d]], uvs: [uvs[a], uvs[b], uvs[d]],
                textureIndex, isWater, blendMode, corners: v, depthBias: 4 * sort
            });
            if (!isTriangle) {
                triangle(3, 2, 1);
                triangle(3, 1, 0);
            } else if (otherSide) {
                triangle(0, 1, 2);
            } else {
                triangle(2, 1, 0);
            }
        }

        parts.push({ vertices, colors, lowVertices, lowColors, triangles, lowTriangles });
    }
    return { parts };
}
