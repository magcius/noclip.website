import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import type { Params, Objects } from './common.js';

export function rasterizeShadow(
    directory: string,
    work: string,
    level: { records: Record<string, string[]>; masks: Record<string, number[]>; lighting: Params; objects: Objects },
    output: string
) {
    const { records, masks } = level;
    const lighting = level.lighting,
        side = lighting.StaticShadowWidth;
    const low = lighting.StaticShadowAABBMin,
        high = lighting.StaticShadowAABBMax;
    const lat = (lighting.MainLightDirLatitude * Math.PI) / 180,
        lon = (lighting.MainLightDirLongitude * Math.PI) / 180;
    const sx = Math.sin(lon) / Math.tan(lat),
        sz = Math.cos(lon) / Math.tan(lat);
    const x0 = low.X - Math.max(sx * high.Y, sx * low.Y),
        z0 = low.Z - Math.max(sz * high.Y, sz * low.Y);
    const width = high.X - Math.min(sx * high.Y, sx * low.Y) - x0,
        depth = high.Z - Math.min(sz * high.Y, sz * low.Y) - z0;
    const map = new Uint16Array(side * side),
        masksLoaded = new Map();
    for (const [name, [width, height]] of Object.entries(masks))
        masksLoaded.set(name, { pixels: readFileSync(join(work, name + '.rgba')), width, height });

    function raster(
        p: Float64Array,
        ia: number,
        ib: number,
        ic: number,
        uv: Float32Array,
        mask: { width: number; height: number; pixels: Buffer },
        channel: number,
        threshold: number
    ) {
        const a = ia * 3,
            b = ib * 3,
            c = ic * 3,
            ax = p[a],
            ay = p[a + 1],
            az = p[a + 2];
        const ux = p[b] - ax,
            uy = p[b + 1] - ay,
            uz = p[b + 2] - az,
            vx = p[c] - ax,
            vy = p[c + 1] - ay,
            vz = p[c + 2] - az;
        const det = ux * vy - uy * vx;
        if (Math.abs(det) < 0.00001) return;
        const minX = Math.max(0, Math.ceil(Math.min(ax, p[b], p[c]) - 0.5)),
            maxX = Math.min(side - 1, Math.floor(Math.max(ax, p[b], p[c]) - 0.5));
        const minY = Math.max(0, Math.ceil(Math.min(ay, p[b + 1], p[c + 1]) - 0.5)),
            maxY = Math.min(side - 1, Math.floor(Math.max(ay, p[b + 1], p[c + 1]) - 0.5));
        const du = vy / det,
            dv = -uy / det;
        for (let y = minY; y <= maxY; y++) {
            let u = ((minX + 0.5 - ax) * vy - (y + 0.5 - ay) * vx) / det,
                v = (ux * (y + 0.5 - ay) - uy * (minX + 0.5 - ax)) / det;
            for (let x = minX; x <= maxX; x++, u += du, v += dv) {
                if (u < 0 || v < 0 || u + v > 1) continue;
                const key = y * side + x,
                    height = Math.round(az + u * uz + v * vz);
                if (height <= map[key]) continue;
                if (mask) {
                    const w = 1 - u - v;
                    const tu = uv[2 * ia] * w + uv[2 * ib] * u + uv[2 * ic] * v,
                        tv = uv[2 * ia + 1] * w + uv[2 * ib + 1] * u + uv[2 * ic + 1] * v;
                    const ix = Math.floor((tu - Math.floor(tu)) * mask.width),
                        iy = Math.floor((tv - Math.floor(tv)) * mask.height);
                    if (mask.pixels[(iy * mask.width + ix) * 4 + channel] < threshold) continue;
                }
                map[key] = Math.min(65535, height);
            }
        }
    }

    for (const [name, materials] of Object.entries(records)) {
        const bytes = gunzipSync(readFileSync(join(directory, 'models', name + '.mesh.gz')));
        const length = bytes.readUInt32LE(0),
            h = JSON.parse(bytes.toString('utf8', 4, 4 + length));
        const start = bytes.byteOffset + 4 + Math.ceil(length / 4) * 4;
        for (const m of h.meshes) {
            if (!materials.includes(m.material) || !m.indices || m.shader.waterSurface || m.shader.proximityBarrier)
                continue;
            const pos = new Float32Array(bytes.buffer, start + m.offset, m.vertices * 3),
                io = start + m.offset + pos.byteLength;
            const indices = new Uint32Array(bytes.buffer, io, m.indices),
                uv = m.uv && new Float32Array(bytes.buffer, io + indices.byteLength, m.vertices * 2);
            const s = m.shader,
                mask = uv && s.alpha && masksLoaded.get(s.alphaMap || s.albedo);
            const channel = s.alphaMap ? Number(s.alphaChannel ?? 3) : 3,
                threshold = s.alpha * 255;
            const v = new Float64Array(pos.length);
            for (const [t, r, k] of level.objects[name]) {
                const cx = Math.cos(r[0]),
                    cy = Math.cos(r[1]),
                    cz = Math.cos(r[2]),
                    rx = Math.sin(r[0]),
                    ry = Math.sin(r[1]),
                    rz = Math.sin(r[2]);
                for (let i = 0; i < pos.length; i += 3) {
                    const px = pos[i] * k[0],
                        py = pos[i + 1] * k[1],
                        pz = pos[i + 2] * k[2];
                    const yy = cx * py - rx * pz,
                        zz = rx * py + cx * pz,
                        xx = cy * px + ry * zz;
                    const x = cz * xx - rz * yy + t[0],
                        y = rz * xx + cz * yy + t[1],
                        z = -ry * px + cy * zz + t[2];
                    v[i] = ((x - sx * y - x0) * side) / width;
                    v[i + 1] = ((z - sz * y - z0) * side) / depth;
                    v[i + 2] = 1 + ((y - low.Y) * 65534) / (high.Y - low.Y);
                }
                for (let i = 0; i < indices.length; i += 3)
                    raster(v, indices[i], indices[i + 1], indices[i + 2], uv, mask, channel, threshold);
            }
        }
    }
    const header = Buffer.alloc(40);
    header.write('SUN1');
    header.writeUInt32LE(side, 4);
    [sx, sz, x0, z0, width, depth, low.Y, high.Y].forEach((v, i) => header.writeFloatLE(v, 8 + 4 * i));
    writeFileSync(output, gzipSync(Buffer.concat([header, Buffer.from(map.buffer)])));
}
