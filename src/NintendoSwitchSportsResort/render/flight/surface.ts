import { shaderParts } from '../gfx/shaders.js';
import type { Own, Params, Shader, TextureLookup } from '../types.js';
import {
    Box3,
    BufferAttribute,
    BufferGeometry,
    Color,
    Data3DTexture,
    Euler,
    LinearFilter,
    Material,
    MathUtils,
    Matrix4,
    PerspectiveCamera,
    Quaternion,
    RedFormat,
    RepeatWrapping,
    Vector2,
    Vector3,
    Vector4,
} from '../gfx/model.js';
import { leafLighting, leafUniforms } from './material.js';
import { applyMaterialOcclusion } from '../material-occlusion.js';

export async function flightFogNoise(bytes: ArrayBuffer, own: Own) {
    const raw = await new Response(
        new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    ).arrayBuffer();
    if (raw.byteLength !== 64 ** 3) throw Error('Invalid flight fog volume');
    const map = own(new Data3DTexture(new Uint8Array(raw), 64, 64, 64));
    map.format = RedFormat;
    map.wrapS = map.wrapT = map.wrapR = RepeatWrapping;
    map.minFilter = map.magFilter = LinearFilter;
    map.unpackAlignment = 1;
    map.needsUpdate = true;
    return map;
}

export function flightVolumes(course: Params, noise = null) {
    const env = course.lighting ?? {};
    const vecs = 7,
        stride = vecs * 4;
    const groups = new Map();
    const lat = MathUtils.degToRad(env.MainLightDirLatitude ?? 60),
        lon = MathUtils.degToRad(env.MainLightDirLongitude ?? 15);
    const sun = new Vector3(Math.sin(lon) * Math.cos(lat), Math.sin(lat), Math.cos(lon) * Math.cos(lat));
    function profile(p: Params) {
        const get = (name: string, fallback: number | Params = 0) =>
            p['FogNoise' + name] ?? env['NoiseFog' + name] ?? fallback;
        const range = (name: string, side: number) =>
            p['FogNoise' + name + (side ? 'Far' : 'Near')] ?? env['NoiseFog' + name]?.[side ? 'Y' : 'X'] ?? 0;
        const scroll = get('ScrollVector', {}),
            speed = get('ScrollSpeed');
        const ambient = get('AmbientLightColor', { R: 0, G: 0, B: 0 }),
            sunColor = env.MainLightDiffuseColor;
        const albedo = get('Albedo', {}),
            ambientPower = get('AmbientLightIntensity', 1);
        const directPower = get('MainLightAttenuation', 1) * (env.MainLightIntensity ?? 0);
        const color = (rgb: Params, power: number) =>
            ['R', 'G', 'B'].map(c => ((rgb?.[c] ?? 1) * power * (albedo[c] ?? 1)) / (4 * Math.PI));
        const density = (value: number) => MathUtils.clamp(value ** 3, 0, 1);
        return new Float32Array([
            get('StartOffsetDistance'),
            get('HeightAttenuationOffset'),
            Math.max(0.01, density(get('HeightAttenuation'))),
            get('MaxAlpha', 1),
            range('DensityFadeRange', 0),
            range('DensityFadeRange', 1),
            density(p.FogNoiseFogDensity ?? env.NoiseFogDensity ?? 0),
            density(get('DensityFar', 0.01)),
            ...color(ambient, ambientPower),
            get('ScatteringAniso'),
            ...color(sunColor, directPower),
            0,
            get('NearTextureScale', 40),
            get('NearStrengthMin'),
            get('NearStrength', 3),
            get('NearContrast', 1),
            get('FarTextureScale', 200),
            get('FarStrengthMin'),
            get('FarStrength', 2),
            get('FarContrast', 1),
            range('NoiseFadeRange', 0),
            range('NoiseFadeRange', 1),
            get('NearAttenuationDist'),
            get('FarAttenuationDist'),
            (scroll.X ?? 0) * speed,
            (scroll.Y ?? 0) * speed,
            (scroll.Z ?? 0) * speed,
            get('SceneWindRatio'),
        ]);
    }
    const outdoor = profile({});
    if (!env.NoiseFogIsEnable) outdoor[3] = 0;
    for (const v of course.volumes ?? []) {
        const p = course.volumeProfiles?.[v.profile];
        if (!p?.FogNoiseIsEnable) continue;
        const transform = new Matrix4().compose(
            new Vector3(...v.position),
            new Quaternion().setFromEuler(new Euler(...(v.rotation as [number, number, number]), 'ZYX')),
            new Vector3(...v.scale)
        );
        const half = new Vector3(...v.half);
        const bounds = new Box3()
            .setFromCenterAndSize(new Vector3(...v.center), half.clone().multiplyScalar(2))
            .applyMatrix4(transform);
        const inverse = new Matrix4()
            .makeScale(1 / half.x, 1 / half.y, 1 / half.z)
            .multiply(new Matrix4().makeTranslation(...(v.center.map((x: number) => -x) as [number, number, number])))
            .multiply(transform.invert());
        if (!groups.has(v.profile))
            groups.set(v.profile, {
                priority: p.Priority ?? 0,
                rate: p.InterpolationDistanceRate ?? 1,
                data: profile(p),
                boxes: [],
            });
        groups.get(v.profile).boxes.push({ bounds, inverse });
    }
    const profiles = [...groups.values()].sort((a, b) => b.priority - a.priority);
    const data = new Float32Array((profiles.length + 1) * stride),
        local = new Vector3(),
        lastEye = new Vector3(Infinity, Infinity, Infinity);
    const uniforms = {
        flightFogCount: { value: 0 },
        flightFogData: { value: data },
        flightFogSun: { value: sun },
        flightFogOffset: { value: new Vector3() },
        flightFogNoise: { value: noise },
    };
    let previousTime = 0;
    const velocity = new Vector3(),
        scroll = new Vector4();
    function contribute(source: Params, weight: number) {
        if (weight <= 0) return;
        scroll.x += weight * source[stride];
        scroll.y += weight * source[stride + 1];
        scroll.z += weight * source[stride + 2];
        scroll.w += weight * source[stride + 3];
        if (source[3] <= 0) return;
        const offset = uniforms.flightFogCount.value * stride;
        uniforms.flightFogCount.value++;
        data.set(source.subarray(0, stride), offset);
        data[offset + 3] *= weight;
    }
    return {
        update(camera: PerspectiveCamera, time = 0, wind: Params) {
            if (!lastEye.equals(camera.position)) {
                lastEye.copy(camera.position);
                uniforms.flightFogCount.value = 0;
                scroll.set(0, 0, 0, 0);
                let remaining = 1;
                for (const group of profiles) {
                    let peak = 0;
                    for (const box of group.boxes) {
                        if (!box.bounds.containsPoint(lastEye)) continue;
                        local.copy(lastEye).applyMatrix4(box.inverse);
                        const edge = 1 - Math.max(Math.abs(local.x), Math.abs(local.y), Math.abs(local.z));
                        peak = Math.max(peak, MathUtils.smoothstep(edge * group.rate, 0, 1));
                    }
                    if (!peak) continue;
                    contribute(group.data, remaining * peak);
                    remaining *= 1 - peak;
                    if (remaining <= 0) break;
                }
                contribute(outdoor, remaining);
            }
            velocity.set(-scroll.x, -scroll.y, -scroll.z);
            if (wind) {
                velocity.x += wind.x * wind.z * scroll.w;
                velocity.z += wind.y * wind.z * scroll.w;
            }
            uniforms.flightFogOffset.value.addScaledVector(velocity, time - previousTime);
            previousTime = time;
        },
        apply(mat: Material, water = false) {
            const compile = mat.onBeforeCompile,
                key = mat.customProgramCacheKey;
            mat.customProgramCacheKey = () => key.call(mat) + '/flight-volume/' + Number(!!noise);
            mat.onBeforeCompile = (shader: Shader) => {
                compile.call(mat, shader);
                Object.assign(shader.uniforms, uniforms);
                const marker = water ? 'gl_FragColor=vec4(result,alpha);' : '#include <opaque_fragment>';
                const light = water ? 'result' : 'outgoingLight';
                shader.fragmentShader =
                    `uniform int flightFogCount;
                    uniform vec4 flightFogData[${data.length / 4}];
                    uniform vec3 flightFogOffset,flightFogSun;
                    ${noise ? 'uniform highp sampler3D flightFogNoise;' : ''}
                    float flightNoiseStrength(vec3 pos,vec4 params,float dist,float attenuation){
                        float n=${noise ? 'texture(flightFogNoise,pos/max(params.x,.0001)).r' : '.5'};
                        float strength=mix(params.y,params.z,clamp((n-.5)*params.w+.5,0.,1.));
                        return mix(strength,1.,clamp(dist/max(attenuation,.0001),0.,1.));
                    }
                    ` +
                    shader.fragmentShader.replace(
                        marker,
                        `
                    if(flightFogCount>0){
                        vec3 segment=${water ? 'surface-cameraPosition' : 'transpose(mat3(viewMatrix))*(-vViewPosition)'};
                        float dist=length(segment);
                        vec3 ray=segment/max(dist,.0001),p=cameraPosition+segment+flightFogOffset;
                        vec3 fogDelta=vec3(0.);
                        for(int i=0;i<flightFogCount;i++){
                            int j=i*${vecs};
                            vec4 shape=flightFogData[j],density=flightFogData[j+1],ambient=flightFogData[j+2],fade=flightFogData[j+6];
                            float path=max(0.,dist-shape.x);
                            float nearNoise=flightNoiseStrength(p,flightFogData[j+4],path,fade.z);
                            float farNoise=flightNoiseStrength(p,flightFogData[j+5],path,fade.w);
                            float strength=max(0.,mix(nearNoise,farNoise,clamp((path-fade.x)/max(fade.y-fade.x,1.),0.,1.)));
                            float rate=mix(density.z,density.w,clamp((path-density.x)/max(density.y-density.x,1.),0.,1.));
                            float falloff=ray.y*shape.z;
                            float column=exp(-(cameraPosition.y+ray.y*shape.x-shape.y)*shape.z);
                            float opticalDepth=abs(falloff*path)<.0001 ? column*path : column*(1.-exp(-falloff*path))/falloff;
                            float a=shape.w*(1.-exp(-rate*max(opticalDepth,0.)*strength));
                            float g=ambient.w,phase=(1.-g*g)/pow(max(.0001,1.+g*g-2.*g*dot(ray,flightFogSun)),1.5);
                            fogDelta+=(ambient.rgb+flightFogData[j+3].rgb*phase-${light})*a;
                        }
                        ${light}+=fogDelta;
                    }
                    ${marker}`
                    );
            };
        },
    };
}

export function islandTerrain(
    material: Material,
    g: BufferGeometry,
    shape: Params,
    buffer: ArrayBuffer,
    textures: Params,
    texture: TextureLookup,
    colorChoice = 0,
    binding: Params,
    hasOpacityMap = !!shape.shader.alphaMap,
    nightFactor = 0
) {
    const source = shape.shader;
    const palette = source.vehiclePalette;
    if (palette?.colors.length && material.map && textures.has(palette.mask)) {
        const colors = palette.colors[colorChoice % palette.colors.length];
        const dye = texture(palette.mask);
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key() + '/vehiclePalette';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.uniforms.vehicleDye = { value: dye };
            shader.uniforms.vehicleColors = {
                value: palette.channels.map((i: number) => (i >= 0 ? new Color(...colors[i]) : new Color(1, 1, 1))),
            };
            shader.fragmentShader =
                'uniform sampler2D vehicleDye;uniform vec3 vehicleColors[3];\n' +
                shader.fragmentShader.replace(
                    '#include <color_fragment>',
                    `#include <color_fragment>
                    vec3 dye=texture2D(vehicleDye,vMapUv).rgb;
                    diffuseColor.rgb*=mix(vec3(1.),vehicleColors[0],dye.r)
                        *mix(vec3(1.),vehicleColors[1],dye.g)*mix(vec3(1.),vehicleColors[2],dye.b);`
                );
        };
    }
    applyMaterialOcclusion(material, g, shape, buffer, textures, texture);
    if (binding?.interior && material.map) {
        const pane = binding.interior,
            compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key.call(material) + '/room-interior';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            Object.assign(shader.uniforms, {
                roomWalls: { value: texture(pane.diffuse) },
                roomEmission: { value: texture(pane.emission) },
                roomMask: { value: texture(pane.mask) },
                roomCurtain: { value: texture(pane.curtain) },
                roomLayout: { value: new Vector4(...pane.room) },
                glassColor: { value: new Vector4(...pane.glass) },
            });
            shader.vertexShader =
                'varying vec2 roomCoord;\n' +
                shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\nroomCoord=uv;');
            shader.fragmentShader =
                `uniform sampler2D roomWalls,roomEmission,roomMask,roomCurtain;
                uniform vec4 roomLayout,glassColor;varying vec2 roomCoord;
                vec2 interiorAtlasUV(vec2 uv,vec3 ray){
                    vec2 local=fract(uv);
                    ray.x*=roomLayout.x;
                    vec2 side=(step(vec2(0.),ray.xy)-local)/(sign(ray.xy)*max(abs(ray.xy),vec2(.00001))+vec2(equal(ray.xy,vec2(0.)))*.00001);
                    side=mix(vec2(10000.),side,greaterThan(abs(ray.xy),vec2(.00001)));
                    float back=(roomLayout.y-.001)/max(ray.z,.00001);
                    vec3 hit=vec3(local,0.)+min(back,min(side.x,side.y))*ray;
                    float face=1.;vec2 wall=hit.xy;
                    if(side.x<back && side.x<side.y){
                        face=ray.x>0.?2.:0.;wall=vec2(hit.z/roomLayout.y,hit.y);
                        if(ray.x>0.)wall.x=1.-wall.x;
                    }else if(side.y<back){
                        face=ray.y>0.?4.:3.;wall=vec2(hit.x,hit.z/roomLayout.y);
                        if(ray.y<0.)wall.y=1.-wall.y;
                    }
                    vec2 grid=vec2(5.,roomLayout.w);
                    vec2 inset=.5*grid/vec2(textureSize(roomWalls,0));
                    return (vec2(face,mod(floor(uv.y),roomLayout.w))+clamp(wall,inset,1.-inset))/grid;
                }\n` +
                shader.fragmentShader
                    .replace(
                        '#include <map_fragment>',
                        `
                    vec2 stx=dFdx(roomCoord),sty=dFdy(roomCoord);
                    vec3 dpX=dFdx(-vViewPosition),dpY=dFdy(-vViewPosition);
                    vec3 n=normalize(vNormal),view=normalize(vViewPosition);
                    float handed=sign(stx.x*sty.y-stx.y*sty.x);
                    vec3 tangent=normalize((dpX*sty.y-dpY*stx.y)*handed);
                    vec3 bitangent=normalize((dpY*stx.x-dpX*sty.x)*handed);
                    vec2 wall=interiorAtlasUV(roomCoord,vec3(-dot(tangent,view),-dot(bitangent,view),dot(n,view)));
                    float frame=texture2D(roomMask,vMapUv).a,cover=mix(glassColor.a,1.,frame);
                    diffuseColor.rgb*=mix(texture2D(roomWalls,wall).rgb,mix(glassColor.rgb,texture2D(map,vMapUv).rgb,frame),cover);
                `
                    )
                    .replace(
                        '#include <emissivemap_fragment>',
                        `
                    totalEmissiveRadiance=mix(texture2D(roomEmission,wall).rgb,frame*texture2D(roomCurtain,vMapUv).rgb,cover);`
                    );
        };
    }
    if (source.emissionUv2 && material.emissiveMap && g.hasAttribute('uv2')) {
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key() + '/emissionUv2';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.vertexShader =
                'attribute vec2 uv2; varying vec2 vEmissionUv;\n' +
                shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\n vEmissionUv=uv2;');
            shader.fragmentShader =
                'varying vec2 vEmissionUv;\n' +
                shader.fragmentShader.replace(
                    '#include <emissivemap_fragment>',
                    'totalEmissiveRadiance*=texture2D(emissiveMap,vEmissionUv).rgb;'
                );
        };
    }
    if (source.window && source.mode === 'translucent') {
        const pane = source.window,
            compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        const frame = material.map && textures.has(pane.frame) ? texture(pane.frame) : null;
        const light = nightFactor > 0 && binding?.windowLight;
        material.customProgramCacheKey = () => key.call(material) + (light ? '/lit-window/' : '/day-window/') + !!frame;
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            if (frame) shader.uniforms.windowMask = { value: frame };
            shader.uniforms.windowTint = { value: new Color(...pane.tint) };
            shader.uniforms.windowOpacity = { value: pane.opacity };
            if (light) {
                shader.uniforms.windowRange = { value: new Vector4(...light.distance) };
                shader.uniforms.windowAngle = { value: new Vector3(...light.angle) };
                shader.uniforms.windowNear = {
                    value: new Color(...(source.color0 as [number, number, number])).multiplyScalar(pane.opacity),
                };
                shader.uniforms.windowNight = { value: nightFactor };
                shader.fragmentShader =
                    `
                    uniform vec4 windowRange;
                    uniform vec3 windowAngle, windowNear;
                    uniform float windowNight;
                ` +
                    shader.fragmentShader.replace(
                        '#include <emissivemap_fragment>',
                        `
                    #include <emissivemap_fragment>
                    float windowFacing=saturate(dot(normal,normalize(vViewPosition)));
                    totalEmissiveRadiance*=windowFade*saturate(pow(windowFacing,windowAngle.x)*windowAngle.y+windowAngle.z);
                `
                    );
            }
            shader.fragmentShader =
                'uniform sampler2D windowMask; uniform vec3 windowTint; uniform float windowOpacity;\n' +
                shader.fragmentShader.replace(
                    '#include <alphatest_fragment>',
                    `
                    float frameCoverage=${frame ? 'texture2D(windowMask,vMapUv).a' : '0.'};
                    ${
                        light
                            ? `
                    float windowDistance=saturate((length(vViewPosition)-windowRange.x)/(windowRange.y-windowRange.x));
                    float windowFade=windowNight*smoothstep(0.,1.,mix(windowRange.z,windowRange.w,windowDistance));
                    vec3 paneTint=mix(windowNear,windowTint,windowFade);
                    float paneOpacity=mix(windowOpacity,1.,windowFade);
                    `
                            : `
                    vec3 paneTint=windowTint;
                    float paneOpacity=windowOpacity;
                    `
                    }
                    diffuseColor.rgb=mix(paneTint,diffuseColor.rgb,frameCoverage);
                    diffuseColor.a=mix(paneOpacity,1.,frameCoverage);
                    #include <alphatest_fragment>`
                );
        };
    }
    if (source.rockHeat && material.map && textures.has(source.rockHeat.mask)) {
        const heat = source.rockHeat,
            compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        const painted = shape.heatColors != null;
        if (painted)
            g.setAttribute(
                'rockWeights',
                new BufferAttribute(new Uint8Array(buffer, shape.heatColors, shape.vertices * 4), 4, true)
            );
        material.customProgramCacheKey = () => key() + '/lava-rock/' + painted;
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.uniforms.rockMask = { value: texture(heat.mask) };
            shader.uniforms.hotRock = { value: new Color(...heat.hot) };
            shader.uniforms.coolRock = { value: new Color(...heat.cool) };
            shader.uniforms.heatRange = { value: new Vector4(...heat.range) };
            shader.uniforms.coldRock = { value: new Color(...(heat.cold ?? [0, 0, 0])) };
            shader.uniforms.heatBias = { value: heat.bias ?? 0 };
            shader.vertexShader =
                (painted ? 'attribute vec4 rockWeights;\n' : '') +
                'varying float crustMask;\n' +
                shader.vertexShader.replace(
                    '#include <begin_vertex>',
                    '#include <begin_vertex>\n crustMask=' + (painted ? 'rockWeights.r;' : '0.;')
                );
            shader.fragmentShader =
                'varying float crustMask; uniform sampler2D rockMask; uniform vec3 hotRock,coolRock,coldRock; uniform vec4 heatRange; uniform float heatBias;\n' +
                shader.fragmentShader.replace(
                    '#include <emissivemap_fragment>',
                    `
                    #include <emissivemap_fragment>
                    vec2 flow=vec2(courseTime*heatRange.x), rockUv=vMapUv*3.;
                    float field=texture2D(rockMask,(rockUv-flow)*(1.1*heatRange.y)).r
                               *texture2D(rockMask,(rockUv+flow)*heatRange.y).r*texture2D(rockMask,vMapUv).b;
                    float threshold=clamp(clamp(crustMask+heatBias,0.,1.)+heatRange.w-.49,0.,1.);
                    float ramp=2.*smoothstep(0.,max(threshold,1.e-6),field);
                    totalEmissiveRadiance+=mix(mix(hotRock,coolRock,min(ramp,1.)),coldRock,max(ramp-1.,0.));`
                );
        };
    }
    if (source.fallingWater && material.map) {
        const fall = source.fallingWater,
            compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key() + '/flowing-sheet';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.uniforms.fallRate = { value: new Vector2(...fall.speed) };
            shader.uniforms.fallRepeat = { value: new Vector4(...fall.scale) };
            shader.uniforms.fallTint = { value: new Color(...fall.tint) };
            shader.fragmentShader =
                'uniform vec2 fallRate;uniform vec4 fallRepeat;uniform vec3 fallTint;\n' +
                shader.fragmentShader.replace(
                    '#include <map_fragment>',
                    `
                    vec4 sheetA=texture2D(map,vMapUv*fallRepeat.xy-vec2(0.,courseTime*fallRate.x));
                    vec4 sheetB=texture2D(map,vMapUv*fallRepeat.zw-vec2(0.,courseTime*fallRate.y));
                    diffuseColor.rgb*=fallTint*mix(sheetA.rgb,sheetB.rgb,.5);
                    diffuseColor.a*=max(sheetA.a,sheetB.a);`
                );
        };
    }
    if (source.emissionOnly && !source.waterfall) {
        material.color.setRGB(0, 0, 0);
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        const headlight = shape.material === 'BGOBJ_Isd_TransportTruck00_Light';
        material.customProgramCacheKey = () => key() + (headlight ? '/headlight' : '/emissionOnly');
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.fragmentShader = shader.fragmentShader.replace(
                'vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;',
                'vec3 outgoingLight = totalEmissiveRadiance;'
            );
            if (headlight)
                shader.fragmentShader = shader.fragmentShader.replace(
                    '#include <alphatest_fragment>',
                    `
                #include <alphatest_fragment>
                if (vMapUv.x > .9) {
                    float facing = abs(dot(normalize(vNormal), normalize(vViewPosition)));
                    diffuseColor.a *= smoothstep(0., .75, facing);
                }`
                );
        };
    }
    if (source.decal) {
        material.polygonOffset = true;
        material.polygonOffsetFactor = -1;
        material.polygonOffsetUnits = -1;
    }
    if (shape.sealColors != null) {
        g.setAttribute(
            'sealWeights',
            new BufferAttribute(new Uint8Array(buffer, shape.sealColors, shape.vertices * 4), 4, true)
        );
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key() + '/sealCoverage';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.vertexShader =
                'attribute vec4 sealWeights; varying float sealThreshold;\n' +
                shader.vertexShader.replace(
                    '#include <begin_vertex>',
                    '#include <begin_vertex>\n sealThreshold=sealWeights.a;'
                );
            shader.fragmentShader =
                'varying float sealThreshold;\n' +
                shader.fragmentShader.replace(
                    '#include <alphatest_fragment>',
                    'if(diffuseColor.a<=sealThreshold) discard;'
                );
        };
    }
    if (shape.opacityColors != null || g.hasAttribute('opacityWeights')) {
        if (!g.hasAttribute('opacityWeights'))
            g.setAttribute(
                'opacityWeights',
                new BufferAttribute(new Uint8Array(buffer, shape.opacityColors, shape.vertices * 4), 4, true)
            );
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        const channel = 'rgba'[Number(binding?.vertexAlpha ?? source.alphaChannel)] ?? 'a';
        const alpha = hasOpacityMap ? 'diffuseColor.a' : 'opacity';
        const coverage =
            binding?.opacityOperation === 'subtractSignedVertex'
                ? `clamp(${alpha}-(2.*decalOpacity-1.),0.,1.)`
                : `${alpha}*decalOpacity`;
        material.customProgramCacheKey = () => key() + '/vtxOpacity/' + channel + '/' + coverage;
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.vertexShader =
                'attribute vec4 opacityWeights; varying float decalOpacity;\n' +
                shader.vertexShader.replace(
                    '#include <begin_vertex>',
                    '#include <begin_vertex>\n decalOpacity=opacityWeights.' + channel + ';'
                );
            shader.fragmentShader =
                'varying float decalOpacity;\n' +
                shader.fragmentShader.replace(
                    '#include <alphatest_fragment>',
                    'diffuseColor.a=' + coverage + ';\n#include <alphatest_fragment>'
                );
        };
    }
    if (binding?.alphaRim) {
        const [start, exponent, intensity, min, max] = binding.alphaRim;
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key() + '/alphaRim';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.uniforms.alphaRimCurve = { value: new Vector3(start, exponent, intensity) };
            shader.uniforms.alphaRimRange = { value: new Vector2(min, max) };
            shader.fragmentShader =
                'uniform vec3 alphaRimCurve;uniform vec2 alphaRimRange;\n' +
                shader.fragmentShader.replace(
                    '#include <alphatest_fragment>',
                    `
                    #ifdef FLAT_SHADED
                        vec3 rimNormal=normalize(cross(dFdx(vViewPosition),dFdy(vViewPosition)));
                    #else
                        vec3 rimNormal=normalize(vNormal);
                    #endif
                    float rim=clamp(1.-dot(normalize(vViewPosition),rimNormal),0.,1.);
                    rim=clamp((rim-alphaRimCurve.x)/max(1.-alphaRimCurve.x,1.e-6),0.,1.);
                    float rimWeight=clamp(pow(rim,alphaRimCurve.y)*alphaRimCurve.z,0.,1.);
                    diffuseColor.a=clamp(diffuseColor.a,0.,1.)*mix(alphaRimRange.x,alphaRimRange.y,rimWeight);
                    #include <alphatest_fragment>`
                );
        };
    }
    if (source.lava && material.map && material.emissiveMap && textures.has(source.lava.field)) {
        const p = source.lava,
            flow = texture(p.field),
            compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key() + '/lava';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            Object.assign(shader.uniforms, {
                lavaField: { value: flow },
                lavaLow: { value: new Color(...p.low) },
                lavaHigh: { value: new Color(...p.high) },
                lavaParams: { value: new Vector4(...(binding?.lavaFlow ?? [p.intensity, 2, p.speed, p.distortion])) },
            });
            shader.fragmentShader =
                'uniform sampler2D lavaField;uniform vec3 lavaLow,lavaHigh;uniform vec4 lavaParams;\n' +
                shader.fragmentShader
                    .replace(
                        '#include <map_fragment>',
                        `
                    vec2 flow=texture2D(lavaField,vMapUv).rg*2.-1.;
                    float phase=fract(courseTime*lavaParams.w),other=fract(phase+.5);
                    vec2 lavaA=vMapUv-flow*phase*lavaParams.z,lavaB=vMapUv-flow*other*lavaParams.z;
                    float w=abs(2.*phase-1.);
                    diffuseColor*=mix(texture2D(map,lavaA),texture2D(map,lavaB),w);
                `
                    )
                    .replace(
                        '#include <emissivemap_fragment>',
                        `
                    vec4 heat=mix(texture2D(emissiveMap,lavaA),texture2D(emissiveMap,lavaB),w);
                    totalEmissiveRadiance*=mix(lavaHigh,lavaLow,heat.a)*pow(abs(1.-heat.rgb),vec3(lavaParams.y))*lavaParams.x;
                `
                    )
                    .replace(
                        '#include <normal_fragment_maps>',
                        shaderParts.normal_fragment_maps.replace(
                            'texture2D( normalMap, vNormalMapUv )',
                            'mix(texture2D(normalMap,lavaA),texture2D(normalMap,lavaB),w)'
                        )
                    );
        };
    }
    applyFieldSurface(material, g, shape, buffer, textures, texture, binding);
}

export function applyFieldSurface(
    material: Material,
    g: BufferGeometry,
    shape: Params,
    buffer: ArrayBuffer,
    textures: Params,
    texture: TextureLookup,
    binding: Params
) {
    const source = shape.shader,
        layer = source.layer;
    const response = binding?.leafResponse;
    const aligned = source.leafLight ?? binding?.leafLight;
    const leaf = aligned ?? response;
    if (source.halfLambert || leaf) {
        const thickness = leaf && material.map && textures.has(leaf.mask) ? texture(leaf.mask) : null;
        const channel = 'rgba'[leaf?.channel] ?? 'r';
        const cavity = thickness && 'rgba'[binding?.leafCavity];
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () =>
            key() +
            '/vegetation/' +
            [!!source.halfLambert, !!leaf, !!thickness, channel, cavity, !!response?.invert, !!aligned].join('/');
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            if (leaf) {
                Object.assign(shader.uniforms, leafUniforms(leaf, response));
                if (thickness) shader.uniforms.leafThickness = { value: thickness };
                shader.fragmentShader =
                    leafLighting(response?.invert) +
                    'float leafTransmittance;\n' +
                    (thickness ? 'uniform sampler2D leafThickness;\n' : '') +
                    shader.fragmentShader.replace(
                        '#include <normal_fragment_begin>',
                        `#include <normal_fragment_begin>
                        ${aligned ? 'normal=faceforward(normal,-normalize(vViewPosition),normal);' : ''}
                        ${thickness ? 'vec4 leafMask=texture2D(leafThickness,vMapUv);' : ''}
                        leafTransmittance=leafTransmission.x*${thickness ? '(1.-leafMask.' + channel + ')' : '1.'};`
                    );
                if (cavity)
                    shader.fragmentShader = shader.fragmentShader.replace(
                        '#include <lights_physical_fragment>',
                        `#include <lights_physical_fragment>
                     material.specularColor*=leafMask.${cavity};
                     material.specularF90*=min(1.,2.*leafMask.${cavity});`
                    );
            }
            const diffuse = source.halfLambert ? 'pow(.5+.5*incidence,2.)' : 'max(0.,incidence)';
            const transmission = leaf
                ? `
                float phase=leafScatter(-dot(geometryViewDir,directLight.direction),clamp(dot(geometryViewDir,geometryNormal),0.,1.));
                diffuseLight*=1.-leafTransmission.x;
                reflectedLight.directDiffuse+=directLight.color*material.diffuseColor*(leafTransmittance*phase);`
                : '';
            shader.fragmentShader = shader.fragmentShader.replace(
                '#include <lights_physical_pars_fragment>',
                shaderParts.lights_physical_pars_fragment.replace(
                    'reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );',
                    `float incidence=clamp(dot(geometryNormal,directLight.direction),-1.,1.);
                    float diffuseLight=${diffuse};
                    ${transmission}
                    reflectedLight.directDiffuse+=directLight.color*diffuseLight*BRDF_Lambert(material.diffuseColor);`
                )
            );
        };
    }
    const terrain = binding?.terrainSurface;
    const maskName = terrain ? terrain.mask : layer?.mask;
    const colors = g.getAttribute('sourceColor0');
    if (source.flightGraph === '3420636054' && colors) {
        material.emissive.setRGB(...(source.color0 as [number, number, number]));
        material.envMapIntensity = 0.35;
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key.call(material) + '/limestone';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.vertexShader =
                'attribute vec4 sourceColor0; varying float caveGlow;\n' +
                shader.vertexShader.replace(
                    '#include <begin_vertex>',
                    '#include <begin_vertex>\n caveGlow=sourceColor0.g;'
                );
            shader.fragmentShader =
                'varying float caveGlow;\n' +
                shader.fragmentShader
                    .replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance*=diffuseColor.rgb*caveGlow;')
                    .replace(
                        '#include <lights_fragment_end>',
                        `#include <lights_fragment_end>
                    #ifdef USE_ENVMAP
                    totalEmissiveRadiance+=(material.diffuseColor+vec3(caveGlow))*textureLod(envMap,nw,envMip).rgb;
                    #endif`
                    );
        };
    }
    const blend =
        (terrain || layer) &&
        material.map &&
        textures.has(source.secondAlbedo) &&
        (colors || shape.layerColors != null || maskName);
    const tint = binding?.heightColor;
    const cavityChannel = blend && maskName && textures.has(maskName) && 'rgba'[terrain?.cavity];
    const grassCavity = tint?.cavity && material.map;
    if (cavityChannel || grassCavity) {
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key() + '/cavity/' + (cavityChannel || 'grass') + '/' + Number(!!blend);
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            let cavity;
            if (grassCavity) {
                shader.uniforms.grassCavity = { value: new Vector2(...tint.cavity) };
                shader.fragmentShader = 'uniform vec2 grassCavity;\n' + shader.fragmentShader;
                const alpha = blend ? 'fieldBase.a' : 'sampledDiffuseColor.a';
                const base = `pow(clamp((1.-${alpha})*grassCavity.x,.000001,1.),grassCavity.y)`;
                cavity = blend ? `mix(${base},1.,fieldBlend)` : base;
            } else {
                cavity = 'fieldMask.' + cavityChannel;
            }
            shader.fragmentShader = shader.fragmentShader.replace(
                '#include <lights_physical_fragment>',
                `#include <lights_physical_fragment>
                 float fieldCavity=${cavity};
                 material.specularColor*=fieldCavity;
                 material.specularF90*=min(1.,2.*fieldCavity);`
            );
        };
    }
    if (tint && material.map) {
        const stain = tint.mask && textures.has(tint.mask) ? texture(tint.mask) : null;
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key() + '/grass-height/' + Number(!!stain);
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            shader.uniforms.grassGradient = { value: new Vector3(...tint.gradient) };
            shader.uniforms.grassColor = { value: new Color(...tint.color) };
            if (stain)
                Object.assign(shader.uniforms, {
                    grassStain: { value: stain },
                    grassScale: { value: new Vector2(...tint.scale) },
                    grassVariation: { value: new Vector4(...tint.uneven, tint.intensity) },
                });
            shader.fragmentShader =
                `uniform vec3 grassGradient,grassColor;
                ${stain ? 'uniform sampler2D grassStain;uniform vec2 grassScale;uniform vec4 grassVariation;' : ''}
                vec3 grassTint(vec3 world){
                    float t=clamp((world.y-grassGradient.x)/(grassGradient.y-grassGradient.x),0.,1.);
                    vec3 tint=mix(vec3(1.),grassColor,pow(t,grassGradient.z));
                    ${
                        stain
                            ? `vec2 stain=texture2D(grassStain,world.xz*grassScale).rg;
                    tint=mix(tint,mix(grassColor,grassVariation.rgb,stain.g),stain.r*grassVariation.a);`
                            : ''
                    }
                    return tint;
                }
            ` + shader.fragmentShader;
            if (!blend)
                shader.fragmentShader = shader.fragmentShader.replace(
                    '#include <color_fragment>',
                    'diffuseColor.rgb*=grassTint(courseWorld);\n#include <color_fragment>'
                );
        };
    }
    if (!blend) return;
    const normalName = terrain?.normal ?? layer?.roughMap;
    const mapping = terrain?.mapping ?? layer.uvMap;
    const thresholds = terrain?.thresholds ?? (terrain?.scale ? layer?.factor : null);
    if (colors || shape.layerColors != null) {
        g.setAttribute(
            'terrainColor',
            colors ?? new BufferAttribute(new Uint8Array(buffer, shape.layerColors, 4 * shape.vertices), 4, true)
        );
    }

    const extra = g.getAttribute('uv2') ?? g.getAttribute('lightUv2');
    const uvOffset = shape.layerUv ?? shape.detailUv;
    const detail = (mapping === '2' || !!maskName) && (!!extra || uvOffset >= 0);
    if (detail)
        g.setAttribute(
            'terrainUv',
            extra ?? new BufferAttribute(new Float32Array(buffer, uvOffset, 2 * shape.vertices), 2)
        );
    const painted = g.hasAttribute('terrainColor');
    const second = texture(source.secondAlbedo);
    const mask = maskName && textures.has(maskName) ? texture(maskName) : null;
    const normal = normalName && material.normalMap && textures.has(normalName) ? texture(normalName) : null;
    const coverage = !!terrain?.mask && !!mask;
    const rock =
        terrain?.detailNormal && normal && mask && textures.has(terrain.detailNormal) ? texture(terrain.detailNormal) : null;
    const layeredRoughness =
        !!terrain ||
        (layer?.colors === '200' &&
            source.roughChannel === '3' &&
            !source.rough &&
            shape.material.startsWith('FieldTex_'));
    const compile = material.onBeforeCompile,
        key = material.customProgramCacheKey;
    material.customProgramCacheKey = () =>
        key() +
        '/island/' +
        [
            painted,
            detail,
            !!mask,
            !!normal,
            mapping,
            coverage,
            !!rock,
            !!thresholds,
            !!terrain,
            layeredRoughness,
            source.flightGraph,
        ].join('/');
    material.onBeforeCompile = (shader: Shader) => {
        compile(shader);
        if (!shader.fragmentShader.includes('#include <map_fragment>')) return;
        shader.uniforms.islandSecondary = { value: second };
        if (thresholds) shader.uniforms.terrainThresholds = { value: new Vector4(...thresholds) };
        if (mask) shader.uniforms.islandMask = { value: mask };
        if (normal) shader.uniforms.islandNormal = { value: normal };
        if (rock) shader.uniforms.islandRock = { value: rock };
        if (mapping === '100' && !terrain) shader.uniforms.islandScale = { value: new Vector2(...layer.scale) };
        const varyings = 'varying float fieldWeight;varying vec2 fieldDetail,fieldUv0;\n';
        shader.vertexShader =
            varyings +
            (painted ? 'attribute vec4 terrainColor;' : '') +
            (detail ? 'attribute vec2 terrainUv;' : '') +
            '\n' +
            shader.vertexShader.replace(
                '#include <uv_vertex>',
                `#include <uv_vertex>
                fieldWeight=${painted ? 'terrainColor.a' : '1.'};
                fieldUv0=uv;
                fieldDetail=${detail ? 'terrainUv' : 'uv'};`
            );
        const coord =
            mapping === '2'
                ? 'fieldDetail'
                : mapping === '0' && terrain
                  ? 'fieldUv0'
                  : mapping === '100' && !terrain
                    ? 'courseWorld.xz*islandScale'
                    : 'vMapUv';
        const weight = coverage ? 'fieldWeight*fieldMask.a' : mask ? 'fieldMask.r' : 'fieldWeight';
        shader.fragmentShader =
            varyings +
            'uniform sampler2D islandSecondary;' +
            (mapping === '100' && !terrain ? 'uniform vec2 islandScale;' : '') +
            (thresholds ? 'uniform vec4 terrainThresholds;' : '') +
            (mask ? 'uniform sampler2D islandMask;' : '') +
            (normal ? 'uniform sampler2D islandNormal;' : '') +
            (rock ? 'uniform sampler2D islandRock;' : '') +
            '\n' +
            shader.fragmentShader.replace(
                '#include <map_fragment>',
                `
                vec2 fieldUv=${coord};
                ${mask ? `vec4 fieldMask=texture2D(islandMask,${rock ? 'fieldUv0' : 'fieldDetail'});` : ''}
                float fieldBlend=${weight};
                vec4 fieldBase=texture2D(map,vMapUv);
                vec4 fieldTop=texture2D(islandSecondary,fieldUv);
                ${tint ? (rock ? 'fieldTop' : 'fieldBase') + '.rgb*=grassTint(courseWorld);' : ''}
                ${
                    rock
                        ? `fieldBase.rgb*=texture2D(islandMask,fieldUv).g;
                vec2 rockXY=texture2D(normalMap,vNormalMapUv).xy+texture2D(islandRock,fieldUv).xy-1.;
                vec4 rockNormal=vec4(.5+.5*normalize(vec3(rockXY,1.)),1.);`
                        : ''
                }
                ${
                    thresholds
                        ? `vec2 spans=terrainThresholds.xz-terrainThresholds.yw;
                vec2 heightMask=clamp((vec2(fieldBase.a,fieldTop.a)-terrainThresholds.yw)/
                    mix(vec2(.000001),spans,greaterThan(abs(spans),vec2(.000001))),0.,1.);
                fieldBlend=clamp(3.*fieldWeight+heightMask.y-heightMask.x-1.,0.,1.);`
                        : ''
                }
                vec4 fieldSurface=mix(fieldBase,fieldTop,fieldBlend);
                diffuseColor*=fieldSurface;`
            );
        if (layeredRoughness) {
            shader.fragmentShader = shader.fragmentShader.replace(
                '#include <roughnessmap_fragment>',
                'float roughnessFactor=roughness*fieldSurface.a;'
            );
        }
        if (normal)
            shader.fragmentShader = shader.fragmentShader.replace(
                '#include <normal_fragment_maps>',
                shaderParts.normal_fragment_maps.replace(
                    'texture2D( normalMap, vNormalMapUv )',
                    `mix(${rock ? 'rockNormal' : 'texture2D(normalMap,vNormalMapUv)'},texture2D(islandNormal,fieldUv),fieldBlend)`
                )
            );
    };
}
