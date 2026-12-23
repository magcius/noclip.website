import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { AnimationGraph } from './animation.js';
import {
    Course,
    floats,
    nameAt,
    Objects,
    Params,
    Placement,
    range,
    resource,
    rgb,
    Scene,
    stem,
    unpack,
    xyz,
} from './common.js';
import { People } from './people.js';
import { Random } from './random.js';
import { Surface } from './surface.js';

function lighting(s: Scene, env: Params, sea: string) {
    const preset = s.params(env.EnvSetName),
        shadow = s.params(preset.Shadow);
    const result: Params = {
        ...env,
        shadows: {
            splits: range(4, i => env['DynamicShadowCascadeDist' + i]),
            size: env.DynamicShadowResolution,
            slope: env.DynamicShadowPolygonScale,
            offset: env.DynamicShadowPolygonOffset,
            prepass: s.params(preset.ShadowPrePass),
        },
        ssao: { ...shadow.SSAO, IsEnable: !!(env.SSAOIsEnable && shadow.SSAO?.IsEnable) },
        sea: s.params(sea),
        envMapSamplePos: env.EnvMapSamplePos ?? null,
        cloudBrightness: env.VolumetricCloudRenderBrightness ?? null,
    };
    const projectors = (preset.EnvObj ?? [])
        .flatMap((group: string) => s.params(group).EnvObj ?? [])
        .filter((ref: string) => ref.includes('/ProjectorParam/'))
        .map((ref: string) => s.params(ref));
    for (const layer of shadow.ProjectionShadow ?? []) {
        const projector = projectors.find((p: Params) => p.Enable && p.Name === layer.ProjName);
        if (projector) {
            result.cloudProjector = projector;
            break;
        }
    }
    const fields = {
        hdr: 'HDRCompose',
        clouds: 'VolumetricCloud',
        sky: 'Sky',
        bloom: 'Bloom',
        colorCorrection: 'ColorCorrect',
        autoExposure: 'AutoExposure',
        reflections: 'ScreenSpaceReflection',
        dof: 'DoF',
        exposure: 'LocalExposure',
    };
    for (const [k, v] of Object.entries(fields)) result[k] = { ...s.params(preset[v]) };
    const sections = s.params(env.AdHocSectionLightSetMain).SectionLightDic ?? {};
    result.sectionLights = [null, ...[688654783, 4202774977, 559470682, 331175019].map(key => sections[key] ?? null)];
    result.dof.Enable = !!(env.DOFIsEnable && result.dof.Enable);
    result.ReflectionSkyEnvMap = stem(env.ReflectionSkyEnvMap ?? '');
    result.reflectionProbe =
        s.params(preset.EnvMapRuntime).SamplePoints?.find((p: Params) => p.Name === 'DynamicUpdate' && p.Enable) ??
        null;
    return result;
}

function visibilityModels(s: Scene, component: Params, info: Params) {
    function shape(c: Params, layer: string) {
        const controller = s.params(s.params(c.PhysicsRef).ControllerSetPath);
        for (const ref of controller.RigidBodySensorNamePathAry) {
            const sensor = s.params(ref.FilePath);
            if (sensor.LayerSensor === layer || sensor.SubLayerSensor === layer)
                return s.params(controller.ShapeNamePathAry.find((x: Params) => x.Name === sensor.ShapeName).FilePath);
        }
        throw new Error('Missing visibility sensor ' + layer);
    }
    const models = Object.fromEntries(info.SubModels.map((p: Params) => [p.SearchModelKey, p.FmdbName]));
    const camera = s.params('Actor/AnnaFlightCameraActor.engine__actor__ActorParam.bgyml').Components;
    const capsules = shape(component, 'ModelPartsVisible').Capsule.map((c: Params) => ({
        start: xyz(c.CenterA),
        end: xyz(c.CenterB),
        radius: c.Radius,
        offset: xyz(c.OffsetTranslation),
        rotation: xyz(c.OffsetRotation).map(a => (a * Math.PI) / 180),
    }));
    return {
        near: models.Near,
        far: models.Far,
        capsules,
        cameraRadius: shape(camera, 'CameraModelVisible').Sphere[0].Radius,
        fadeSeconds: s.params(component.AnnaActorModelDistanceVisibleComponentParam).CrossFadeTime ?? 0.25,
    };
}

function actorBlackboard(s: Scene, c: Params) {
    const board: Params = {};
    for (const ref of s.params(c.BlackboardRef).BlackboardParamTables ?? [])
        for (const values of Object.values(s.params(ref)))
            if (Array.isArray(values))
                for (const v of values) if (v?.BBKey) board[v.BBKey] = v.InitVal ?? v.InitValConverted;
    return board;
}

function spectatorDistances(a: Params, life: Params) {
    if (life.CalcRadius > 0 && !a.sharedAnchor)
        Object.assign(a, {
            detailRadius: life.CalcRadius,
            detailOverlap: life.CreateRadiusOffset ?? 0,
            detailMetric: life.CalcRadiusDistanceType ?? null,
        });
    if (life.DisplayRadiusDistanceType != null) a.displayDistanceType = life.DisplayRadiusDistanceType;
}

export function golfSpectators(s: Scene, courses: Course[]) {
    const kinds = new Set(courses.flatMap(course => course.spectators.map(a => a.kind)));
    for (const kind of [...kinds, 'AnnaNpcSpawnMoveManagerActor', 'AnnaNpcHumanSpawnActor']) s.register(kind);
    const settings = s.params('Scene/AnnaGolfOfficialScene.engine__scene__SceneParam.bgyml').Components;
    const people = new People(s, settings);
    const table = s.param('AnnaNpcSpawnMoveManagerComponentParam', 'Default').NpcSettings;
    const bindings = new Map(
        [...kinds].map(kind => {
            const c = s.params('Actor/' + kind + '.engine__actor__ActorParam.bgyml').Components;
            return [kind, { board: actorBlackboard(s, c), life: s.params(c.LifeConditionRef), npc: table[kind] ?? {} }];
        })
    );
    for (const course of courses) {
        for (const a of course.spectators) {
            const { board, life, npc } = bindings.get(a.kind)!;
            const params = { ...board, ...a.dynamic };
            delete a.dynamic;
            Object.assign(a, people.appearance(BigInt(a.hash), params, npc));
            if (params.MiiChangeAreaGroup) a.miiGroup = params.MiiChangeAreaGroup;
            if (a.kind === 'AnnaNpcSportsActor') {
                a.sharedAnchor = true;
                a.phase = 0;
            }
            spectatorDistances(a, life);
        }
    }
    return people.palettes;
}

function actorBinding(s: Scene, name: string, units: Params, npc: Params, impostor?: string) {
    const c = s.params('Actor/' + name + '.engine__actor__ActorParam.bgyml').Components ?? {};
    const info = units[npc.SearchModelKey] ?? s.params(c.ModelInfoRef);
    let model = info.FmdbName || name.replace(/^(AnnaField|AnnaObject)_/, '');
    if (!s.models[model]) model = null;
    const windmill = /^AnnaActivityWindmill([SL])(BaseActor|WingModelObjectActor)$/.exec(name);
    if (windmill) model = 'BGOBJ_Isd_OceanWindmill' + windmill[1] + (windmill[2] === 'BaseActor' ? '_Base' : '_Wing');
    const lod = s.params(npc.LodControllerComponentParam || c.AnnaLODControllerComponentParam);
    const life = s.params(c.LifeConditionRef),
        rule: Params = {};
    for (const key of [
        'DisplayRadius',
        'DisplayRadiusDistanceType',
        'LoadRadius',
        'LoadRadiusDistanceType',
        'UnloadRadiusOffset',
        'DeleteRadiusOffset',
        'CalcRadius',
        'CalcRadiusDistanceType',
        'CreateRadiusOffset',
    ])
        if (key in life) rule[key] = life[key];
    if (
        model &&
        c.AnnaActorModelDistanceVisibleComponentParam &&
        s.params(c.GymActorBehaviorComponentParam).BehaviorName === 'AnnaActorModelDistanceVisibleBehaviorComponent'
    ) {
        const pair = (rule.visibilityModels = visibilityModels(s, c, info));
        s.used.add(pair.near).add(pair.far);
    }
    if (lod.LodThresholds?.length)
        Object.assign(rule, {
            distance: lod.LodThresholds,
            height: lod.LodHeightThresholds ?? [],
            neverCull: lod.DisableInvisible ?? false,
            calcType: lod.CalcType ?? null,
        });
    if (model) {
        if (impostor) {
            rule.impostor = impostor;
            s.used.add(impostor);
        }
        const project =
            s.params(c.AnimationRef).AnimationResources?.[0]?.ModelProjectName ||
            npc.BakeSkeletalAnimArcName?.replace(/\.anim$/, '') ||
            info.ModelProjectName;
        if (project && existsSync(join(s.rom, 'Model', project + '.anim.bfres.zs'))) s.animations[model] = project;
        const clip = s.params(c.ASInfoRef).AutoPlaySkeletals?.[0];
        if (clip) rule.clip = clip.FileName;
    }
    if (npc.MaxSpawnNum) rule.maxSpawn = npc.MaxSpawnNum;
    const board = actorBlackboard(s, c);
    let graph: AnimationGraph | undefined;
    if (name.startsWith('AnnaNpcLivelinessAnimal') && c.ASRef) {
        const data = s.pack(name).get(resource(c.ASRef));
        if (data) graph = new AnimationGraph(data);
    }
    return { model, rule, npc, board, graph };
}

function flowers(s: Scene, settings: Params, objects: Objects, rules: Params) {
    const profile = settings.FlowerModel;
    const distance =
        profile.FlowerVisibleDistance ??
        s.param('AnnaSceneGrassComponentParam', 'AnnaIslandGrassCompornentParam_Far').FlowerModel.FlowerVisibleDistance;
    const model = (s.flowerModel = stem(profile.FlowerFmdb));
    s.used.add(model);
    for (const ref of settings.FlowerAreaList) {
        const area = s.params(ref);
        let vegetation = s.params(area.Vegetation);
        if (!Object.keys(vegetation).length) vegetation = s.param('AnnaFlowerVegetationParam', 'Default');
        const units: { actor: string; unit: Params }[] = [],
            weights: number[] = [];
        for (let i = 0; i < 3; i++) {
            if (!vegetation['Distribution' + i]) continue;
            const key = vegetation['Unit' + i],
                unit = s.params(key),
                actor = basename(key).split('.')[0] + 'FlowerPetal';
            rules[actor] = {
                DisplayRadius: distance,
                LoadRadius: distance,
                flowerTile: unit.TextureIndex ?? 0,
                flowerBend: unit.Bend,
                flowerDent: unit.Dent,
            };
            weights.push(vegetation['Distribution' + i]);
            units.push({ actor, unit });
        }
        const density = new Surface(s.rom, stem(area.DensityMap)),
            levels = density.linear();
        const grid = new Surface(s.rom, stem(area.HeightMap)).linear();
        const lo = area.MapBoundMin,
            hi = area.MapBoundMax;
        const dx = (hi.X - lo.X) / density.w,
            dz = (hi.Z - lo.Z) / density.h;
        const rng = new Random(area.DensityMap),
            radius = profile.FlowerScatterPointRadius ?? 1;
        const nx = Math.max(1, Math.round((3 * dx) / radius)),
            nz = Math.max(1, Math.round((3 * dz) / radius));
        function sample(u: number, v: number) {
            const x = Math.min(density.w - 1, Math.max(0, u - 0.5)),
                z = Math.min(density.h - 1, Math.max(0, v - 0.5));
            const offset = (row: number) => 2 * (row * density.w + Math.floor(x));
            const line = (p: number) =>
                (1 - (x % 1)) * grid.readUInt16LE(p) + (x % 1) * grid.readUInt16LE(p + (x < density.w - 1 ? 2 : 0));
            return (1 - (z % 1)) * line(offset(Math.floor(z))) + (z % 1) * line(offset(Math.ceil(z)));
        }
        for (let i = 0; i < levels.length; i++) {
            if (!levels[i]) continue;
            const row = Math.floor(i / density.w),
                col = i % density.w;
            for (let k = 0; k < nx * nz; k++) {
                if (rng.next() * 255 >= levels[i]) continue;
                const u = col + ((k % nx) + rng.next()) / nx,
                    v = row + (Math.floor(k / nx) + rng.next()) / nz;
                const { actor, unit } = units[rng.weighted(weights)];
                const origin = [
                    lo.X + u * dx,
                    area.HeightMapOffset + (sample(u, v) / 65535) * area.HeightMapScale,
                    lo.Z + v * dz,
                ];
                (objects[model] ??= []).push([
                    origin,
                    [0, rng.next() * 2 * Math.PI, 0],
                    [unit.Scale, unit.Height, unit.Scale],
                    [basename(ref), row, col, k].join('/'),
                    null,
                    false,
                    actor,
                ]);
            }
        }
    }
}

function lights(s: Scene, objects: Objects) {
    const rigs: Params = {};
    for (const model in objects) {
        if (!model.startsWith('Fld_Cmn_Light_')) continue;
        const spot = model.includes('_Spot'),
            kind = spot ? 'SpotLightRigParam' : 'PointLightRigParam';
        const info = s.params('gsys/' + kind + '/' + model + '.gsys__' + kind + '.bgyml');
        if (!info.Enable) continue;
        const data = unpack(s.models[model]),
            header = data.indexOf('FSKL');
        const bones: number[][][][] = [],
            matches = [];
        for (let i = 0; i < data.readUInt16LE(header + 56); i++) {
            const p = data.readUInt32LE(header + 16) + 88 * i;
            const name = nameAt(data, data.readUInt32LE(p)),
                parent = data.readInt16LE(p + 34);
            const transform = [
                floats(data, p + 76, 3),
                floats(data, p + 60, data.readUInt32LE(p + 44) & 0x1000 ? 3 : 4),
                floats(data, p + 48, 3),
            ];
            bones.push([...(bones[parent] ?? []), transform]);
            if (name.startsWith(info.BonePrefix)) matches.push(bones[i]);
        }
        if (!matches.length) throw new Error('Missing light bone ' + model);
        rigs[model] = {
            bones: matches,
            offset: xyz(info.Offset),
            color: rgb(info.Color),
            intensity: info.Intensity,
            radius: info.Radius,
            syncScale: info.IsSyncScale ?? false,
            damp: info.DampParam ?? 1,
            size: info.SpecularSize ?? 0.1,
        };
        if (spot)
            Object.assign(rigs[model], {
                direction: xyz(info.Direction ?? { Z: 1 }),
                inner: Math.cos(info.Angle / 2),
                outer: Math.cos((info.Angle + info.AnglePenumbra) / 2),
                coneDamp: info.AngleDamp,
            });
    }
    return rigs;
}

export function extractIsland(s: Scene, period: string): Course {
    const scene = s.params(
        'Scene/AnnaFlightIslandFreeMode' + period + '00Scene.engine__scene__SceneParam.bgyml'
    ).Components;
    const settings = s.params(scene.GameParameterTableRef).Components;
    const layout = s.params(settings.AnnaActivityAdditionalLoadBancParam);
    const start = s.params(settings.AnnaActivityLoadMultiPlayBancParam).Banc1P;
    const stages = [scene.StartupMap, layout.CmnRootBanc, layout.GameRootBanc, start].map(ref => s.banc(ref));
    const actors = new Map<string, Params>(),
        rails = new Map<string, Params>();
    for (const stage of stages) {
        for (const a of stage.Actors ?? []) actors.set(a.Hash, a);
        for (const r of stage.Rails ?? []) rails.set(r.Hash, r);
    }
    const names = new Set<string>([...actors.values()].map(a => a.Gyaml));
    for (const key of [...new Set([...names, 'AnnaNpcSpawnMoveManagerActor', 'AnnaNpcHumanSpawnActor'])].sort())
        s.register(key);
    const table = s.param('AnnaNpcSpawnMoveManagerComponentParam', 'Default'),
        npcs = { ...table.DynamicNpcSettings, ...table.NpcSettings };
    const people = new People(s, scene),
        units = s.param('AnnaModelUnitComponentParam', 'Default').ModelUnitEntries;
    s.used.add(units.NpcHumanFarAnm.FmdbName);
    const impostors = Object.fromEntries(
        s
            .param('ImpostorResourceListParam', 'Default')
            .ImpostorList.map((p: Params) => [p.ActorNameBase, stem(p.FmdbPath)])
    );
    const windmills: Params = {};
    for (const size of ['S', 'L']) {
        const rotation = s.param(
            'AnnaActivityWindmillModelObjectActorParam',
            'AnnaActivityWindmill' + size + 'ModelObjectManagerActor'
        );
        if (rotation.IsRotateEnabled) windmills['BGOBJ_Isd_OceanWindmill' + size + '_Wing'] = rotation.RotateRps;
    }
    s.register('AnnaFlightCameraActor');
    const bindings = Object.fromEntries(
        [...names].map(n => [n, actorBinding(s, n, units, npcs[n] ?? {}, impostors[n])])
    );
    const objects: Objects = {},
        rules: Params = {},
        farPlacements: Params = {},
        paths: Params = {},
        transportRoutes: Params = {};
    const spectators: Params[] = [],
        fountains = [],
        volumes = [],
        visual = new Set<string>(),
        mounted = new Set<string>();
    for (const a of actors.values())
        if (a.Gyaml.includes('Follow') && a.Gyaml.includes('Human'))
            for (const link of a.Links ?? []) mounted.add(link.Dst);
    const volumeProfiles = s.params(settings.AnnaPostProcessVolumeSceneSettingParam).DataDictionary;
    for (const [hash, a] of actors) {
        const kind = a.Gyaml,
            { model, rule, npc, board, graph } = bindings[kind];
        const position = a.Translate ?? [0, 0, 0],
            rotation = a.Rotate ?? [0, 0, 0],
            scale = a.Scale ?? [1, 1, 1];
        const anchor = { position, rotation, scale, kind, display: rule.DisplayRadius ?? -1 };
        if (kind.includes('PostProcessVolume')) {
            for (const box of s.params('Phive/ShapeParam/' + kind + '.phive__ShapeParam.bgyml').Box ?? []) {
                const profile = box.MaterialPresets?.find((p: string) => p in volumeProfiles);
                if (profile)
                    volumes.push({
                        profile,
                        position,
                        rotation,
                        scale,
                        center: xyz(box.Center),
                        half: xyz(box.HalfExtents),
                    });
            }
        }
        const dynamic = { ...board, ...a.Dynamic };
        if (dynamic.IsSeqDispGame === false || kind.endsWith('ModelObjectManagerActor')) continue;
        if (npc.ModelObjectName === 'AnnaNpcVisibleManagerModelObject') {
            for (let slot = 1; slot <= 4; slot++) {
                if (!dynamic['HumanBehaviourType' + slot]) continue;
                const player = { ...dynamic };
                for (const field of ['BehaviourType', 'Age', 'Gender', 'HumanModelType', 'HumanModelKind'])
                    player[field] = dynamic['Human' + field + slot];
                const look = people.appearance(BigInt(hash) * 5n + BigInt(slot), player, npc);
                spectators.push({
                    hash: hash + ':' + slot,
                    ...look,
                    phase: 0,
                    pose: 'Stand',
                    sharedAnchor: true,
                    ...anchor,
                    parent: null,
                });
            }
            continue;
        }
        let motion: Params | undefined;
        const path = a.Rails?.[0]?.Dst,
            rail = rails.get(path);
        if (rail && rail.Points.length > 1) {
            const points: Params[] = rail.Points;
            paths[path] ??= {
                closed: rail.IsClosed ?? false,
                points: points.map(p => p.Translate),
                distances: points.map(p => p.NextDistance ?? 0),
                handles: points.map(p => [p.Control0 ?? null, p.Control1 ?? null]),
            };
            motion = {
                path,
                start: dynamic.RailMoveStartPos || 0,
                speed: dynamic.MoveSpeed || 1,
                roundTrip: !!dynamic.IsRoundTripRail,
            };
            if (npc.ModelObjectName === 'AnnaNpcTransportModelObject') {
                const offset = Array.isArray(dynamic.OffsetPos) ? dynamic.OffsetPos : xyz(dynamic.OffsetPos);
                if (offset.some(Boolean)) motion.offsetPos = offset;
                const wake = ['', 'LargeShip', 'MediumShip', 'MarineBike', 'Kayak'][dynamic.AlwaysCallEffect];
                if (wake) motion.effect = wake;
            }
        }
        if (npc.SearchModelKey?.startsWith('NpcHuman') || kind === 'AnnaLinkFollowNpcActorHumanLocator') {
            const parent = a.Links?.find((l: Params) => kind.includes('Follow') && actors.has(l.Dst))?.Dst ?? null;
            const pose = motion
                ? 'Walk'
                : kind.includes('GroundSit')
                  ? 'GroundSit'
                  : kind.includes('Sit')
                    ? 'Sit'
                    : 'Stand';
            spectators.push({
                hash,
                ...people.appearance(BigInt(hash), dynamic, npc),
                pose,
                ...anchor,
                parent,
                limit: npc.MaxSpawnNum ?? null,
                ...motion,
            });
            continue;
        }
        if (/X[lL]inkLocator/.test(kind))
            fountains.push({ key: kind, hash, position, rotation, scale, display: anchor.display });
        if (!model) {
            s.missing.add(kind);
            continue;
        }
        if (
            npc.ActorNameParam?.ActorName === 'AnnaNpcMoveHumanSpawnMoveActor' &&
            npc.ModelObjectName === 'AnnaNpcTransportModelObject' &&
            !mounted.has(hash) &&
            'BehaviourType' in dynamic
        )
            spectators.push({
                hash: hash + ':rider',
                ...people.appearance(BigInt(hash), dynamic, {}),
                pose: 'Sit',
                sharedAnchor: true,
                ...anchor,
                parent: hash,
            });
        s.used.add(model);
        visual.add(hash);
        rules[kind] = rule;
        const placement: Placement = [position, rotation, scale, hash, rule.clip ?? null, false, kind];
        if (graph) {
            rule.ambientClips = [];
            placement[4] = graph.resolve(0, 0, 0, new Random(BigInt(hash)), 'Wait', rule.ambientClips).clip;
            rule.ambientPhase = true;
        }
        if ('ModelColor' in dynamic) {
            const h = BigInt(hash);
            placement.push(dynamic.ModelColor === 100 ? Number((h ^ (h >> 32n)) & 0x7fffffffn) : dynamic.ModelColor);
        }
        (objects[model] ??= []).push(placement);
        if (motion) {
            transportRoutes[hash] = motion;
            const count = Math.min(dynamic.BallCount ?? 0, 20);
            if (count && 'BallDistInterval' in dynamic) {
                const locator = 'AnnaNpcBall0' + (Math.min(3, Math.max(0, dynamic.BallColor ?? 0)) + 1) + 'Locator';
                const ball = npcs[locator],
                    ballModel = units[ball.SearchModelKey].FmdbName,
                    lod = s.params(ball.LodControllerComponentParam);
                s.used.add(ballModel);
                rules[locator] = {
                    distance: lod.LodThresholds ?? [],
                    height: lod.LodHeightThresholds ?? [],
                    calcType: lod.CalcType ?? null,
                    DisplayRadius: anchor.display,
                    maxSpawn: ball.MaxSpawnNum,
                };
                for (let i = 0; i < count; i++) {
                    const child = hash + ':ball:' + i;
                    (objects[ballModel] ??= []).push([
                        position,
                        rotation,
                        xyz(ball.Scale),
                        child,
                        null,
                        false,
                        locator,
                    ]);
                    transportRoutes[child] = {
                        path,
                        start: motion.start,
                        speed: motion.speed,
                        roundTrip: motion.roundTrip,
                        offset: -(i + 1) * dynamic.BallDistInterval,
                    };
                }
            }
        }
        for (const link of a.Links ?? []) {
            const far = actors.get(link.Dst)?.Gyaml;
            if (
                far?.endsWith('_FarModel') &&
                !kind.endsWith('_FarModel') &&
                bindings[far].model &&
                rule.DisplayRadius > 0
            )
                farPlacements[link.Dst] = {
                    origin: position,
                    radius: rule.DisplayRadius,
                    near: hash,
                    distanceType: rule.DisplayRadiusDistanceType ?? null,
                };
        }
    }
    for (const a of spectators) {
        const life = bindings[a.kind].rule;
        spectatorDistances(a, life);
        if (a.sharedAnchor) {
            const sport = ['Tennis', 'Pingpong', 'Basketball', 'Volleyball', 'Boxing', 'Thumbwar'].find(k =>
                a.clip?.toLowerCase().startsWith(k.toLowerCase())
            );
            if (sport) {
                const ext = s.param('AnnaNpcBoundsExtensionParam', sport);
                if ('OverwriteRadius' in ext) {
                    a.cullRadius = ext.OverwriteRadius;
                    if (ext.TransOffset) a.cullOffset = xyz(ext.TransOffset);
                }
            }
        }
        if (a.parent && visual.has(a.parent)) {
            const parent = actors.get(a.parent)!;
            a.attachPosition = parent.Translate ?? [0, 0, 0];
            a.attachRotation = parent.Rotate ?? [0, 0, 0];
        }
    }
    const entry = stages.at(-1)!.Actors.find((a: Params) => a.Gyaml === 'AnnaActivityStartPositionLocator');
    const camera = s.param('AnnaFlightCameraActorMoveSubComponentParam', 'AnnaFlightCameraActor');
    const grass = s.params(scene.AnnaSceneGrassComponentParam);
    flowers(s, grass, objects, rules);
    const config = s.params('gsys/ModelSceneConfigParam/Default.gsys__ModelSceneConfigParam.bgyml');
    return {
        id: 'wuhu',
        modelScene: { ZPrePass: config.ZPrePass ?? false },
        objects,
        rules,
        farPlacements,
        paths,
        transportRoutes,
        spectators,
        peopleColors: people.palettes,
        fountains,
        lighting: lighting(s, s.params(scene.AnnaSceneEnvSetParam), settings.AnnaSeaParam),
        windmills,
        projection: s.params(settings.AnnaCommonSceneProjectionParam),

        cameraStart: {
            position: entry.Translate,
            rotation: entry.Rotate,
            fov: camera.Fovy,
            eye: xyz(camera.Pos),
            at: xyz(camera.At),
        },
        volumes,
        volumeProfiles,
        npcLod: s.param('AnnaLODControllerComponentParam', 'ChrNpcHuman').LodThresholds,
        grass: grass.BladeModel,
        sourceStages: stages.map(stage => stage.FilePath),
        localLightRigs: lights(s, objects),
    };
}
