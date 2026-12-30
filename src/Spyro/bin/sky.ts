import ArrayBufferSlice from "../../ArrayBufferSlice";
import { parseColors } from "../bin";

interface SpyroSkyFace {
    vertices: number[];
    colors: number[];
}

interface SpyroSkyPart {
    center: number[];
    limit: number;
    origin: number[];
    vertices: number[][];
    colors: number[][];
    faces: SpyroSkyFace[];
}

export interface SpyroSkyRecord {
    background: number[];
    parts: SpyroSkyPart[];
}

export function parseSky(section: ArrayBufferSlice, gameNumber: number): SpyroSkyRecord {
    const data = section.createDataView();
    const background = [data.getUint8(0), data.getUint8(1), data.getUint8(2)];
    const parts: SpyroSkyPart[] = [];
    const count = data.getUint32(4, true);
    for (let i = 0; i < count; i++) {
        let offset = data.getUint32(8 + i * 4, true);
        const center = [data.getInt16(offset + 0x06, true), -data.getInt16(offset, true), -data.getInt16(offset + 0x02, true)];
        const limit = data.getInt16(offset + 0x04, true);
        const origin = [data.getInt16(offset + 0x0E, true), -data.getInt16(offset + 0x08, true), -data.getInt16(offset + 0x0A, true)];
        let vertexCount: number, colorCount: number, faceCount = 0, startsSize = 0;
        if (gameNumber === 1) {
            vertexCount = data.getUint16(offset + 0x0C, true);
            faceCount = data.getUint16(offset + 0x10, true);
            colorCount = data.getUint16(offset + 0x12, true);
            offset += 0x18;
        } else {
            vertexCount = data.getUint8(offset + 0x0C);
            colorCount = data.getUint8(offset + 0x0D);
            startsSize = data.getUint16(offset + 0x12, true);
            offset += 0x14;
        }

        const vertices: number[][] = Array(vertexCount);
        for (let j = 0; j < vertexCount; j++, offset += 4) {
            const w = data.getUint32(offset, true);
            vertices[j] = [w >>> 21, (w >>> 10) & 0x7FF, w & 0x3FF];
        }
        const colors = parseColors(data, offset, colorCount);
        offset += colorCount * 4;

        const faces: SpyroSkyFace[] = [];
        if (gameNumber === 1) {
            for (let j = 0; j < faceCount; j++, offset += 8) {
                const v = data.getUint32(offset, true);
                const c = data.getUint32(offset + 4, true);
                faces.push({ vertices: [v >>> 22, (v >>> 12) & 0xFF, (v >>> 2) & 0xFF], colors: [c >>> 22, (c >>> 12) & 0xFF, (c >>> 2) & 0xFF] });
            }
        } else {
            let item = offset + startsSize;
            for (let start = offset; start < offset + startsSize; start += 4) {
                const w = data.getUint32(start, true);
                const first = data.getUint16(item, true);
                item += 2;
                let a = first >> 8, b = first & 0xFF, c = w >>> 24;
                let colorA = (w >>> 17) & 0x7F, colorB = (w >>> 10) & 0x7F, colorC = (w >>> 3) & 0x7F;
                faces.push({ vertices: [a, b, c], colors: [colorA, colorB, colorC] });
                for (let k = 0; k < (w & 7); k++, item += 2) {
                    const next = data.getUint16(item, true);
                    if (next & 0x8000) {
                        [a, b, colorA, colorB] = [b, c, colorB, colorC];
                    } else {
                        [a, colorA] = [c, colorC];
                    }
                    c = next & 0xFF;
                    colorC = (next >> 8) & 0x7F;
                    faces.push({ vertices: [a, b, c], colors: [colorA, colorB, colorC] });
                }
            }
        }
        parts.push({ center, limit, origin, vertices, colors, faces });
    }
    return { background, parts };
}
