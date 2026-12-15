import type { Own, Params, Shader } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import {
    Camera,
    Color,
    Data3DTexture,
    DataTexture,
    HalfFloatType,
    LinearFilter,
    LinearMipmapLinearFilter,
    MathUtils,
    Matrix4,
    Mesh,
    PerspectiveCamera,
    PlaneGeometry,
    RGFormat,
    RedFormat,
    RenderTarget,
    RepeatWrapping,
    Scene,
    ShaderMaterial,
    Texture,
    UnsignedByteType,
    Vector2,
    Vector3,
    Vector4,
} from './gfx/model.js';
import { atmosphereTable } from './atmosphere.js';

export function cloudWeather(buffer: ArrayBuffer) {
    const size = Math.sqrt(buffer.byteLength / 2);
    const weather = new DataTexture(new Uint8Array(buffer), size, size, RGFormat);
    weather.wrapS = weather.wrapT = RepeatWrapping;
    weather.minFilter = weather.magFilter = LinearFilter;
    weather.needsUpdate = true;
    return weather;
}

export function cloudTextures(buffers: ArrayBuffer[]) {
    const volumes = buffers.slice(0, 2).map(buffer => {
        const size = Math.round(Math.cbrt(buffer.byteLength)),
            tex = new Data3DTexture(new Uint8Array(buffer), size, size, size);
        tex.format = RedFormat;
        tex.wrapS = tex.wrapT = tex.wrapR = RepeatWrapping;
        tex.generateMipmaps = true;
        tex.minFilter = LinearMipmapLinearFilter;
        tex.magFilter = LinearFilter;
        tex.needsUpdate = true;
        return tex;
    });
    const width = Math.sqrt(buffers[3].byteLength / 12);
    const coverage = new Data3DTexture(new Uint8Array(buffers[3]), width, width, 3);
    coverage.minFilter = coverage.magFilter = LinearFilter;
    coverage.needsUpdate = true;
    return [...volumes, cloudWeather(buffers[2]), coverage];
}

export function courseSky(
    renderer: ResortRenderer,
    view: PerspectiveCamera,
    env: Params,
    sunDirection: Vector3,
    modelWind: Params,
    textures: Params,
    own: Own,
    flight = false,
    disc: Texture | null = null,
    stars: Texture | null = null
) {
    const c = env.clouds,
        s = env.sky,
        toColor = (k: Params) => new Color(k.R, k.G, k.B);
    const target = own(
        new RenderTarget(1, 1, {
            depthBuffer: false,
            type: renderer.extensions.has('EXT_color_buffer_float') ? HalfFloatType : UnsignedByteType,
        })
    );
    const reflection = own(
        new RenderTarget(256, 128, {
            depthBuffer: false,
            type: target.texture.type,
            generateMipmaps: true,
            minFilter: LinearMipmapLinearFilter,
        })
    );
    reflection.texture.wrapS = RepeatWrapping;
    const weatherTarget = own(new RenderTarget(512, 512, { depthBuffer: false, type: target.texture.type }));
    const dimensions = { value: new Vector2() },
        scroll = { value: new Vector2() },
        noiseScroll = { value: new Vector3() };
    const span = c.RenderCloudLayerHeightRange;
    const uniforms: Shader['uniforms'] = {
        inverseProjection: { value: view.projectionMatrixInverse },
        eyeTransform: { value: view.matrixWorld },
        panorama: { value: false },
        earth: { value: new Vector2((c.RenderEarthRadius ?? 6378) * 1000, c.RenderEarthHeightOffset ?? 0) },
        low: { value: textures[0] },
        high: { value: textures[1] },
        fields: { value: textures[2] },
        weather: { value: weatherTarget.texture },
        coverage: { value: textures[3] },
        weatherOrigin: { value: new Vector2() },
        scroll,
        noiseScroll,
        tile: { value: new Vector3(c.NoiseLowTileSize.X, c.NoiseMidTileSize.X, c.NoiseHighTileSize.X) },
        layer: { value: new Vector2(span.X, span.Y) },
        rings: {
            value: new Vector4(
                c.WeatherBounDistNearMiddle,
                c.WeatherBounDistMiddleFar,
                c.WeatherTransDistNearMiddle,
                c.WeatherTransDistMiddleFar ?? 5000
            ),
        },
        regionType: { value: new Vector3(c.WeatherNearCloudType, c.WeatherMiddleCloudType, c.WeatherFarCloudType) },
        rain: {
            value: new Vector3(
                c.WeatherNearRainAbsorption ?? 0,
                c.WeatherMiddleRainAbsorption,
                c.WeatherFarRainAbsorption
            ),
        },
        density: { value: c.RenderDensityScale },
        brightness: { value: env.cloudBrightness ?? c.RenderBrightness },
        noiseLod: { value: c.NoiseLodOffset },
        phase: {
            value: new Vector3(
                c.RenderForwardScattering,
                c.RenderBackwardScattering,
                c.RenderScatteringBlending ?? 0.5
            ),
        },
        march: {
            value: new Vector4(
                c.RenderStepDistance ?? 30,
                c.RenderExpandStepDistance ?? 3,
                c.RenderShadowStepDistance ?? 80,
                c.RenderMaxFarDistance ?? 50000
            ),
        },
        sun: { value: sunDirection },
        lightColor: { value: toColor(env.MainLightDiffuseColor) },
        skyLight: { value: toColor(env.BakeHemisphereLightSkyColor) },
        zenith: { value: toColor(env.AglSkyArbitraryColorZenithB ?? s.ArbitraryColorZenithB) },
        horizon: { value: toColor(env.AglSkyArbitraryColorZenithC ?? s.ArbitraryColorZenithC) },
        rayleigh: {
            value: new Vector3(
                s.StaticRayleighScatteringCoeff.X,
                s.StaticRayleighScatteringCoeff.Y,
                s.StaticRayleighScatteringCoeff.Z
            ),
        },
        scattering: { value: s.DynamicRayleighAmplifier },
        sunSize: { value: Math.cos(MathUtils.degToRad(env.MainLightSize / 2)) },
        multi: {
            value: new Vector3(
                c.MultiScatteringAttenuation,
                c.MultiScatteringContribution,
                c.MultiScatteringEccAttenuation
            ),
        },
    };
    const vertex = `varying vec2 coord;void main(){
        coord=uv;
        #ifdef USE_REVERSEDEPTHBUF
            gl_Position=vec4(position.xy,0.,1.);
        #else
            gl_Position=vec4(position.xy,1.,1.);
        #endif
    }`;
    const atmosphere = atmosphereTable(env, sunDirection, vertex, own, target.texture.type);
    uniforms.atmosphere = { value: atmosphere.target.texture };
    uniforms.sunDisc = { value: s.RenderSunIntensity ?? 100 };
    if (disc) {
        uniforms.discMap = { value: disc };
        uniforms.discLight = { value: new Color(...env.disc.color).multiplyScalar(env.disc.intensity) };
    }
    if (stars) uniforms.starMap = { value: stars };
    const cirrus = flight && c.CirrusDensity > 0 && c.CirrusTileSize > 0;
    if (cirrus) uniforms.cirrus = { value: new Vector3(c.CirrusDensity, c.CirrusTileSize, c.CirrusType ?? 0) };
    const nightSky = stars
        ? `
    uniform sampler2D starMap;
    vec3 nightDetails(vec3 d){
      vec2 starUV=.5+.5*d.xz/(1.+max(d.y,0.));
      vec3 points=texture2D(starMap,starUV,-.5).rgb;
      vec3 detail=points*points*(1.9*smoothstep(.0,.10,d.y));
      ${
          disc
              ? `
      vec3 right=normalize(cross(sun,vec3(0.,1.,0.)));
      vec2 uv=vec2(dot(d,right),dot(d,cross(right,sun))) / (8.*sqrt(2.*(1.-sunSize)))+.5;
      float moon=texture2D(discMap,uv).r;
      vec2 offset=uv-.5;
      float halo=.015*exp(-dot(offset,offset)*42.);
      detail+=discLight*(moon*moon/8.+halo)*step(0.,dot(d,sun));`
              : ''
      }
      return detail;
    }`
        : '';
    const illumination = disc ? env.MainLightIntensity / 50 : 1;
    uniforms.lightColor.value.multiplyScalar(illumination);
    if (disc && !stars) {
        uniforms.skyLight.value.lerp(toColor(env.MainLightDiffuseColor), 0.75);
        if (env.FakeFlareIsEnable && env.FakeFlareColor) uniforms.skyLight.value.add(toColor(env.FakeFlareColor));
    }
    uniforms.ambientPower = { value: env.BakeHemisphereLightIntensity * illumination };
    const geom = own(new PlaneGeometry(2, 2));
    const weatherPass = own(
        new ShaderMaterial({
            uniforms,
            vertexShader: vertex,
            depthTest: false,
            depthWrite: false,
            fragmentShader: `uniform sampler2D fields;uniform mat4 eyeTransform;uniform vec2 earth,layer,scroll,weatherOrigin;uniform vec4 rings;uniform vec3 regionType,rain;
    void main(){
      vec2 square=floor(gl_FragCoord.xy)/256.-1.;
      vec2 disc=square*sqrt(max(vec2(0.),1.-.5*square.yx*square.yx));
      float r=length(disc),a=min(1.,r)*1.57079632679;
      float b=(earth.x-earth.y)*cos(a),c=(layer.x+earth.y)*(2.*earth.x+layer.x-earth.y);
      float distanceToBase=c/(sqrt(b*b+c)+b);
      vec2 projected=disc*(sin(a)*distanceToBase/max(r,1e-8));
      vec2 source=(weatherOrigin+projected+scroll)*.00001+.5/vec2(textureSize(fields,0));
      vec2 field=texture2D(fields,source).rg;
      vec2 t=clamp((length(${flight ? 'weatherOrigin+projected' : 'projected'})-rings.xy)/rings.zw${flight ? '+.5' : ''},0.,1.);
      float density=mix(t.x*field.r,field.g,t.y);
      float type=mix(mix(regionType.x,regionType.y,t.x),regionType.z,t.y);
      gl_FragColor=vec4(density,(type+.5)/3.,mix(mix(rain.x,rain.y,t.x),rain.z,t.y),1.);
    }`,
        })
    );
    const clouds = own(
        new ShaderMaterial({
            uniforms,
            vertexShader: vertex,
            depthTest: false,
            depthWrite: false,
            fragmentShader: `precision highp sampler3D;varying vec2 coord;
    uniform mat4 inverseProjection,eyeTransform;uniform sampler3D low,high,coverage;uniform sampler2D weather,atmosphere;
    uniform vec3 tile,sun,lightColor,skyLight,zenith,horizon,rayleigh,phase,multi,noiseScroll;uniform vec2 layer,weatherOrigin;uniform vec4 march;
    uniform float density,brightness,scattering,sunSize,noiseLod;uniform bool panorama;uniform vec2 earth;
    uniform float ambientPower,sunDisc;
    ${disc ? 'uniform sampler2D discMap; uniform vec3 discLight;' : ''}
    ${nightSky}
    ${cirrus ? 'uniform vec3 cirrus; uniform vec2 scroll;' : ''}
    float altitude(vec3 p){
      float y=p.y-earth.y;
      return y+dot(p.xz,p.xz)/(length(vec3(p.x,earth.x+y,p.z))+earth.x+y);
    }
    vec2 shell(vec3 eye,vec3 d,float height){
      float h=altitude(eye),b=dot(eye-vec3(0.,earth.y-earth.x,0.),d);
      float c=(h-height)*(2.*earth.x+h+height),disc=b*b-c;
      if(disc<0.)return vec2(1.,-1.);
      float q=-b-(b<0.?-1.:1.)*sqrt(disc),other=c/(abs(q)>1.e-6?q:1.e-6);
      return vec2(min(q,other),max(q,other));
    }
    vec3 sampleWeather(vec3 p){
      vec3 local=vec3(p.x-weatherOrigin.x,p.y,p.z-weatherOrigin.y);
      vec3 radial=vec3(local.x,earth.x+local.y-earth.y,local.z);
      vec3 base=local+(layer.x-altitude(local))*normalize(radial);
      vec3 dir=normalize(base);
      vec2 disc=dir.xz*(acos(clamp(dir.y,0.,1.))*.63661977237/max(length(dir.xz),1e-8));
      vec2 a=2.+disc*disc-disc.yx*disc.yx,b=2.82842712475*disc;
      vec2 pos=(sqrt(max(vec2(0.),a+b))-sqrt(max(vec2(0.),a-b)))*128.+255.5;
      vec2 pixel=floor(pos),f=fract(pos),u=1.-f;
      vec2 w0=u*u*u/6.,w3=f*f*f/6.;
      vec2 left=(1.+3.*u+u*u*(3.-2.*u))/6.,right=1.-left;
      vec2 lo=(pixel+.5-w0/left)/512.,hi=(pixel+1.5+w3/right)/512.;
      return mix(mix(textureLod(weather,lo,0.).rgb,textureLod(weather,vec2(hi.x,lo.y),0.).rgb,right.x),
                 mix(textureLod(weather,vec2(lo.x,hi.y),0.).rgb,textureLod(weather,hi,0.).rgb,right.x),right.y);
    }
    float sampleCloud(vec3 p,bool shadow,float shadowFraction,out vec2 ambient){
      ambient=vec2(1.,.5);
      float h=(altitude(p)-layer.x)/(layer.y-layer.x);
      if(h<=0.||h>=1.)return 0.;
      vec3 field=sampleWeather(p);
      vec3 lookup=textureLod(coverage,vec3(field.x,1.-h,field.y),0.).rgb;
      float cover=lookup.r;ambient=lookup.gb;
      if(cover<=0.)return 0.;
      vec3 world=(p+noiseScroll).xzy;
      vec3 lod=log2(max(1.,distance(p,eyeTransform[3].xyz))*vec3(1.,1.,.25)/tile)+noiseLod+4.*shadowFraction;
      float base=textureLod(low,world/tile.x,lod.x).r;
      float middle=textureLod(low,world/tile.y,lod.y).r;
      float threshold=.2*(1.-middle);
      float shape=clamp((base*cover-threshold)/(1.-threshold),0.,1.);
      if(shadow)return density*shape*.2*field.z*march.z;
      float detail=textureLod(high,world/tile.z,lod.z).r;
      threshold=.2*mix(1.-detail,detail,clamp(h*10.,0.,1.));
      return density*clamp((shape-threshold)/(1.-threshold),0.,1.);
    }
    float phaseHG(float mu,float g){
      return (1.-g*g)/(12.5663706*pow(1.+g*g-2.*g*mu,1.5));
    }
    float phaseBlend(float mu,float eccentricity){
      return mix(phaseHG(mu,phase.x*eccentricity),phaseHG(mu,phase.y*eccentricity),phase.z);
    }
    void main(){
      vec4 v=inverseProjection*vec4(coord*2.-1.,1.,1.);
      vec3 d=normalize(mat3(eyeTransform)*v.xyz),eye=eyeTransform[3].xyz;
      if(panorama){
        float yaw=(coord.x-.5)*6.28318530718,pitch=(coord.y-.5)*3.14159265359;
        d=vec3(cos(yaw)*cos(pitch),sin(pitch),sin(yaw)*cos(pitch));
      }
      float mu=dot(d,sun);
      vec3 sky=texture2D(atmosphere,vec2(mu,max(0.,d.y))*.5+.5).rgb;
      ${
          stars
              ? 'if(panorama)sky+=nightDetails(d);'
              : disc
                ? `
      vec3 right=normalize(cross(sun,vec3(0.,1.,0.)));
      vec2 uv=vec2(dot(d,right),dot(d,cross(right,sun))) / (8.*sqrt(2.*(1.-sunSize)))+.5;
      sky+=discLight*texture2D(discMap,uv).r*step(0.,mu);`
                : 'sky+=lightColor*sunDisc*smoothstep(sunSize,1.,mu);'
      }
      float highTransmission=1.;
      ${
          cirrus
              ? `
      float path=shell(eye,d,2.*layer.y).y;
      vec2 uvHigh=(eye.xz+d.xz*max(path,0.)+scroll*.2)/cirrus.y;
      vec2 p=mat2(.8,-.6,.6,.8)*uvHigh;
      float veil=texture(low,vec3(p*.32,.37)).r;
      p.y+=(veil-.78)*.6;
      vec2 strand=p*vec2(.38,.60+.60*cirrus.z);
      float wisps=texture(low,vec3(strand,.22)).r;
      float detail=texture(high,vec3(strand*1.6,.61)).r;
      float ice=cirrus.x*smoothstep(.08,.50,d.y)*step(0.,path)
        *smoothstep(.67,.89,veil)*smoothstep(.67,.93,wisps+.32*(detail-.16));
      vec3 iceLight=skyLight*(ambientPower/3.14159265)+lightColor*.5;
      ice*=${stars ? '.85' : disc ? '.12' : '.30'};
      sky=mix(sky,iceLight,ice);
      highTransmission=1.-ice;`
              : ''
      }
      float through=1.;vec3 illumination=vec3(0.);
      vec2 outer=shell(eye,d,layer.y),inner=shell(eye,d,layer.x),ground=shell(eye,d,0.);
      float h=altitude(eye),start=max(outer.x,0.),end=min(outer.y,march.w);
      if(h<layer.x)start=max(start,inner.y);
      else if(inner.x>=start && inner.y>=inner.x)end=min(end,inner.x);
      if(ground.y>=ground.x && ground.x>0.)end=min(end,ground.x);
      if(h<0. && d.y<0.)end=0.;
      if(${env.VolumetricCloudIsEnable ? 'true' : 'false'} && end>start){
        float count=max(1.,ceil((end-start)/march.x)),limit=${Number(c.RenderMaxNumSteps).toFixed(1)};
        float stepSize=march.x*clamp(count/limit,1.,march.y);
        float scatter=phaseBlend(mu,1.);
        ${disc && !stars ? 'float silverLining=brightness*(.2+1.25*pow(max(0.,mu),18.));' : ''}
        for(int i=0;i<${c.RenderMaxNumSteps};i++){
          if(through<.01||float(i)>=count)break;
          float segment=min(stepSize,end-start-float(i)*stepSize);
          if(segment<=0.)break;
          float distanceToCloud=start+float(i)*stepSize+.5*segment;
          vec3 pos=eye+d*distanceToCloud;
          vec2 ambient;
          float mass=sampleCloud(pos,false,0.,ambient);
          if(mass<=0.)continue;
          float shade=0.;
          vec2 unused;
          for(int j=0;j<${c.RenderNumShadowSteps};j++)shade+=sampleCloud(pos+sun*(float(j)+1.)*march.z,true,float(j)/${Number(c.RenderNumShadowSteps).toFixed(1)},unused);
          float opticalDepth=mass*segment;
          float extinction=opticalDepth${flight ? '/march.x' : ''};
          float height=clamp((altitude(pos)-layer.x)/(layer.y-layer.x),0.,1.);
          float edge=pow(clamp(height,.07,.14)*12.85714286-.8,.8);
          float powder=pow(opticalDepth,clamp(height,.3,.85)*2.72727273-.31818187)+.05;
          float direct=brightness*edge*powder*scatter*exp(-shade);
          vec3 weights=multi;
          for(int octave=0;octave<${Number(c.MultiScatteringNumOctaves ?? 1)};octave++){
            direct+=weights.y*exp(-opticalDepth*weights.x)*phaseBlend(mu,weights.z);
            weights*=multi;
          }
          vec3 light=skyLight*(ambientPower*ambient.x/3.14159265)+lightColor*${disc && !stars ? '(direct+silverLining)' : 'direct'};
          vec3 trans=exp(-rayleigh*(.001*distanceToCloud));
          light=mix(sky,light,trans);
          float alpha=1.-exp(-extinction);
          illumination+=through*alpha*light;through*=1.-alpha;
        }
      }
      gl_FragColor=vec4(sky*through+illumination,panorama ? 1. : through*highTransmission);
    }`,
        })
    );
    const pass = new Scene(),
        camera = new Camera(),
        quad = new Mesh(geom, clouds);
    pass.add(quad);
    const composite = own(
        new ShaderMaterial({
            depthWrite: false,
            uniforms: {
                sky: { value: target.texture },
                ...(stars
                    ? {
                          inverseProjection: uniforms.inverseProjection,
                          eyeTransform: uniforms.eyeTransform,
                          starMap: uniforms.starMap,
                          sun: uniforms.sun,
                          sunSize: uniforms.sunSize,
                          discMap: uniforms.discMap,
                          discLight: uniforms.discLight,
                      }
                    : {}),
            },
            vertexShader: vertex,
            fragmentShader: `varying vec2 coord;uniform sampler2D sky;
    ${
        stars
            ? `
    uniform mat4 inverseProjection,eyeTransform;
    uniform vec3 sun,discLight;uniform float sunSize;uniform sampler2D discMap;
    ${nightSky}`
            : ''
    }
    void main(){
      vec2 size=vec2(textureSize(sky,0)),p=coord*size-.5,i=floor(p),f=fract(p),u=1.-f;
      vec2 w0=u*u*u/6.,w3=f*f*f/6.,left=(1.+3.*u+u*u*(3.-2.*u))/6.,right=1.-left;
      vec2 a=(i+.5-w0/left)/size,b=(i+1.5+w3/right)/size;
      gl_FragColor=mix(mix(texture2D(sky,a),texture2D(sky,vec2(b.x,a.y)),right.x),
        mix(texture2D(sky,vec2(a.x,b.y)),texture2D(sky,b),right.x),right.y);
      ${
          stars
              ? `
      vec4 v=inverseProjection*vec4(coord*2.-1.,1.,1.);
      gl_FragColor.rgb+=gl_FragColor.a*nightDetails(normalize(mat3(eyeTransform)*v.xyz));`
              : ''
      }
      gl_FragColor.a=1.;
      #include <colorspace_fragment>
    }`,
        })
    );
    const mesh = new Mesh(geom, composite);
    mesh.frustumCulled = false;
    mesh.renderOrder = 100;
    const wind = c.WindAnimWindDirection ?? { X: -0.7071, Y: 0, Z: 0.7071 };
    const direction = new Vector2(wind.X, wind.Z);
    const noiseDirection = new Vector3(wind.X, wind.Y + 0.1, wind.Z);
    const lastEye = new Vector3(Infinity, Infinity, Infinity);
    const texel = c.NoiseHighTileSize.X / textures[1].image.width;
    const weatherCentre = new Vector2(),
        lastWeatherScroll = new Vector2(Infinity, Infinity);
    const weatherStep = 100000 / (16 * Math.max(textures[2].image.width, textures[2].image.height));
    const skyView = new Matrix4(),
        skyProjection = new Matrix4(),
        skyNoise = new Vector3();
    let lastTime = -Infinity,
        bakedHeight = -Infinity;
    return {
        mesh,
        color: target.texture,
        reflection: reflection.texture,
        inscatter: atmosphere.target.texture,
        update(t: number, dt: number) {
            renderer.getDrawingBufferSize(dimensions.value);
            const scale = c.IsRenderHalf ? 0.5 : 1;
            const width = Math.max(1, Math.ceil(dimensions.value.x * scale)),
                heightPx = Math.max(1, Math.ceil(dimensions.value.y * scale));
            const resized = target.width !== width || target.height !== heightPx;
            if (resized) target.setSize(width, heightPx);
            if (flight) {
                scroll.value.copy(direction).multiplyScalar(t * c.WindAnimMoveSpeed);
                noiseScroll.value.copy(noiseDirection).multiplyScalar(t * c.WindAnimNoiseSpeed);
            } else {
                direction.set(-modelWind.value.x, -modelWind.value.y).multiplyScalar(modelWind.value.z);
                noiseDirection.set(direction.x, 0, direction.y);
                scroll.value.addScaledVector(direction, dt * c.WindAnimMoveSpeed);
                noiseScroll.value.addScaledVector(noiseDirection, dt * c.WindAnimNoiseSpeed);
            }
            view.updateMatrixWorld();
            const previous = renderer.getRenderTarget();
            const height = Math.max(0, view.position.y * 0.001 + (s.AltitudeOffset ?? 0));
            if (Math.abs(height - bakedHeight) > 0.01) {
                atmosphere.height.value = height;
                quad.material = atmosphere.material;
                renderer.setRenderTarget(atmosphere.target);
                renderer.render(pass, camera);
                quad.material = clouds;
                bakedHeight = height;
            }
            weatherCentre.set(view.position.x, view.position.z);
            const weatherChanged =
                weatherCentre.distanceToSquared(uniforms.weatherOrigin.value) >= weatherStep * weatherStep ||
                scroll.value.distanceToSquared(lastWeatherScroll) >= weatherStep * weatherStep;
            if (weatherChanged) {
                uniforms.weatherOrigin.value.copy(weatherCentre);
                quad.material = weatherPass;
                renderer.setRenderTarget(weatherTarget);
                renderer.render(pass, camera);
                quad.material = clouds;
                lastWeatherScroll.copy(scroll.value);
            }
            if (
                Math.abs(t - lastTime) *
                    Math.max(
                        direction.length() * c.WindAnimMoveSpeed,
                        noiseDirection.length() * c.WindAnimNoiseSpeed
                    ) >=
                    texel ||
                lastEye.distanceToSquared(view.position) >= texel * texel
            ) {
                uniforms.panorama.value = true;
                renderer.setRenderTarget(reflection);
                renderer.render(pass, camera);
                uniforms.panorama.value = false;
                lastEye.copy(view.position);
                lastTime = t;
            }
            if (
                resized ||
                weatherChanged ||
                !skyView.equals(view.matrixWorld) ||
                !skyProjection.equals(view.projectionMatrixInverse) ||
                !skyNoise.equals(noiseScroll.value)
            ) {
                renderer.setRenderTarget(target);
                renderer.render(pass, camera);
                skyView.copy(view.matrixWorld);
                skyProjection.copy(view.projectionMatrixInverse);
                skyNoise.copy(noiseScroll.value);
            }
            renderer.setRenderTarget(previous);
        },
    };
}
