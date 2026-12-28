import type { Params } from '../types.js';
import type { ResortRenderer } from './device.js';
import {
    GfxClipSpaceNearZ,
    GfxSamplerFormatKind as Kind,
    GfxTextureDimension as Dim,
} from '../../../gfx/platform/GfxPlatform.js';
import type { GfxDevice } from '../../../gfx/platform/GfxPlatform.js';
import type { GfxRenderDynamicUniformBuffer } from '../../../gfx/render/GfxRenderDynamicUniformBuffer.js';
import type { Material } from './model.js';
import { preprocessProgram_GLSL } from '../../../gfx/shaderc/GfxShaderCompiler.js';
import { shaderParts, surfaceShader } from './shaders.js';
import { BackSide, DoubleSide } from './surfaces.js';

export const ShaderFeature = {
    OutputSRGB: 1,
    Fog: 2,
    FogExp2: 4,
    Shadows: 8,
    Instancing: 16,
    Skinning: 32,
    VertexAlpha: 64,
};

const matrices = {
    projectionMatrix: 'mat4',
    viewMatrix: 'mat4',
    modelViewMatrix: 'mat4',
    modelMatrix: 'mat4',
    normalMatrix: 'mat3',
    cameraPosition: 'vec3',
    isOrthographic: 'bool',
};
const passFields = new Set([
    ...Object.keys(matrices),
    'fogNear',
    'fogFar',
    'fogColor',
    'fogDensity',
    'sunDirection',
    'sunColor',
    'hemiGround',
    'hemiSky',
    'shadow0',
    'shadow1',
    'shadow2',
    'sunView0',
    'sunView1',
    'sunView2',
    'sunBias',
    'sunOffset',
    'sunAmount',
]);
const vertexInputs = {
    position: 'vec3',
    normal: 'vec3',
    uv: 'vec2',
    color: 'vec4',
    instanceMatrix: 'mat4',
    instanceColor: 'vec3',
    skinWeight: 'vec4',
    skinIndex: 'vec4',
    tangent: 'vec4',
};
const precision =
    'precision highp float;\nprecision highp int;\nprecision highp sampler2D;\nprecision highp sampler2DArray;\n' +
    'precision highp sampler3D;\nprecision highp samplerCube;\nprecision highp sampler2DShadow;\nprecision highp usampler3D;\nprecision highp usampler2D;\n';
const transfer =
    'vec3 linearToDisplay(vec3 c){return mix(12.92*c,1.055*pow(max(c,vec3(0.)),vec3(1./2.4))-.055,step(vec3(.0031308),c));}\n';
const sizeOf: Record<string, number> = {
    float: 1,
    int: 1,
    uint: 1,
    bool: 1,
    vec2: 2,
    ivec2: 2,
    vec3: 3,
    ivec3: 3,
    vec4: 4,
    ivec4: 4,
    mat3: 12,
    mat4: 16,
};
const align = (i: number, n: number) => Math.ceil(i / n) * n;

function expand(src: string, defines: Params) {
    const stack = [true];
    const lines = src
        .replace(/precision\s+\w+\s+\w+;/g, '')
        .replace(/#include <(\w+)>/g, (_: string, name: string) => {
            if (!(name in shaderParts)) throw new Error('Unknown material section ' + name);
            return '\n' + shaderParts[name as keyof typeof shaderParts] + '\n';
        })
        .split('\n');
    return lines
        .filter(line => {
            const match = /^\s*#(ifdef|ifndef|if|else|endif)\b\s*(\w+)?/.exec(line);
            if (!match) return stack.at(-1);
            const [, op, name] = match;
            if (op === 'endif') stack.pop();
            else if (op === 'else') stack.push(!stack.pop() && !!stack.at(-1));
            else stack.push(stack.at(-1) && (op === 'ifndef' ? !defines.has(name) : defines.has(name)));
            return false;
        })
        .join('\n');
}

function extract(src: string, qualifier: string, fields: Map<string, Params>) {
    const pattern = new RegExp('\\b' + qualifier + '\\s+(?:(?:lowp|mediump|highp)\\s+)?(\\w+)\\s+([^;]+);', 'g');
    return src.replace(pattern, (_: string, type: string, list: string) => {
        for (const entry of list.split(',')) {
            const [, name, len] = /^(\w+)(?:\s*\[\s*(\d+)\s*\])?$/.exec(entry.trim()) ?? [];
            if (!name) throw Error('Invalid ' + qualifier + ' ' + entry);
            fields.set(name, { name, type, count: len ? +len : 0 });
        }
        return '\n';
    });
}

function compileSources(device: GfxDevice, vs: string, fs: string) {
    const fields = new Map(),
        inputs = new Map();
    vs = extract(extract(vs, 'attribute', inputs), 'uniform', fields);
    fs = extract(fs, 'uniform', fields);
    const words = new Set((vs + '\n' + fs).match(/\w+/g)),
        vw = new Set(vs.match(/\w+/g));
    for (const [name, type] of Object.entries(matrices))
        if (words.has(name) && !fields.has(name)) fields.set(name, { name, type, count: 0 });
    for (const [name, type] of Object.entries(vertexInputs))
        if (vw.has(name) && !inputs.has(name)) inputs.set(name, { name, type });
    const attrs = [],
        uniforms = [],
        samplers = [],
        samplerEntries = [];
    let input = '',
        block = '',
        textures = '',
        offset = 0,
        location = 0;
    for (const field of inputs.values()) {
        if (!vw.has(field.name)) continue;
        input += 'layout(location = ' + location + ') in ' + field.type + ' ' + field.name + ';\n';
        attrs.push({ ...field, location });
        location += field.type === 'mat4' ? 4 : 1;
    }
    for (const field of fields.values()) {
        const { type, name, count } = field;
        if (!words.has(name)) continue;
        if (type.includes('sampler')) {
            const dimension = type.endsWith('Cube')
                ? Dim.Cube
                : type.endsWith('3D')
                  ? Dim.n3D
                  : type.endsWith('Array')
                    ? Dim.n2DArray
                    : Dim.n2D;
            const comparison = type.endsWith('Shadow');
            const formatKind = comparison ? Kind.Depth : type.startsWith('u') ? Kind.Uint : Kind.UnfilterableFloat;
            samplerEntries.push({ dimension, formatKind, comparison });
            textures += 'uniform ' + type.replace(/^u/, '') + ' ' + name + ';\n';
            samplers.push({ ...field, comparison, shared: passFields.has(name) });
        } else {
            const n = sizeOf[type];
            if (!n) throw Error('Unknown uniform type ' + type);
            offset = align(offset, count || n > 2 ? 4 : n);
            const stride = count ? align(n, 4) : n;
            uniforms.push({
                ...field,
                n,
                offset,
                stride,
                shared: passFields.has(name),
                fog: name.startsWith('fog'),
                integer: /^(i|bool|u)/.test(type),
            });
            block += '    ' + type + ' ' + name + (count ? '[' + count + ']' : '') + ';\n';
            offset += stride * (count || 1);
        }
    }
    const header =
        precision +
        '#define texture2D texture\n#define textureCube texture\n' +
        textures +
        (block ? 'layout(std140) uniform ub_Draw {\n' + block + '};\n' : '');
    const vendor = device.queryVendorInfo();
    if (vendor.clipSpaceNearZ === GfxClipSpaceNearZ.Zero) {
        vs =
            vs.replace(/void\s+main\s*\(/, 'void projectVertex(') +
            '\nvoid main(){ projectVertex(); gl_Position.z=(gl_Position.z+gl_Position.w)*0.5; }';
    }
    const desc = preprocessProgram_GLSL(
        vendor,
        header + 'invariant gl_Position;\n' + input + vs,
        header + transfer + fs
    );
    for (const { name, type } of samplers)
        if (type.startsWith('u')) {
            for (const key of ['preprocessedVert', 'preprocessedFrag'] as const)
                desc[key] = desc[key]!.replace(
                    'uniform ' + type.slice(1) + ' ' + name + ';',
                    'uniform ' + type + ' ' + name + ';'
                );
        }
    return {
        desc,
        attrs,
        uniforms,
        needsNormal: words.has('normalMatrix'),
        samplers,
        words: align(offset, 4),
        layout: { numUniformBuffers: block ? 1 : 0, numSamplers: samplers.length, samplerEntries },
    };
}

export function prepareShader(renderer: ResortRenderer, obj: Params, mat: Material, flags: number) {
    const defs = new Map(Object.entries(mat.defines ?? {}).filter(([, v]) => v !== false));
    const set = (name: string, yes: boolean | number | undefined) => {
        if (yes) defs.set(name, 1);
    };
    set('OUTPUT_SRGB', flags & ShaderFeature.OutputSRGB);
    set('USE_FOG', flags & ShaderFeature.Fog);
    set('FOG_EXP2', flags & ShaderFeature.FogExp2);
    set('USE_SHADOWMAP', flags & ShaderFeature.Shadows);
    set('USE_INSTANCING', obj.isInstancedMesh);
    set('USE_SKINNING', obj.isSkinnedMesh);
    set('USE_COLOR', mat.vertexColors);
    set('USE_COLOR_ALPHA', mat.vertexColors && obj.geometry.attributes.color?.itemSize === 4);
    set('USE_ALPHATEST', mat.alphaTest > 0);
    set('DOUBLE_SIDED', mat.side === DoubleSide);
    set('FLIP_SIDED', mat.side === BackSide);
    set('FLAT_SHADED', mat.flatShading);
    set('RESORT_LIT', mat.isMeshStandardMaterial);
    set('NUM_DIR_LIGHTS', true);
    for (const name of [
        'map',
        'normalMap',
        'metalnessMap',
        'emissiveMap',
        'roughnessMap',
        'alphaMap',
        'envMap',
    ] as const)
        set('USE_' + name.toUpperCase(), !!mat[name]);
    const { vertexShader, fragmentShader } = mat.isShaderMaterial ? mat : surfaceShader;
    const shader = { vertexShader, fragmentShader, uniforms: { ...mat.uniforms } };
    mat.onBeforeCompile(shader, renderer);
    if (mat.polygonOffset) {
        shader.uniforms.depthOffset = {
            value: [mat.polygonOffsetFactor ?? 0, (mat.polygonOffsetUnits ?? 0) / 16777216],
        };
        shader.fragmentShader =
            'uniform vec2 depthOffset;\n' +
            shader.fragmentShader.replace(/void\s+main\s*\(/, 'void shadeFragment(') +
            `
            void main(){
                float slope=max(abs(dFdx(gl_FragCoord.z)),abs(dFdy(gl_FragCoord.z)));
                gl_FragDepth=gl_FragCoord.z+dot(depthOffset,vec2(slope,1.));
                shadeFragment();
            }`;
    }
    const prefix = Array.from(defs, ([k, v]) => '#define ' + k + ' ' + (v === true ? 1 : v) + '\n').join('');
    const vs = prefix + expand(shader.vertexShader, defs),
        fs = prefix + expand(shader.fragmentShader, defs);
    const key = vs + '\n' + fs;
    let spec = renderer.programs.get(key);
    if (!spec) {
        const { desc, ...info } = compileSources(renderer.device, vs, fs);
        spec = { ...info, program: renderer.cache.createProgramSimple(desc) };
        renderer.programs.set(key, spec);
    }
    const source = (f: Params) => shader.uniforms[f.name];
    return {
        spec,
        uniforms: spec.uniforms.map(source),
        textures: spec.samplers.map(source),
        pipeline: null,
    };
}

export function fillDrawBuffer(
    buffer: GfxRenderDynamicUniformBuffer,
    spec: Params,
    lookup: (name: string, ref?: Params) => unknown,
    sources: (Params | undefined)[],
    template: Params | undefined
) {
    if (!spec.words) return 0;
    const start = buffer.allocateChunk(spec.words);
    const data = buffer.mapBufferF32();
    if (template) data.copyWithin(start, template.start, template.start + spec.words);
    let ints;
    for (let field = 0; field < spec.uniforms.length; field++) {
        const f = spec.uniforms[field];
        const ref = sources?.[field];
        if (template && (ref || f.shared) && ref === template.sources[field]) continue;
        const value = ref && !f.fog ? ref.value : lookup(f.name, ref);
        let at = start + f.offset;
        const dst = f.integer ? (ints ??= new Int32Array(data.buffer)) : data;
        if (value == null) {
            dst.fill(0, at, at + f.stride * (f.count || 1));
            continue;
        }
        if (!f.count) {
            switch (f.n) {
                case 1:
                    dst[at] = value;
                    continue;
                case 2:
                    dst[at] = value[0] ?? 0;
                    dst[at + 1] = value[1] ?? 0;
                    continue;
                case 3:
                    dst[at] = value[0] ?? 0;
                    dst[at + 1] = value[1] ?? 0;
                    dst[at + 2] = value[2] ?? 0;
                    continue;
                case 4:
                    dst[at] = value[0] ?? 0;
                    dst[at + 1] = value[1] ?? 0;
                    dst[at + 2] = value[2] ?? 0;
                    dst[at + 3] = value[3] ?? 0;
                    continue;
                case 16:
                    if ((value.elements ?? value).length !== 16) break;
                    dst.set(value.elements ?? value, at);
                    continue;
            }
        }
        const n = f.n === 12 ? 9 : f.n;
        const flat = f.count && typeof value[0] === 'number';
        if (flat && f.stride === n && value.length === n * f.count) {
            dst.set(value, at);
            continue;
        }
        for (let i = 0; i < (f.count || 1); i++, at += f.stride) {
            const entry = f.count && !flat ? value[i] : value;
            const arr = entry?.elements ?? entry;
            const base = flat ? i * n : 0;
            if (n === 1) dst[at] = flat ? value[i] : entry;
            else if (n === 9) {
                for (let j = 0; j < 9; j++) dst[at + j + Math.floor(j / 3)] = arr[base + j];
            } else if (arr) for (let j = 0; j < n; j++) dst[at + j] = arr[base + j] ?? 0;
        }
    }
    return start * 4;
}
