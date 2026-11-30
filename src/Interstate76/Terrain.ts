interface Patch {
    x: number;
    z: number;
    size: number;
}

/**
 * Subdivides terrain according to camera distance and height variation.
 * @param zones Zone coordinates in mission grid order.
 * @param cell Packed height and surface flags at integer sample coordinates.
 * @param eyeX Camera X in terrain grid units.
 * @param eyeZ Camera Z in terrain grid units.
 * @param projectionX Horizontal projection scale for subdivision.
 * @param emit Receives the zone index, boundary ring, anchor and center height. Copy the ring to
 * retain its indices after the callback.
 */
export function terrainPatches(
    zones: { cx: number; cy: number }[],
    cell: (x: number, z: number) => number,
    eyeX: number,
    eyeZ: number,
    projectionX: number,
    emit: (zone: number, ring: number[], anchor: number, centerHeight: number) => void,
): void {
    const height = (x: number, z: number) => cell(x, z) & 0xfff;
    const sharp = (x: number, z: number) => {
        const value = cell(x, z);
        return value >= 0x4000 && (value & 0xe000) !== 0xa000;
    };
    const range = 40 * projectionX,
        tolerance = (200 * 0.001734375) / (projectionX * projectionX);
    function split(x: number, z: number, size: number): boolean {
        if (size >= 64) {
            return true;
        }
        if (size === 1) {
            return false;
        }
        const half = size / 2,
            mx = x + half,
            mz = z + half;
        const distance = (mx - eyeX) ** 2 + (mz - eyeZ) ** 2;
        if (distance > size * size * range) {
            return false;
        }
        if (2 * distance < size * size) {
            return true;
        }
        const threshold = (2 ** Math.floor(Math.log2(Math.fround(distance))) * tolerance) / size;
        const midHeight = (height(x, z) + height(x + size, z + size)) / 2;
        if (Math.abs(midHeight - height(mx, mz)) > threshold) {
            return true;
        }
        if (size >= 4) {
            for (const dz of [0, size]) {
                for (const dx of [0, size]) {
                    const predicted = (midHeight + height(x + dx, z + dz)) / 2;
                    if (
                        Math.abs(predicted - height((x + dx + mx) / 2, (z + dz + mz) / 2)) >
                        threshold
                    ) {
                        return true;
                    }
                }
            }
        }
        if (size > 4) {
            const end = size - 1;
            for (let i = 0; i < size; i++) {
                if (
                    sharp(x + i, z) ||
                    sharp(x + i, z + end) ||
                    sharp(x, z + i) ||
                    sharp(x + end, z + i)
                ) {
                    return true;
                }
            }
        }
        return false;
    }

    const corners = new Set<number>();
    function visit(leaves: Patch[], x: number, z: number, size: number): void {
        if (split(x, z, size)) {
            const half = size / 2;
            visit(leaves, x, z, half);
            visit(leaves, x + half, z, half);
            visit(leaves, x, z + half, half);
            visit(leaves, x + half, z + half, half);
        } else {
            leaves.push({ x, z, size });
            const a = x + z * terrainRow,
                c = a + size * terrainRow;
            corners.add(a);
            corners.add(a + size);
            corners.add(c);
            corners.add(c + size);
        }
    }
    const zonesWithLeaves = zones.map(({ cx, cy }) => {
        const leaves: Patch[] = [];
        visit(leaves, cx * 128, cy * 128, 128);
        return leaves;
    });

    const ring: number[] = [];
    function edge(start: number, end: number, size: number): void {
        const mid = (start + end) / 2;
        if (size > 1 && corners.has(mid)) {
            edge(start, mid, size / 2);
            edge(mid, end, size / 2);
        } else {
            ring.push(start);
        }
    }
    for (let zone = 0; zone < zonesWithLeaves.length; zone++) {
        for (const { x, z, size } of zonesWithLeaves[zone]) {
            const a = x + terrainRow * z,
                b = a + size,
                c = a + terrainRow * size,
                d = c + size;
            ring.length = 0;
            edge(a, b, size);
            const top = ring.length;
            edge(b, d, size);
            const right = ring.length - top;
            edge(d, c, size);
            const bottom = ring.length - top - right;
            edge(c, a, size);
            const left = ring.length - top - right - bottom;

            let anchor = -1;
            if (left === 2) {
                anchor = (a + c) / 2;
            } else if (right === 2) {
                anchor = (b + d) / 2;
            } else if (top === 2) {
                anchor = (a + b) / 2;
            } else if (bottom === 2) {
                anchor = (c + d) / 2;
            } else if (left === 1 && top === 1) {
                anchor = a;
            } else if (left === 1 && bottom === 1) {
                anchor = c;
            } else if (right === 1 && top === 1) {
                anchor = b;
            } else if (right === 1 && bottom === 1) {
                anchor = d;
            }
            emit(
                zone,
                ring,
                anchor,
                anchor < 0 ? (height(x, z) + height(x + size, z + size)) / 2 : 0,
            );
        }
    }
}

/** Stride for encoding terrain sample coordinates as a single ring index. */
export const terrainRow = 0x4000;
