import ArrayBufferSlice from "../../ArrayBufferSlice";
import { parseColors } from "../bin";

export interface SpyroSkyMesh {
    background: number[];
    positions: Float32Array;
    colors: Uint8Array;
    indices: Uint32Array;
}

export function parseSky(section: ArrayBufferSlice, gameNumber: number): SpyroSkyMesh {
    const data = section.createDataView();
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const vertexMap = new Map<number, number>();
    const count = data.getUint32(4, true);
    for (let i = 0; i < count; i++) {
        let offset = data.getUint32(8 + i * 4, true);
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

        const vertexOffset = offset;
        const partColors = parseColors(data, offset + vertexCount * 4, colorCount);
        offset += (vertexCount + colorCount) * 4;
        const addFace = (vertices: number[], faceColors: number[]) => {
            for (let j = 0; j < 3; j++) {
                const key = (i * 1024 + vertices[j]) * 1024 + faceColors[j];
                let index = vertexMap.get(key);
                if (index === undefined) {
                    index = positions.length / 3;
                    const w = data.getUint32(vertexOffset + vertices[j] * 4, true);
                    positions.push(origin[0] + (w >>> 21), origin[2] + (w & 0x3FF), -(origin[1] + ((w >>> 10) & 0x7FF)));
                    colors.push(...partColors[faceColors[j]]);
                    vertexMap.set(key, index);
                }
                indices.push(index);
            }
        };

        if (gameNumber === 1) {
            for (let j = 0; j < faceCount; j++, offset += 8) {
                const v = data.getUint32(offset, true);
                const c = data.getUint32(offset + 4, true);
                addFace([v >>> 22, (v >>> 12) & 0xFF, (v >>> 2) & 0xFF], [c >>> 22, (c >>> 12) & 0xFF, (c >>> 2) & 0xFF]);
            }
        } else {
            let item = offset + startsSize;
            for (let start = offset; start < offset + startsSize; start += 4) {
                const w = data.getUint32(start, true);
                const first = data.getUint16(item, true);
                item += 2;
                let a = first >> 8, b = first & 0xFF, c = w >>> 24;
                let colorA = (w >>> 17) & 0x7F, colorB = (w >>> 10) & 0x7F, colorC = (w >>> 3) & 0x7F;
                addFace([a, b, c], [colorA, colorB, colorC]);
                for (let k = 0; k < (w & 7); k++, item += 2) {
                    const next = data.getUint16(item, true);
                    if (next & 0x8000) {
                        [a, b, colorA, colorB] = [b, c, colorB, colorC];
                    } else {
                        [a, colorA] = [c, colorC];
                    }
                    c = next & 0xFF;
                    colorC = (next >> 8) & 0x7F;
                    addFace([a, b, c], [colorA, colorB, colorC]);
                }
            }
        }
    }
    const background = [data.getUint8(0), data.getUint8(1), data.getUint8(2)];
    return { background, positions: new Float32Array(positions), colors: new Uint8Array(colors), indices: new Uint32Array(indices) };
}
