import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Course, dir, Params, range, read, Scene, stem, temporary, unpack, xyz } from './common.js';
import { loadMesh, packMesh } from './models.js';
import { Images } from './textures.js';

export function inventory(ctx: Context, s: Scene, levels: Record<string, Course>) {
    const properties = dir(ctx.cache, 'material-values'),
        inventory = dir(ctx.cache, 'inventory');
    temporary(ctx.cache, work => {
        for (const n of s.used) writeFileSync(join(work, n + '.bfres'), unpack(s.models[n]));
        execFileSync('dotnet', [ctx.materials, work, properties], { stdio: 'inherit' });
        for (const level of Object.values(levels).slice(1)) {
            const n = stem(level.lighting.SkyModelName);
            writeFileSync(join(work, n + '.bfres'), unpack(s.models[n]));
        }
        execFileSync('dotnet', [ctx.materials, '--inventory', work, inventory], { stdio: 'inherit' });
        const camera = join(work, 'Camera_Flight.bfres'),
            out = join(work, 'cameras.json');
        writeFileSync(camera, unpack(s.rom, 'CameraAnimation/Cam_FlightAnm.camera.bfres.zs'));
        execFileSync('dotnet', [ctx.materials, '--camera', camera, out], { stdio: 'inherit' });
        const first = read(out)['Cam_Flight_1Op.camera'][0].BaseData;
        levels.day.introCamera = {
            Position: xyz(first.Position),
            Rotation: xyz(first.Rotation),
            fov: first.FieldOfView,
            near: first.ClipNear,
        };
    });
}

const samplers = ['_a0', '_n0', '_r0', '_m0', '_ao0', '_s0'];

export function texture(data: Params, slot: string | number, refs = data.textures) {
    const key = samplers[Number(data.options['ns_texture' + slot + '_sampler'])];
    return refs[(data.bindings ?? data.samplers)[key]] ?? null;
}

function vehicleColors(ctx: Context, name: string) {
    return temporary(ctx.cache, work => {
        const images = new Images(ctx, work),
            path = join(work, 'palette');
        images.single(name, path, 'raw');
        images.write();
        const raw = readFileSync(path);
        let count = raw.length / 4;
        if (count % 3) while (count && !raw.readUIntLE((count - 1) * 4, 3)) count--;
        const variants = Math.floor(count / 3);
        return range(variants, i => range(3, c => range(3, k => raw[4 * (c * variants + i) + k] / 255)));
    });
}

function updateMesh(
    mesh: Params,
    data: Params,
    values: Params,
    offset: number,
    transport: boolean,
    palette: (name: string) => number[][][]
) {
    const { options: o, parameters: p, render } = data,
        shader = mesh.shader;
    const map = (slot: string | number) => texture(data, slot, mesh.refs);
    const graph = (shader.flightGraph = o.ns_overwrite_surface_graph ?? '0'),
        expr = o.ns_expression_evaluate_graph;
    const fields = values.attributes[mesh.name.split('__')[0]] ?? values.attributes[mesh.name];
    const colors = offset + fields?.color;
    shader.flightMaterialVersion = 8;
    if (shader.waterfall) shader.waterfall.scattering = p.ns_param_vector1;
    shader.shadowOnly = ['static', 'dynamic'].some(k => render['gsys_' + k + '_depth_shadow_only'] === '1');
    if (o.anna_enable_wet === 'True' && o.anna_enable_wet_mask_height !== 'True') {
        shader.wet = {
            height: false,
            color: p.anna_wet_albedo_color,
            intensity: p.anna_wet_intensity,
            roughness: p.anna_wet_roughness,
            start: 0,
            end: 1,
            vertex: o.anna_enable_wet_mask === 'True' && o.anna_wet_mask_select === '300',
            channel: o.anna_wet_mask_channel ?? '0',
        };
        if (fields && shader.wet.vertex && mesh.vertexColor < 0) mesh.wetColors = colors;
    }
    if (expr === '4085101938') shader.proximityBarrier = true;
    if (o.anna_enable_adhoc_emission_night_factor === 'True') shader.nightEmission = true;
    if (shader.emission && o.ns_enable_emission === 'True') {
        const slot =
            o.ns_enable_operation0 === 'True' &&
            o.ns_operation0_operator === '601' &&
            o.ns_emission_select === o.ns_operation0_result
                ? o.ns_operation0_operand_c
                : o.ns_emission_select;
        const coord = o['ns_texture' + slot + '_texcoord'];
        if (map(slot) === shader.emission && o['ns_texcoord' + coord + '_mapping'] === '2') shader.emissionUv2 = true;
    }
    if (expr === '3283749863' && o.ns_alpha_select === '200' && map(o.ns_operation0_operand_b))
        Object.assign(shader, { alphaMap: map(o.ns_operation0_operand_b), alphaChannel: '3' });
    if (graph === '2682033221')
        shader.fallingWater = {
            speed: p.ns_param_vector0.slice(0, 2),
            scale: p.ns_param_color0,
            tint: p.ns_param_color1.slice(0, 3),
            strength: p.ns_param_scalar0,
        };
    if (graph === '268348603') {
        shader.rockHeat = {
            mask: map(2),
            hot: p.ns_param_color0.slice(0, 3),
            cool: p.ns_param_color1.slice(0, 3),
            cold: p.ns_param_color2.slice(0, 3),
            range: p.ns_param_vector0,
            bias: p.ns_param_scalar0,
        };
        if (fields) mesh.heatColors = colors;
    }
    for (const key of ['ao', 'direct_illumination_occlusion', 'cavity']) {
        if (key === 'cavity' && !shader.fuzz) continue;
        const slot = o['ns_' + key + '_select'],
            channel = Number(o['ns_' + key + '_channel'] ?? 0);
        if (o['ns_enable_' + key] !== 'True' || channel < 0 || channel >= 4) continue;
        if (slot === '300' && fields) {
            mesh.occlusionColors = colors;
            shader[key] = { vertex: channel };
        } else if (+slot >= 0 && +slot <= 10 && mesh.uv && map(slot)) {
            shader[key] = { map: map(slot), channel };
            const coord = o['ns_texture' + slot + '_texcoord'];
            if (o['ns_texcoord' + coord + '_mapping'] === '2' && mesh.name in values.occlusionUvs) {
                shader[key].uvSet = 2;
                mesh.occlusionUv = offset + values.occlusionUvs[mesh.name];
            }
        }
    }
    const mask = map(o.anna_custom_color_mask_map);
    const channels = [...'rgb'].map((ch, i) => {
        const key = 'anna_custom_color_' + ch;
        if (o[key + '_blend'] !== '1') return -1;
        const selected = Number(o[key + '_select']) - 601;
        if (o.anna_enable_palette_color !== 'True') return selected === -1 ? i : -1;
        return selected >= 0 && selected <= 2 ? Number(o['anna_color_palette_select_' + selected] ?? -1) : -1;
    });
    if (mask && channels.some(v => v >= 0)) {
        if (o.anna_enable_palette_color === 'True') {
            const name = map(o.anna_color_palette_sampler_0);
            if (transport && name?.endsWith('_Plt')) shader.vehiclePalette = { mask, channels, colors: palette(name) };
        } else if (o.anna_enable_custom_color === 'True') {
            shader.vehiclePalette = {
                mask,
                channels,
                colors: [[...'rgb'].map(ch => p['anna_custom_color_' + ch].slice(0, 3))],
            };
        }
    }
    if (o.ns_enable_albedo === 'False' && o.ns_enable_emission === 'True') {
        shader.emissionOnly = true;
        if (o.ns_emission_select === '200' && o.ns_enable_operation0 === 'True' && map(o.ns_operation0_operand_a))
            shader.emission = map(o.ns_operation0_operand_a);
    }
    if (graph === '3573390378' && shader.mode === 'translucent' && !shader.emissionOnly)
        shader.window = { tint: p.ns_param_color1.slice(0, 3), opacity: p.ns_param_color0[3], frame: map(2) };
    else delete shader.window;
    if (o.anna_enable_half_lambert === 'True') shader.halfLambert = true;
    if (o.anna_enable_vtx_normal_aligh_to_view === 'True' && o.ns_enable_transmission === 'True')
        shader.leafLight = {
            rate: p.ns_transmission_rate,
            density: p.ns_transmission_density,
            scatter: p.ns_transmission_scattering,
            mask: map(o.ns_transmission_thickness_select),
            channel: Number(o.ns_transmission_thickness_channel ?? 0),
        };
    if (render.gsys_pass === 'seal') {
        shader.decal = true;
        if (graph === '3083566198' && fields) mesh.sealColors = colors;
    }
    if (o.ns_enable_alpha === 'True') {
        let slot = o.ns_alpha_select;
        if (
            o.ns_enable_operation0 === 'True' &&
            slot === o.ns_operation0_result &&
            o.ns_operation0_operator === '600' &&
            o.ns_operation0_operand_b === '110' &&
            o.ns_operation0_operand_c === '300' &&
            fields
        ) {
            slot = o.ns_operation0_operand_a;
            mesh.opacityColors = colors;
            shader.alphaMap = map(slot);
        }
        if (
            slot === '200' &&
            o.ns_enable_operation0 === 'True' &&
            o.ns_operation0_operator === '300' &&
            o.ns_operation0_operand_b === '300' &&
            o.ns_operation0_operand_b_channel === '0'
        ) {
            slot = o.ns_operation0_operand_a;
            if (fields) mesh.opacityColors = colors;
        }
        if (slot === '300' && fields && !shader.waterSurface) mesh.opacityColors = colors;
        if (+slot >= 1 && +slot <= 10) shader.alphaMap = map(slot) ?? shader.alphaMap ?? null;
    }
    if (expr === '1746471425')
        shader.lava = {
            flow: p.ns_param_vector0.slice(0, 2),
            intensity: p.ns_param_scalar0,
            speed: p.ns_param_scalar2,
            distortion: p.ns_param_scalar3,
            low: p.ns_param_color0.slice(0, 3),
            high: p.ns_param_color1.slice(0, 3),
            field: map(3),
        };
    if (
        fields &&
        shader.secondAlbedo &&
        /^(FieldTex|Fld_|Grass|Ground|Cliff|Rock|Road|Lake|Beach|Mountain)/.test(mesh.material)
    ) {
        mesh.layerColors = colors;
        mesh.layerUv = fields.uv >= 0 ? offset + fields.uv : -1;
        shader.layer = {
            uvMap: o.ns_texcoord1_mapping ?? '0',
            colors: o.ns_albedo_select ?? null,
            mask: shader.mask || mesh.refs.find((r: string) => r.includes('_Msk')) || null,
            factor: p.ns_param_vector0 ?? null,
            roughMap: mesh.refs.find((r: string) => r.endsWith('_Nrm') && r !== shader.normal) ?? null,
            scale: shader.uvScale1,
        };
    }
}

export function materials(ctx: Context, scene: Scene, dest: string) {
    const palettes: Record<string, number[][][]> = {};
    for (const name of scene.used) {
        const prefix = join(ctx.cache, 'material-values', name),
            values = read(prefix + '.json');
        const { header, binary } = loadMesh(dest, name);
        for (const mesh of header.meshes) {
            if (name.startsWith('Npc_Integration')) mesh.visibilityBone = values.visibilityBones[mesh.name];
            updateMesh(
                mesh,
                values.materials[mesh.material],
                values,
                binary.length,
                name.includes('Transport'),
                key => (palettes[key] ??= vehicleColors(ctx, key))
            );
        }
        packMesh(dest, name, header, Buffer.concat([binary, readFileSync(prefix + '.bin')]));
    }
}
