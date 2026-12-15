import type { Params } from './common.js';

export function effectLinks(b: Buffer) {
    if (b.toString('ascii', 0, 4) !== 'XLNK' || b.readUInt32LE(8) !== 36) throw Error('Unsupported ELink resource');
    const u = (n: number) => b.readUInt32LE(n),
        nameBase = u(88),
        name = (o: number) => b.toString('utf8', nameBase + o, b.indexOf(0, nameBase + o));
    const defines = 96 + 12 * u(72),
        assetStart = defines + u(defines);
    const direct = u(32) + 8 * (u(40) + u(44));
    const points = u(64) - 8 * u(60),
        curves = points - 24 * u(56);
    function curve(index: number) {
        const c = curves + 24 * index;
        const driver = name(u(c + 8));
        if (!['GolfWindStrength', 'CameraDistFromGround'].includes(driver))
            throw Error('Unexpected wind property ' + driver);
        return {
            driver,
            points: Array.from({ length: b.readUInt16LE(c + 2) }, (_, i) => {
                const p = points + 8 * (b.readUInt16LE(c) + i);
                return [b.readFloatLE(p), b.readFloatLE(p + 4)];
            }),
        };
    }
    const links = [],
        transportEffects: Record<string, string> = {};
    for (let p = assetStart; p < u(24); ) {
        const mask = b.readBigUInt64LE(p),
            params = [];
        p += 8;
        for (let i = 0; i < 64; i++)
            if (mask & (1n << BigInt(i))) {
                params[i] = u(p);
                p += 4;
            }
        if (params[0] >>> 24 !== 1) continue;
        const event = name(params[0] & 0xffffff);
        if (event === 'Pg_AlwaysCallEffect_Sea') transportEffects[event] = name(params[1] & 0xffffff);
        const match = /^GlfWind_(\d+)-(\d+)_(\d+)_\d+$/.exec(event);
        if (!match) continue;
        const rotation = params[18] === undefined ? 0 : b.readFloatLE(direct + 4 * (params[18] & 0xffffff));
        links.push({
            min: +match[1],
            max: +match[2],
            bearing: +match[3],
            rotation,
            set: name(params[1] & 0xffffff),
            rate: params[24] === undefined ? null : curve(params[24] & 0xffffff),
            interval: curve(params[26] & 0xffffff),
            velocity: curve(params[27] & 0xffffff),
        });
    }
    if (!links.length) throw Error('No golf wind links');
    return { windLinks: links, transportEffects };
}

export function locatorLinks(b: Buffer) {
    const u = (p: number) => b.readUInt32LE(p),
        users = u(72),
        hashStart = 96;
    const tables = (hashStart + 4 * users + 7) & ~7,
        defines = tables + 8 * users;
    const assets = defines + u(defines),
        direct = u(32) + 8 * (u(40) + u(44)),
        strings = u(88);
    const links: Params = {};
    for (const key of [
        'Fountain',
        'FountainSub01',
        'FountainSub02',
        'Waterfall',
        'Waterfall02',
        'Waterfall03',
        'WaterfallFar',
    ]) {
        let crc = 0xffffffff;
        for (const c of Buffer.from('AnnaGolfXLinkLocator' + key)) {
            crc ^= c;
            for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
        let i = 0;
        while (i < users && u(hashStart + i * 4) !== ~crc >>> 0) i++;
        if (i === users) throw Error('Missing golf effect actor ' + key);
        const user = u(tables + i * 8),
            count = u(user + 8),
            callBase = user + 60 + 8 * Math.ceil(count / 4);
        let match;
        for (let j = 0; j < count; j++) {
            const call = callBase + j * 48;
            if (b.readInt32LE(call + 24) < 0 || u(call + 24) >= u(24) - assets) continue;
            let p = assets + u(call + 24);
            const mask = b.readBigUInt64LE(p),
                values: number[] = [];
            p += 8;
            for (let k = 0; k < 64; k++)
                if (mask & (1n << BigInt(k))) {
                    values[k] = u(p);
                    p += 4;
                }
            if (values[1] >>> 24 !== 1) continue;
            const at = strings + (values[1] & 0xffffff),
                set = b.toString('utf8', at, b.indexOf(0, at));
            if (!/^FldGlf(Fountain|Waterfall)/.test(set) || set.endsWith('Rainbow')) continue;
            const number = (k: number) =>
                values[k] === undefined ? 0 : b.readFloatLE(direct + 4 * (values[k] & 0xffffff));
            match = {
                set,
                translationOnly: values[10] !== undefined && u(direct + 4 * (values[10] & 0xffffff)) === 4,
                offset: [14, 15, 16].map(number),
                rotate: [17, 18, 19].map(number),
            };
            break;
        }
        if (!match) throw Error('Missing golf effect asset call ' + key);
        links[key] = match;
    }
    return links;
}
