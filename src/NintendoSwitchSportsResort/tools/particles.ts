import type { Context, Params } from './common.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readByml } from './byml.js';

export function openParticleArchive(ctx: Context, work: string) {
    const { particles: b, converter } = ctx,
        root = readByml(b),
        start = b.indexOf('VFXB', root.PtclBin.byteOffset - b.byteOffset);
    if (start < 0 || b.readUInt16LE(start + 10) !== 54) throw Error('Unsupported particle archive');
    const modelSection = b.indexOf('G3PR', start),
        fres = modelSection + b.readUInt32LE(modelSection + 20);
    const modelFile = path.join(work, 'effect.bfres');
    fs.writeFileSync(modelFile, b.subarray(fres, fres + b.readUInt32LE(fres + 28)));
    const names = execFileSync('dotnet', [converter, modelFile, '--list'], { encoding: 'utf8' }).trim().split(/\r?\n/);
    const ids = b.indexOf('G3NT', modelSection) + 32;
    const models = new Map(names.map((name, i) => [b.readUInt32LE(ids + i * 24), name]));
    const textures = new Map(root.Textures.map((t: { name: string; guid: string }) => [t.guid, t.name]));
    const geometry: Params = {};
    function addModel(model: string | null) {
        if (model && !geometry[model]) {
            const target = path.join(work, 'primitive');
            execFileSync('dotnet', [converter, modelFile, target, '--model', model]);
            const [m] = JSON.parse(fs.readFileSync(target + '.json', 'utf8')),
                buf = fs.readFileSync(target + '.bin');
            const indices = m.offset + m.vertices * 12,
                uv = indices + m.indices * 4;
            geometry[model] = {
                position: Array.from({ length: m.vertices * 3 }, (_, n) => buf.readFloatLE(m.offset + n * 4)),
                index: Array.from({ length: m.indices }, (_, n) => buf.readUInt32LE(indices + n * 4)),
                uv: Array.from({ length: m.vertices * 2 }, (_, n) => buf.readFloatLE(uv + n * 4)),
            };
            if (m.normals >= 0)
                geometry[model].normal = Array.from({ length: m.vertices * 3 }, (_, n) =>
                    buf.readFloatLE(m.normals + n * 4)
                );
            if (m.vertexColor >= 0)
                geometry[model].color = Array.from({ length: m.vertices * 4 }, (_, n) =>
                    buf.readFloatLE(m.vertexColor + n * 4)
                );
        }
    }
    return { b, start, models, textures, geometry, addModel };
}
