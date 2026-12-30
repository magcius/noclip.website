import { SpyroSkyRecord } from "./bin/sky";

export interface SpyroSkyMesh {
    background: number[];
    positions: Float32Array;
    colors: Uint8Array;
    indices: Uint32Array;
}

export function buildSkyMesh(sky: SpyroSkyRecord): SpyroSkyMesh {
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const vertexMap = new Map<number, number>();
    sky.parts.forEach((part, partIndex) => {
        for (const face of part.faces) {
            for (let j = 0; j < 3; j++) {
                const key = (partIndex * 1024 + face.vertices[j]) * 1024 + face.colors[j];
                let index = vertexMap.get(key);
                if (index === undefined) {
                    index = positions.length / 3;
                    const v = part.vertices[face.vertices[j]];
                    const c = part.colors[face.colors[j]];
                    positions.push(part.origin[0] + v[0], part.origin[2] + v[2], -(part.origin[1] + v[1]));
                    colors.push(c[0], c[1], c[2]);
                    vertexMap.set(key, index);
                }
                indices.push(index);
            }
        }
    });
    return { background: sky.background, positions: new Float32Array(positions), colors: new Uint8Array(colors), indices: new Uint32Array(indices) };
}
