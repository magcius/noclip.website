import { exportGolfScenes } from './golf-scenes.js';
import { golfEmitters } from './golf-effects.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Context, json, save, Scene, temporary } from './common.js';
import { exportModels } from './models.js';
import { cube, effectTextures, golfTextures } from './textures.js';
import { turfTile } from './turf.js';

export function golf(ctx: Context) {
    const { rom, assets } = ctx;
    const scene = new Scene(rom);
    save(join(assets, 'turf-mesh.bin'), turfTile());
    return temporary(ctx.cache, work => {
        const { courses: levels, files, modelAnimations, atlasTextures } = exportGolfScenes(scene, assets);
        for (const key of new Set(levels.map(l => l.lighting.ReflectionSkyEnvMap)))
            cube(rom, key || 'Fld_Cmn_Water_SkyEnv_Cbm', join(assets, (key || 'water-environment') + '.bin'));
        const fountains = golfEmitters(ctx, work);
        json(join(assets, 'fountains.json'), fountains);
        const models = exportModels(ctx, files, modelAnimations, assets);
        const names = new Set(['Sky_Glf_CloundTex_Alb', 'Fld_Cmn_Water_Nrm', ...atlasTextures]);
        for (const shapes of Object.values(models))
            for (const mesh of shapes) {
                const refs: string[] = mesh.refs,
                    shader = mesh.shader;
                const alb = refs.find(n => n.includes('_Alb'));
                if (alb) names.add(alb);
                for (const k of ['alphaMap', 'secondAlbedo', 'mask', 'metal', 'rough'])
                    if (shader[k]) names.add(shader[k]);
                for (const k of ['ao', 'direct_illumination_occlusion']) if (shader[k]?.map) names.add(shader[k].map);
                for (const key of refs)
                    if (
                        /_(Nrm|Emm)$/.test(key) ||
                        (key.endsWith('_Ext') &&
                            ((shader.turfBase && !key.startsWith('TurfRendererReplace_')) ||
                                /Flowmap|Water_Wave/.test(key)))
                    )
                        names.add(key);
            }
        const available = new Set([...names].filter(n => existsSync(join(rom, 'Tex', n + '.bntx.zs'))).sort());
        json(join(assets, 'textures.json'), [...available]);
        effectTextures(fountains, available);
        console.log(
            'Golf',
            levels.length,
            'courses,',
            Object.keys(models).length,
            'models,',
            available.size,
            'textures'
        );
        golfTextures(ctx, [...available]);
        return { clouds: levels[0].lighting.clouds, courses: levels };
    });
}
