import { SpyroGroundFlag, SpyroGroundRecord } from "./bin/ground";
import { SpyroBlendMode, SpyroTextureRecord } from "./bin/texture";

interface SpyroGroundLowTriangle {
    vertices: number[];
    colors: number[];
    blendMode: SpyroBlendMode;
}

export interface SpyroGroundTriangle extends SpyroGroundLowTriangle {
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
    lowTriangles: SpyroGroundLowTriangle[];
}

export interface SpyroGround {
    id: number;
    gameNumber: number;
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

function getPositions(vertices: number[][], origin: number[], zScale: number): number[][] {
    return vertices.map((v) => [v[0] + origin[0], v[1] + origin[1], Math.floor(v[2] * zScale) + origin[2]]);
}

export function buildGround(record: SpyroGroundRecord, textures: SpyroTextureRecord[], gameNumber: number, id: number): SpyroGround {
    const parts = record.parts.map((part): SpyroGroundPart => {
        const isWater = (part.flags & SpyroGroundFlag.WATER) !== 0;
        const zScale = gameNumber === 1 ? 1 : isWater ? 0.25 : 2;

        const lowTriangles: SpyroGroundLowTriangle[] = [];
        for (const face of part.lowFaces) {
            const v = face.vertices, c = face.colors;
            const blendMode = face.translucent ? face.blendMode : SpyroBlendMode.OPAQUE;
            lowTriangles.push({ vertices: [v[0], v[1], v[2]], colors: [c[0], c[1], c[2]], blendMode });
            if (v[2] !== v[3]) {
                lowTriangles.push({ vertices: [v[1], v[3], v[2]], colors: [c[1], c[3], c[2]], blendMode });
            }
        }

        const triangles: SpyroGroundTriangle[] = [];
        for (const face of part.faces) {
            const isTriangle = face.vertices[2] === face.vertices[3];
            let blendMode = SpyroBlendMode.OPAQUE;
            if (face.texture !== null) {
                const texture = textures[face.texture];
                if (gameNumber === 1 ? face.translucent : texture.translucent) {
                    blendMode = texture.blendMode;
                }
            }
            const uvs = face.texture === null ? UNTEXTURED_UVS : isTriangle ? TRIANGLE_UVS[face.rotation] : QUAD_UVS;
            const v = face.vertices, c = face.colors;
            const triangle = (a: number, b: number, d: number) => triangles.push({
                vertices: [v[a], v[b], v[d]], colors: [c[a], c[b], c[d]], uvs: [uvs[a], uvs[b], uvs[d]],
                textureIndex: face.texture, isWater, blendMode, corners: face.vertices, depthBias: 4 * face.sort
            });
            if (!isTriangle) {
                triangle(3, 2, 1);
                triangle(3, 1, 0);
            } else if (gameNumber > 1 && face.otherSide) {
                triangle(0, 1, 2);
            } else {
                triangle(2, 1, 0);
            }
        }

        return {
            vertices: getPositions(part.vertices, part.origin, zScale),
            colors: part.nearColors,
            lowVertices: getPositions(part.lowVertices, part.origin, gameNumber === 1 ? 1 : 2),
            lowColors: part.lowColors,
            triangles, lowTriangles
        };
    });
    return { id, gameNumber, parts };
}
