const common = `
#define PI 3.14159265359
#define RECIPROCAL_PI .31830988618
#define saturate(x) clamp(x,0.,1.)
`;
const lighting = `
struct PhysicalMaterial {vec3 diffuseColor; vec3 specularColor; float specularF90; float roughness;};
struct IncidentLight {vec3 color;vec3 direction;bool visible;};
struct ReflectedLight {vec3 directDiffuse; vec3 directSpecular; vec3 indirectDiffuse; vec3 indirectSpecular;};
vec3 BRDF_Lambert(vec3 base){return base*RECIPROCAL_PI;}
vec3 EnvironmentBRDF(vec3 n,vec3 v,vec3 f,float f90,float r){
    float facing=saturate(dot(n,v));
    return mix(f,vec3(f90*(1.-r)),pow(1.-facing,5.))*(1.-.55*r);
}
vec3 BRDF_GGX(vec3 l,vec3 v,vec3 n,PhysicalMaterial m){
    vec3 h=normalize(l+v);
    float nl=saturate(dot(n,l)), nv=saturate(dot(n,v));
    float nh=saturate(dot(n,h)),lh=saturate(dot(l,h));
    float a=m.roughness*m.roughness, a2=a*a;
    float denom=1.+nh*nh*(a2-1.);
    float d=a2*RECIPROCAL_PI/max(denom*denom,1.e-11);
    float vis=.5/max(.00001,nl*sqrt(a2+(1.-a2)*nv*nv)+nv*sqrt(a2+(1.-a2)*nl*nl));
    return d*vis*mix(m.specularColor,vec3(m.specularF90),pow(1.-lh,5.));
}
void RE_Direct(IncidentLight directLight,vec3 geometryPosition,vec3 geometryNormal,vec3 geometryViewDir,
        vec3 geometryClearcoatNormal,PhysicalMaterial material,inout ReflectedLight reflectedLight){
    vec3 irradiance=directLight.color*saturate(dot(geometryNormal,directLight.direction));
    reflectedLight.directDiffuse += irradiance * BRDF_Lambert( material.diffuseColor );
    reflectedLight.directSpecular+=irradiance*BRDF_GGX(directLight.direction,geometryViewDir,geometryNormal,material);
}
`;
const shadow = `
#ifdef USE_SHADOWMAP
uniform sampler2DShadow shadow0,shadow1,shadow2;
uniform mat4 sunView0,sunView1,sunView2;
uniform vec3 sunBias,sunOffset,sunAmount;
float visibility(sampler2DShadow depth,vec3 p,float bias,float amount){
    if(any(lessThan(p,vec3(0.)))||any(greaterThan(p,vec3(1.))))return 1.;
    vec2 stepSize=1./vec2(textureSize(depth,0));
    float z=p.z+bias;
    float sum=0.;
    for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){
        sum+=texture(depth,vec3(p.xy+vec2(x,y)*stepSize,z));
    }
    return mix(1.,sum/9.,amount);
}
float coverage(vec2 p){vec2 d=abs(p*2.-1.);return smoothstep(.8,.98,max(d.x,d.y));}
float sunVisibility(vec3 point,vec3 n,float depth){
    vec3 a=(sunView0*vec4(point+n*sunOffset.x,1.)).xyz;
    vec3 b=(sunView1*vec4(point+n*sunOffset.y,1.)).xyz;
    vec3 c=(sunView2*vec4(point+n*sunOffset.z,1.)).xyz;
    #ifdef GOLF_SHADOW_NEAR
        if(depth>=GOLF_SHADOW_END)return 1.;
        vec2 splits=vec2(GOLF_SHADOW_NEAR,GOLF_SHADOW_MIDDLE);
        vec2 blend=smoothstep(splits*(1.-ISLAND_SHADOW_OVERLAP),splits,vec2(depth));
        float light=1.;
        if(blend.x<1.)light=visibility(shadow0,a,sunBias.x,sunAmount.x);
        if(blend.x>0.&&blend.y<1.)light=mix(light,visibility(shadow1,b,sunBias.y,sunAmount.y),blend.x);
        if(blend.y>0.)light=mix(light,visibility(shadow2,c,sunBias.z,sunAmount.z),blend.y);
        return mix(light,1.,smoothstep(GOLF_SHADOW_FADE,GOLF_SHADOW_END,depth));
    #else
        return mix(visibility(shadow0,a,sunBias.x,sunAmount.x),mix(visibility(shadow1,b,sunBias.y,sunAmount.y),
            visibility(shadow2,c,sunBias.z,sunAmount.z),coverage(b.xy)),coverage(a.xy));
    #endif
}
#endif
`;
export const shaderParts = {
    common,
    lights_physical_pars_fragment: lighting,
    fog_pars_vertex: `#ifdef USE_FOG
varying float vFogDepth;
#endif`,
    fog_pars_fragment: `#ifdef USE_FOG
varying float vFogDepth;
uniform float fogDensity,fogNear,fogFar;
uniform vec3 fogColor;
#endif`,
    fog_vertex: `#ifdef USE_FOG
vFogDepth=-mvPosition.z;
#endif`,
    fog_fragment: `#ifdef USE_FOG
#ifdef FOG_EXP2
    float fogFactor=1.-exp(-fogDensity*fogDensity*vFogDepth*vFogDepth);
#else
    float fogFactor=smoothstep(fogNear,fogFar,vFogDepth);
#endif
gl_FragColor.rgb=mix(gl_FragColor.rgb, fogColor, fogFactor);
#endif`,
    skinning_pars_vertex: `#ifdef USE_SKINNING
uniform mat4 bindMatrix,bindMatrixInverse;
uniform sampler2D boneTexture;
mat4 getBoneMatrix(float i){
    int w=textureSize(boneTexture,0).x;
    int j=4*int(i);
    ivec2 uv=ivec2(j%w,j/w);
    return mat4(texelFetch(boneTexture,uv,0),texelFetch(boneTexture,uv+ivec2(1,0),0),
        texelFetch(boneTexture,uv+ivec2(2,0),0),texelFetch(boneTexture,uv+ivec2(3,0),0));
}
#endif`,
    skinbase_vertex: `mat4 boneMatX=getBoneMatrix( skinIndex.x )*skinWeight.x+getBoneMatrix( skinIndex.y )*skinWeight.y+
        getBoneMatrix( skinIndex.z )*skinWeight.z+getBoneMatrix( skinIndex.w )*skinWeight.w;`,
    color_vertex: `#ifdef USE_COLOR
vColor=color;
#endif`,
    uv_vertex: 'vMapUv=uv*mapTransform.xy+mapTransform.zw; vNormalMapUv=uv; vRoughnessMapUv=uv;',
    begin_vertex: 'vec3 transformed=position;',
    project_vertex: `vec4 mvPosition=vec4(transformed,1.);
#ifdef USE_INSTANCING
    mvPosition=instanceMatrix*mvPosition;
#endif
    vPoint=(modelMatrix*mvPosition).xyz;
    mvPosition=modelViewMatrix*mvPosition;
    gl_Position=projectionMatrix*mvPosition;`,
    worldpos_vertex: '',
    clipping_planes_fragment: '',
    map_fragment: `#ifdef USE_MAP
vec4 sampledDiffuseColor=texture2D(map,vMapUv);
diffuseColor*=sampledDiffuseColor;
#endif`,
    color_fragment: `#ifdef USE_COLOR
diffuseColor*=vColor;
#endif`,
    alphamap_fragment: `#ifdef USE_ALPHAMAP
diffuseColor.a*=texture2D(alphaMap,vMapUv).g;
#endif`,
    alphatest_fragment: `#ifdef USE_ALPHATEST
if(diffuseColor.a<alphaTest)discard;
#endif`,
    roughnessmap_fragment: `float roughnessFactor=roughness;
#ifdef USE_ROUGHNESSMAP
vec4 texelRoughness=texture2D(roughnessMap,vRoughnessMapUv);
roughnessFactor*=texelRoughness.g;
#endif`,
    metalnessmap_fragment: `float metalnessFactor=metalness;
#ifdef USE_METALNESSMAP
vec4 texelMetalness=texture2D(metalnessMap,vMapUv);
metalnessFactor*=texelMetalness.b;
#endif`,
    emissivemap_fragment: `#ifdef USE_EMISSIVEMAP
totalEmissiveRadiance*=texture2D(emissiveMap,vMapUv).rgb;
#endif`,
    normal_fragment_begin: `vec3 normal=normalize(vNormal);
#ifdef DOUBLE_SIDED
normal*=gl_FrontFacing?1.:-1.;
#endif`,
    normalmap_pars_fragment: '',
    normal_fragment_maps: `#ifdef USE_NORMALMAP
vec3 nm=texture2D( normalMap, vNormalMapUv ).xyz*2.-1.;
nm.xy*=normalScale;
vec3 dp1=dFdx(-vViewPosition),dp2=dFdy(-vViewPosition);
vec2 dt1=dFdx(vNormalMapUv),dt2=dFdy(vNormalMapUv);
vec3 e1=cross(dp2,normal),e2=cross(normal,dp1);
vec3 nt=e1*dt1.x+e2*dt2.x,nb=e1*dt1.y+e2*dt2.y;
float st=inversesqrt(max(1.e-18,max(dot(nt,nt),dot(nb,nb))));
normal=normalize(mat3(nt*st,nb*st,normal)*nm);
#endif`,
    lights_physical_fragment: `PhysicalMaterial material;
material.diffuseColor=diffuseColor.rgb*(1.-metalnessFactor);
material.specularColor=mix(vec3(.04),diffuseColor.rgb,metalnessFactor);
material.specularF90=1.;
material.roughness=clamp(roughnessFactor,.0525,1.);`,
    lights_fragment_maps: `#ifdef USE_ENVMAP
vec3 ray=transpose(mat3(viewMatrix))*reflect(-geometryViewDir,geometryNormal);
reflectedLight.indirectSpecular+=textureLod(envMap,ray,material.roughness*envMip).rgb*envMapIntensity*
    EnvironmentBRDF(geometryNormal,geometryViewDir,material.specularColor,material.specularF90,material.roughness);
#endif`,
    lights_fragment_end: '',
    aomap_fragment: '',
    opaque_fragment: `gl_FragColor=vec4(outgoingLight,diffuseColor.a);`,
    colorspace_fragment: `#ifdef OUTPUT_SRGB
gl_FragColor.rgb=linearToDisplay(gl_FragColor.rgb);
#endif`,
};

const varyings = `
varying vec3 vViewPosition,vPoint,vNormal;
varying vec2 vMapUv,vNormalMapUv,vRoughnessMapUv;
#ifdef USE_COLOR
varying vec4 vColor;
#endif
`;
const vertexShader = `
#include <common>
uniform vec4 mapTransform;
${varyings}
#include <fog_pars_vertex>
#include <skinning_pars_vertex>
void main(){
    #include <uv_vertex>
    #include <color_vertex>
    #include <begin_vertex>
    vec3 transformedNormal=normal;
    #ifdef USE_SKINNING
        #include <skinbase_vertex>
        mat4 pose=bindMatrixInverse*boneMatX*bindMatrix;
        transformed=(pose*vec4(transformed,1.)).xyz;
        transformedNormal=mat3(pose)*transformedNormal;
    #endif
    #ifdef USE_INSTANCING
        mat3 basis=mat3(instanceMatrix);
        transformedNormal=basis*(transformedNormal/max(vec3(.0000001),vec3(dot(basis[0],basis[0]),dot(basis[1],basis[1]),dot(basis[2],basis[2]))));
    #endif
    transformedNormal=normalMatrix*transformedNormal;
    #ifdef FLIP_SIDED
        transformedNormal*=-1.;
    #endif
    vNormal=normalize(transformedNormal);
    #include <project_vertex>
    vViewPosition=-mvPosition.xyz;
    #include <worldpos_vertex>
    #include <fog_vertex>
}`;
const fragmentShader = `
#include <common>
${varyings}
uniform vec3 diffuse,emissive;
uniform float opacity,roughness,metalness,alphaTest;
uniform sampler2D map,alphaMap,emissiveMap,normalMap,roughnessMap,metalnessMap;
uniform vec2 normalScale;
uniform vec3 hemiSky,hemiGround,sunColor,sunDirection;
#ifdef USE_ENVMAP
uniform samplerCube envMap;
uniform float envMip,envMapIntensity;
#endif
#include <fog_pars_fragment>
#include <normalmap_pars_fragment>
#include <lights_physical_pars_fragment>
${shadow}
void main(){
    #include <clipping_planes_fragment>
    #ifdef ISLAND_OCEAN_FLOOR
    if (cameraPosition.y > 0. && projectionMatrix[3][3] == 0.) {
        float farPlane = projectionMatrix[3][2] / (1. + projectionMatrix[2][2]);
        if (vViewPosition.z >= .94 * farPlane) discard;
    }
    #endif
    IncidentLight directionalLights[1];
    directionalLights[0]=IncidentLight(sunColor,sunDirection,true);
    vec4 diffuseColor=vec4(diffuse,opacity);
    vec3 totalEmissiveRadiance=emissive;
    #include <map_fragment>
    #include <color_fragment>
    #include <alphamap_fragment>
    #include <alphatest_fragment>
#ifdef RESORT_LIT
    #include <roughnessmap_fragment>
    #include <metalnessmap_fragment>
    #include <normal_fragment_begin>
    #include <normal_fragment_maps>
    #include <emissivemap_fragment>
    #include <lights_physical_fragment>
    vec3 geometryNormal=normal,geometryPosition=-vViewPosition,geometryViewDir=normalize(vViewPosition),geometryClearcoatNormal=normal;
    vec3 nw=transpose(mat3(viewMatrix))*normal;
    ReflectedLight reflectedLight=ReflectedLight(vec3(0.),vec3(0.),vec3(0.),vec3(0.));
    IncidentLight sunLightData=directionalLights[0];
    #ifdef USE_SHADOWMAP
        sunLightData.color*=sunVisibility(vPoint,transpose(mat3(viewMatrix))*normalize(vNormal),vViewPosition.z);
    #endif
    RE_Direct(sunLightData,geometryPosition,normal,geometryViewDir,normal,material,reflectedLight);
    reflectedLight.indirectDiffuse=BRDF_Lambert(material.diffuseColor)*mix(hemiGround,hemiSky,nw.y*.5+.5);
    #include <lights_fragment_maps>
    #include <lights_fragment_end>
    #include <aomap_fragment>
    vec3 totalDiffuse=reflectedLight.directDiffuse+reflectedLight.indirectDiffuse;
    vec3 totalSpecular=reflectedLight.directSpecular+reflectedLight.indirectSpecular;
    vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;
#else
    vec3 outgoingLight=diffuseColor.rgb;
#endif
    #include <opaque_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
}`;
export const surfaceShader = { vertexShader, fragmentShader };
