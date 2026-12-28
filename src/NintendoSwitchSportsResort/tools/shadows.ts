import { rasterizeShadow } from './flight-shadow.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Context, Course, Objects, Params, read, save, temporary } from './common.js';
import { loadMesh } from './models.js';
import { Surface } from './surface.js';
import { Images } from './textures.js';

function seaShadow(light: Params, path: string, dest: string) {
    const data = gunzipSync(readFileSync(path));
    if (data.toString('ascii', 0, 4) !== 'SUN1') throw new Error('Invalid island shadow map');
    if (light.StaticShadowGaussianKernel !== 0xe38dbdce) throw new Error('Unsupported island ESM filter');
    const side = data.readUInt32LE(4),
        sx = data.readFloatLE(8),
        sz = data.readFloatLE(12);
    const low = data.readFloatLE(32),
        high = data.readFloatLE(36);
    const steps = light.StaticShadowGaussianIterateNum,
        lo = light.StaticShadowAABBMin,
        hi = light.StaticShadowAABBMax;
    const span = (Math.abs(sx) * (hi.X - lo.X) + hi.Y - lo.Y + Math.abs(sz) * (hi.Z - lo.Z)) / (1 + sx * sx + sz * sz);
    const values = new Uint16Array(data.buffer, data.byteOffset + 40, side * side);
    const limit = steps * Math.log(256),
        scale = (high - low) / 65534;
    let a = new Float32Array(values.length),
        b = new Float32Array(values.length);
    for (let i = 0; i < values.length; i++) {
        const height = low + (values[i] - 1) * scale;
        const exponent = (-height / span - light.StaticShadowBias) * light.StaticShadowEsmCoeff;
        a[i] = Math.exp(values[i] ? Math.min(exponent, limit) : limit);
    }
    for (let step = 0; step < steps; step++)
        for (const stride of [side, 1]) {
            for (let i = 0; i < a.length; i++) {
                const c = stride === 1 ? i % side : Math.floor(i / side);
                const left = c > 0 ? i - stride : i,
                    right = c < side - 1 ? i + stride : i;
                const outer = a[c > 1 ? left - stride : left] + a[c < side - 2 ? right + stride : right];
                b[i] = (outer + 4 * (a[left] + a[right]) + 6 * a[i]) / 16;
            }
            [a, b] = [b, a];
        }
    const mask = new Uint8ClampedArray(values.length);
    for (let i = 0; i < a.length; i++) mask[i] = 255 * a[i];
    save(dest, gzipSync(mask));
}

export function shadows(ctx: Context, levels: Record<string, Course>, dest: string) {
    temporary(ctx.cache, work => {
        const records: Record<string, string[]> = {},
            masks: Record<string, number[]> = {};
        const images = new Images(ctx, work);
        const passes = Object.values(levels).map(level => {
            const objects: Objects = {};
            for (const [name, placements] of Object.entries(level.objects)) {
                const local = placements.filter(
                    p => !(p[3] in level.farPlacements) && !(p[3] in level.transportRoutes)
                );
                if (!local.length) continue;
                if (!records[name]) {
                    const native = read(join(ctx.cache, 'material-values', name + '.json')).materials;
                    const casters = (records[name] = Object.keys(native).filter(key => {
                        const r = native[key].render;
                        return r.gsys_static_depth_shadow === '1' || r.gsys_static_depth_shadow_only === '1';
                    }));
                    if (!casters.length) continue;
                    for (const mesh of loadMesh(dest, name).header.meshes) {
                        const shader = mesh.shader;
                        if (!casters.includes(mesh.material) || !mesh.uv || !shader.alpha) continue;
                        const texture = shader.alphaMap || shader.albedo;
                        if (!texture || masks[texture] || !existsSync(join(dest, 'textures', texture + '.webp')))
                            continue;
                        const s = new Surface(ctx.rom, texture),
                            mip = s.mip(128);
                        masks[texture] = [Math.max(1, s.w >> mip), Math.max(1, s.h >> mip)];
                        images.queue(texture, s, 'raw', new Map([[mip, [join(work, texture + '.rgba')]]]));
                    }
                }
                if (records[name].length) objects[name] = local;
            }
            return { level, objects };
        });
        images.write();
        for (const { level, objects } of passes) {
            const subset = Object.fromEntries(Object.keys(objects).map(name => [name, records[name]]));
            const path = join(dest, level.staticSunDepth);
            rasterizeShadow(dest, work, { records: subset, masks, lighting: level.lighting, objects }, path);
            seaShadow(level.lighting, path, join(dest, level.seaSunMask));
        }
    });
}
