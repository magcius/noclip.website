import { shaderParts } from './gfx/shaders.js';
import type { Params } from './types.js';
import {
    BufferGeometry,
    Color,
    CubeTexture,
    DataTexture,
    DoubleSide,
    Float32BufferAttribute,
    FrontSide,
    HalfFloatType,
    LinearMipmapLinearFilter,
    RGBAFormat,
    ShaderMaterial,
    Texture,
    Vector2,
    Vector3,
    Vector4,
} from './gfx/model.js';
import { hiZMode, hiZShader, maxLevels } from './hiz.js';
import { hazeShader } from './atmosphere.js';

export function oceanGeometry(radius: number) {
    const positions = [],
        normals = [],
        uvs = [],
        indices = [0, 1, 2, 0, 2, 3];
    for (let extent = Math.min(32, radius); ; extent = Math.min(2 * extent, radius)) {
        const first = positions.length / 3;
        for (const [x, y] of [
            [-extent, -extent],
            [extent, -extent],
            [extent, extent],
            [-extent, extent],
        ]) {
            positions.push(x, y, 0);
            normals.push(0, 0, 1);
            uvs.push(0.5 + (0.5 * x) / radius, 0.5 + (0.5 * y) / radius);
        }
        if (extent === radius) break;
        for (let side = 0; side < 4; side++) {
            const a = first + side,
                b = first + ((side + 1) % 4);
            indices.push(a, a + 4, b + 4, a, b + 4, b);
        }
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3));
    geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    return geometry;
}

export function islandSeaSource(sea: Params, flightEnvironment: Params | null) {
    const rgba = (c: Params) => [c.R, c.G, c.B, c.A];
    const v = sea.WaterFogAbsorptionCoeff;
    const uvScale = (period: number) => (flightEnvironment && period !== 0 ? 1 / period : period);
    return {
        mode: 'opaque',
        face: 'front',
        depthWrite: 'true',
        albedoWorld: true,
        refraction: flightEnvironment ? (sea.RcpSimpleRefractiveIndex ?? 0.9) : 1 / 1.333,
        uvScale0: Array(2).fill(uvScale(sea.NormalMapNearUVScale)),
        uvScale1: Array(2).fill(uvScale(sea.NormalMapFarUVScale)),
        absorb: [v.X, v.Y, v.Z],
        shallow: rgba(sea.WaterFogShallowColor),
        deep: rgba(sea.WaterFogDeepColor),
        waterSurface: {
            ...(flightEnvironment
                ? {
                      islandOcean: true,
                      horizon: flightEnvironment.ScatterFogFar,
                      viewAdjustment: sea.EnableUnderSeaViewDirAdjustment
                          ? [sea.UnderSeaViewDirAdjustmentY, sea.UnderSeaViewDirAdjustmentYPower]
                          : null,
                      edgeDepth: sea.EnableWaterEdgeDepth,
                      edgeProfile: [sea.WaterEdgeOffset, sea.WaterEdgeRangeInv, 5],
                      mapChip: sea.EnableMapChip && !!sea.MapChipTexturePath,
                      shadowAreaWaterFogShadowRatio: sea.ShadowAreaWaterFogShadowRatio,
                      underSea: true,
                      waveAttenuation: {
                          normal: sea.EnableWaveDistAttenNormal,
                          offset: sea.WaveDistAttenOffset,
                          range: sea.WaveDistAttenRangeInv,
                          roughness: sea.EnableWaveDistAttenRoughness ? sea.WaveDistAttenRoughness : undefined,
                      },
                      fogCalc: sea.EnableWaterFog && sea.WaterFogCalcType === 1538912410 ? '1' : '0',
                      fogColorType: sea.WaterFogColorType === 3355724058 ? '2' : '0',
                      scatterR: [
                          sea.WaterFogScatterCoeffRayleigh.X,
                          sea.WaterFogScatterCoeffRayleigh.Y,
                          sea.WaterFogScatterCoeffRayleigh.Z,
                      ],
                      scatterM: sea.WaterFogScatterCoeffMie,
                      scatterLight: sea.WaterFogScatterLightScale,
                      scatterHeight: 65504,
                      fogMin: sea.WaterFogMinDist,
                      bedFogHeight: sea.WaterFogUnderSeaHeightScale,
                      overrideRayleigh: false,
                      overrideAbsorption: false,
                      ambientSpecular: sea.ReduceSpecularAmbientScale,
                      ambientFalloff: [
                          sea.ReduceSpecularDistAttScale,
                          sea.ReduceSpecularAmbientOffset,
                          sea.ReduceSpecularAmbientRangeInv,
                          1,
                      ],
                      farNormal: sea.NormalMapFarIntensity,
                      ssrNormalBias: sea.SsrNormalViewBias,
                      skyReflection: sea.EnableReflectionSky,
                      skyIntensity: sea.ReflectionSkyIntensity,
                      skyBlend: sea.ReflectionSkyBlendRate,
                      nearReflection: sea.EnableFresnelReflectionNearAtt
                          ? [
                                sea.FresnelReflectionNearAttDist,
                                sea.FresnelReflectionNearAttRange,
                                sea.FresnelReflectionNearAttPower,
                                sea.FresnelReflectionNearMinRatio,
                            ]
                          : null,
                      reflectionScale: sea.EnableFresnelReflection ? sea.ReflectionScale : 0,
                  }
                : {}),
            offset0: [0, 0],
            offset1: [0, 0],
            bedScale: flightEnvironment ? 0.0003092448 : 1 / 2 ** 12,
            rotation: 0,
            bedStart: sea.UnderSeaStartHeight,
            waves: [flightEnvironment ? sea.Roughness : 0.02, 0, 0, sea.NormalMapNearIntensity ?? 1],
            ssr: true,
            bedRange: 1 / sea.UnderSeaStartRange,
            bedPower: sea.UnderSeaPower,
            bedSurface: sea.UnderSeaDepthOffset1,
            bedPlanes: flightEnvironment
                ? [sea.UnderSeaDepthOffset2, sea.UnderSeaDepthOffset3]
                : [
                      sea.UnderSeaDepthOffset2 - sea.UnderSeaDepthOffset1,
                      sea.UnderSeaDepthOffset3 - sea.UnderSeaDepthOffset2,
                  ],
            edge: rgba(sea.WaterEdgeColor),
            edgeWidth: sea.WaterEdgeDepthOffset,
            fogOffset: sea.WaterFogOffset,
            fogRange: sea.WaterFogRangeInv,
            fogPower: sea.WaterFogPower,
            heightScale: sea.WaterFogScatterHeightScale,
        },
    };
}

export function reflectionCube(buffer: ArrayBuffer) {
    const pixels = new Uint16Array(buffer),
        size = Math.sqrt(pixels.length / 24),
        stride = size * size * 4;
    const faces = Array.from(
        { length: 6 },
        (_, i) => new DataTexture(pixels.subarray(i * stride, (i + 1) * stride), size, size, RGBAFormat, HalfFloatType)
    );
    const cube = new CubeTexture(faces);
    cube.type = HalfFloatType;
    cube.generateMipmaps = true;
    cube.minFilter = LinearMipmapLinearFilter;
    cube.needsUpdate = true;
    return cube;
}

export function waterMaterial(
    time: Params,
    terrain: Params,
    source: Params,
    reflection: Texture,
    env: Params,
    haze: Params | null,
    flight = false,
    golfLight: Params | null = null
) {
    const ssr = env.reflections;
    const w = source.waterSurface;
    const waves = w.waves;
    const mapChip = w.mapChip;
    const hiZ = terrain && flight && w.ssr && ssr.Enable && ssr.RaymarchMode === hiZMode;
    const fixedSsr = hiZ && !ssr.UseModelMaterialParam;
    const river = w.graph === '2952687807';
    const beach = w.graph === '3871585693',
        shoreMask = river || beach;
    const lake = w.graph === '3754484052';
    const islandLake = flight && lake;
    const projectedRefraction = w.islandOcean || islandLake;
    const sunset = w.islandOcean && env.SunLensFlareIsManualDir;
    const cubeOnly = w.islandOcean && env.CustomEnvMapWaterRatio === 1 && !w.skyReflection;
    const ocean = w.graph === '2723734242' || w.islandOcean,
        surfaceLighting = lake || river || ocean || beach;
    const vertexAlpha = w.vertexAlpha ?? shoreMask;
    const vertexColor = shoreMask || vertexAlpha;
    const alphaChannel = Number(source.alphaChannel ?? 3);
    const waveAttenuation = w.waveAttenuation;
    const fixedBed = w.underSea && w.bedType === '1';
    const useVerticalDepth = fixedBed || ocean || river || beach || islandLake;
    const multiplyWaterFog = w.fogCalc === '1' && w.fogColorType === '2' && w.scatterR;
    const scatterLight =
        islandLake && env.OverwriteWaterFogScatterEnable
            ? (env.WaterFogScatterLightScale ?? w.scatterLight)
            : w.scatterLight;
    const noiseFog = !env.DistanceFogIsEnable && env.NoiseFogIsEnable;
    const coeff = (enabled: boolean, override: Params, values: number[]) =>
        enabled && env.OverwriteWaterFogScatterEnable && override
            ? new Vector3(override.X, override.Y, override.Z)
            : new Vector3(...values);
    const bedColor = (override: Params, material: number[]) =>
        w.overrideBed && env.OverwriteUnderSeaFixedColor && override
            ? new Vector3(override.X, override.Y, override.Z)
            : new Vector3(...material);
    const mat = new ShaderMaterial({
        side: source.face === 'front' ? FrontSide : DoubleSide,
        transparent: source.mode !== 'opaque',
        depthWrite: source.depthWrite === 'true',
        fog: source.fog ?? true,
        uniforms: {
            fogColor: { value: new Color() },
            fogDensity: { value: 0 },
            fogNear: { value: 1 },
            fogFar: { value: 1000 },
            fogStrength: golfLight?.fog ?? { value: noiseFog ? env.NoiseFogMaxAlpha * env.NoiseFogFarStrength : 1 },
            ...(golfLight ? { golfUseSky: golfLight.useSky, golfBounce: golfLight.bounce } : {}),
            time,
            ...haze,
            scale0: { value: new Vector2(...source.uvScale0) },
            scale1: { value: new Vector2(...source.uvScale1) },
            scroll0: { value: new Vector2(...w.offset0) },
            scroll1: { value: new Vector2(...w.offset1) },
            waves: { value: new Vector4(...waves) },
            skyView: { value: null as Texture | null },
            reflectionPass: { value: false },
            ...(hiZ
                ? {
                      hiZEven: { value: null as Texture | null },
                      hiZOdd: { value: null as Texture | null },
                      hiZRows: { value: new Int32Array(maxLevels + 1) },
                      hiZLevels: { value: 0 },
                      depthThickness: { value: ssr.DepthThickness ?? 5 },
                      ssrRoughness: { value: ssr.BaseRoughness ?? 0.02 },
                  }
                : {}),
            reflectedScene: { value: null as Texture | null },
            flowParams: { value: new Vector4(...(w.flow ?? [0, 0, 0, 0])) },
            flowColor: { value: new Vector4(...(w.flowColor ?? [1, 1, 1, 1])) },
            foamWave: { value: new Vector4(...(w.foamWave ?? [0, 0, 0, 0])) },
            foamColor: { value: new Vector4(...(w.foamColor ?? [1, 1, 1, 1])) },
            foamMask: { value: new Vector4(...(w.foamMask ?? [1, 1, 1, 1])) },
            shoreScale: { value: new Vector2(...(w.foamUvScale ?? [1, 1])) },
            edgeProfile: { value: new Vector3(...(w.edgeProfile ?? [0, 1, 1])) },
            ...(fixedBed
                ? {
                      bedShallow: { value: bedColor(env.UnderSeaShallowFixedColor, w.fixedShallow) },
                      bedDeep: { value: bedColor(env.UnderSeaDeepFixedColor, w.fixedDeep) },
                  }
                : {}),
            ...(useVerticalDepth ? { bedFogHeight: { value: w.bedFogHeight ?? 0 } } : {}),
            ...(surfaceLighting
                ? {
                      ambientSpecular: { value: w.ambientSpecular ?? 1 },
                      surfaceRoughness: { value: source.roughConstant ?? (river ? w.foamWave[0] : waves[0]) },
                  }
                : {}),
            ...(w.ambientFalloff ? { ambientFalloff: { value: new Vector4(...w.ambientFalloff) } } : {}),
            ...(waveAttenuation
                ? {
                      waveFalloff: {
                          value: new Vector3(
                              waveAttenuation.offset,
                              waveAttenuation.range,
                              waveAttenuation.roughness ?? 0
                          ),
                      },
                  }
                : {}),
            ssrDistance: {
                value: new Vector4(
                    ssr.ReflectionFadeRange.X,
                    ssr.ReflectionFadeRange.Y,
                    ssr.HitDistanceFadeRange.X,
                    ssr.HitDistanceFadeRange.Y
                ),
            },
            reflectance: { value: ssr.BaseReflectance },
            ...(w.islandOcean
                ? {
                      farNormal: { value: w.farNormal },
                      ssrNormalBias: { value: w.ssrNormalBias ?? 0 },
                      reflectionScale: { value: w.reflectionScale },
                      horizonDistance: { value: w.horizon },
                      horizonSky: { value: null as Texture | null },
                  }
                : {}),
            ...(w.islandOcean && w.skyReflection
                ? { skyLayer: { value: new Vector2(w.skyIntensity, w.skyBlend) } }
                : {}),
            ...(w.nearReflection ? { nearReflection: { value: new Vector4(...w.nearReflection) } } : {}),
            waveMap: { value: null as Texture | null },
            ...(mapChip
                ? {
                      seaRegion: { value: null as Texture | null },
                      fogShadowRatio: { value: w.shadowAreaWaterFogShadowRatio ?? 1 },
                      regionExtent: { value: new Vector2() },
                  }
                : {}),
            flowMap: { value: null as Texture | null },
            hasFlow: { value: false },
            bedMap: { value: null as Texture | null },
            hasBed: { value: false },
            seaTransform: { value: new Vector4(...(w.bedOffset ?? [0, 0]), w.bedScale, w.rotation) },
            ...(w.viewAdjustment ? { bedViewAdjustment: { value: new Vector2(...w.viewAdjustment) } } : {}),
            seaStart: { value: new Vector3(w.bedStart, w.bedRange, w.bedPower) },
            bedPlanes: { value: new Vector3(w.bedSurface ?? 0, ...w.bedPlanes) },
            shoreColor: { value: new Vector4(...w.edge) },
            edgeDepthOffset: { value: w.edgeWidth },
            foamMap: { value: null as Texture | null },
            hasFoam: { value: false },
            shallow: { value: new Vector4(...source.shallow) },
            deep: { value: new Vector4(...source.deep) },
            fogProfile: { value: new Vector4(w.fogOffset, w.fogRange, w.fogPower, w.heightScale) },
            rayleigh: {
                value: coeff(w.overrideRayleigh ?? true, env.WaterFogScatterCoeffRayleig, w.scatterR ?? [0, 0, 0]),
            },
            mie: { value: w.scatterM ?? 0 },
            scatterProfile: {
                value: new Vector4(scatterLight ?? 0, w.scatterHeight ?? 0, w.scatterScale ?? 1, w.fogMin ?? 0),
            },
            sunDirection: { value: new Vector3() },
            sunLight: { value: new Color() },
            skyLight: { value: new Color() },
            eta: { value: source.refraction },
            absorption: {
                value: coeff(w.overrideAbsorption ?? true, env.WaterFogScatterAbsorptionCoeff, source.absorb),
            },
            sceneColor: { value: terrain?.texture ?? null },
            sceneDepth: { value: terrain?.depthTexture ?? null },
            skyReflection: { value: reflection },
        },
        vertexShader: `
      #include <fog_pars_vertex>
      ${w.islandOcean ? 'varying vec4 oceanClip;' : ''}
      varying vec3 surface,surfaceUp;varying vec2 meshUv;
      ${vertexColor ? 'attribute vec4 shoreVertex;varying vec4 shore;' : ''}
      ${w.tangent != null ? 'attribute vec4 riverTangent;varying vec4 tangentWorld;' : ''}
      ${w.flowUv2 ? 'attribute vec2 flowUv;varying vec2 fieldUv;' : ''}
      void main(){
        vec4 p=vec4(position,1.);vec3 up=normal;
        #ifdef USE_INSTANCING
          p=instanceMatrix*p;
          up=mat3(instanceMatrix)*up;
        #endif
        surface=(modelMatrix*p).xyz;surfaceUp=normalize(mat3(modelMatrix)*up);meshUv=uv;
        ${vertexColor ? 'shore=shoreVertex;' : ''}
        ${
            w.tangent != null
                ? `
        mat3 basis=mat3(modelMatrix);
        #ifdef USE_INSTANCING
          basis=basis*mat3(instanceMatrix);
        #endif
        tangentWorld=vec4(normalize(basis*riverTangent.xyz),riverTangent.w*sign(determinant(basis)));`
                : ''
        }
        ${w.flowUv2 ? 'fieldUv=flowUv;' : ''}
        vec4 mvPosition=viewMatrix*vec4(surface,1.);
        gl_Position=projectionMatrix*mvPosition;
        ${w.islandOcean ? 'oceanClip=gl_Position;' : ''}
        #include <fog_vertex>
      }`,
        fragmentShader: `
      uniform mat4 projectionMatrix;
      ${haze ? hazeShader : ''}
      #include <fog_pars_fragment>
      uniform float time,eta,fogStrength,edgeDepthOffset;uniform vec3 absorption,seaStart;
      ${golfLight ? 'uniform bool golfUseSky;uniform vec3 golfBounce;' : ''}
      uniform vec3 rayleigh,sunDirection,sunLight,skyLight;uniform vec4 scatterProfile;uniform float mie;
      ${mapChip ? 'uniform vec2 regionExtent;uniform sampler2D seaRegion;uniform float fogShadowRatio;' : ''}
      uniform vec4 seaTransform,shallow,deep,fogProfile,shoreColor,waves,flowParams,flowColor,ssrDistance;uniform float reflectance;
      ${vertexColor ? 'varying vec4 shore;' : ''}
      ${w.tangent != null ? 'varying vec4 tangentWorld;' : ''}
      ${w.ambientFalloff ? 'uniform vec4 ambientFalloff;' : ''}
      ${waveAttenuation ? 'uniform vec3 waveFalloff;' : ''}
      ${w.flowUv2 ? 'varying vec2 fieldUv;' : ''}
      uniform vec4 foamColor,foamWave,foamMask;uniform vec3 edgeProfile;uniform vec2 shoreScale;
      ${fixedBed ? 'uniform vec3 bedShallow,bedDeep;' : ''}
      ${useVerticalDepth ? 'uniform float bedFogHeight;' : ''}
      uniform vec2 scale0,scale1,scroll0,scroll1;uniform vec3 bedPlanes;
      uniform bool hasBed,hasFoam,hasFlow;uniform sampler2D waveMap,flowMap,bedMap,foamMap,sceneColor,sceneDepth;
      ${w.viewAdjustment ? 'uniform vec2 bedViewAdjustment;' : ''}
      ${w.islandOcean ? 'uniform float farNormal,ssrNormalBias,reflectionScale,horizonDistance; uniform sampler2D horizonSky; varying vec4 oceanClip;' : ''}
      ${w.islandOcean && w.skyReflection ? 'uniform vec2 skyLayer;' : ''}
      ${w.nearReflection ? 'uniform vec4 nearReflection;' : ''}
      uniform sampler2D skyView,reflectedScene;uniform bool reflectionPass;
      uniform samplerCube skyReflection;varying vec3 surface,surfaceUp;varying vec2 meshUv;
      #ifdef USE_REVERSEDEPTHBUF
        const float nearDepth=1., farDepth=0.;
        bool inFront(float a,float b){return a>b;}
        float windowDepth(float z){return z;}
      #else
        const float nearDepth=0., farDepth=1.;
        bool inFront(float a,float b){return a<b;}
        float windowDepth(float z){return z*.5+.5;}
      #endif
      float viewDepth(float z){
        #ifdef USE_REVERSEDEPTHBUF
            float ndc=z;
        #else
            float ndc=2.*z-1.;
        #endif
        if(projectionMatrix[3][3]==1.)return (projectionMatrix[3][2]-ndc)/projectionMatrix[2][2];
        return projectionMatrix[3][2]/(ndc+projectionMatrix[2][2]);
      }
      ${hiZ ? '#define SSR_ITERATIONS ' + ssr.HizRaymarchIteration + '\n' + hiZShader : ''}
      ${
          projectedRefraction
              ? `
      float refractedFloorDepth(vec2 screen,float surfaceDepth,float baseDepth,inout vec2 bent){
        if(all(equal(screen,bent)))return baseDepth;
        if(any(lessThan(bent,vec2(0.)))||any(greaterThan(bent,vec2(1.)))){
          bent=screen;return baseDepth;
        }
        ivec2 size=textureSize(sceneDepth,0);
        vec2 p=bent*vec2(size)-.5;
        ivec2 first=ivec2(floor(p));
        float nearest=farDepth;
        vec4 centre=vec4(0.);
        const int border=${w.islandOcean ? 1 : 0};
        for(int y=-border;y<=1+border;y++)for(int x=-border;x<=1+border;x++){
          ivec2 at=clamp(first+ivec2(x,y),ivec2(0),size-1);
          float z=texelFetch(sceneDepth,at,0).r;
          if(inFront(z,nearest))nearest=z;
          if(x>=0&&x<=1&&y>=0&&y<=1)centre[2*y+x]=z;
        }
        if(viewDepth(nearest)<surfaceDepth){bent=screen;return baseDepth;}
        vec2 f=fract(p);
        return mix(mix(viewDepth(centre.x),viewDepth(centre.y),f.x),
                   mix(viewDepth(centre.z),viewDepth(centre.w),f.x),f.y);
      }`
              : ''
      }
      vec2 skyUv(vec3 d){return vec2(atan(d.z,d.x)/6.28318530718,asin(clamp(d.y,-1.,1.))/3.14159265359)+.5;}
      vec2 bedUv(vec3 dir,float offset){
        ${
            (ocean
                ? `
        float dy=abs(dir.y)<1.e-6?(dir.y>0.?1.e-6:-1.e-6):dir.y;
        vec3 origin=${w.islandOcean ? 'projectionMatrix[3][3]==1.?surface:cameraPosition' : 'cameraPosition'};
        vec2 point=origin.xz+dir.xz*((surface.y+offset-origin.y)/dy)+seaTransform.xy;`
                : 'vec2 point=surface.xz+dir.xz*(offset/min(dir.y,-.001))+seaTransform.xy;') +
            `
        float c=cos(seaTransform.w),s=sin(seaTransform.w);
        return clamp((mat2(c,s,-s,c)*point)*(.5*seaTransform.z)+.5,0.,1.);`
        }
      }
      float shoreline(float gap){
        return clamp(pow(.1+clamp(edgeProfile.x-gap*edgeProfile.y,0.,1.),edgeProfile.z)*shoreColor.a,0.,1.);
      }
      float waterFresnel(float NoV){
        return .1+.9*exp2((-5.55473*NoV-6.98316)*NoV);
      }
      ${
          surfaceLighting
              ? `
      uniform float ambientSpecular,surfaceRoughness;
      vec2 waterBRDF(float NoV,float roughness){
        float gloss=1.-roughness;
        float a004=gloss*min(gloss*gloss,exp2(-9.28*NoV))+.0425-.0275*roughness;
        float scale=clamp(1.04-.572*roughness-1.04*a004,0.,1.);
        float bias=clamp(.022*roughness-.04+1.04*a004,0.,1.);
        return vec2(scale,bias);
      }
      vec3 waterSun(vec3 n,vec3 eye,float NoV,float distanceToEye){
        vec3 l=${sunset ? 'sunDirection' : 'normalize(sunDirection*vec3(1.,.4,1.))'};
        vec3 tangent=l-n*dot(l,n);
        tangent*=inversesqrt(max(dot(tangent,tangent),1e-8));
        vec3 halfVector=normalize(l+eye);
        vec2 angles=vec2(dot(halfVector,tangent),dot(halfVector,cross(n,tangent)));
        float blend=clamp(log2(max(distanceToEye,.001))*.43429446-1.69896996,0.,1.);
        vec2 widths=vec2(.055,.07)-.02*sunDirection.y;
        vec2 variance=vec2(.0001+.0003*blend,mix(widths.x*widths.x,widths.y*widths.y,blend));
        float distribution=exp(-.5*dot(angles*angles,1./variance));
        float strength=waterFresnel(NoV);
        return sunLight*(distribution*strength*pow(clamp(dot(n,sunDirection),0.,1.),.25));
      }`
              : ''
      }
      ${
          beach
              ? `
      vec3 swash(vec2 uv,float p,float drift){
        float c=cos(6.2831853*p),advance=.5+.5*c;
        float warp=.005*flowColor.x*sin(25.132741*(uv.x-drift))
                  -.1*flowColor.y*shore.g*sin(6.2831853*(uv.x+drift));
        float reach=advance*(1.-.5*step(.5,p));
        float frontV=clamp(uv.y-reach+warp-flowColor.z,0.,1.);
        return vec3(frontV,advance*foamMask.x,1.-c);
      }`
              : ''
      }
      void main(){
        ${
            w.islandOcean
                ? `float oceanDistance=distance(cameraPosition,surface);
        float horizon=min(horizonDistance,viewDepth(farDepth));
        vec2 skyScreen=.5+.5*oceanClip.xy/oceanClip.w;
        if(projectionMatrix[3][3]==0. && oceanDistance>=.94*horizon){
            gl_FragColor=reflectionPass ? vec4(0.) : vec4(textureLod(horizonSky,skyScreen,0.).rgb,1.);
            #include <colorspace_fragment>
            return;
        }`
                : ''
        }
        float alpha=${vertexAlpha ? 'shore.' + 'rgba'[alphaChannel] : '1.'};
        vec2 uv=${source.albedoWorld ? 'surface.xz' : 'meshUv'};
        vec4 field=hasFlow?texture2D(flowMap,${w.flowUv2 ? 'fieldUv*shoreScale' : 'meshUv'}):vec4(.5,1.,0.,0.);
        vec2 flow=field.rg*2.-1.;
        vec2 speed=vec2(flow.y,-flow.x);
        mat2 direction=mat2(speed,flow);
        vec2 advance=direction*vec2(time*waves.y*waves.z);
        float tiling=${ocean ? '0.3333' : '1.'};
        ${
            w.islandOcean
                ? `
        vec2 uv0=(surface.xz*.15+vec2(0.,.85))*scale0+.1*time;
        vec2 uv1=(surface.xz*.10+vec2(0.,.90))*scale1-.1*time;
        float waveLodBias=reflectionPass ? ssrNormalBias : 0.;
        vec2 a=texture2D(waveMap,uv0,waveLodBias).rg*2.-1.;
        vec2 b=texture2D(waveMap,uv1,waveLodBias).rg*2.-1.;
        vec2 slope=a*waves.w+b*farNormal;
        ${
            sunset
                ? `
        vec2 swell=texture2D(waveMap,uv1*.25,waveLodBias).rg*2.-1.;
        slope+=swell*(waves.w+farNormal);`
                : ''
        }`
                : `
        vec2 a=texture2D(waveMap,(uv*scale0+scroll0)*tiling+advance).rg*2.-1.;
        vec2 b=texture2D(waveMap,(uv*scale1+scroll1)*tiling-advance).rg*2.-1.;
        vec2 slope=(a+b)*waves.w;`
        }
        ${
            river
                ? `
        float phase=fract(time*flowParams.z*flowColor.w), shift=fract(time*flowParams.w);
        vec2 riverUv=uv*scale0*flowColor.x;
        vec2 n0=texture2D(waveMap,riverUv+shift).rg*2.-1.;
        vec2 n1=texture2D(waveMap,riverUv*waves.z-shift).rg*2.-1.;
        float ripple=mix(1.,field.b,flowParams.x);
        slope=(n0+n1)*waves.w;
        vec2 detail=mix(texture2D(waveMap,riverUv+flow*phase).rg,
                        texture2D(waveMap,riverUv+flow*fract(phase+.5)).rg,abs(2.*phase-1.))*2.-1.;
        `
                : ''
        }
        vec3 up=${w.fixedNormal ? 'vec3(0.,1.,0.)' : 'normalize(surfaceUp)'};
        vec3 normal=normalize(up+vec3(slope.x,0.,-slope.y));
        vec3 eye=projectionMatrix[3][3]==1. ? transpose(mat3(viewMatrix))[2] : normalize(cameraPosition-surface);
        ${waveAttenuation ? 'float waveFade=smoothstep(0.,1.,distance(cameraPosition,surface)*waveFalloff.y-waveFalloff.x);' : ''}
        ${
            river
                ? `
        vec2 xy=detail*inversesqrt(dot(detail,detail)+1.)*waves.w${waveAttenuation?.normal ? '*(1.-waveFade)' : ''};
        ${
            w.tangent != null
                ? `vec3 tangent=normalize(tangentWorld.xyz);
        vec3 bitangent=cross(up,tangent)*tangentWorld.w;
        vec3 flowing=tangent*xy.x+bitangent*xy.y+up*sqrt(max(0.,1.-dot(xy,xy)));`
                : 'vec3 flowing=normalize(up+vec3(xy.x,0.,-xy.y));'
        }
        normal=normalize(mix(normal,flowing,ripple));`
                : ''
        }
        vec3 specNormal=${waveAttenuation?.normal ? 'normalize(mix(normal,up,waveFade))' : 'normal'};
        vec3 reflection=reflect(-eye,specNormal);
        ${surfaceLighting ? '' : 'vec3 light=textureCube(skyReflection,reflection).rgb;'}
        float fresnel=reflectance+(1.-reflectance)*pow(1.-clamp(dot(eye,specNormal),0.,1.),5.);
        ${
            mapChip
                ? `
        vec2 chipUv=surface.xz/regionExtent+.5;
        vec2 region=vec2(0.);
        if(!reflectionPass && all(greaterThanEqual(chipUv,vec2(0.))) && all(lessThan(chipUv,vec2(1.))))
            region=textureLod(seaRegion,chipUv+.5/vec2(textureSize(seaRegion,0)),0.).rg;
        float shoreMask=1.-region.r;
        float skyVisibility=1.-smoothstep(0.,1.,region.g);`
                : ''
        }
        vec3 radiance=${fixedBed ? 'bedDeep' : 'deep.rgb'};float height=0.,edgeDepth=65504.,edge=0.;
        ${golfLight && !terrain ? 'radiance*=golfBounce;' : ''}
        vec3 localScatter=vec3(0.),localDiffuse=vec3(0.),localSpecular=vec3(0.);
        #ifdef FLIGHT_WATER_LIGHTS
        if(!reflectionPass){
          sampleWaterLights(surface,normal,eye,localScatter,localDiffuse,localSpecular);
          localSpecular*=waterFresnel(clamp(dot(eye,normal),0.,1.));
        }
        #endif
        ${surfaceLighting ? 'vec4 screenReflection=vec4(0.);' : ''}
        ${
            terrain
                ? `
        vec3 origin=(viewMatrix*vec4(surface,1.)).xyz;
        vec4 surfaceClip=projectionMatrix*vec4(origin,1.);
        vec2 screen=surfaceClip.xy/surfaceClip.w*.5+.5;
        ${
            w.ssr && ssr.Enable
                ? `
        vec3 outgoing=mat3(viewMatrix)*reflection;
        ${!surfaceLighting && !env.ReflectionSkyEnvMap ? 'if(reflection.y>=0.)light=texture2D(skyView,skyUv(reflection)).rgb;' : ''}
        if(reflectionPass){
        vec2 sceneSize=vec2(textureSize(sceneDepth,0));
        ${hiZ ? '' : 'float edgeWidth=max(1.,length(fwidth(screen)*sceneSize));'}
        if(inFront(textureLod(sceneDepth,screen,0.).r,gl_FragCoord.z))discard;
        if(${hiZ ? '-origin.z' : 'length(origin)'}>=ssrDistance.y){gl_FragColor=vec4(0.);return;}
        ${
            hiZ
                ? 'vec4 result=traceReflection(origin,outgoing,surfaceClip,sceneSize);'
                : `
        vec4 result=vec4(0.);
        float lastTravel=0.;
        for(int i=1;i<=${ssr.HizRaymarchIteration};i++){
          float travel=float(i*i)*max(.125,-origin.z*.002);
          if(lastTravel>=ssrDistance.w)break;
          vec3 point=origin+outgoing*travel;
          vec4 clip=projectionMatrix*vec4(point,1.);
          vec2 probe=clip.xy/clip.w*.5+.5;
          if(clip.w<=0.||any(lessThan(probe,vec2(0.)))||any(greaterThan(probe,vec2(1.))))break;
          float sceneZ=viewDepth(textureLod(sceneDepth,probe,0.).r);
          if(-point.z>=sceneZ){
            if(-point.z-sceneZ<travel-lastTravel){
              float lo=lastTravel,hi=travel;
              for(int j=0;j<4;j++){
                float mid=(lo+hi)*.5;
                vec3 p=origin+outgoing*mid;vec4 q=projectionMatrix*vec4(p,1.);
                vec2 uv=q.xy/q.w*.5+.5;
                if(-p.z<viewDepth(textureLod(sceneDepth,uv,0.).r)){lo=mid;}else{hi=mid;probe=uv;}
              }
              float fade=(1.-smoothstep(ssrDistance.x,ssrDistance.y,length(origin)))*(1.-smoothstep(ssrDistance.z,ssrDistance.w,hi));
              vec2 edge=min(probe,1.-probe)*sceneSize;
              fade*=smoothstep(0.,edgeWidth,min(edge.x,edge.y));
              result=vec4(textureLod(sceneColor,probe,0.).rgb*fade,fade);
            }
            break;
          }
          lastTravel=travel;
        }`
        }
        gl_FragColor=result;return;
        }
        vec4 traced=texture2D(reflectedScene,screen);
        ${surfaceLighting ? 'screenReflection=traced;' : 'light=light*(1.-traced.a)+traced.rgb;'}`
                : 'if(reflectionPass)discard;'
        }
        vec3 refracted=refract(-eye,normal,eta),ray=mat3(viewMatrix)*refracted;
        float baseDepth=viewDepth(texture2D(sceneDepth,screen).r);
        float extent=-(bedPlanes.x+bedPlanes.y+bedPlanes.z);
        ${
            projectedRefraction
                ? `
        vec4 delta=projectionMatrix*vec4(mat3(viewMatrix)*(up-normal),0.);
        vec2 offset=delta.xy-delta.w*surfaceClip.xy/surfaceClip.w;
        vec2 bent=screen+offset*((1.-eta)/eta)*clamp(baseDepth+origin.z,0.,1.);
        float floorZ=refractedFloorDepth(screen,-origin.z,baseDepth,bent);`
                : `
        float rayLength=min(max(baseDepth+origin.z,0.)/max(-ray.z,.001),extent/max(-refracted.y,.001));
        vec3 reference=mat3(viewMatrix)*refract(-eye,vec3(0.,1.,0.),eta);
        vec4 hit=projectionMatrix*vec4(origin+ray*rayLength,1.);
        vec4 flatHit=projectionMatrix*vec4(origin+reference*rayLength,1.);
        vec2 bent=screen+.5*(hit.xy/hit.w-flatHit.xy/flatHit.w);
        if(hit.w<=0.||any(lessThan(bent,vec2(0.)))||any(greaterThan(bent,vec2(1.)))||!inFront(gl_FragCoord.z,texture2D(sceneDepth,bent).r))bent=screen;
        float floorZ=viewDepth(texture2D(sceneDepth,bent).r);`
        }
        float depthGap=floorZ+origin.z;
        float distanceBelow=max(depthGap,0.)/max(-ray.z,.001);
        edgeDepth=max(0.,${w.islandOcean ? '(baseDepth+origin.z)' : 'depthGap'}+normal.x*edgeDepthOffset/min(-eye.y,-.5)${mapChip ? '*shoreMask' : ''});
        ${surfaceLighting && w.edgeDepth ? 'edge=shoreline(edgeDepth)' + (mapChip ? '*shoreMask' : '') + ';' : ''}
        ${
            useVerticalDepth
                ? `
        vec2 ndc=bent*2.-1.+vec2(projectionMatrix[2][0],projectionMatrix[2][1]);
        vec2 floorXY=projectionMatrix[3][3]==1. ? bent*2.-1.-projectionMatrix[3].xy : ndc*floorZ;
        vec3 floorView=vec3(floorXY/vec2(projectionMatrix[0][0],projectionMatrix[1][1]),-floorZ);
        height=max(0.,-(transpose(mat3(viewMatrix))*(floorView-origin)).y);`
                : 'height=distanceBelow*max(-refracted.y,0.);'
        }
        float travel=hasBed?min(distanceBelow,extent/max(-refracted.y,.001)):distanceBelow;
        vec3 floorLight=texture2D(sceneColor,bent).rgb;
        float mixBed=pow(clamp((height-seaStart.x)*seaStart.y,0.,1.),seaStart.z);
        vec3 bedLight=floorLight;
        ${
            fixedBed
                ? `bedLight=mix(bedShallow,bedDeep,mixBed)${golfLight ? '*golfBounce' : ''};`
                : `
        if(hasBed){
          vec3 depths=vec3(bedPlanes.x,bedPlanes.x+bedPlanes.y,bedPlanes.x+bedPlanes.y+bedPlanes.z);
          vec3 bedRay=${ocean ? 'transpose(mat3(viewMatrix))*normalize(floorView)' : 'refracted'};
          ${w.islandOcean ? 'if(projectionMatrix[3][3]==1.)bedRay=-eye;' : ''}
          ${
              w.viewAdjustment
                  ? `float grazingY=min(bedRay.y,0.);
          if(grazingY>bedViewAdjustment.x) {
              bedRay.y-=pow(grazingY-bedViewAdjustment.x,bedViewAdjustment.y);
              bedRay=normalize(bedRay);
          }`
                  : ''
          }
          float lightMask=texture2D(bedMap,bedUv(bedRay,depths.y)).a+2.*texture2D(bedMap,bedUv(bedRay,depths.z)).a;
          bedLight=texture2D(bedMap,bedUv(bedRay,depths.x)).rgb*lightMask;
          ${golfLight ? 'bedLight*=golfBounce;' : ''}
          ${
              sunset
                  ? `
          bedLight.b*=mix(.35,1.,sunLight.b/max(sunLight.r,.001));`
                  : ''
          }
        }`
        }
        ${
            multiplyWaterFog
                ? `
        float depth=min(height*fogProfile.w${useVerticalDepth ? '+(1.-mixBed)*bedFogHeight' : ''},scatterProfile.y);
        vec3 scattered=1.-exp(-depth*(rayleigh+mie));
        float cosTheta=dot(eye,sunDirection);
        const float invFourPi=.07957746833562851;
        vec3 fogSun=sunLight;
        ${mapChip ? 'fogSun=mix(fogSun,sunLight,(1.-skyVisibility)*(1.-fogShadowRatio));' : ''}
        vec3 direct=fogSun*scatterProfile.x*(.75*(1.+cosTheta*cosTheta)*rayleigh+mie*invFourPi);
        vec3 gain=exp(-depth*absorption)*scattered*(direct+skyLight*invFourPi+localScatter*scatterProfile.x*invFourPi);
        float volume=pow(clamp(max(${surfaceLighting ? 'edgeDepth' : 'height'},scatterProfile.w)*fogProfile.y-fogProfile.x,0.,1.),fogProfile.z)*scatterProfile.z;
        volume*=1.-(1.-volume)*(1.-${surfaceLighting ? 'edge' : 'fresnel'});
        vec3 multiplier=mix(vec3(1.),gain,volume);
        ${islandLake && fixedBed ? 'floorLight*=exp(-max(0.,height*fogProfile.y-fogProfile.x));' : ''}
        radiance=${fixedBed ? 'mix(floorLight,bedLight,mixBed)*multiplier' : 'hasBed?mix(floorLight*exp(-depth*vec3(.12,.03,.01)),bedLight*multiplier,mixBed):floorLight*multiplier'};`
                : `
        float fog=pow(clamp((height-fogProfile.x)*fogProfile.y,0.,1.),fogProfile.z);
        vec4 scatter=mix(shallow,deep,fog);
        vec3 transmission=exp(-travel*absorption);
        float volume=1.-exp(-height*fogProfile.w);
        radiance=mix(mix(floorLight,bedLight,mixBed),scatter.rgb,(1.-transmission)+transmission*scatter.a*volume);`
        }
        `
                : ''
        }
        ${
            beach
                ? `
        vec2 coast=meshUv*shoreScale;
        float localTime=time+.1*sin(coast.y),phase=fract(localTime*flowParams.y);
        float second=fract(phase+.5);
        vec2 foamUv=(uv*scale0+scroll0)*foamWave.x;
        float detail=texture2D(foamMap,vec2(foamUv.x*foamWave.y,foamUv.y+(.5+.5*cos(second*6.2831853))*foamWave.w)).b;
        float drift=fract(localTime*flowParams.x+detail*foamWave.z);
        vec3 firstFront=swash(coast,phase,drift),secondFront=swash(coast,second,fract(drift+.5));
        vec2 threshold=vec2(firstFront.y,secondFront.y),strength=vec2(firstFront.z,secondFront.z);
        vec2 peaks=max(1.-threshold,vec2(0.))*strength;
        float frontV=mix(firstFront.x,secondFront.x,peaks.y/max(.0001,peaks.x+peaks.y));
        vec2 foam=clamp((texture2D(foamMap,vec2(coast.x,frontV)).rg-threshold)*strength,0.,1.);
        float crest=max(foam.r,foam.g);
        alpha*=step(flowParams.z,max(firstFront.x,secondFront.x));
        if(hasFoam)edge=max(edge,clamp(crest*texture2D(foamMap,coast).a,0.,1.));`
                : ''
        }
        vec3 irradiance=(skyLight+sunLight*max(dot(up,sunDirection),0.)+localDiffuse)*.318309886;
        ${
            surfaceLighting
                ? `
        float NoV=clamp(dot(eye,${w.islandOcean ? 'normal' : 'specNormal'}),0.,1.);
        float roughness=surfaceRoughness;
        ${waveAttenuation?.roughness != null ? 'roughness=sqrt(mix(roughness*roughness,waveFalloff.z*waveFalloff.z,waveFade));' : ''}
        roughness=mix(roughness,.9,edge);
        vec2 brdf=waterBRDF(NoV,roughness);
        float probeWeight=ambientSpecular;
        ${
            w.ambientFalloff
                ? `float viewZ=-(viewMatrix*vec4(surface,1.)).z;
        probeWeight=mix(probeWeight,ambientFalloff.x,pow(clamp(viewZ*ambientFalloff.z-ambientFalloff.y,0.,1.),ambientFalloff.w));`
                : ''
        }
        ${
            w.islandOcean && !cubeOnly
                ? `
        float skyLod=roughness*log2(float(textureSize(skyView,0).y));
        vec3 skyRadiance=textureLod(skyView,skyUv(reflection),skyLod).rgb;
        vec3 light=skyRadiance;
        ${
            env.CustomEnvMapWaterRatio
                ? `light=mix(light,textureLod(skyReflection,reflection,
            roughness*log2(float(textureSize(skyReflection,0).x))).rgb,${Number(env.CustomEnvMapWaterRatio).toFixed(8)});`
                : ''
        }
        ${w.skyReflection ? 'light=mix(light,skyRadiance*skyLayer.x,skyLayer.y);' : ''}`
                : cubeOnly || (river && env.ReflectionSkyEnvMap)
                  ? `
        vec3 light=textureLod(skyReflection,reflection,roughness*log2(float(textureSize(skyReflection,0).x))).rgb;
        ${
            golfLight
                ? `
        if(golfUseSky)light=textureLod(skyView,skyUv(reflection),roughness*log2(float(textureSize(skyView,0).y))).rgb;`
                : ''
        }
        ${
            cubeOnly && env.StarIsEnable
                ? `
        light=dot(light,vec3(.2126,.7152,.0722))*skyLight/12.5663706;`
                : ''
        }`
                  : `
        float lod=roughness*log2(float(textureSize(skyView,0).y));
        vec3 light=textureLod(skyView,skyUv(reflection),lod).rgb;`
        }
        ${mapChip ? 'probeWeight*=skyVisibility;' : ''}
        vec3 result=mix(radiance,irradiance*shoreColor.rgb,edge)+localSpecular
          +light*probeWeight*dot(brdf,vec2(.02,1.))+waterSun(normal,eye,clamp(dot(eye,normal),0.,1.),distance(cameraPosition,surface));
        ${fixedSsr ? 'vec2 ssrBRDF=waterBRDF(NoV,ssrRoughness);' : 'vec2 ssrBRDF=brdf;'}
        float ssrWeight=dot(ssrBRDF,vec2(reflectance,clamp(50.*reflectance,0.,1.)));
        ${w.islandOcean ? 'ssrWeight*=reflectionScale;' : ''}
        ${w.nearReflection ? 'ssrWeight*=mix(nearReflection.w,1.,pow(clamp((distance(cameraPosition,surface)-nearReflection.x)/max(.001,nearReflection.y),0.,1.),nearReflection.z));' : ''}
        result=result*(1.-screenReflection.a*ssrWeight)+screenReflection.rgb*ssrWeight;`
                : 'vec3 result=mix(radiance,light,fresnel)+localSpecular;'
        }
        ${
            river
                ? `
        float f=fract(time*flowParams.y*flowColor.y);
        vec2 base=uv*scale0*flowColor.z;
        float froth=mix(texture2D(foamMap,base+flow*f).r,
          texture2D(foamMap,base+flow*fract(f+.5)).r,abs(2.*f-1.));
        float painted=mix(1.-shore.r,field.a,flowParams.x);
        float shallows=waves.y>0.?clamp(1.-height/max(.0001,waves.y),0.,1.)*foamColor.r*foamColor.a*(1.-shore.g):0.;
        float mask=hasFoam?clamp(min(froth,shallows)+froth*painted,0.,1.):0.;
        result=mix(result,irradiance*shoreColor.rgb,mask);`
                : ''
        }
        ${haze ? 'result=surfaceHaze(result,surface);' : ''}
        ${
            w.islandOcean
                ? `
        float edgeSine=clamp(abs(cameraPosition.y)/horizon,0.,1.);
        float grazing=abs(eye.y);
        float band=max(.012,4.*fwidth(grazing));
        float aerial=max(1.-smoothstep(edgeSine,edgeSine+band,grazing),
                        smoothstep(.48*horizon,.94*horizon,oceanDistance));
        ${mapChip ? 'aerial*=skyVisibility;' : ''}
        if(projectionMatrix[3][3]==0. && aerial>0.) result=mix(result,textureLod(horizonSky,skyScreen,0.).rgb,aerial);`
                : ''
        }
        gl_FragColor=vec4(result,alpha);
        #include <colorspace_fragment>
        ${shaderParts.fog_fragment.replace('fogColor, fogFactor', 'fogColor, fogFactor * fogStrength')}
      }`,
    });
    if (beach) {
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = -1;
        mat.polygonOffsetUnits = -3;
    }
    if (vertexColor) mat.defaultAttributeValues.shoreVertex = [1, 1, 1, 1];
    return mat;
}
