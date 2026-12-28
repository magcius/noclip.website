import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { Context, dir, find, temporary, tools, unpack } from './common.js';
import { flight } from './flight.js';
import { golf } from './golf.js';
import { miis } from './miis.js';

const outputBase = resolve(tools, '../../../data/NintendoSwitchSportsResort');
const inputBase = outputBase + '_raw';

function build(cache: string, folder: string, name: string) {
    const output = join(cache, folder);
    execFileSync(
        'dotnet',
        [
            'build',
            join(tools, folder, name + '.csproj'),
            '-c',
            'Release',
            '--nologo',
            '-v:q',
            '--artifacts-path',
            join(cache, 'build'),
            '-o',
            output,
        ],
        {
            stdio: 'inherit',
        }
    );
    return join(output, name + '.dll');
}

function main() {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            'mii-resources': { type: 'string' },
            output: { type: 'string' },
            cache: { type: 'string' },
            jobs: { type: 'string' },
            help: { type: 'boolean', short: 'h' },
        },
    });
    if (values.help) {
        console.log(
            [
                'pnpm run build:NintendoSwitchSportsResort [romfs] [options]',
                'Reads data/NintendoSwitchSportsResort_raw/romfs by default.',
                'Requires .NET 9 SDK and nvdisasm on PATH or set NVDISASM to its executable.',
                '  --mii-resources DIR  ShapeHigh.dat and NXTextureMidLinear.dat for the first export',
                '                       (defaults to data/NintendoSwitchSportsResort_raw/mii-resources)',
                '  --output DIR         Output directory (default data/NintendoSwitchSportsResort)',
                '  --cache DIR          Parent directory for temporary conversion files',
                '  --jobs N             Concurrent texture conversions (default 5)',
            ].join('\n')
        );
        return;
    }
    if (positionals.length > 1) throw new Error('Expected only one ROMFS directory. See --help.');
    const rom = resolve(positionals[0] ?? join(inputBase, 'romfs')),
        output = resolve(values.output ?? outputBase);
    const jobs = Number(values.jobs ?? 5);
    if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error('--jobs must be a positive integer');
    if (!existsSync(join(rom, 'Banc/AnnaGolfCourse01Scene.bcett.byml.zs')))
        throw new Error('Missing golf scene in ' + rom);
    const defaults = join(inputBase, 'mii-resources');
    const resources = values['mii-resources']
        ? resolve(values['mii-resources'])
        : existsSync(defaults)
          ? defaults
          : undefined;
    if (resources) {
        for (const file of ['ShapeHigh.dat', 'NXTextureMidLinear.dat'])
            if (!existsSync(join(resources, file))) throw new Error('Missing Mii resource ' + join(resources, file));
    } else if (!existsSync(join(output, 'assets/miis/profiles.json')))
        throw new Error('First export requires --mii-resources. See --help.');
    const disassembler = process.env.NVDISASM || 'nvdisasm';
    execFileSync(disassembler, ['--version'], { stdio: 'ignore' });
    temporary(dir(resolve(values.cache ?? tmpdir())), cache => {
        const ctx: Context = {
            rom,
            jobs,
            cache,
            assets: dir(output, 'assets'),
            disassembler,
            particles: unpack(find(join(rom, 'Effect'), /\.esetb\.byml\.zs$/)),
            effectLinks: unpack(find(join(rom, 'ELink2'), /\.belnk\.zs$/)),
            converter: build(cache, 'models', 'Export'),
            materials: build(cache, 'materials', 'Materials'),
        };
        miis(ctx, resources);
        flight(ctx, golf(ctx));
    });
}

main();
