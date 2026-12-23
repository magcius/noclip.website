import type { Params, Shader, TextureLookup } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import { BufferAttribute, BufferGeometry, Material } from './gfx/model.js';

export function applyMaterialOcclusion(
    material: Material,
    geometry: BufferGeometry,
    mesh: Params,
    buffer: ArrayBuffer,
    textures: Params,
    texture: TextureLookup
) {
    const { ao, direct_illumination_occlusion: direct, cavity } = mesh.shader;
    if (!ao && !direct && !cavity) return;

    const count = mesh.vertices;
    const painted = [direct, ao, cavity].some(mask => mask?.vertex != null);
    if (painted) {
        const color =
            mesh.occlusionColors != null
                ? new BufferAttribute(new Uint8Array(buffer, mesh.occlusionColors, count * 4), 4, true)
                : mesh.vertexColor >= 0
                  ? new BufferAttribute(new Float32Array(buffer, mesh.vertexColor, count * 4), 4)
                  : null;
        if (color) geometry.setAttribute('lightWeights', color);
    }

    const secondary = mesh.occlusionUv ?? mesh.detailUv;
    const coordinates = new Set();
    const samplers = new Map();
    const custom = new Map();
    function factor(mask: Params) {
        if (mask?.vertex != null && geometry.hasAttribute('lightWeights')) return 'vertexLight.' + 'rgba'[mask.vertex];
        if (!mask?.map || !textures.has(mask.map)) return '1.';
        const second = mask.uvSet === 2;
        if (second && !(secondary >= 0)) return '1.';
        const uv = second ? 'surfaceDetailUv' : 'surfaceUv';
        coordinates.add(uv);
        const map = texture(mask.map);
        let name = samplers.get(map);
        if (!name) {
            name = (['map', 'normalMap', 'metalnessMap', 'roughnessMap'] as const).find(slot => material[slot] === map);
            if (!name && material.map && mesh.shader.alphaMap === mask.map) name = 'opacityMask';
            if (!name) {
                name = 'surfaceOcclusion' + custom.size;
                custom.set(name, map);
            }
            samplers.set(map, name);
        }
        const channel = 'rgba'[mask.channel];
        const sample = `texture2D(${name},${uv}).${channel}`;
        if (mask !== cavity) return sample;
        return `mix(${sample},textureLod(${name},vec2(.5),16.).${channel},grassFade)`;
    }
    const sunlight = factor(direct),
        ambient = factor(ao),
        specular = factor(cavity);
    if (sunlight === '1.' && ambient === '1.' && specular === '1.') return;
    if (coordinates.has('surfaceDetailUv')) {
        geometry.setAttribute('lightUv2', new BufferAttribute(new Float32Array(buffer, secondary, count * 2), 2));
    }
    const varyings: string[] = [],
        attributes: string[] = [],
        assignments: string[] = [];
    if (geometry.hasAttribute('lightWeights')) {
        varyings.push('varying vec4 vertexLight;');
        attributes.push('attribute vec4 lightWeights;');
        assignments.push('vertexLight=lightWeights;');
    }
    for (const uv of coordinates) {
        varyings.push('varying vec2 ' + uv + ';');
        const second = uv === 'surfaceDetailUv';
        if (second) attributes.push('attribute vec2 lightUv2;');
        assignments.push(uv + '=' + (second ? 'lightUv2' : 'uv') + ';');
    }
    const compile = material.onBeforeCompile,
        key = material.customProgramCacheKey;
    material.customProgramCacheKey = () =>
        key.call(material) + '/occlusion/' + sunlight + '/' + ambient + '/' + specular;
    material.onBeforeCompile = (shader: Shader, renderer: ResortRenderer) => {
        compile.call(material, shader, renderer);
        const common = varyings.join('\n') + '\n';
        const uniforms = [];
        for (const [name, value] of custom) {
            uniforms.push('uniform sampler2D ' + name + ';');
            shader.uniforms[name] = { value };
        }
        if (specular !== '1.') {
            shader.fragmentShader = shader.fragmentShader
                .replace(
                    '#include <normal_fragment_maps>',
                    `
                    float footprint=max(length(dFdx(vNormalMapUv)),length(dFdy(vNormalMapUv)));
                    float grassFade=smoothstep(1./64.,1./8.,footprint);
                    vec3 grassNormal=normal;
                    #include <normal_fragment_maps>
                    normal=normalize(mix(normal,grassNormal,grassFade));`
                )
                .replace(
                    '#include <lights_physical_fragment>',
                    `
                    #include <lights_physical_fragment>
                    float surfaceCavity=${specular};
                    material.specularColor*=surfaceCavity;
                    material.specularF90*=min(1.,2.*surfaceCavity);`
                );
        }
        shader.vertexShader =
            common +
            attributes.join('\n') +
            '\n' +
            shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\n' + assignments.join('\n'));
        shader.fragmentShader =
            common +
            uniforms.join('\n') +
            '\n' +
            shader.fragmentShader
                .replace(
                    '#include <aomap_fragment>',
                    '#include <aomap_fragment>\nfloat surfaceAO=' +
                        ambient +
                        '; reflectedLight.directDiffuse*=' +
                        sunlight +
                        '; reflectedLight.indirectDiffuse*=surfaceAO;'
                )
                .replace(
                    'material.diffuseColor*bounce*occlusion.r',
                    'material.diffuseColor*bounce*(occlusion.r*surfaceAO)'
                );
    };
}
