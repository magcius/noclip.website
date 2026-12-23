export type TerrainUVPoint = [number, number, number, number, number?]; // grid X, grid Z, U, V, optional interpolated attribute

function clip(polygon: TerrainUVPoint[], distance: (p: TerrainUVPoint) => number): TerrainUVPoint[] {
    const result: TerrainUVPoint[] = [];
    for (let i = 0; i < polygon.length; i++) {
        const a = polygon[(i + polygon.length - 1) % polygon.length], b = polygon[i];
        const da = distance(a), db = distance(b);
        if (da * db < 0) {
            const t = da / (da - db);
            const vertex: TerrainUVPoint = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]),
                a[2] + t * (b[2] - a[2]), a[3] + t * (b[3] - a[3])];
            if (a[4] !== undefined && b[4] !== undefined)
                vertex.push(a[4] + t * (b[4] - a[4]));
            result.push(vertex);
        }
        if (db >= 0)
            result.push(b);
    }
    return result;
}

// Split a textured triangle along the grid edges and each cell's terrain diagonal.
export function drapeRoadTriangle(corners: TerrainUVPoint[], spacing: number, heightScale: number, sample: (x: number, z: number) => number,
    emit: (face: [number, number, number, number, number, number?][]) => void, flippedDiagonal?: (x: number, z: number) => boolean): void {
    const triangle: TerrainUVPoint[] = corners.map(([x, z, u, v, light]) => [x / spacing, z / spacing, u, v, light]);
    const xs = triangle.map(p => p[0]), zs = triangle.map(p => p[1]);
    for (let z = Math.floor(Math.min(...zs)); z < Math.ceil(Math.max(...zs)); z++) {
        const strip = clip(clip(triangle, p => p[1] - z), p => z + 1 - p[1]);
        for (let x = Math.floor(Math.min(...xs)); x < Math.ceil(Math.max(...xs)); x++) {
            const cell = clip(clip(strip, p => p[0] - x), p => x + 1 - p[0]);
            if (cell.length < 3)
                continue;
            // Mirroring the cell's local X lets both diagonals use the same two triangle planes.
            const flip = flippedDiagonal?.(x, z);
            const x0 = flip ? x + 1 : x, x1 = flip ? x : x + 1;
            const localX = (gx: number): number => flip ? x0 - gx : gx - x0;
            const b = sample(x1, z), c = sample(x0, z + 1);
            for (const lower of [true, false]) {
                const face = clip(cell, p => (lower ? 1 : -1) * (1 - localX(p[0]) - (p[1] - z)));
                if (face.length < 3)
                    continue;
                const a = lower ? sample(x0, z) : sample(x1, z + 1);
                emit(face.map(([gx, gz, u, v, light]) => {
                    const fx = localX(gx), fz = gz - z;
                    const height = lower ? a + fx * (b - a) + fz * (c - a) : a + (1 - fz) * (b - a) + (1 - fx) * (c - a);
                    return [gx * spacing, height * heightScale, gz * spacing, u, v, light];
                }));
            }
        }
    }
}
