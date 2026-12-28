import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AnimationGraph, clips, visibility } from './animation.js';
import { dir, json, Params, rgb, Scene, unpack } from './common.js';
import { Random } from './random.js';

export function miiFiles(rom: string) {
    return readdirSync(join(rom, 'Mii'))
        .filter(n => /^MiiCharInfo.*\.dat$/.test(n))
        .sort()
        .map(n => readFileSync(join(rom, 'Mii', n)));
}

function humanGraph(scene: Scene) {
    return new AnimationGraph(scene.pack('AnnaNpcHumanSpawnActor').get('AS/AnnaNpcActor.root.asb')!);
}

export class People {
    private graph: AnimationGraph;
    private ages: number[];
    readonly palettes: Record<string, number[][]> = {};
    private families: Record<string, string[]> = {};
    private outfits: string[];
    constructor(
        private scene: Scene,
        settings: Params
    ) {
        this.graph = humanGraph(scene);
        this.ages = scene.params(settings.AnnaSceneNpcComponentParam).AppearAgeRatio;
        for (const key of ['Hair', 'Skin', 'Variation'])
            this.palettes[key.toLowerCase()] = scene
                .param('AnnaNpc' + key + 'ColorParam', 'Npc' + key + 'Color')
                .Color.map(rgb);
        const names = Object.keys(scene.models)
            .filter(n => n.startsWith('Npc_Integration'))
            .sort();
        for (const name of names)
            if (!name.startsWith('Npc_IntegrationMii')) (this.families[name.slice(0, -2)] ??= []).push(name);
        this.outfits = ['Young', 'Middle', 'Old', 'Swiming', 'Trekking', 'Mrb'].flatMap(family =>
            ['Male', 'Female'].flatMap(gender => this.families['Npc_Integration' + family + gender])
        );
        this.outfits.push(...names.filter(n => n.startsWith('Npc_IntegrationMii')));
    }

    appearance(id: bigint, board: Params, npc: Params): Params {
        const far = { farClip: npc.BakeSkeletalAnimPrefix ?? 'FarAnm', farFrame: board.BakeSkeletalAnimeFrame ?? 0 };
        if (board.MiiId >= 0 || board.MiiChangeAreaGroup)
            return {
                ...far,
                profile: board.MiiId >= 0 ? board.MiiId % 25 : Number(id % 25n),
                style: Number((id / 25n) % 3n),
                behaviour: board.BehaviourType,
            };
        const rng = new Random(id);
        const gender = board.Gender === 2 ? rng.indexOfChoice(2) : board.Gender;
        const age = board.Age === 3 ? rng.weighted(this.ages) : board.Age;
        const family = [['Young', 'Middle', 'Old'][age], 'Swiming', 'Trekking', 'Mrb'][board.HumanModelType];
        const models = this.families['Npc_Integration' + family + ['Male', 'Female'][gender]];
        const body =
            models.find(n => Number(n.slice(-2)) === board.HumanModelKind) ?? models[rng.indexOfChoice(models.length)];
        this.scene.used.add(body);
        const colors = ['Hair', 'Skin', 'Variation'].map(key => {
            const value = board[key + 'Color'];
            return value === 100 ? rng.indexOfChoice(this.palettes[key.toLowerCase()].length) : value;
        });
        const motion = this.graph.resolve(board.BehaviourType, gender, age, rng);
        const idle = this.graph.resolve(board.BehaviourType, gender, age);
        if (!isDeepStrictEqual(idle, motion)) motion.idle = idle;
        return { ...far, body, farOutfit: this.outfits.indexOf(body), colors, phase: rng.next(), ...motion };
    }
}

export function exportPeople(scene: Scene, actors: Params[], dest: string) {
    const genders = miiFiles(scene.rom).map(b => b[40]);
    const graph = humanGraph(scene),
        folder = dir(dest, 'people');
    for (const a of actors) {
        if (a.profile === undefined) continue;
        const gender = genders[a.profile],
            rng = new Random(BigInt(a.hash.split(':')[0]));
        a.phase = rng.next();
        Object.assign(a, graph.resolve(a.behaviour, gender, 0, rng));
        const idle = graph.resolve(a.behaviour, gender, 0);
        if (a.clip !== idle.clip) a.idle = idle;
        delete a.behaviour;
    }
    const motions = actors.flatMap(a => [a, ...(a.idle ? [a.idle] : []), ...(a.sequence ?? [])]);
    const wanted = new Set<string>(motions.map(a => a.clip)),
        visible = new Set<string>(motions.map(a => a.vis).filter(Boolean));
    const states: Params = {},
        lengths: Params = {};
    scene.register('AnnaNpcHumanSpawnActor');
    const params = scene.params('Component/AnimationParam/AnnaNpcActor.engine__component__AnimationParam.bgyml');
    for (const arc of params.AnimationResources) {
        const data = unpack(scene.rom, 'Model', arc.ModelProjectName + '.anim.bfres.zs');
        Object.assign(states, visibility(data, visible, true));
        for (const clip of clips(data, null, wanted)) {
            lengths[clip.name] = { duration: clip.frames / 60, loop: clip.loop };
            json(join(folder, clip.name + '.json.gz'), clip);
            wanted.delete(clip.name);
        }
    }
    if (wanted.size || [...visible].some(key => !states[key])) throw new Error('Missing NPC animation ' + [...wanted]);
    json(join(folder, 'visibility.json'), states);
    for (const a of actors) {
        if (a.sequence) {
            for (const step of a.sequence) step.duration = lengths[step.clip].duration;
            delete a.idle;
        } else if (a.idle) {
            if (lengths[a.clip].loop || !lengths[a.idle.clip].loop) delete a.idle;
            else a.durations = [lengths[a.clip].duration, lengths[a.idle.clip].duration];
        }
    }
}
