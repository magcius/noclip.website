import { shaderParts } from './gfx/shaders.js';
import type { Params, Shader } from './types.js';
import {
    Color,
    DirectionalLight,
    Euler,
    Fog,
    HemisphereLight,
    Material,
    MathUtils,
    Matrix3,
    Matrix4,
    OrthographicCamera,
    PerspectiveCamera,
    Scene,
    Vector2,
    Vector3,
    Vector4,
} from './gfx/model.js';
import { hazeShader } from './atmosphere.js';
import { greenWorldRepeat } from './golf/green.js';

export function cloudProjection(env: Params) {
    const p = env.cloudProjector;
    if (!p) return null;
    const vector = (v: Params, fallback: number[]) => (v ? new Vector3(v.X, v.Y, v.Z) : new Vector3(...fallback));
    const height = p.Height ?? 1000,
        aspect = p.Aspect ?? 1,
        near = p.Near ?? 1,
        far = p.Far ?? 10000;
    const view =
        p.ProjType === 1
            ? new OrthographicCamera((-height * aspect) / 2, (height * aspect) / 2, height / 2, -height / 2, near, far)
            : new PerspectiveCamera(p.Fovy ?? 45, aspect, near, far);
    view.position.copy(vector(p.ViewPos, [0, 1000, 0]));
    view.up.copy(vector(p.ViewUp, [0, 0, 1]));
    view.lookAt(vector(p.ViewAt, [0, 0, 0.1]));
    view.updateMatrixWorld();
    const scale = env.ProjShadowScale ?? { X: 10, Y: 10 },
        trans = env.ProjShadowTrans;
    const uv = new Matrix4()
        .makeScale(0.5 / scale.X, -0.5 / scale.Y, 1)
        .multiply(new Matrix4().makeRotationZ((env.ProjShadowRot ?? 0) * Math.PI * 2));
    uv.setPosition(0.5 + (trans?.X ?? 0), 0.5 + (trans?.Y ?? 0), 0);
    return uv.multiply(view.projectionMatrix).multiply(view.matrixWorldInverse);
}

export const cloudCoordinates = `vec2 cloudUV(vec3 world,vec2 drift){
    vec4 projected=cloudProjector*vec4(world,1.);
    return projected.xy/projected.w+drift;
}`;

export function setDaylight(
    scene: Scene,
    sun: DirectionalLight,
    ambient: HemisphereLight,
    env: Params,
    center: Vector3
) {
    const rgb = (c: Params, backup = 0xffffff) => (c ? new Color(c.R, c.G, c.B) : new Color(backup));
    const lat = MathUtils.degToRad(env.MainLightDirLatitude ?? 60);
    const lon = MathUtils.degToRad(env.MainLightDirLongitude ?? -50);
    sun.target.position.copy(center);
    sun.position
        .set(Math.sin(lon) * Math.cos(lat), Math.sin(lat), Math.cos(lon) * Math.cos(lat))
        .multiplyScalar(750)
        .add(center);
    sun.color.copy(rgb(env.MainLightDiffuseColor, 0xffeed9));
    sun.intensity = env.MainLightIntensity ?? 35;
    ambient.color.copy(rgb(env.BakeHemisphereLightSkyColor, 0xe9f3ff));
    ambient.groundColor.copy(rgb(env.BakeHemisphereLightGroundColor, 0x697760));
    ambient.intensity = env.BakeHemisphereLightIntensity ?? 7;
    if (env.DistanceFogIsEnable)
        scene.fog = new Fog(rgb(env.DistanceFogColor), env.DistanceFogNear, env.DistanceFogFar);
    else if (env.NoiseFogIsEnable && env.NoiseFogFarStrength > 0) {
        const range = env.NoiseFogDensityFadeRange;
        scene.fog = new Fog(rgb(env.NoiseFogAlbedo), range.X, range.Y);
    } else scene.fog = null;
}

export function shadeSurface(
    mat: Material,
    {
        source,
        paint,
        bladeAtlas,
        turfBaseMap,
        turfMotion,
        green,
        caustics,
        cloud,
        cloudOffset,
        env,
        golfLight,
        haze,
        time,
        baked,
        projection,
        opacityMask,
        maskChannel,
        turfMask,
        turfColor,
        forceOpaque,
        albedoUv2,
        roughChannel,
    }: Params
) {
    const worldMap = !!mat.map && source.albedoWorld && !albedoUv2 && !source.contour;
    const noiseFog = !env.DistanceFogIsEnable && env.NoiseFogIsEnable;
    const surfaceHaze = source.fog && haze;
    mat.fog = source.fog ?? true;
    if (golfLight && source.emission?.startsWith('Fld_Glf_View_') && source.emission === source.albedo) {
        mat.color = golfLight.backdrop.color;
        mat.emissive = golfLight.backdrop.emissive;
    }
    if (source.waterfall?.scattering && mat.transparent && source.rgbSrc === 'src_alpha' && source.rgbDst === 'one')
        mat.depthWrite = false;
    mat.customProgramCacheKey = () =>
        [
            !!baked,
            !!golfLight,
            source.bakeGi,
            source.bakeAo,
            source.bakeShadow,
            !!projection,
            !!cloudOffset.projector,
            worldMap,
            noiseFog,
            !!surfaceHaze,
            source.waterfall?.scattering ? 2 : !!source.waterfall,
            !!turfMask,
            forceOpaque,
            !!opacityMask,
            maskChannel,
            !!albedoUv2,
            roughChannel,
            source.metalChannel,
            source.turfBase,
            source.tilling,
            !!turfBaseMap,
            !!turfMotion,
            !!green,
            caustics ? (caustics.params.heightRange ? 'height' : caustics.params.channel) : '',
            !!caustics?.params.squared,
            !!caustics?.params.rotation,
            source.wet?.channel,
            source.wet?.vertex,
            source.wet?.height === false,
            !!source.wet,
            !!source.fuzz,
        ].join('/');
    mat.onBeforeCompile = (shader: Shader) => {
        const uniforms: Shader['uniforms'] = {
            courseTime: time,
            cloudShadow: { value: cloud },
            drift: cloudOffset,
            cloudProjector: { value: cloudOffset.projector },
            cloudScale: { value: new Vector2(env.ProjShadowScale?.X ?? 1, env.ProjShadowScale?.Y ?? 1) },
            density: golfLight?.density ?? { value: env.ProjShadowDensity ?? 0.4 },
        };
        if (baked) {
            if (golfLight) {
                uniforms.golfBounce = golfLight.bounce;
                shader.fragmentShader = 'uniform vec3 golfBounce;\n' + shader.fragmentShader;
            }
            uniforms.shadowAtlas = { value: baked[0] };
            uniforms.irradianceAtlas = { value: baked[1] };
            uniforms.irradianceUVScale = { value: baked[1].userData.uvScale ?? new Vector2(1, 1) };
        }
        if (surfaceHaze) {
            Object.assign(uniforms, haze);
            shader.fragmentShader = hazeShader + '\n' + shader.fragmentShader;
        }
        if (mat.metalnessMap) {
            const channel = 'rgba'[Number(source.metalChannel)];
            if (channel)
                shader.fragmentShader = shader.fragmentShader.replace(
                    '#include <metalnessmap_fragment>',
                    shaderParts.metalnessmap_fragment.replace('texelMetalness.b', 'texelMetalness.' + channel)
                );
        }
        shader.fragmentShader = shader.fragmentShader.replace(
            '#include <lights_fragment_maps>',
            shaderParts.lights_fragment_maps.replace('iblIrradiance += getIBLIrradiance( geometryNormal );', '')
        );
        if (worldMap) {
            uniforms.groundUvScale = { value: new Vector2(...source.uvScale0) };
            shader.vertexShader = 'uniform vec2 groundUvScale;\n' + shader.vertexShader;
        }
        if (noiseFog) {
            uniforms.courseFogAlpha = golfLight?.fog ?? { value: env.NoiseFogMaxAlpha * env.NoiseFogFarStrength };
            shader.fragmentShader =
                'uniform float courseFogAlpha;\n' +
                shader.fragmentShader.replace(
                    '#include <fog_fragment>',
                    shaderParts.fog_fragment.replace('fogColor, fogFactor', 'fogColor, fogFactor * courseFogAlpha')
                );
        }
        const tiled = !!mat.map && source.tilling;
        if (tiled) {
            uniforms.tillingParams = { value: new Vector4(...source.tillingParams) };
            shader.fragmentShader =
                'uniform vec4 tillingParams;\n' +
                shader.fragmentShader.replace(
                    '#include <map_fragment>',
                    `
        vec4 sampledDiffuseColor=texture2D(map,vMapUv);
        vec4 coarseGround=texture2D(map,vMapUv/tillingParams.x);
        float coarseLuma=dot(coarseGround.rgb,vec3(.298912,.586611,.114478));
        float tileMask=clamp((coarseLuma-tillingParams.y)/(tillingParams.z-tillingParams.y),0.,1.);
        vec4 tiledGround=mix(sampledDiffuseColor,coarseGround,mix(tillingParams.w,1.,tileMask));
        ${source.turfBase ? '#include <map_fragment>' : 'diffuseColor.rgb*=tiledGround.rgb;'}`
                );
        }
        if (source.turfBase && mat.map) {
            Object.assign(uniforms, {
                paintMap: paint.map,
                paintRect: paint.rect,
                baseGrass: { value: turfBaseMap },
                baseGrassScale: { value: new Vector2(...source.uvScale1) },
                bladeDepth: { value: source.turfDepth },
                terrainScale: { value: source.turfScale },
                tileBorder: { value: source.turfBorder ?? 0 },
            });
            Object.assign(uniforms, {
                bladeAtlas: { value: bladeAtlas },
                bladeColorA: { value: new Color(...source.color0.slice(0, 3)) },
                bladeColorB: { value: new Color(...source.turfColorB.slice(0, 3)) },
            });
            if (turfMotion) {
                uniforms.turfWind = turfMotion.wind;
                uniforms.turfWindMap = { value: turfMotion.field };
                uniforms.turfWave = {
                    value: new Vector4(...source.turfWind.wave.slice(0, 3), source.turfWind.amplitude),
                };
            }
            shader.fragmentShader =
                `uniform highp sampler2DArray bladeAtlas;uniform vec3 bladeColorA,bladeColorB;
      uniform vec3 turfWind;uniform sampler2D turfWindMap;uniform vec4 turfWave;
      uniform sampler2D paintMap,baseGrass;uniform vec2 baseGrassScale;uniform vec4 paintRect;uniform float bladeDepth,terrainScale,tileBorder;
      vec4 bladesFromAngle(vec2 uv,vec2 dx,vec2 dy,float slope,float angle){
        float layer=mod(angle,8.)*9.;
        return mix(textureGrad(bladeAtlas,vec3(uv,layer+floor(slope)),dx,dy),
                   textureGrad(bladeAtlas,vec3(uv,layer+ceil(slope)),dx,dy),fract(slope));
      }\n` + shader.fragmentShader;
            shader.fragmentShader = shader.fragmentShader.replace(
                '#include <map_fragment>',
                `
        vec3 ground=${tiled ? 'tiledGround' : 'texture2D(map,vMapUv)'}.rgb;
        vec2 decalUv=(courseWorld.xz-paintRect.xy)*paintRect.zw;
        if(all(greaterThan(decalUv,vec2(0.))) && all(lessThan(decalUv,vec2(1.)))){
          vec4 ink=texture2D(paintMap,decalUv);
          ground=ink.rgb+(1.-ink.a)*ground;
        }
        if(bladeDepth>0.){
          vec3 toEye=normalize(cameraPosition-courseWorld);
          vec2 patchUv=courseWorld.xz*(2.*terrainScale);
          vec2 projection=toEye.xz*(.1/max(.2,toEye.y));
          vec2 dx=dFdx(patchUv),dy=dFdy(patchUv);
          float borderNoise=fract(52.9829178*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))));
          vec2 cellUv=patchUv+.5*tileBorder;
          vec2 cell=floor(cellUv)-step(fract(cellUv),vec2(borderNoise*tileBorder));
          vec2 jitter=mat2(.67110562,-.05837150,.05837150,.67110562)*sin(cell);
          patchUv+=fract(52.9829178*fract(jitter));
          ${
              turfMotion
                  ? `
          float depth=vViewPosition.z;
          float nearFade=clamp(depth/30.,0.,1.);
          float reach=nearFade*nearFade*(1.-clamp((depth-30.)/70.,0.,1.));
          if(turfWind.z>0. && reach>0.){
            vec2 fieldUv=courseWorld.xz*baseGrassScale;
            vec2 p=fieldUv*.05*turfWave.z;
            float crossWind=dot(p,vec2(-turfWind.y,turfWind.x));
            float along=-dot(p,turfWind.xy)+.125*sin(3.14159265*crossWind);
            float field=2.*(texture2D(turfWindMap,fieldUv*.0125).r+texture2D(turfWindMap,fieldUv*.05).r)-2.;
            float phase=(along*turfWave.z+turfWind.z*turfWave.y*courseTime*.125)+field*turfWave.x;
            float triangle=2.*fract(phase)-1.;
            float bend=(2.*triangle*triangle-1.)*turfWave.w*min(2.5*turfWind.z,1.)*reach;
            patchUv+=clamp(turfWind.xy*bend,0.,1.);
          }`
                  : ''
          }
          float angle=length(projection)>.0001?atan(projection.y,projection.x)*1.27323954473516:0.;
          float slope=min(length(projection),1.)*8.;
          vec4 card=mix(bladesFromAngle(patchUv,dx,dy,slope,floor(angle)),
                        bladesFromAngle(patchUv,dx,dy,slope,ceil(angle)),fract(angle));
          float illumination=card.r+.2*(1.-card.b);
          vec3 leaf=mix(bladeColorA,bladeColorB,card.g+.5*(1.-card.b));
          vec3 substrate=${turfBaseMap ? 'texture2D(baseGrass,courseWorld.xz*baseGrassScale).rgb/.2' : 'vec3(1.)'};
          ground*=illumination*mix(substrate,leaf,card.b);
        }
        diffuseColor.rgb*=ground;`
            );
        }
        const vertexMask = (name: string, ch: number) =>
            Number(ch) < 4 ? name + '.' + 'rgba'[ch] : '(1.-' + name + '.' + 'rgba'[Number(ch) - 4] + ')';
        if (source.wet) {
            const wet = source.wet;
            uniforms.wetProfile = { value: new Vector4(wet.start, wet.end, wet.intensity, wet.roughness) };
            uniforms.wetAlbedo = { value: new Color(...wet.color.slice(0, 3)) };
            shader.vertexShader =
                'varying float sandMask;' +
                (wet.vertex ? 'attribute vec4 wetVertex;' : '') +
                '\n' +
                shader.vertexShader.replace(
                    '#include <begin_vertex>',
                    '#include <begin_vertex>\n sandMask=' +
                        (wet.vertex ? vertexMask('wetVertex', wet.channel) : '1.') +
                        ';'
                );
            shader.fragmentShader =
                'varying float sandMask;uniform vec4 wetProfile;uniform vec3 wetAlbedo;\n' +
                shader.fragmentShader
                    .replace(
                        '#include <color_fragment>',
                        `#include <color_fragment>
          float wetHeight=${wet.height === false ? '1.' : 'clamp((courseWorld.y-wetProfile.x)/(wetProfile.y-wetProfile.x),0.,1.)'};
          float wetness=clamp(sandMask*wetHeight*wetProfile.z,0.,1.);
          diffuseColor.rgb*=mix(vec3(1.),wetAlbedo,wetness);`
                    )
                    .replace(
                        '#include <metalnessmap_fragment>',
                        '#include <metalnessmap_fragment>\n roughnessFactor*=mix(1.,wetProfile.w,wetness);'
                    );
        }
        if (caustics) {
            const {
                bias = [0, 0],
                size,
                speed,
                flowScale,
                intensity,
                heightRange,
                channel,
                squared,
                rotation,
            } = caustics.params;
            if (rotation) {
                const angles = new Euler(...(rotation.map(MathUtils.degToRad) as [number, number, number]), 'ZYX');
                uniforms.causticRotation = {
                    value: new Matrix3().setFromMatrix4(new Matrix4().makeRotationFromEuler(angles)),
                };
            }
            const sun = env.MainLightDiffuseColor;
            Object.assign(uniforms, {
                causticColor: { value: caustics.color },
                causticFlow: { value: caustics.normal },
                causticBias: { value: new Vector2(...bias) },
                causticParams: { value: new Vector4(1 / size, speed, flowScale, intensity) },
                causticLight: golfLight?.effects.sunLight ?? {
                    value: new Color(sun.R, sun.G, sun.B).multiplyScalar(env.MainLightIntensity),
                },
            });
            if (heightRange) {
                uniforms.causticHeights = { value: new Vector2(...heightRange) };
            } else {
                shader.vertexShader =
                    'attribute vec4 causticVertex;varying float causticCoverage;\n' +
                    shader.vertexShader.replace(
                        '#include <begin_vertex>',
                        '#include <begin_vertex>\n causticCoverage=' + vertexMask('causticVertex', channel) + ';'
                    );
            }
            const coverage = heightRange
                ? '(1.-clamp((courseWorld.y-causticHeights.x)/(causticHeights.y-causticHeights.x),0.,1.))'
                : squared
                  ? '(causticCoverage*causticCoverage)'
                  : 'causticCoverage';
            const chunk = heightRange ? '#include <alphamap_fragment>' : '#include <color_fragment>';
            shader.fragmentShader =
                (rotation ? 'uniform mat3 causticRotation;' : '') +
                (heightRange ? 'uniform vec2 causticHeights;' : 'varying float causticCoverage;') +
                'uniform sampler2D causticColor,causticFlow;uniform vec3 causticLight;uniform vec2 causticBias;uniform vec4 causticParams;\n' +
                shader.fragmentShader.replace(
                    chunk,
                    `${chunk}
        vec2 uv=${rotation ? '(causticRotation*courseWorld).xz' : '(courseWorld.xz+courseWorld.y*causticBias)'}*causticParams.x;
        float shift=courseTime*causticParams.y${rotation ? '/' : '*'}causticParams.x;
        vec2 a=texture2D(causticFlow,uv-shift).rg*2.-1.,b=texture2D(causticFlow,uv+shift).rg*2.-1.;
        vec3 caustic=texture2D(causticColor,(uv+shift*.5+a*causticParams.z)${rotation ? '*.75' : ''}).rgb
                    +texture2D(causticColor,uv-shift*.5+b*causticParams.z).rgb;
        diffuseColor.rgb+=${squared ? 'diffuseColor.rgb' : 'texture2D(map,vMapUv).rgb'}*caustic*causticLight*(causticParams.w*${coverage});`
                );
        }
        if (source.fuzz) {
            uniforms.fuzzProfile = { value: new Vector3(...source.fuzz) };
            shader.fragmentShader =
                'uniform vec3 fuzzProfile;\n' +
                shader.fragmentShader.replace(
                    '#include <lights_physical_fragment>',
                    `
        float grazing=pow(1.-clamp(dot(normal,normalize(vViewPosition)),0.,1.),fuzzProfile.x);
        diffuseColor.rgb*=mix(1.,fuzzProfile.y,grazing);
        #include <lights_physical_fragment>
        material.specularColor*=mix(1.,fuzzProfile.z,grazing);`
                );
        }
        if (green) {
            uniforms.puttingAxes = green.axes;
            shader.vertexShader = 'uniform vec4 puttingAxes;\n' + shader.vertexShader;
            uniforms.showSlope = green.enabled;
            uniforms.greenHeights = { value: new Vector2(green.capture.bottom, green.capture.range) };
            uniforms.bandMotion = { value: new Vector4(...source.contour) };
            shader.fragmentShader =
                'uniform float showSlope;uniform vec2 greenHeights;uniform vec4 bandMotion;\n' +
                shader.fragmentShader.replace(
                    '#include <color_fragment>',
                    `#include <color_fragment>
        if(showSlope>0.){
          float h=clamp((courseWorld.y-greenHeights.x)*.3261578679084778,0.,1.);
          float tier=h*30.;
          float u=floor(tier)/30.+.5-greenHeights.y*.1630789339542389;
          vec3 low=mix(vec3(1.,4.,12.),vec3(1.,14.,17.),clamp(u*5.,0.,1.));
          low=mix(low,vec3(2.,31.,6.),clamp((u-.2)/.3,0.,1.))/255.;
          vec3 tint=mix(low,vec3(53.,40.,7.)/255.,clamp(u*4.-2.,0.,1.));
          tint=mix(tint,vec3(41.,7.,8.)/255.,clamp(u*4.-3.,0.,1.));
          float edge=pow(fract(tier),3.);
          tint=mix(tint,tint*edge*low,edge*.1)+.1*diffuseColor.rgb;
          float phase=fract(bandMotion.y*courseTime)+fract(h*bandMotion.x);
          float pulse=pow(.5-.5*cos(6.28318530718*phase),bandMotion.z);
          diffuseColor.rgb=mix(diffuseColor.rgb,tint,showSlope*mix(1.,pulse,bandMotion.w));
        }`
                );
        }
        if (source.waterfall && mat.map) {
            const fall = source.waterfall;
            uniforms.fallMedium = { value: new Vector4(...(fall.scattering ?? [])) };
            uniforms.fallAlphaBias = { value: fall.blend };
            uniforms.fallScroll = { value: new Vector4(...fall.scroll) };
            uniforms.fallLayers = { value: new Vector2(fall.layer0, fall.layer1) };
            uniforms.fallUV0 = { value: new Vector4(...fall.scale) };
            uniforms.fallUV1 = { value: new Vector4(...fall.color) };
            shader.fragmentShader =
                'uniform vec4 fallScroll,fallUV0,fallUV1,fallMedium;uniform vec2 fallLayers;uniform float fallAlphaBias;\n' +
                shader.fragmentShader.replace(
                    '#include <map_fragment>',
                    `
        float phase=fract(courseTime*fallLayers.x);
        vec2 deflect=-vec2(vMapUv.x-.5,vMapUv.y)*fallLayers.y;
        vec2 d0=clamp(deflect*phase,-1.,1.),d1=clamp(deflect*fract(phase+.5),-1.,1.);
        float blend=abs(phase*2.-1.);
        vec2 p0=vMapUv*fallUV0.xy+fallUV0.zw+fallScroll.xy*courseTime;
        vec2 p1=vMapUv*fallUV1.xy+fallUV1.zw+fallScroll.zw*courseTime;
        vec4 s0=mix(texture2D(map,p0+d0),texture2D(map,p0+d1),blend);
        vec4 s1=mix(texture2D(map,p1+d0),texture2D(map,p1+d1),blend);
        ${
            fall.scattering
                ? `vec4 layers=clamp(s0+s1,0.,1.);
        float density=max(layers.r,max(layers.g,layers.b))*fallMedium.x;
        vec3 scattered=vec3(0.);
        #if NUM_DIR_LIGHTS > 0
          float mu=clamp(dot(normalize(vViewPosition),directionalLights[0].direction),-1.,1.);
          float g=fallMedium.w;
          float mie=.07957747*(1.-g*g)/pow(max(1.+g*g-2.*g*mu,.0001),1.5);
          float sourceTerm=.75*(1.+mu*mu)*fallMedium.y+mie*fallMedium.z;
          scattered=.035*directionalLights[0].color*sourceTerm*(1.-exp(-density*(fallMedium.y+fallMedium.z)));
        #endif
        diffuseColor.rgb=scattered;
        diffuseColor.a*=layers.a+fallAlphaBias;`
                : `diffuseColor.rgb*=min(s0.rgb+s1.rgb,vec3(1.));
        diffuseColor.a*=max(s0.a,s1.a);`
        }`
                );
        }
        if (turfMask || albedoUv2) shader.vertexShader = 'attribute vec2 detailUv;\n' + shader.vertexShader;
        if (albedoUv2)
            shader.vertexShader = shader.vertexShader.replace(
                '#include <uv_vertex>',
                '#include <uv_vertex>\n vMapUv=detailUv;'
            );
        if (mat.roughnessMap && roughChannel != null) {
            const channel = 'rgba'[Number(roughChannel)];
            if (tiled && channel === 'a')
                shader.fragmentShader = shader.fragmentShader.replace(
                    '#include <roughnessmap_fragment>',
                    'float roughnessFactor=roughness*tiledGround.a;'
                );
            else if (channel)
                shader.fragmentShader = shader.fragmentShader.replace(
                    '#include <roughnessmap_fragment>',
                    shaderParts.roughnessmap_fragment.replace('texelRoughness.g', 'texelRoughness.' + channel)
                );
        }
        if (turfMask) {
            uniforms.turfMask = { value: turfMask };
            uniforms.turfColor = { value: new Color(...turfColor.slice(0, 3)) };
            shader.vertexShader =
                'varying vec2 stripeUv;\n' +
                shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\n stripeUv=detailUv;');
            shader.fragmentShader =
                'uniform sampler2D turfMask;uniform vec3 turfColor;varying vec2 stripeUv;\n' +
                shader.fragmentShader.replace(
                    '#include <color_fragment>',
                    '#include <color_fragment>\n diffuseColor.rgb*=mix(vec3(1.),turfColor,texture2D(turfMask,stripeUv).a);'
                );
        }
        if (forceOpaque)
            shader.fragmentShader = shader.fragmentShader.replace(
                '#include <alphatest_fragment>',
                'diffuseColor.a=1.;\n#include <alphatest_fragment>'
            );
        if (opacityMask) uniforms.opacityMask = { value: opacityMask };
        Object.assign(shader.uniforms, uniforms);
        shader.vertexShader =
            'varying vec3 courseWorld;\n' +
            (baked
                ? 'attribute vec2 bakeUv;attribute vec4 bakeRect;varying vec2 atlasUv;\n#ifdef SEPARATE_BAKE_GI_UV\nattribute vec4 giRect;varying vec2 giUv;\n#endif\n'
                : '') +
            shader.vertexShader;
        shader.vertexShader = shader.vertexShader.replace(
            '#include <project_vertex>',
            `
      vec4 worldPoint=vec4(transformed,1.);
      #ifdef USE_INSTANCING
        worldPoint=instanceMatrix*worldPoint;
      #endif
      courseWorld=(modelMatrix*worldPoint).xyz;
      ${
          green && mat.map
              ? `{
        vec2 d=courseWorld.xz-puttingAxes.xy;
        vMapUv=vec2(dot(d,puttingAxes.zw),dot(d,vec2(-puttingAxes.w,puttingAxes.z)))/${greenWorldRepeat.toFixed(1)};
        #ifdef USE_NORMALMAP
          vNormalMapUv=vMapUv;
        #endif
        #ifdef USE_ROUGHNESSMAP
          vRoughnessMapUv=vMapUv;
        #endif
      }`
              : ''
      }
      ${
          worldMap
              ? `vMapUv=courseWorld.xz*groundUvScale;
      #ifdef USE_NORMALMAP
        vNormalMapUv=vMapUv;
      #endif
      #ifdef USE_ROUGHNESSMAP
        vRoughnessMapUv=vMapUv;
      #endif`
              : ''
      }
      ${baked ? 'atlasUv=bakeRect.xy+bakeUv*bakeRect.zw;\n#ifdef SEPARATE_BAKE_GI_UV\ngiUv=giRect.xy+bakeUv*giRect.zw;\n#endif\n' : ''}
      #include <project_vertex>`
        );
        shader.fragmentShader =
            'varying vec3 courseWorld;uniform sampler2D cloudShadow;uniform float density,courseTime;uniform vec2 drift,cloudScale;\n' +
            (cloudOffset.projector && projection ? 'uniform mat4 cloudProjector;\n' + cloudCoordinates + '\n' : '') +
            (baked
                ? 'varying vec2 atlasUv;\n#ifdef SEPARATE_BAKE_GI_UV\nvarying vec2 giUv;\n#else\n#define giUv atlasUv\n#endif\nuniform sampler2D shadowAtlas,irradianceAtlas;uniform vec2 irradianceUVScale;\n'
                : '') +
            shader.fragmentShader;
        if (opacityMask && mat.map) {
            const channel = 'rgba'[Number(maskChannel)] ?? 'a';
            shader.vertexShader =
                'varying vec2 opacityUv;\n' +
                shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\n opacityUv=uv;');
            shader.fragmentShader =
                'varying vec2 opacityUv;uniform sampler2D opacityMask;\n' +
                shader.fragmentShader.replace(
                    '#include <map_fragment>',
                    '#include <map_fragment>\n diffuseColor.a=opacity*texture2D(opacityMask,opacityUv).' + channel + ';'
                );
        }
        shader.fragmentShader = shader.fragmentShader.replace(
            '#include <opaque_fragment>',
            `
      ${
          baked
              ? `
      vec2 occlusion=texture2D(shadowAtlas,atlasUv).rg;
      ${source.bakeShadow === false ? 'occlusion.g=1.;' : ''}
      outgoingLight-=(reflectedLight.directDiffuse+reflectedLight.directSpecular)*(1.-occlusion.g);
      ${source.bakeAo === false ? 'occlusion.r=1.;' : ''}
      ${
          source.bakeGi === false
              ? 'outgoingLight-=reflectedLight.indirectDiffuse*(1.-occlusion.r);'
              : `vec3 bounce=texture2D(irradianceAtlas,giUv*irradianceUVScale).rgb${golfLight ? '*golfBounce' : ''};
      outgoingLight+=material.diffuseColor*bounce*occlusion.r-reflectedLight.indirectDiffuse;`
      }`
              : ''
      }
      ${
          projection && cloudOffset.projector
              ? `float cloudBlock=(1.-texture2D(cloudShadow,cloudUV(courseWorld,drift)).r)*density;
      outgoingLight-=(reflectedLight.directDiffuse+reflectedLight.directSpecular)*min(cloudBlock,${baked ? 'occlusion.g' : '1.'});`
              : projection
                ? 'float cloudAmount=1.-texture2D(cloudShadow,courseWorld.xz*.0015*cloudScale+drift).r; outgoingLight-=(reflectedLight.directDiffuse+reflectedLight.directSpecular)*cloudAmount*density' +
                  (baked ? '*occlusion.g' : '') +
                  ';'
                : ''
      }
      ${
          source.waterfall?.scattering && mat.map
              ? `
      outgoingLight=diffuseColor.rgb;
      diffuseColor.a=min(diffuseColor.a,1.);
      #ifdef USE_COLOR_ALPHA
        diffuseColor.a*=smoothstep(0.,.28,vColor.a);
      #endif`
              : ''
      }
      ${surfaceHaze ? 'outgoingLight=surfaceHaze(outgoingLight,courseWorld);' : ''}
      #include <opaque_fragment>`
        );
    };
}
