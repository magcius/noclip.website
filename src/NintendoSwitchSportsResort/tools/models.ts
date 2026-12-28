import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { clips, compensated, visibility } from './animation.js';
import { Context, dir, json, Params, read, save, Scene, temporary, unpack, words } from './common.js';

export function batch(ctx: Context, work: string, type: 'images' | 'batch', requests: unknown[]) {
    if (!requests.length) return;
    const file = join(work, type + '.json');
    json(file, requests);
    execFileSync('dotnet', [ctx.converter, '--' + type, file, String(ctx.jobs)], { stdio: 'inherit' });
}

export function loadMesh(dest: string, name: string) {
    const data = gunzipSync(readFileSync(join(dest, 'models', name + '.mesh.gz')));
    const length = data.readUInt32LE(0);
    return {
        header: JSON.parse(data.toString('utf8', 4, 4 + length)) as Params,
        binary: data.subarray((length + 7) & ~3),
    };
}

export function packMesh(dest: string, name: string, header: Params, binary: Buffer) {
    const data = Buffer.from(JSON.stringify(header));
    save(
        join(dest, 'models', name + '.mesh.gz'),
        gzipSync(Buffer.concat([words(data.length), data, Buffer.alloc(-data.length & 3), binary]), { level: 3 })
    );
}

function bounds(shapes: Params[], blob: Buffer, flower: boolean) {
    const min = [Infinity, Infinity, Infinity],
        max = [-Infinity, -Infinity, -Infinity];
    for (const shape of shapes) {
        if (!shape.vertices) continue;
        const pos = new Float32Array(blob.buffer, blob.byteOffset + shape.offset, shape.vertices * 3);
        if (flower) {
            const lo = [Infinity, Infinity, Infinity],
                hi = [-Infinity, -Infinity, -Infinity];
            pos.forEach((v, i) => {
                lo[i % 3] = Math.min(lo[i % 3], v);
                hi[i % 3] = Math.max(hi[i % 3], v);
            });
            const center = [(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2];
            for (let i = 0; i < pos.length; i++) {
                pos[i] -= center[i % 3];
                if (i % 3 === 1) pos[i] /= hi[1] - lo[1];
            }
        }
        for (let i = 0; i < pos.length; i++) {
            min[i % 3] = Math.min(min[i % 3], pos[i]);
            max[i % 3] = Math.max(max[i % 3], pos[i]);
        }
    }
    return Number.isFinite(min[0])
        ? [min, max]
        : [
              [0, 0, 0],
              [0, 0, 0],
          ];
}

export function exportModels(
    ctx: Context,
    models: Record<string, string>,
    animations: Record<string, string>,
    dest: string,
    scene?: Scene
) {
    const catalog: Params = {};
    const names = Object.keys(models).sort();
    if (scene) dir(dest, 'models');
    const step = Math.max(16, 4 * ctx.jobs);
    for (let start = 0; start < names.length; start += step)
        temporary(ctx.cache, work => {
            const entries = names.slice(start, start + step).map(name => {
                const file = models[name],
                    source = join(work, name + '.bfres'),
                    prefix = join(scene ? work : dest, name);
                writeFileSync(source, unpack(file));
                const project =
                    animations[name] ||
                    (!scene && (name.startsWith('BGOBJ_') || name === 'Obj_Glf_Pin')
                        ? file.split(/[\\/]/).at(-1)!.split('.')[0]
                        : null);
                const ref = join(ctx.rom, 'Model', project + '.anim.bfres.zs');
                const args = [source, prefix];
                const anim = project && existsSync(ref) ? unpack(ref) : undefined;
                if (anim && (!scene || anim.includes('FSKA'))) {
                    args.push(source + '.anim');
                    writeFileSync(args[2], anim);
                } else if (scene && name.startsWith('Npc_Integration')) args.push('rig');
                return { name, prefix, source, args, anim };
            });
            batch(
                ctx,
                work,
                'batch',
                entries.map(e => e.args)
            );
            for (const { name, prefix, source, anim } of entries) {
                const shapes = read<Params[]>(prefix + '.json'),
                    path = prefix + '.rig.json';
                const rig = existsSync(path) ? read(path) : null;
                if (rig) {
                    const bones = rig.bones.map((b: Params) => b.name);
                    const model = readFileSync(source);
                    rig.mayaCompensated = compensated(model, bones);
                    rig.clips = clips(model, bones);
                    if (anim) {
                        rig.clips.push(...clips(anim, bones));
                        const states = visibility(anim, new Set(shapes.map(s => s.name.split('__')[0])));
                        if (Object.keys(states).length) rig.visibility = states;
                    }
                    if (!scene) {
                        if (!rig.clips.length) throw new Error('No matching tracks for ' + name);
                        json(path, rig);
                    }
                }
                if (scene) {
                    const binary = readFileSync(prefix + '.bin');
                    const box = bounds(shapes, binary, name === scene.flowerModel);
                    packMesh(dest, name, { meshes: shapes, bounds: box, rig }, binary);
                    catalog[name] = { bounds: box, textures: [...new Set(shapes.flatMap(s => s.refs))].sort() };
                } else catalog[name] = shapes;
            }
            if (start % (step * 5) === 0) console.log('Models', start + entries.length, '/', names.length);
        });
    return catalog;
}
