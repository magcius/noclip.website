import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { exportBindings } from './bindings.js';
import { clouds } from './clouds.js';
import { Context, Course, dir, json, Params, Scene } from './common.js';
import { effects } from './effects.js';
import { inventory, materials } from './materials.js';
import { exportModels } from './models.js';
import { packs } from './packs.js';
import { exportPeople } from './people.js';
import { physics } from './physics.js';
import { probes } from './probes.js';
import { extractIsland, golfSpectators } from './scene.js';
import { shadows } from './shadows.js';
import { sky } from './sky.js';
import { golfPeopleTextures, islandTextures, TextureSet } from './textures.js';

function variant(day: Course, level: Course, folder: string) {
    const { sea, sectionLights, shadows, reflectionProbe, cloudProjector, ...lighting } = level.lighting;
    json(join(folder, 'environment.json'), {
        lighting,
        sunFlare: level.sunFlare ?? null,
        weatherFile: level.weatherFile ?? 'cloud-weather.bin',
    });
    const objects: Params = {},
        course: Params = {};
    for (const key of new Set([...Object.keys(day.objects), ...Object.keys(level.objects)])) {
        if (!isDeepStrictEqual(day.objects[key], level.objects[key])) objects[key] = level.objects[key] ?? null;
    }
    for (const [k, v] of Object.entries(level)) {
        if (k !== 'objects' && !isDeepStrictEqual(day[k], v)) course[k] = v;
    }
    if (day.sunFlare && !level.sunFlare) course.sunFlare = null;
    json(join(folder, 'scene.json.gz'), { course, objects });
}

function writeCatalog(
    ctx: Context,
    levels: Record<string, Course>,
    models: Params,
    textures: TextureSet,
    bindings: Params
) {
    const dest = join(ctx.assets, 'flight'),
        day = levels.day;
    const bounds = Object.fromEntries(Object.entries(models).map(([k, v]) => [k, v.bounds]));
    const startup = packs(ctx, dest, models, textures, levels);
    json(join(dest, 'flyover-v5.json.gz'), {
        course: day,
        models: bounds,
        bindings,
        packs: startup,
    });
    for (const [period, level] of Object.entries(levels)) if (period !== 'day') variant(day, level, join(dest, period));
}

export function flight(ctx: Context, golf: { clouds: Params; courses: Course[] }) {
    const dest = dir(ctx.assets, 'flight'),
        scene = new Scene(ctx.rom);
    const levels: Record<string, Course> = {};
    const actors = new Set<string>();
    for (const [period, stage] of Object.entries({ day: 'Noon', evening: 'Evening', night: 'Night' })) {
        const current = period === 'day' ? scene : new Scene(ctx.rom);
        const level = extractIsland(current, stage);
        levels[period] = level;
        if (current !== scene) {
            for (const name of current.used) scene.used.add(name);
            Object.assign(scene.animations, current.animations);
            for (const actor of current.missing) scene.missing.add(actor);
            dir(dest, period);
        }
        for (const placements of Object.values(level.objects)) for (const p of placements) actors.add(p[6]);
        console.log('Wuhu Island', period, level.spectators.length, 'spectators');
    }
    if (scene.missing.size) console.log('Actors with no model binding', scene.missing.size);
    physics(scene, Object.fromEntries([...actors].map(name => [name, name])), join(dest, 'physics.bin.gz'));
    const colors = golfSpectators(scene, golf.courses);
    exportPeople(
        scene,
        [...Object.values(levels), ...golf.courses].flatMap(level => level.spectators),
        dest
    );
    for (const course of golf.courses) json(join(ctx.assets, 'courses', course.id + '.json.gz'), course);
    const files = Object.fromEntries([...scene.used].map(name => [name, scene.models[name]]));
    const models = exportModels(ctx, files, scene.animations, dest, scene);
    inventory(ctx, scene, levels);
    materials(ctx, scene, dest);
    const bindings = exportBindings(ctx.cache, scene.used, dest);
    clouds(ctx, golf.clouds, levels);
    sky(ctx, scene, levels, dest);
    for (const [period, level] of Object.entries(levels)) {
        const prefix = period === 'day' ? '' : period + '/';
        effects(ctx, scene, level, join(dest, prefix), period);
        level.irradianceProbes = prefix + 'probes.bin.gz';
        level.staticSunDepth = prefix + 'sun-depth.bin.gz';
        level.seaSunMask = prefix + 'sea-sun.bin.gz';
        probes(ctx.rom, level, dest);
    }
    const textures = islandTextures(ctx, levels, models, dest);
    golfPeopleTextures(dest, textures.catalog, colors);
    shadows(ctx, levels, dest);
    writeCatalog(ctx, levels, models, textures, bindings);
}
