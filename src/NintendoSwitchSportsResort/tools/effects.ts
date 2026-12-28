import { flightEmitters } from './flight-effects.js';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import CRC32 from 'crc-32';
import { AnimationGraph } from './animation.js';
import { readByml } from './byml.js';
import { Context, Course, cstr, dir, json, Params, range, read, Scene } from './common.js';

function bindings(data: Buffer, actors: string[], switches: Params, animation = false) {
    const u = (at: number) => data.readUInt32LE(at),
        h = (at: number) => data.readUInt16LE(at);
    const string = (n: number) => cstr(data, u(88) + n);
    const count = u(72),
        table = (96 + 4 * count + 7) & ~7,
        defines = table + 8 * count;
    const assets = defines + u(defines),
        direct = u(32) + 8 * (u(40) + u(44));
    const users = new Map(range(count, i => [u(96 + i * 4), u(table + i * 8)] as const));
    const fixed: Params = { CommonSports: 'フライト', ...switches };
    const result: Params = {};
    function parameters(at: number, size: number) {
        const params: Params = {};
        let offset = at + size;
        for (let k = 0; k < size * 8; k++)
            if (data[at + (k >> 3)] & (1 << k % 8)) {
                params[k] = u(offset) & 0xffffff;
                offset += 4;
            }
        return params;
    }
    const value = (p: Params, key: number, fallback = 0) =>
        key in p ? data.readFloatLE(direct + 4 * p[key]) : fallback;
    for (const actor of actors.sort()) {
        const user = users.get(CRC32.str(actor) >>> 0);
        if (!user) throw new Error('Missing ELink actor ' + actor);
        const size = u(user + 8),
            calls = user + ((56 + 8 * h(user + 4) + 2 * size + 3) & ~3),
            containers = calls + size * 48;
        function resolve(i: number): Params | null {
            const p = calls + 48 * i,
                offset = u(p + 32);
            if (h(p + 8) === 65535) {
                const node = containers + offset,
                    driver = fixed[string(u(node + 16))];
                for (let j = u(node + 4); j <= u(node + 8); j++) {
                    const test = u(calls + 48 * j + 40);
                    if (test === 0xffffffff) return resolve(j);
                    const pos = test + u(80),
                        expected = string(u(pos + 16)),
                        op = data[pos + 5];
                    if ((op === 0 && driver === expected) || (op === 5 && driver !== expected)) return resolve(j);
                }
                return null;
            }
            const params = parameters(assets + offset, 8),
                set = string(params[1]);
            if (set === '@Blank') return null;
            return {
                set,
                translationOnly: 10 in params && u(direct + 4 * params[10]) === 4,
                offset: range(3, j => value(params, 14 + j)),
                rotate: range(3, j => value(params, 17 + j)),
            };
        }
        if (!animation) {
            for (let i = 0; i < size; i++) {
                if (u(calls + 48 * i + 16) !== 0xffffffff) continue;
                const event = resolve(i);
                if (!event) continue;
                if (result[actor]) throw new Error('Multiple ELink roots for ' + actor);
                result[actor] = event;
            }
            continue;
        }
        const actions = user + u(user + 48) + 16 * u(user + 20),
            triggers = actions + 16 * u(user + 24);
        const clips: Params = {};
        for (let i = 0; i < u(user + 24); i++) {
            const action = actions + 16 * i,
                entries = [];
            for (let j = u(action + 8); j <= u(action + 12); j++) {
                const trigger = triggers + j * 40,
                    call = u(trigger + 8) / 48,
                    event = resolve(call);
                if (!event) continue;
                const params = parameters(assets + u(calls + 48 * call + 32), 8);
                if (12 in params) event.bone = string(params[12]);
                const override = u(trigger + 32);
                if (override !== 0xffffffff) {
                    const p = parameters(u(24) + override, 4);
                    event.scale = value(p, 2, 1);
                    for (const [k, start] of [
                        ['offset', 3],
                        ['rotate', 6],
                    ] as const)
                        event[k] = range(3, i => value(p, start + i, event[k][i]));
                }
                entries.push({ frame: u(trigger + 16), ...event });
            }
            clips[string(u(action))] = entries.sort((a, b) => a.frame - b.frame);
        }
        result[actor] = clips;
    }
    return result;
}

export function effects(ctx: Context, s: Scene, level: Course, dest: string, period: string) {
    const data = ctx.effectLinks,
        zone = { TimeZone: period[0].toUpperCase() + period.slice(1) };
    const links = bindings(data, [...new Set<string>(level.fountains.map((a: Params) => a.key))], zone);
    const manager = 'AnnaNpcSpawnMoveManagerActor';
    for (const wake of new Set((Object.values(level.transportRoutes) as Params[]).map(r => r.effect).filter(Boolean)))
        links[wake] = bindings(data, [manager], { ...zone, AlwaysCallEffect: wake })[manager];
    const actors: Params = {};
    const icons = s.banc('Work/Banc/Scene/Prefab/AnnaFlightMainGameSpotIconPrefab.bcett.json').Actors;
    for (const actor of ['AnnaSpotReactionWhaleActor', 'AnnaSpotReactionDolpinActor']) {
        if (!Object.values(level.objects).some(group => group.some(p => p[6] === actor))) continue;
        const pack = s.pack(actor),
            clips = bindings(data, [actor], zone, true)[actor];
        const graph = new AnimationGraph(pack.get('AS/' + actor + '.root.asb')!);
        const commands: Params = {},
            placements: Params = {},
            groups: Params = {},
            spots: Params = {};
        for (const command of graph.commands.keys()) {
            const action = graph.resolve(0, 0, 0, undefined, command);
            commands[command] = action.sequence?.map((part: Params) => part.clip) ?? action.clip;
        }
        const info = [...pack].find(([key]) => key.startsWith('Parameter/AnnaActivitySpotReactionActorParam/'))!;
        for (const source of level.sourceStages)
            for (const a of s.banc(source).Actors ?? []) {
                if (a.Gyaml !== actor) continue;
                placements[a.Hash] = a.Dynamic.SpotReaction;
                if (a.Dynamic.IsGroup) groups[a.Hash] = a.Dynamic.GroupID;
            }
        for (const icon of icons) {
            const group = icon.Dynamic?.SpotReaction;
            if (!Object.values(placements).includes(group)) continue;
            const sensor = readByml(
                s.pack(icon.Gyaml).get('Phive/ShapeParam/AnnaFlightCollectibleSpotIconActor.phive__ShapeParam.bgyml')
            );
            spots[group] = { position: icon.Translate, radius: sensor.Sphere[0].Radius, id: icon.Dynamic.SpotIconId };
        }
        actors[actor] = { commands, clips, profile: readByml(info[1]).Infos[1], placements, spots };
        if (Object.keys(groups).length) actors[actor].groups = groups;
    }
    const work = dir(ctx.cache, 'effects');
    const result = flightEmitters(ctx, work, links, actors);
    const file = join(work, 'vertices.json'),
        path = join(dest, 'actor-effects-v3.json');
    execFileSync('dotnet', [ctx.materials, '--vat', join(work, 'effect.bfres'), file], { stdio: 'inherit' });
    const attrs = read(file);
    for (const model in attrs)
        if (result.geometry[model] && attrs[model]._u1)
            result.geometry[model].vatRow = attrs[model]._u1.map((v: number[]) => v[0]);
    json(path, result);
}
