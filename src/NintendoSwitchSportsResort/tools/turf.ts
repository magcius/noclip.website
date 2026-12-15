export function turfTile() {
    const side = 24,
        count = side * side;
    const data = Buffer.alloc(8 + count * (8 * 44 + 12 * 4));
    data.writeUInt32LE(count * 8);
    data.writeUInt32LE(count * 12, 4);
    const vertices = new Float32Array(data.buffer, 8, count * 88);
    const indices = new Uint32Array(data.buffer, 8 + vertices.byteLength);
    let a = 0x9e2c9f1d,
        b = 0xb69b5e3d,
        c = 0x5874e5de,
        d = 0xd23c07ff;
    function random() {
        const t = a ^ (a << 11);
        a = b;
        b = c;
        c = d;
        d = d ^ (d >>> 19) ^ t ^ (t >>> 8);
        return (d >>> 9) / 0x800000;
    }
    const f = Math.fround,
        tau = f(Math.PI * 2);
    for (let i = 0; i < count; i++) {
        const yaw = f((random() - 0.5) * tau);
        const twist = f(f((random() - 0.5) * f(0.3)) * tau);
        const offset = (j: number) => f(f(f((j + 0.5) / side) - 0.5) + f((random() - 0.5) / side));
        const x = offset(i % side),
            z = offset(Math.floor(i / side)),
            seed = random();
        const cs = f(Math.cos(yaw)),
            sn = f(Math.sin(yaw));
        for (let v = 0; v < 2; v++) {
            const slope = f(0.2 * v),
                inv = f(1 / f(Math.sqrt(f(1 + f(slope * slope)))));
            const ny = f(slope * inv),
                nz = -inv;
            const sin = f(Math.sin(twist / 2)),
                cos = f(Math.cos(twist / 2));
            const qy = f(-nz * sin),
                qz = f(ny * sin);
            const xx = f(f(1 - f(2 * qy * qy)) - f(2 * qz * qz)),
                xy = f(2 * cos * qz),
                xz = f(-2 * cos * qy);
            const yy = f(1 - f(2 * qz * qz)),
                yz = f(2 * qy * qz),
                zz = f(1 - f(2 * qy * qy));
            for (let u = 0; u < 2; u++) {
                const width = f(f((u - 0.5) / side) * f(v ? 0.3 : 0.2));
                const dx = f(xx * width),
                    dy = f(v + f(xy * width)),
                    dz = f(f(0.1 * v) + f(xz * width));
                const px = f(x + f(cs * dx + f(sn * dz))),
                    pz = f(z + f(-sn * dx + f(cs * dz)));
                for (let face = 0; face < 2; face++) {
                    const scale = (face ? 1 : -1) / Math.SQRT2;
                    const nx = (1 - 2 * u) * scale;
                    const rx = xx * nx - xy * ny * scale - xz * nz * scale;
                    const ry = xy * nx + (yy * ny + yz * nz) * scale;
                    const rz = xz * nx + (yz * ny + zz * nz) * scale;
                    vertices.set(
                        [px, dy, pz, cs * rx + sn * rz, ry, -sn * rx + cs * rz, u, v, seed, x, z],
                        (i * 8 + face * 4 + v * 2 + u) * 11
                    );
                }
            }
        }
        const start = i * 8;
        indices.set(
            [0, 1, 2, 2, 1, 3, 4, 6, 5, 5, 6, 7].map(n => n + start),
            i * 12
        );
    }
    return data;
}
