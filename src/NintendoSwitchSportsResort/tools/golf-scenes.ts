import fs from 'node:fs';
import path from 'node:path';
import { AnimationGraph } from './animation.js';
import { archive, Course, json, Params, Scene, unpack } from './common.js';
import { readByml } from './byml.js';
import { physics } from './physics.js';

function golfPhysics(s: Scene, course: Course, assets: string, sourceActors: Params[]) {
    const actors = Object.fromEntries(sourceActors.map((a: Params) => [a.Hash, a.Gyaml]));
    const names: Record<string, string> = {};
    for (const [model, placements] of Object.entries(course.objects)) {
        for (const p of placements) {
            let actor: string | undefined;
            if (model === 'Obj_Glf_Pin') actor = 'AnnaGolfPinActor';
            else if (model.includes('_HoleCover')) actor = 'AnnaObject_' + model;
            else if (p[3]) actor = actors[p[3]];
            if (!actor) continue;
            if (names[actor] && names[actor] !== model) throw new Error('Inconsistent model on course ' + course.id);
            names[actor] = model;
        }
    }
    physics(s, names, path.join(assets, 'courses', course.id + '.physics.bin.gz'));
}

export function exportGolfScenes(s: Scene, dest: string) {
    const romfs = s.rom,
        packs = path.join(romfs, 'Pack/Actor'),
        controllers = new Map<string, Buffer>();
    function entry(actor: string, pattern: RegExp) {
        const value = [...s.pack(actor)].find(([k]) => pattern.test(k));
        if (!value) throw new Error('Missing component in ' + actor);
        return value[1];
    }
    const boat = entry('AnnaObject_BGOBJ_Glf_Kayak_OrangeAnm', /\.asb$/);
    const boatRoutes = new AnimationGraph(boat).boatRoutes();
    for (const [k, v] of s.pack('AnnaNpcSpawnMoveManagerActor'))
        if (
            /^Parameter\/Anna((ModelUnit|NpcSpawnMoveManager)ComponentParam\/Default\.|LODControllerComponentParam\/)/.test(
                k
            )
        )
            s.addParameter(k, v);

    const mill = readByml(
        entry('AnnaActivityWindmillSModelObjectManagerActor', /^Parameter\/AnnaActivityWindmillModelObjectActorParam\//)
    );
    const camera = readByml(entry('AnnaGolfCameraActor', /^Parameter\/AnnaGolfCameraActorParam\//));
    const shotCamera = camera.ShotCameraParam.ShotCamera.FullView.Camera.RightHanded;
    for (const file of fs.readdirSync(packs)) {
        if (
            !/^(AnnaField_|AnnaObject_|AnnaActivityContactReaction|AnnaNpc.*Transport.*Sea.*Locator\.pack|AnnaNpcHumanSpawnMiiSpotActor\.pack)/.test(
                file
            )
        )
            continue;
        const actor = file.split('.')[0];
        const model = actor === 'AnnaNpcHumanSpawnMiiSpotActor' ? 'Mii' : actor.slice(actor.indexOf('_') + 1);
        for (const [k, v] of archive(packs, file)) {
            const controller = k.startsWith('Parameter/AnnaLODControllerComponentParam/');
            if (
                !s.models[model] &&
                (controller || /^(Actor\/|Component\/(ModelInfo|ASInfo|AnimationParam|Blackboard)\/)/.test(k))
            )
                s.addParameter(k, v);
            if ((s.models[model] || model === 'Mii') && controller) controllers.set(model, Buffer.from(v));
        }
    }

    const npcSettings = s.params(
        'Parameter/AnnaNpcSpawnMoveManagerComponentParam/Default.anna__AnnaNpcSpawnMoveManagerComponentParam.bgyml'
    ).NpcSettings;
    const modelUnits = s.params(
        'Parameter/AnnaModelUnitComponentParam/Default.anna__AnnaModelUnitComponentParam.bgyml'
    ).ModelUnitEntries;
    const bindings = new Map(),
        modelAnimations: Params = {},
        modelLods: Params = {};
    function actorBinding(name: string) {
        if (bindings.has(name)) return bindings.get(name);
        const components = s.params('Actor/' + name + '.engine__actor__ActorParam.bgyml').Components ?? {};
        const npc = npcSettings[name];
        const transport =
            npc?.ModelObjectName === 'AnnaNpcTransportModelObject' ? modelUnits[npc.SearchModelKey] : null;
        const info = transport ?? s.params(components.ModelInfoRef);
        const model = info.FmdbName;
        const clip = s.params(components.ASInfoRef).AutoPlaySkeletals?.[0]?.FileName;
        const animation = s.params(components.AnimationRef).AnimationResources?.[0]?.ModelProjectName;
        if (model && s.models[model] && animation) modelAnimations[model] = animation;
        const lod = s.params(transport ? npc.LodControllerComponentParam : components.AnnaLODControllerComponentParam);
        if (model && lod.LodThresholds?.length)
            modelLods[model] = { distance: lod.LodThresholds, height: lod.LodHeightThresholds };
        const transportParams = transport
            ? (s.params(components.BlackboardRef).BlackboardParamTables ?? []).flatMap(
                  (ref: string) => s.params(ref).BlackboardParamS32Array ?? []
              )
            : [];
        const wake = transportParams.find((p: Params) => p.BBKey === 'AlwaysCallEffect')?.InitVal;
        const binding = { model, clip, transport: !!transport, wake };
        bindings.set(name, binding);
        return binding;
    }
    function railMotion(actor: Params, rails: Params[], paths: Params): Params | null {
        const rail = rails?.find((r: Params) => actor.Rails?.some((link: Params) => link.Dst === r.Hash));
        if (!rail || rail.Points.length < 2) return null;
        if (!paths[rail.Hash]) {
            const points = rail.Points;
            paths[rail.Hash] = {
                closed: rail.IsClosed,
                points: points.map((p: Params) => p.Translate),
                distances: points.map((p: Params) => p.NextDistance ?? 0),
            };
            if (points.some((p: Params) => p.Control0 || p.Control1))
                paths[rail.Hash].handles = points.map((p: Params) => [p.Control0 ?? null, p.Control1 ?? null]);
        }
        const p = actor.Dynamic ?? {};
        return {
            path: rail.Hash,
            start: p.RailMoveStartPos ?? 0,
            speed: p.MoveSpeed ?? 1,
            roundTrip: p.IsRoundTripRail ?? false,
        };
    }
    const golfField = s.params('Parameter/AnnaGolfFieldParam/AnnaGolfOfficialScene.anna__AnnaGolfFieldParam.bgyml');
    const movieParam = s.params(
        'Parameter/AnnaSceneFieldMovieComponentParam/AnnaGolfOfficialScene.anna__AnnaSceneFieldMovieComponentParam.bgyml'
    );
    const movies = movieParam.Playlist0.MovieList;
    const reflectionProbe = s
        .params('agl/CubeMapMgrParam/Default.agl__CubeMapMgrParam.bgyml')
        .SamplePoints.find((p: Params) => p.Name === 'Default');
    fs.mkdirSync(path.join(dest, 'movies'), { recursive: true });
    for (const name of movies) fs.copyFileSync(path.join(romfs, 'Movie', name), path.join(dest, 'movies', name));
    json(path.join(dest, 'golf.json'), {
        movies,
        shotCamera,
        reflectionProbe,
        modelWindCurve: golfField.ModelWindCurve.Data,
        windmillRps: mill.IsRotateEnabled ? mill.RotateRps : 0,
    });
    const used: Record<string, string> = {};
    fs.mkdirSync(path.join(dest, 'courses'), { recursive: true });
    const courses: Course[] = [];
    const atlasTextures = new Set<string>();
    for (let i = 1; i <= 27; i++) {
        const id = String(i).padStart(2, '0');
        const { Actors: actors, Rails: rails } = s.banc('Work/Banc/Scene/AnnaGolfCourse' + id + 'Scene.bcett.json');
        const objects: Course['objects'] = {},
            paths: Params = {},
            transportRoutes: Params = {};
        function add(name: string, actor: Params = {}, clip?: string) {
            if (!s.models[name] || name.endsWith('_FarModel')) return;
            const number = actor.Dynamic?.AnimNum;
            const motion = clip ?? (/^BGOBJ_Glf_(?:Kayak|SwanBoat)/.test(name) ? boatRoutes[number] : undefined);
            (objects[name] ??= []).push([
                actor.Translate ?? [0, 0, 0],
                actor.Rotate ?? [0, 0, 0],
                actor.Scale ?? [1, 1, 1],
                actor.Hash ?? null,
                motion ?? number ?? null,
                actor.Dynamic?.HideStrongWind ?? false,
            ]);
            used[name] = s.models[name];
        }
        const aliases: Params = {
            AnnaActivityWindmillSBaseActor: 'BGOBJ_Isd_OceanWindmillS_Base',
            AnnaActivityWindmillSWingModelObjectActor: 'BGOBJ_Isd_OceanWindmillS_Wing',
        };
        for (const a of actors) {
            const direct = aliases[a.Gyaml] ?? a.Gyaml.replace(/^Anna(?:Field|Object)_/, '');
            if (s.models[direct]) {
                add(direct, a);
                continue;
            }
            const binding = actorBinding(a.Gyaml);
            if (!binding.model) continue;
            add(binding.model, a, binding.clip);
            if (binding.transport) {
                const motion = railMotion(a, rails, paths);
                if (motion) {
                    if ((a.Dynamic?.AlwaysCallEffect ?? binding.wake) === 1) motion.effect = 'Pg_AlwaysCallEffect_Sea';
                    transportRoutes[a.Hash] = motion;
                }
            }
        }
        add('BGOBJ_Glf_GREEN' + id);
        add('Obj_Glf_Pin');
        for (let cover = 0; cover < 6; cover++) add('BGOBJ_Glf_Course' + id + '_HoleCover' + cover);
        const scene = 'AnnaGolfCourse' + id + 'Scene';
        const env = s.params('Parameter/AnnaSceneEnvSetParam/' + scene + '.anna__AnnaSceneEnvSetParam.bgyml');
        const lighting: Params = Object.fromEntries(
            Object.entries(env).filter(([k]) =>
                /^(MainLight|DistanceFog|Bloom|ProjShadow|BakeHemisphere|NoiseFog|ScatterFog|ScatterSun|AdHocExposure|AdHocFogType|AglSkyArbitraryColorZenith|VolumetricCloudIsEnable|ReflectionSkyEnvMap|OverwriteUnderSeaFixedColor|UnderSea.*FixedColor|OverwriteWaterFogScatterEnable|WaterFogScatter)/.test(
                    k
                )
            )
        );
        if (lighting.ReflectionSkyEnvMap) lighting.ReflectionSkyEnvMap = path.parse(lighting.ReflectionSkyEnvMap).name;
        const linked = (ref: string) => s.params(ref.replace(/^Work\//, '').replace(/\.gyml$/, '.bgyml'));
        const preset = linked(env.EnvSetName);
        const shadow = linked(preset.Shadow),
            prepass = linked(preset.ShadowPrePass);
        lighting.shadows = {
            splits: [0, 1, 2, 3].map(i => env['DynamicShadowCascadeDist' + i]),
            size: env.DynamicShadowResolution,
            slope: env.DynamicShadowPolygonScale,
            offset: env.DynamicShadowPolygonOffset,
            prepass,
        };
        lighting.ssao = {
            ...s.params('gsys/ModelSceneShadowParam/Default.gsys__ModelSceneShadowParam.bgyml').SSAO,
            ...shadow.SSAO,
        };
        lighting.ssao.IsEnable &&= env.SSAOIsEnable;
        lighting.hdr = linked(preset.HDRCompose);
        lighting.clouds = linked(preset.VolumetricCloud);
        lighting.sky = linked(preset.Sky);
        lighting.bloom = linked(preset.Bloom);
        lighting.colorCorrection = linked(preset.ColorCorrect);
        lighting.autoExposure = linked(preset.AutoExposure);
        lighting.reflections = linked(preset.ScreenSpaceReflection);
        lighting.dof = preset.DoF ? linked(preset.DoF) : {};
        lighting.dof.Enable &&= env.DOFIsEnable;
        lighting.exposure = preset.LocalExposure ? linked(preset.LocalExposure) : {};
        lighting.cloudBrightness = env.VolumetricCloudRenderBrightness;
        lighting.envMapSamplePos = env.EnvMapSamplePos;
        {
            const archive = unpack(romfs, 'Bake/Scene', scene + '.bkres.zs');
            const layers = readByml(archive.subarray(archive.readUInt32LE(12))).DataElements;
            const rects: Params = {};
            const hashes = new Set(
                Object.values(objects)
                    .flat()
                    .map(p => p[3])
            );
            const slots = new Set<number>();
            const toRect = (m: Params) => [
                m.TexcoordOffset.X,
                m.TexcoordOffset.Y,
                m.TexcoordScale.X,
                m.TexcoordScale.Y,
                m.TextureIndex,
            ];
            const indirect = new Map<string, Map<string, number[]>>(
                layers[1].ModelElements.map((e: Params) => [
                    e.Guid,
                    new Map(e.MaterialElements.map((m: Params) => [m.MaterialName, toRect(m)])),
                ])
            );
            for (const entry of layers[0].ModelElements) {
                if (!hashes.has(entry.Guid.split('_')[0])) continue;
                for (const mat of entry.MaterialElements) if (mat.TextureIndex >= 0) slots.add(mat.TextureIndex);
                rects[entry.Guid.split('_')[0]] = Object.fromEntries(
                    entry.MaterialElements.map((m: Params) => {
                        const rect = toRect(m),
                            gi = indirect.get(entry.Guid)?.get(m.MaterialName);
                        if (gi && gi[4] >= 0 && gi.some((v: number, i: number) => v !== rect[i])) {
                            slots.add(gi[4]);
                            rect.push(...gi);
                        }
                        return [m.MaterialName, rect];
                    })
                );
            }
            const atlases = Object.fromEntries([...slots].map(i => [i, layers.map((l: Params) => l.TextureNames[i])]));
            for (const textures of Object.values<string[]>(atlases))
                for (const texture of textures) atlasTextures.add(texture);
            json(path.join(dest, id + '.bake.json'), { rects, atlases });
        }
        const mini = s.params(
            'Parameter/AnnaGolfMiniMapCaptureParam/GolfCourse' + id + '.anna__AnnaGolfMiniMapCaptureParam.bgyml'
        );
        const greenMap = mini
            ? {
                  center: mini.GreenCameraAt,
                  width: mini.GreenTargetWidth,
                  height: mini.GreenTargetHeight,
                  bottom: mini.GreenContourBottom,
                  range: mini.GreenContourHeight,
                  surrounding: { center: mini.CameraAt, width: mini.TargetWidth, height: mini.TargetHeight },
              }
            : null;
        const fountains = actors.flatMap((a: Params) => {
            const key = a.Gyaml.match(/^AnnaGolfXLinkLocator(Fountain.*|Waterfall.*)$/)?.[1];
            return key
                ? [
                      {
                          hash: a.Hash,
                          key,
                          position: a.Translate ?? [0, 0, 0],
                          rotation: a.Rotate ?? [0, 0, 0],
                          scale: a.Scale ?? [1, 1, 1],
                      },
                  ]
                : [];
        });
        const boats = new Set(
            actors
                .filter((a: Params) => /AnnaObject_BGOBJ_Glf_(?:Kayak|SwanBoat)/.test(a.Gyaml))
                .map((a: Params) => a.Translate.join(','))
        );
        const spectators = actors.flatMap((a: Params) => {
            if (a.Gyaml === 'AnnaNpcSportsActor') {
                if (!boats.has(a.Translate.join(','))) return [];
            } else if (!/^AnnaNpcGolf(?:Move)?Human(?:GroundSit|Sleep|Sit)?Locator$/.test(a.Gyaml)) return [];
            const motion = a.Gyaml === 'AnnaNpcGolfMoveHumanLocator' ? railMotion(a, rails, paths) : null;
            return [
                {
                    hash: a.Hash,
                    kind: a.Gyaml,
                    dynamic: a.Dynamic ?? {},
                    ...motion,
                    position: a.Translate,
                    rotation: a.Rotate ?? [0, 0, 0],
                    scale: a.Scale ?? [1, 1, 1],
                },
            ];
        });
        const singleTeeActors = actors
            .filter((a: Params) => a.Dynamic?.HideSurvival === true)
            .map((a: Params) => a.Hash);
        const course: Course = {
            id,
            objects,
            lighting,
            greenMap,
            fountains,
            spectators,
            singleTeeActors,
            paths,
            par: golfField.HoleParams[i - 1].Par,
        };
        if (Object.keys(transportRoutes).length) course.transportRoutes = transportRoutes;
        golfPhysics(s, course, dest, actors);
        courses.push(course);
    }
    const levels = { ...modelLods };
    for (const name of [...controllers.keys()].sort()) {
        const { LodThresholds: distance, LodHeightThresholds: height } = readByml(controllers.get(name)!);
        if (distance?.length) levels[name] = { distance, height };
    }
    json(path.join(dest, 'lods.json'), levels);
    return { courses, files: used, modelAnimations, atlasTextures };
}
