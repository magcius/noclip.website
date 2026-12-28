import { join } from 'node:path';
import { readByml } from './byml.js';
import { Context, Course, Params, read, Scene, stem, temporary, unpack } from './common.js';
import { cube, Images } from './textures.js';

function stars(ctx: Context, images: Images, name: string, folder: string) {
    const table = readByml(unpack(ctx.rom, name.replace(/^Work\//, '') + '.zs'));
    if (table.data.length !== table.total_num) throw new Error('Incomplete flight star catalog');
    const width = 1536,
        sky = new Float32Array(width * width * 4);
    for (const [x, y, z, energy, r, g, b, size] of table.data) {
        const scale = (0.5 * width) / (1 + y);
        const u = x * scale + (width - 1) / 2,
            v = z * scale + (width - 1) / 2;
        const radius = Math.max(0.45, ((size * Math.PI) / 180) * scale * 0.32),
            pad = Math.floor(2.5 * radius + 1);
        for (let j = Math.max(0, Math.round(v) - pad); j <= Math.min(width - 1, Math.round(v) + pad); j++)
            for (let i = Math.max(0, Math.round(u) - pad); i <= Math.min(width - 1, Math.round(u) + pad); i++) {
                const intensity =
                    Math.exp((-0.5 * ((i - u) ** 2 + (j - v) ** 2)) / (radius * radius)) * Math.sqrt(energy);
                const index = (j * width + i) * 4;
                sky[index] += r * intensity;
                sky[index + 1] += g * intensity;
                sky[index + 2] += b * intensity;
            }
    }
    images.raw(
        'stars',
        Buffer.from(Uint8ClampedArray.from(sky, v => 255 * v).buffer),
        width,
        width,
        0x0b01,
        join(folder, 'stars.webp')
    );
}

function sunFlare(s: Scene, level: Course, textures: Set<string>) {
    const name = level.lighting.SunLensFlareName;
    if (!name) return;
    const rig = s.params('gsys/OfxLargeLensFlareRigParam/SunLensFlare.gsys__OfxLargeLensFlareRigParam.bgyml');
    const manager = s.params('agl/OccludedEffectMgrParam/Default.agl__OccludedEffectMgrParam.bgyml');
    const preset: Params = manager.Presets?.map((ref: string) => s.params(ref)).find(
        (p: Params) => p.PresetName === name
    );
    if (!rig.Enable || !preset) return;
    const elements: Params[] = preset.Elements.filter((e: Params) => e.IsEnableDraw && (e.Intensity ?? 1) > 0);
    if (!elements.length) return;
    const refs: Record<number, string> = {};
    for (const { TextureIdx: i } of elements) {
        const key = stem(manager.OfxTextureInfos[i].RefTexName);
        textures.add(key);
        refs[i] = key + '.webp';
    }
    level.sunFlare = {
        name,
        textures: refs,
        elements,
        baseSize: preset.SizeBaseScale,
        edge: preset.ScrEdgeSize,
        radius: preset.Radius,
        core: preset.CoreRadius,
    };
}

export function sky(ctx: Context, s: Scene, levels: Record<string, Course>, dest: string) {
    cube(ctx.rom, 'Fld_Cmn_Water_SkyEnv_Cbm', join(dest, 'water-environment.bin'));
    const cave = 'Fld_Cmn_LimeStoneCave_Cbm';
    cube(ctx.rom, cave, join(dest, cave + '.bin.gz'), true);
    levels.day.environmentCubes = [cave];
    temporary(ctx.cache, work => {
        const images = new Images(ctx, work),
            textures = new Set<string>();
        for (const [period, level] of Object.entries(levels)) {
            sunFlare(s, level, textures);
            if (period === 'day') continue;
            const env = level.lighting,
                folder = join(dest, period);
            const model = read(join(ctx.cache, 'inventory', stem(env.SkyModelName) + '.json')).models[0];
            const sun = model.materials.Sun_M,
                p = sun.parameters;
            images.single(sun.textures[sun.bindings._a0], join(folder, 'disc.webp'), 'disc');
            env.disc = { color: p.ns_param_color0.slice(0, 3), intensity: p.ns_emission_intensity };
            if (env.StarIsEnable) stars(ctx, images, env.StarData, folder);
        }
        for (const name of textures) images.single(name, join(dest, name + '.webp'), 'rgb');
        images.write();
    });
}
