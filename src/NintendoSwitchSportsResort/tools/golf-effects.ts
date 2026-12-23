import type { Context, Params } from './common.js';
import { openParticleArchive } from './particles.js';
import { effectLinks, locatorLinks } from './wind-links.js';

export function golfEmitters(ctx: Context, work: string) {
    const { b, start, models, textures, geometry, addModel } = openParticleArchive(ctx, work);
    const sets: Params = {};
    const elink = ctx.effectLinks,
        links = effectLinks(elink);
    const selected = [
        'FldGlfFountain',
        'FldGlfFountainSub',
        'FldGlfWaterfall01',
        'FldGlfWaterfall03',
        'FldGlfWaterfallFar',
        'GlfWind01',
        'GlfWind02',
        'GlfWindLeaf01',
        ...new Set(Object.values(links.transportEffects)),
    ];
    for (const name of selected) {
        const section = b.lastIndexOf('ESET', b.indexOf(name + '\0', start)),
            emitters: Params[] = [];
        let e = section + b.readUInt32LE(section + 8);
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
            const model = models.get(b.readUInt32LE(a + 0xe38)) ?? null;
            const texture = textures.get(b.readUInt32LE(a + 0x1038));
            const mask3 = textures.get(b.readUInt32LE(a + 0x1080));
            emitters.push({
                name: b.toString('ascii', a + 16, b.indexOf(0, a + 16)),
                model,
                texture,
                mask: textures.get(b.readUInt32LE(a + 0x1050)),
                detail: textures.get(b.readUInt32LE(a + 0x1068)),
                ...(mask3
                    ? { mask3, uv3: [f(0x5b0), f(0x5b4), f(0x5d0), f(0x5d4)], uv3Offset: [f(0x5b8), f(0x5bc)] }
                    : {}),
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
                alpha: b[a + 0xfe6] === 2 ? keys(0x730, 0x84) : [[f(0xff4), 0, 0, 0]],
                scaleKeys: keys(0x8f0, 0x90),
                nearFade: b[a + 0xfde] ? [f(0x8c0), f(0x8c4)] : null,
                farFade: b[a + 0xfdf] ? [f(0x8c8), f(0x8cc)] : null,
                wrap: (mask3 ? [0, 1, 2, 3] : [0, 1, 2]).map(j => [b[a + 0x1040 + 24 * j], b[a + 0x1041 + 24 * j]]),
                scroll: [0x4c0, 0x510].map((o, j) => {
                    const flags = a + 0x10c8 + 16 * j;
                    return {
                        offset: [f(o + 8), f(o + 12)],
                        random: [f(o + 16), f(o + 20)],
                        rotation: b[flags + 2] ? f(o + 52) : 0,
                        rotationAdd: b[flags + 2] ? f(o + 48) : 0,
                        repeat: b[flags + 4],
                        flipU: !!b[flags + 5],
                        flipV: !!b[flags + 6],
                    };
                }),
                uv0: [f(0x4c0), f(0x4c4), f(0x4e0), f(0x4e4)],
                uv1: [f(0x510), f(0x514), f(0x530), f(0x534)],
                uv2: [f(0x560), f(0x564), f(0x580), f(0x584)],
                uv2Offset: [f(0x568), f(0x56c)],
            });
            addModel(model);
            const sibling = b.readInt32LE(e + 12);
            if (sibling <= 0) break;
            e += sibling;
        }
        if (!emitters.length) throw Error('Missing emitters in ' + name);
        sets[name] = emitters;
    }
    return { sets, geometry, ...links, locators: locatorLinks(elink) };
}
