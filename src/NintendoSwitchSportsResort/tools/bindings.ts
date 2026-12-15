import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Params, range, read, save } from './common.js';
import { texture } from './materials.js';
import { loadMesh } from './models.js';

function source(d: Params, slot: string): Params | null {
    const o = d.options,
        p = d.parameters,
        n = Number(slot);
    if (n >= 0 && n <= 10) {
        const coord = 'ns_texcoord' + o['ns_texture' + slot + '_texcoord'];
        if (o[coord + '_mapping'] !== '0' || o[coord + '_srt'] !== '-1') return null;
        const map = texture(d, slot);
        return map ? { map } : null;
    }
    if (n === 1000 || n === 1001) return { color: Array(4).fill(n - 1000) };
    if (n >= 110 && n <= 113) return { color: p['ns_param_color' + (n - 110)] };
    if (n >= 100 && n <= 103) return { color: Array(4).fill(p['ns_param_scalar' + (n - 100)]) };
    return null;
}

function colorInput(d: Params, slot: string) {
    const direct = source(d, slot);
    if (direct) return direct;
    const o = d.options,
        registers: Record<string, Params | null> = {};
    function operand(key: string) {
        const selector = o[key],
            v = selector in registers ? registers[selector] : source(d, selector);
        const channel = Number(o[key + '_channel'] ?? 0);
        if (!channel || !v) return v;
        if (channel >= 1 && channel <= 4 && v.color && !v.map)
            return { color: Array(4).fill(v.color[channel - 1]) } as Params;
        return null;
    }
    for (let i = 0; i < 2; i++) {
        const key = 'ns_operation' + i;
        if (o['ns_enable_operation' + i] !== 'True') continue;
        const a = operand(key + '_operand_a'),
            b = operand(key + '_operand_b'),
            dest = o[key + '_result'];
        registers[dest] = null;
        if (o[key + '_operator'] !== '300' || !a || !b || (a.map && b.map)) continue;
        const map = a.map ?? b.map;
        let color = range(4, k => (a.color?.[k] ?? 1) * (b.color?.[k] ?? 1));
        if (o[key + '_clamp_result'] === 'True') {
            if (map && color.some(c => c < 0 || c > 1)) continue;
            color = color.map(v => Math.max(0, Math.min(1, v)));
        }
        registers[dest] = map ? { map, color } : { color };
    }
    return registers[slot];
}

function binding(d: Params) {
    const { options: o, parameters: p, state } = d,
        result: Params = {};
    const lookup = (key: string) => d.textures[d.bindings[key]];
    const graph = o.ns_overwrite_surface_graph ?? '0',
        expr = o.ns_expression_evaluate_graph ?? '0';
    if (+o.anna_adhoc_section_light) result.lightSection = +o.anna_adhoc_section_light;
    if (o.anna_enable_alpha_rim === 'True')
        result.alphaRim = ['start', 'exp', 'intensity', 'min', 'max'].map(k => p['anna_alpha_rim_' + k]);
    if (o.anna_enable_adhoc_exposure === 'True' && p.anna_adhoc_exposure_rate)
        result.distanceExposure = p.anna_adhoc_exposure_rate;
    if (state.gsys_render_state_blend_mode === 'color')
        result.blend = ['rgb_src_func', 'rgb_dst_func', 'alpha_src_func', 'alpha_dst_func', 'rgb_op', 'alpha_op'].map(
            k => state['gsys_color_blend_' + k]
        );
    if (
        graph === '3573390378' &&
        ['3707905812', '2854595377'].includes(expr) &&
        state.gsys_render_state_mode === 'translucent'
    )
        result.windowLight = { distance: p.ns_param_vector0, angle: p.ns_param_vector1.slice(0, 3) };
    const aligned = o.anna_enable_vtx_normal_aligh_to_view === 'True';
    const packed =
        o.ns_enable_cavity === 'True' &&
        o.ns_enable_transmission_thickness_map === 'True' &&
        o.ns_cavity_select === '2' &&
        o.ns_transmission_thickness_select === '2';
    const impostor = d.program === 'AnnaImpostor' && o.ns_enable_transmission_thickness_map === 'False';
    if (
        (aligned || packed || impostor) &&
        o.ns_enable_transmission === 'True' &&
        o.anna_enable_process_albedo_into_transmission === 'True' &&
        o.ns_transmission_rate_map_select === '1001'
    ) {
        const profile = ['brightness', 'darkness', 'rim_coeff', 'rim_exp'].map(
            k => p['anna_process_albedo_into_transmission_' + k]
        );
        result.leafResponse = { profile, invert: o.anna_process_albedo_into_transmission_invert_nov === 'True' };
        if (packed) result.leafCavity = +o.ns_cavity_channel;
        if (impostor || !aligned)
            Object.assign(result.leafResponse, { rate: p.ns_transmission_rate, scatter: p.ns_transmission_scattering });
        if (!impostor && !aligned)
            Object.assign(result.leafResponse, { mask: lookup('_r0'), channel: +o.ns_transmission_thickness_channel });
    }
    const scalars = range(4, i => p['ns_param_scalar' + i]);
    if (expr === '1746471425') result.lavaFlow = scalars;
    if (graph === '4217166223' && o.gym_enable_interior_mapping === 'True') {
        const room = (key: string, i: number) =>
            lookup((['100', '101'].includes(o['gym_interior_mapping_room_' + key]) ? '_array' : '_ext') + i);
        result.interior = {
            diffuse: room('albedo', 0),
            emission: room('emission', 1),
            mask: lookup('_r0'),
            curtain: lookup('_ao0'),
            glass: p.ns_param_color0,
            room: scalars,
        };
    }
    const grass = ['3420185053', '2373450190', '161125578', '3111981027'].includes(graph);
    const cliff = graph === '1500462894';
    if ((grass || cliff || graph === '542561090' || graph === '1813768574') && o.anna_enable_height_color === 'True') {
        result.heightColor = {
            color: p.anna_height_color.slice(0, 3),
            gradient: ['min', 'max', 'exp'].map(k => p['anna_height_color_gradient_' + k]),
        };
        if (o.anna_enable_height_color_uneven === 'True') {
            const slot = o.anna_height_color_uneven_mask_select,
                coord = o['ns_texture' + slot + '_texcoord'];
            const v = p['ns_tex_mtx' + o['ns_texcoord' + coord + '_srt']].Scaling;
            Object.assign(result.heightColor, {
                mask: d.textures[+slot],
                scale: [v.X, v.Y],
                uneven: p.anna_height_color_uneven.slice(0, 3),
                intensity: p.anna_height_color_uneven_intensity,
            });
        }
        if (o.ns_cavity_select === '201' && o.ns_operation0_operator === '300' && o.ns_operation1_operator === '302')
            result.heightColor.cavity = scalars.slice(0, 2);
    }
    if (grass || cliff || expr === '1561396634') {
        result.terrainSurface = {
            mapping: o['ns_texcoord' + o.ns_texture2_texcoord + '_mapping'],
            normal: lookup('_m0'),
        };
        if (cliff) {
            result.terrainSurface.mask = lookup('_tcl0');
            result.terrainSurface.detailNormal = lookup('_s0');
        } else if (expr === '1561396634') {
            result.terrainSurface.mask = lookup('_ao0');
            if (o.ns_enable_cavity === 'True' && o.ns_cavity_select === '4')
                result.terrainSurface.cavity = +o.ns_cavity_channel;
        } else result.terrainSurface.thresholds = p.ns_param_vector0;
    }
    if (graph === '729847207' || expr === '420861389') {
        const beach = graph === '729847207';
        result.caustics = {
            color: lookup(beach ? '_m0' : '_ao0'),
            flow: lookup(beach ? '_ao0' : '_s0'),
            size: 10 * scalars[3],
            speed: 10 * scalars[1],
            flowScale: scalars[0],
            intensity: scalars[2],
        };
        if (beach) result.caustics.heightRange = [p.ns_param_vector1[2], p.ns_param_vector1[1]];
        else Object.assign(result.caustics, { channel: 5, squared: true });
    }
    if (expr === '2538503720' && o.ns_enable_emission === 'True' && o.ns_emission_select === '200')
        result.caustics = {
            color: lookup('_m0'),
            flow: lookup('_ao0'),
            rotation: p.ns_param_vector0.slice(0, 3),
            size: 1 / scalars[3],
            speed: scalars[1],
            flowScale: scalars[0],
            intensity: scalars[2],
            channel: 5,
            squared: true,
        };
    if (expr === '37306293' || expr === '1549920698') {
        result.scrollPattern = {
            map: lookup('_n0'),
            colors: range(4, i => p['ns_param_color' + i]),
            accent: p.ns_param_vector0,
            scroll: p.ns_param_vector1,
            baseGain: scalars[1],
            arrowGain: scalars[2],
        };
        if (expr === '1549920698') {
            const m = p.ns_tex_mtx0;
            result.scrollPattern.reverseUV = [m.Scaling.X, m.Scaling.Y, m.Translation.X, m.Translation.Y];
        }
    }
    if (expr === '2238785250')
        Object.assign(result, {
            alpha: lookup('_r0'),
            maskChannel: 3,
            vertexAlpha: 3,
            opacityOperation: 'subtractSignedVertex',
        });
    if (graph === '4163274164')
        result.sparkle = {
            color: p.ns_param_color0.slice(0, 3),
            power: scalars[0],
            tiling: scalars[1],
            near: scalars[2],
            far: scalars[3],
            texture: lookup('_a0'),
        };
    if (graph === '0' && expr === '0') {
        if (o.ns_enable_emission === 'True') {
            const value = colorInput(d, o.ns_emission_select);
            if (value) result.emission = value;
        }
        if (d.program === 'AnnaSurface') {
            if (o.ns_enable_albedo === 'True' && o.ns_albedo_select != null) {
                const value = colorInput(d, o.ns_albedo_select);
                if (value) result.albedo = value;
            }
            if (o.ns_enable_alpha === 'True' && o.ns_alpha_select === '300') result.vertexAlpha = +o.ns_alpha_channel;
        }
    }
    if (o.ns_enable_alpha === 'True') {
        for (let i = 0; i < 2; i++) {
            const key = 'ns_operation' + i;
            if (
                o['ns_enable_operation' + i] !== 'True' ||
                o[key + '_result'] !== o.ns_alpha_select ||
                o[key + '_operator'] !== '300'
            )
                continue;
            const channel = (k: string) =>
                +o[key + '_operand_' + k + '_channel']
                    ? +o[key + '_operand_' + k + '_channel'] - 1
                    : +o.ns_alpha_channel;
            for (const [tex, v] of [
                ['a', 'b'],
                ['b', 'a'],
            ]) {
                if (o[key + '_operand_' + v] !== '300') continue;
                const mask = source(d, o[key + '_operand_' + tex]);
                if (mask?.map)
                    Object.assign(result, { alpha: mask.map, maskChannel: channel(tex), vertexAlpha: channel(v) });
            }
        }
        if (o.ns_alpha_select === '0' && source(d, '0')) result.alpha = source(d, '0')!.map;
    }
    return result;
}

function compressChannel(channel: string, original: Buffer): [string, Buffer] {
    const color = channel.startsWith('_c');
    if (!color && channel !== '_t0') return ['float', original];
    const packed = Buffer.alloc(original.length / 4);
    for (let p = 0; p < original.length; p += 16) {
        let bits = 0;
        for (let j = 0; j < 4; j++) {
            const x = original.readFloatLE(p + j * 4),
                scale = color ? 255 : j === 3 ? 1 : 511;
            const v = Math.round(x * scale);
            if (v > scale || v < (color ? 0 : -scale) || !Object.is(Math.fround(v / scale), x))
                return ['float', original];
            if (color) packed[p / 4 + j] = v;
            else bits |= (v & 1023) << (10 * j);
        }
        if (!color) packed.writeInt32LE(bits, p / 4);
    }
    return [color ? 'rgba8' : 'snorm10', packed];
}

export function exportBindings(cache: string, names: Set<string>, dest: string) {
    const catalog: Params = {
        models: {},
        materials: [],
        coverage: {},
        samplers: [],
        vertices: {},
        vertexBuffer: 'material-vertices.bin.gz',
    };
    const shared: Buffer[] = [],
        reused = new Map<string, [string, number]>();
    const samplers = new Map<string, number>(),
        materials = new Map<string, number>();
    let length = 0;
    function id(map: Map<string, number>, list: Params[], value: Params) {
        const key = JSON.stringify(value);
        if (!map.has(key)) {
            map.set(key, list.length);
            list.push(value);
        }
        return map.get(key)!;
    }
    for (const name of [...names].sort()) {
        const path = join(cache, 'inventory', name),
            model = read(path + '.json').models[0];
        const used = new Set(model.shapes.map((s: Params) => s.material));
        for (const key in model.materials) {
            if (!used.has(key)) continue;
            const d = model.materials[key],
                b = binding(d);
            if (d.samplers.length) b.samplers = d.samplers.map((s: Params) => id(samplers, catalog.samplers, s));
            if (new Set(d.textures).size < d.textures.length) b.slots = d.bindings;
            if (Object.keys(b).length) (catalog.models[name] ??= {})[key] = id(materials, catalog.materials, b);
        }
        const streams = readFileSync(path + '.channels.bin'),
            { header, binary } = loadMesh(dest, name);
        const meshes = Object.fromEntries(header.meshes.map((m: Params) => [m.name, m]));
        for (const shape of model.shapes) {
            if (shape.coverage != null) (catalog.coverage[name] ??= {})[shape.Name] = shape.coverage;
            const mesh = meshes[shape.Name],
                attrs: Params = {};
            for (const channel in shape.offsets) {
                if (channel === '_u0' || channel === 'bindTangent') continue;
                const tangent = channel === '_t0',
                    color = channel.startsWith('_c');
                const native = tangent && !header.rig ? 'bindTangent' : channel,
                    pos = shape.offsets[native];
                const size = mesh.vertices * (channel.startsWith('_u') ? 8 : 16);
                const bytes = streams.subarray(pos, pos + size);
                const keys = tangent
                    ? ['tangent']
                    : color
                      ? ['vertexColor']
                      : ['uv1', 'detailUv', 'occlusionUv', 'layerUv'];
                const key = keys.find(
                    k => mesh[k] != null && mesh[k] >= 0 && binary.subarray(mesh[k], mesh[k] + size).equals(bytes)
                );
                if (key) {
                    attrs[channel] = ['mesh', mesh[key]];
                    continue;
                }
                const hash = shape.channels[native] + ':' + color;
                if (!reused.has(hash)) {
                    const [format, data] = compressChannel(channel, bytes);
                    reused.set(hash, [format, length]);
                    shared.push(data);
                    length += data.length;
                }
                attrs[channel] = reused.get(hash);
            }
            if (Object.keys(attrs).length) (catalog.vertices[name] ??= {})[shape.Name] = attrs;
        }
    }
    save(join(dest, catalog.vertexBuffer), gzipSync(Buffer.concat(shared), { level: 5 }));
    return catalog;
}
