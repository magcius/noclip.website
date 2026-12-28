import type { Context, Params } from './common.js';
import { openParticleArchive } from './particles.js';

export function flightEmitters(ctx: Context, work: string, locators: Params, actors: Params) {
    const actionSets = new Set(
        Object.values(actors).flatMap(actor =>
            Object.values<Params[]>(actor.clips)
                .flat()
                .map(event => event.set)
        )
    );
    const selected = new Set([...Object.values(locators).map(binding => binding.set), ...actionSets]);
    const { b, start, models, textures, geometry, addModel } = openParticleArchive(ctx, work);
    const primitives = new Map();
    const volumes = b.indexOf('PRMA', start);
    if (volumes >= 0) {
        let p = volumes + b.readUInt32LE(volumes + 8);
        while (b.toString('ascii', p, p + 4) === 'PRIM') {
            const data = p + b.readUInt32LE(p + 20);
            primitives.set(b.readUInt32LE(data), data);
            const next = b.readUInt32LE(p + 12);
            if (next === 0xffffffff) break;
            p += next;
        }
    }
    const sets: Params = {};
    for (const name of selected) {
        const section = b.lastIndexOf('ESET', b.indexOf(name + '\0', start)),
            emitters: Params[] = [];
        let e = section + b.readUInt32LE(section + 8);
        if (name === 'FldIsdLighthouse00') {
            const field = e + b.readUInt32LE(e + 16);
            const track = field + b.readUInt32LE(field + 20);
            const child = e + b.readUInt32LE(e + 8);
            if (
                b.toString('ascii', field, field + 4) !== 'EAER' ||
                b.readUInt32LE(track + 4) !== 2 ||
                b.toString('ascii', child, child + 4) !== 'EMTR'
            )
                throw Error('Unsupported lighthouse rotation');
            const degrees = b.readFloatLE(track + 32);
            const frames = b.readFloatLE(track + 40);
            if (!Number.isFinite(degrees) || !(frames > 0)) throw Error('Invalid lighthouse rotation');
            for (const binding of Object.values(locators))
                if (binding.set === name) binding.turn = { frames, radians: (degrees * Math.PI) / 180 };
            e = child;
        }
        while (b.toString('ascii', e, e + 4) === 'EMTR') {
            const a = e + b.readUInt32LE(e + 20),
                f = (o: number) => b.readFloatLE(a + o),
                i = (o: number) => b.readInt32LE(a + o);
            const vec = (o: number) => [f(o), f(o + 4), f(o + 8)];
            const keys = (offset: number, count: number) =>
                Array.from({ length: Math.min(8, i(count)) }, (_, j) => [
                    ...vec(offset + j * 16),
                    f(offset + j * 16 + 12),
                ]);
            const uvTransform = (j: number) => {
                const o = 0x4c0 + 80 * j,
                    flags = a + 0x10c8 + 16 * j;
                const scroll = b[flags + 1] !== 0,
                    scale = b[flags + 3] !== 0;
                return [scroll ? f(o) : 0, scroll ? f(o + 4) : 0, scale ? f(o + 32) : 1, scale ? f(o + 36) : 1];
            };
            const uvOffset = (j: number) => (b[a + 0x10c9 + 16 * j] ? [f(0x4c8 + 80 * j), f(0x4cc + 80 * j)] : [0, 0]);
            const model = models.get(b.readUInt32LE(a + 0xe38)) ?? null;
            const texture = textures.get(b.readUInt32LE(a + 0x1038));
            const mask3 = textures.get(b.readUInt32LE(a + 0x1080));
            emitters.push({
                name: b.toString('ascii', a + 16, b.indexOf(0, a + 16)),
                model,
                texture,
                mask: textures.get(b.readUInt32LE(a + 0x1050)),
                detail: textures.get(b.readUInt32LE(a + 0x1068)),
                ...(mask3 ? { mask3, uv3: uvTransform(3), uv3Offset: uvOffset(3) } : {}),
                program: i(0xe94),
                shaderType: b[a + 0xe88],
                colorScale: f(0x6a0),
                color1: vec(0xff8),
                alpha1: b[a + 0xfe7] === 2 ? keys(0x830, 0x8c) : [[f(0x1004), 0, 0, 0]],
                shaderKeys: keys(0x970, 0x94),
                distortion: [f(0x150), f(0x154)],
                softDepth: b[a + 0xfdc] ? f(0x8e4) : 0,
                fresnel: b[a + 0xfdd] ? [f(0x8b8), f(0x8bc)] : null,
                alphaThreshold: f(0x8d8),
                position: vec(0xce0),
                rotation: vec(0xcf8),
                scale: vec(0xd10),
                rate: f(0xd78),
                interval: i(0xd80),
                shape: b[a + 0xdb0],
                radius: vec(0xdd4),
                sweep: f(0xdb8),
                startAngle: f(0xdc0),
                divideCircle: i(0xdf8),
                ...(b[a + 0xdb0] === 12 ? { line: { center: f(0xdcc), length: f(0xdd0) * f(0xde8) } } : {}),
                life: i(0xe28),
                lifeRandom: i(0xe2c),
                gravity: vec(0xd90).map(v => v * f(0xd8c)),
                positionRandom: f(0xd88),
                billboard: b[a + 0xe1a],
                reverseSpin: [...b.subarray(a + 0xe1d, a + 0xe20)],
                velocity: vec(0xfa4).map(v => v * f(0xfa0)),
                radialSpeed: f(0xf9c),
                size: vec(0x1008),
                color: vec(0xfe8),
                spin: {
                    initial: vec(0xc30),
                    random: vec(0xc40),
                    step: vec(0xc50),
                    stepRandom: vec(0xc60),
                    axes: [...b.subarray(a + 0xe20, a + 0xe23)],
                },
                infinite: !!b[a + 0xe18],
                blend: b[a + 0xe0e],
                renderState: {
                    blend: !!b[a + 0xe08],
                    depthTest: !!b[a + 0xe09],
                    depthWrite: !!b[a + 0xe0b],
                    alphaTest: !!b[a + 0xe0c],
                    alphaRef: f(0xe10),
                },
                alpha: b[a + 0xfe6] === 2 ? keys(0x730, 0x84) : [[f(0xff4), 0, 0, 0]],
                scaleKeys: keys(0x8f0, 0x90),
                nearFade: b[a + 0xfde] ? [f(0x8c0), f(0x8c4)] : null,
                farFade: b[a + 0xfdf] ? [f(0x8c8), f(0x8cc)] : null,
                wrap: (mask3 ? [0, 1, 2, 3] : [0, 1, 2]).map(j => [b[a + 0x1040 + 24 * j], b[a + 0x1041 + 24 * j]]),
                scroll: [0x4c0, 0x510].map((o, j) => {
                    const flags = a + 0x10c8 + 16 * j;
                    return {
                        offset: uvOffset(j),
                        random: b[flags + 1] ? [f(o + 16), f(o + 20)] : [0, 0],
                        rotation: b[flags + 2] ? f(o + 52) : 0,
                        rotationAdd: b[flags + 2] ? f(o + 48) : 0,
                        repeat: b[flags + 4],
                        flipU: !!b[flags + 5],
                        flipV: !!b[flags + 6],
                    };
                }),
                uv0: uvTransform(0),
                uv1: uvTransform(1),
                uv2: uvTransform(2),
                uv2Offset: uvOffset(2),
            });
            const emitter = emitters.at(-1)!;
            const axisWaves = [...b.subarray(a + 0xe7e, a + 0xe81)]
                .map((enabled, axis) =>
                    enabled
                        ? {
                              axis,
                              waveform: b[a + 0xe81 + axis],
                              amplitude: f(0xc80 + 4 * axis),
                              period: f(0xc90 + 4 * axis),
                              offset: f(0xca0 + 4 * axis),
                              randomPhase: f(0xcb0 + 4 * axis),
                          }
                        : null
                )
                .filter(Boolean);
            if (emitter.program >= 427 && emitter.program <= 431) {
                emitter.shaderKeys = keys(0x9f0, 0x98);
                emitter.softOffset = f(0x8e0);
                emitter.softDepth = f(0x8e4);
                if (b[a + 0x10d8] === 4) emitter.maskTiles = [f(0x558), f(0x55c)];
            }
            if (axisWaves.length) emitter.spin.waves = axisWaves;
            for (const [channel, at, count] of [
                [0, 0x6b0, 0x80],
                [1, 0x7b0, 0x88],
            ]) {
                const mode = b[a + 0xfe4 + channel];
                if (mode === 2 || mode === 3) emitter['colorTrack' + channel] = { mode, keys: keys(at, count) };
            }
            if ([491, 497, 505, 506, 513].includes(emitter.program)) emitter.dropKeys = keys(0x9f0, 0x98);
            if (actionSets.has(name))
                Object.assign(emitter, { start: i(0xd6c), duration: b[a + 0xd68] ? i(0xd74) : null });
            emitter.volume = { fill: f(0xdc8), scale: vec(0xde0) };
            if (emitter.shape === 15) {
                const prim = primitives.get(b.readUInt32LE(a + 0xdf0));
                if (prim === undefined) throw Error('Missing emission primitive in ' + name);
                const positions = prim + b.readUInt32LE(prim + 0x3c),
                    indices = prim + b.readUInt32LE(prim + 0x50);
                emitter.volume.points = Array.from({ length: b.readUInt32LE(prim + 8) }, (_, i) =>
                    [0, 4, 8].map(axis => b.readFloatLE(positions + i * 16 + axis))
                );
                emitter.volume.indices = Array.from({ length: b.readUInt32LE(prim + 0x38) }, (_, i) =>
                    b.readUInt32LE(indices + 4 * i)
                );
            }
            const end = e + b.readUInt32LE(e + 4);
            const firstField = b.readUInt32LE(e + 16);
            for (let field = e + firstField; field + 32 <= end; ) {
                const size = b.readUInt32LE(field + 4);
                if (size < 32 || field + size > end) throw Error('Invalid emitter field in ' + name);
                const ptr = field + b.readUInt32LE(field + 20);
                if (b.toString('ascii', field, field + 4) === 'FSPN')
                    emitter.orbit = { radiansPerFrame: b.readFloatLE(ptr), axis: b.readUInt32LE(ptr + 4) };
                if (b.toString('ascii', field, field + 4) === 'FRND')
                    emitter.fluctuation = {
                        amplitude: [4, 8, 12].map(i => b.readFloatLE(ptr + i)),
                        interval: b.readUInt32LE(ptr + 16),
                        weights: [0, 1, 2, 3].map(i => b.readFloatLE(ptr + 0x1c + 4 * i)),
                        cycles: [0, 1, 2, 3].map(i => b.readFloatLE(ptr + 0x2c + 4 * i)),
                    };
                field += size;
            }
            addModel(model);
            const sibling = b.readInt32LE(e + 12);
            if (sibling <= 0) break;
            e += sibling;
        }
        if (!emitters.length) throw Error('Missing emitters in ' + name);
        sets[name] = emitters;
    }
    return { locators, sets, geometry, actors, windLinks: [] as Params[] };
}
