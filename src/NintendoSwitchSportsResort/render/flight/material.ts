import type { Params, Shader, TextureLookup } from '../types.js';
import {
    AddEquation,
    BufferAttribute,
    BufferGeometry,
    ClampToEdgeWrapping,
    Color,
    CustomBlending,
    Float32BufferAttribute,
    Material,
    OneFactor,
    OneMinusSrcAlphaFactor,
    RepeatWrapping,
    ReverseSubtractEquation,
    SrcAlphaFactor,
    SrcColorFactor,
    SubtractEquation,
    Vector2,
    Vector4,
    ZeroFactor,
} from '../gfx/model.js';

const factors = new Map([
    ['zero', ZeroFactor],
    ['one', OneFactor],
    ['src_alpha', SrcAlphaFactor],
    ['one_minus_src_alpha', OneMinusSrcAlphaFactor],
    ['src_color', SrcColorFactor],
]);
const equations = new Map([
    ['add', AddEquation],
    ['subtract', SubtractEquation],
    ['reverse_subtract', ReverseSubtractEquation],
]);

export function leafUniforms(leaf: Params, response: Params) {
    const s = Math.max(0.001, leaf.scatter),
        w = (1 - s) ** 2;
    const norm = (1 + s) / (2 * Math.PI * (0.4 * (1 - w) * (1 + s) + w * s));
    return {
        leafTransmission: { value: new Vector4(leaf.rate, 1 / s, 0.2 * (1 - w) * norm, w * norm) },
        leafResponse: { value: new Vector4(...(response?.profile ?? [1, 1, 1, 1])) },
    };
}

export function leafLighting(invert: boolean) {
    return `
        uniform vec4 leafTransmission,leafResponse;
        float leafScatter(float scatterCos, float NoV) {
            float phase=leafTransmission.z+leafTransmission.w*pow(clamp(scatterCos,.001,1.),leafTransmission.y);
            float response=mix(leafResponse.x,leafResponse.y,.5+.5*scatterCos);
            response=mix(response,leafResponse.z,pow(${invert ? '1.-NoV' : 'NoV'},leafResponse.w));
            return response*phase;
        }
    `;
}

const tangentArrays = new WeakMap();

function unpackTangents(buffer: ArrayBuffer, offset: number, count: number) {
    let offsets = tangentArrays.get(buffer);
    if (!offsets) tangentArrays.set(buffer, (offsets = new Map()));
    const previous = offsets.get(offset)?.deref();
    if (previous) return previous;
    const source = new Uint32Array(buffer, offset, count),
        values = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
        const word = source[i],
            at = 4 * i;
        values[at] = ((word << 22) >> 22) / 511;
        values[at + 1] = ((word << 12) >> 22) / 511;
        values[at + 2] = ((word << 2) >> 22) / 511;
        values[at + 3] = word >> 30;
    }
    offsets.set(offset, new WeakRef(values));
    return values;
}

export function wetVertexAttribute(mesh: Params, buffer: ArrayBuffer) {
    if (mesh.wetColors != null)
        return new BufferAttribute(new Uint8Array(buffer, mesh.wetColors, mesh.vertices * 4), 4, true);
    if (mesh.shader.wet?.vertex && mesh.vertexColor >= 0)
        return new BufferAttribute(new Float32Array(buffer, mesh.vertexColor, mesh.vertices * 4), 4);
    return null;
}

export function bindFlightChannels(
    geometry: BufferGeometry,
    channels: Params,
    meshBytes: ArrayBuffer,
    sharedBytes: ArrayBuffer,
    count: number,
    usesTangents = true
) {
    for (const [channel, [format, offset]] of Object.entries(channels ?? {})) {
        if (channel === '_t0' && !usesTangents) continue;
        const color = channel.startsWith('_c');
        const size = channel.startsWith('_u') ? 2 : 4;
        const buffer = format === 'mesh' ? meshBytes : sharedBytes;
        const normalized = format === 'rgba8';
        const array = normalized
            ? new Uint8Array(buffer, offset, count * size)
            : format === 'snorm10'
              ? unpackTangents(buffer, offset, count)
              : new Float32Array(buffer, offset, count * size);
        const name = channel === '_t0' ? 'tangent' : color ? 'sourceColor' + channel[2] : 'uv' + channel[2];
        geometry.setAttribute(name, new BufferAttribute(array, size, normalized));
    }
}

export function terrainMaterialKey(
    mesh: Params,
    bindingId: Params,
    material: Material,
    geometry: BufferGeometry,
    atlasNames: Params,
    tile: Params,
    variant?: number
) {
    return JSON.stringify([
        mesh.shader,
        mesh.refs,
        bindingId,
        material.customProgramCacheKey(),
        material.defines,
        Object.keys(geometry.attributes).sort(),
        atlasNames,
        tile,
        variant,
    ]);
}

export function materialTexture(getTexture: TextureLookup, mesh: Params, catalog: Params, binding: Params) {
    if (!binding?.samplers) return getTexture;
    return (name: string, slot?: string) => {
        const original = getTexture(name);
        if (!original.userData.flightSampler) return original;
        const assigned = slot && binding.slots?.[slot];
        const index = mesh.refs[assigned] === name ? assigned : mesh.refs.indexOf(name);
        const state = catalog.samplers[binding.samplers[index]];
        return state
            ? original.userData.flightSampler(
                  state.wrap[0] === 'Clamp' ? ClampToEdgeWrapping : RepeatWrapping,
                  state.wrap[1] === 'Clamp' ? ClampToEdgeWrapping : RepeatWrapping,
                  state
              )
            : original;
    };
}

export function applyFlightSection(material: Material, settings: Params) {
    if (!settings || !material.isMeshStandardMaterial) return;
    const hemi = settings.HemisphereLight,
        compile = material.onBeforeCompile,
        key = material.customProgramCacheKey;
    const energy = (c: Params) => new Color(c?.R ?? 0, c?.G ?? 0, c?.B ?? 0).multiplyScalar(c?.A ?? 1);
    material.customProgramCacheKey = () => key.call(material) + '/flight-section';
    material.onBeforeCompile = (shader: Shader) => {
        compile.call(material, shader);
        Object.assign(shader.uniforms, {
            sectionSky: { value: energy(hemi?.SkyColor) },
            sectionGround: { value: energy(hemi?.GroundColor) },
            sectionAdd: { value: energy(settings.AdditionalLight).multiplyScalar(1 / (4 * Math.PI)) },
            sectionSpecular: { value: hemi?.SpecularScale ?? 1 },
        });
        shader.fragmentShader =
            'uniform vec3 sectionSky,sectionGround,sectionAdd;uniform float sectionSpecular;\n' +
            shader.fragmentShader.replace(
                '#include <aomap_fragment>',
                `
                float sectionY=(transpose(mat3(viewMatrix))*geometryNormal).y;
                vec3 hemiLight=mix(sectionGround,sectionSky,clamp(.5+.5*sectionY,0.,1.));
                reflectedLight.indirectDiffuse+=BRDF_Lambert(material.diffuseColor)*(hemiLight+sectionAdd);
                reflectedLight.indirectSpecular+=(sectionSpecular*hemiLight+sectionAdd)*
                    EnvironmentBRDF(geometryNormal,geometryViewDir,material.specularColor,material.specularF90,material.roughness);
                #include <aomap_fragment>`
            );
    };
}

export function applyDistanceExposure(
    material: Material,
    env: Params,
    rate: number,
    surface = material.isShaderMaterial ? 'surface' : null,
    light = surface ? 'result' : 'outgoingLight'
) {
    if (!rate || !env?.AdHocExposureIsEnable) return;
    const {
        AdHocExposureMapNear: near,
        AdHocExposureMapFar: far,
        AdHocExposureMapOutNear: outNear,
        AdHocExposureMapOutFar: outFar,
        AdHocExposureMap: scale,
    } = env;
    if (!(far > near && outFar > outNear) || !Number.isFinite(scale)) return;
    const previous = material.onBeforeCompile,
        key = material.customProgramCacheKey;
    material.customProgramCacheKey = () => key.call(material) + '/distance-exposure';
    material.onBeforeCompile = (shader: Shader) => {
        previous.call(material, shader);
        shader.uniforms.flightExposureRange = {
            value: new Vector4(near, 1 / (far - near), outFar, 1 / (outFar - outNear)),
        };
        shader.uniforms.flightExposureScale = { value: (scale - 1) * rate };
        const fog = `${light}=surfaceHaze(${light},${surface ?? 'courseWorld'});`;
        const beforeFog = shader.fragmentShader.includes(fog)
            ? fog
            : surface
              ? 'gl_FragColor=vec4(' + light + ','
              : shader.fragmentShader.includes('if(flightFogCount>0){')
                ? 'if(flightFogCount>0){'
                : '#include <opaque_fragment>';
        const distance = surface ? 'distance(cameraPosition,' + surface + ')' : 'length(vViewPosition)';
        shader.fragmentShader =
            'uniform vec4 flightExposureRange;uniform float flightExposureScale;\n' +
            shader.fragmentShader.replace(
                beforeFog,
                `float flightEyeDistance=${distance};vec4 er=flightExposureRange;
             ${light}*=1.+flightExposureScale*clamp((flightEyeDistance-er.x)*er.y,0.,1.)*clamp((er.z-flightEyeDistance)*er.w,0.,1.);
             ${beforeFog}`
            );
    };
}

export function applyScrollPattern(
    material: Material,
    pattern: Params,
    texture: TextureLookup,
    time: { value: number }
) {
    const previous = material.onBeforeCompile,
        key = material.customProgramCacheKey;
    material.customProgramCacheKey = () => key.call(material) + '/scroll-pattern/' + !!pattern.reverseUV;
    material.onBeforeCompile = (shader: Shader) => {
        previous.call(material, shader);
        Object.assign(shader.uniforms, {
            patternTexture: { value: texture(pattern.map, '_n0') },
            patternTime: time,
            patternColors: { value: pattern.colors.map((c: number[]) => new Vector4(...c)) },
            patternAccent: { value: new Vector4(...pattern.accent) },
            patternScroll: { value: new Vector4(...pattern.scroll) },
            patternGain: { value: new Vector2(pattern.baseGain, pattern.arrowGain) },
            ...(pattern.reverseUV ? { patternReverse: { value: new Vector4(...pattern.reverseUV) } } : {}),
        });
        shader.vertexShader =
            'varying vec2 patternUv,patternMaskUv;\n' +
            shader.vertexShader.replace(
                '#include <uv_vertex>',
                `
            #include <uv_vertex>
            patternUv=uv;
            patternMaskUv=uv;
            ${
                pattern.reverseUV
                    ? `mat4 patternWorld=modelMatrix;
            #ifdef USE_INSTANCING
                patternWorld=modelMatrix*instanceMatrix;
            #endif
            vec2 eyeOffset=patternWorld[3].xz-cameraPosition.xz;
            if(dot(normalize(eyeOffset),normalize(patternWorld[2].xz))>.001)
                patternMaskUv=uv*patternReverse.xy+patternReverse.zw;`
                    : ''
            }`
            );
        if (pattern.reverseUV) shader.vertexShader = 'uniform vec4 patternReverse;\n' + shader.vertexShader;
        shader.fragmentShader =
            `varying vec2 patternUv,patternMaskUv;
            uniform sampler2D patternTexture;uniform float patternTime;
            uniform vec4 patternColors[4],patternAccent,patternScroll;uniform vec2 patternGain;\n` +
            shader.fragmentShader.replace(
                '#include <emissivemap_fragment>',
                `
                vec4 scroll=patternScroll*(.1*patternTime);
                vec2 uv=patternMaskUv;
                vec2 detail=texture2D(patternTexture,uv+vec2(.5,scroll.z*1.5)).gb;
                vec4 masks=vec4(texture2D(patternTexture,uv+vec2(0.,scroll.x)).r,
                                texture2D(patternTexture,uv+vec2(0.,scroll.y)).g*detail.x,
                                texture2D(patternTexture,uv+vec2(0.,scroll.z)).b*detail.y*2.,
                                texture2D(patternTexture,uv+vec2(0.,scroll.w)).a);
                float blend=smoothstep(0.,1.,abs(2.*fract(patternUv.y+patternColors[2].a)-1.));
                vec3 base=mix(patternColors[0].rgb,patternColors[1].rgb,blend);
                vec3 pattern=base+masks.r+patternAccent.rgb*(patternAccent.a*masks.g)
                           +patternColors[3].rgb*(patternColors[3].a*masks.b);
                totalEmissiveRadiance*=mix(base*pattern*patternGain.x,patternColors[2].rgb*patternGain.y,masks.a);
            `
            );
    };
}

export function applyFlightBlend(material: Material, blend: string[]) {
    if (!blend) return;
    const [src, dst, srcAlpha, dstAlpha, rgbOp, alphaOp] = blend;
    if (![src, dst, srcAlpha, dstAlpha].every(v => factors.has(v)) || ![rgbOp, alphaOp].every(v => equations.has(v)))
        throw new Error('Unsupported flight blend state ' + blend.join('/'));
    material.transparent = true;
    material.forceSinglePass = true;
    material.blending = CustomBlending;
    material.blendSrc = factors.get(src)!;
    material.blendDst = factors.get(dst)!;
    material.blendSrcAlpha = factors.get(srcAlpha)!;
    material.blendDstAlpha = factors.get(dstAlpha)!;
    material.blendEquation = equations.get(rgbOp)!;
    material.blendEquationAlpha = equations.get(alphaOp)!;
}

export function applyFirefly(material: Material, geometry: BufferGeometry, native: Params, weights: number[]) {
    if (!geometry.hasAttribute('sourceColor0') && (!weights || weights.length !== geometry.attributes.position.count))
        throw new Error('Sea firefly lacks its native vertex coverage');
    geometry.setAttribute(
        'fireflyWeight',
        geometry.getAttribute('sourceColor0') ?? new Float32BufferAttribute(weights, 1)
    );
    const previous = material.onBeforeCompile,
        key = material.customProgramCacheKey;
    material.customProgramCacheKey = () => key.call(material) + '/sea-firefly';
    material.onBeforeCompile = (shader: Shader) => {
        previous(shader);
        shader.uniforms.fireflyParams = { value: new Vector4(native.tiling, native.power, native.near, native.far) };
        shader.vertexShader =
            'attribute float fireflyWeight; varying float flyWeight; varying vec2 flyUv;\n' +
            shader.vertexShader.replace(
                '#include <begin_vertex>',
                '#include <begin_vertex>\n flyWeight=fireflyWeight;flyUv=uv;'
            );
        shader.fragmentShader =
            'varying float flyWeight;varying vec2 flyUv;uniform vec4 fireflyParams;\n' +
            shader.fragmentShader
                .replace(
                    '#include <alphatest_fragment>',
                    `
                vec3 flySample=texture2D(emissiveMap,flyUv*fireflyParams.x).rgb;
                float flyCoverage=sqrt(pow(abs(flyWeight),fireflyParams.y)*
                    (1.-smoothstep(fireflyParams.z,fireflyParams.w,length(vViewPosition))));
                diffuseColor.a=flySample.r*flyCoverage;
                #include <alphatest_fragment>`
                )
                .replace(
                    '#include <emissivemap_fragment>',
                    `vec3 fireflyRadiance=totalEmissiveRadiance*flySample;
                totalEmissiveRadiance=flyCoverage*sqrt(fireflyRadiance/(1.+.125*fireflyRadiance.b));`
                )
                .replace(
                    'vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;',
                    'vec3 outgoingLight = totalEmissiveRadiance;'
                );
    };
}
