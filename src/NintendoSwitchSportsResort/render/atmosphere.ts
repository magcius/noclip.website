import type { Own, Params } from './types.js';
import { Color, RenderTarget, ShaderMaterial, Texture, Vector2, Vector3, Vector4 } from './gfx/model.js';

export function courseHaze(env: Params, sun: Vector3) {
    if (!env.ScatterFogIsEnable || env.AdHocFogType !== 0) return null;
    const s = env.sky,
        c = s.AdhocFogColor;
    return {
        hazeTable: { value: null as Texture | null },
        hazeSun: { value: sun },
        scatterRange: {
            value: new Vector4(env.ScatterFogNear, env.ScatterFogFar, env.ScatterFogDamp, env.ScatterFogHorizontal),
        },
        hazeRange: { value: new Vector4(s.AdhocFogNear, s.AdhocFogFar, s.AdhocFogAttenGrd, s.AdhocFogAttenSky) },
        hazeWeight: {
            value: new Vector3(env.ScatterFogDensity, 1 - s.AdhocFogAttenMinscaleSky, env.ScatterFogBrightnessMixRatio),
        },
        hazeColor: { value: new Vector4(c.R, c.G, c.B, c.A) },
    };
}

export const hazeShader = `
uniform sampler2D hazeTable;
uniform vec3 hazeSun,hazeWeight;
uniform vec4 scatterRange,hazeRange,hazeColor;
vec3 surfaceHaze(vec3 lit,vec3 world){
  vec3 ray=world-cameraPosition;
  float dist=length(ray);ray/=max(dist,.0001);
  float farT=1.-clamp((dist-scatterRange.x)/(scatterRange.y-scatterRange.x),0.,1.);
  float nearT=1.-clamp((dist-hazeRange.x)/(hazeRange.y-hazeRange.x),0.,1.);
  float scattered=clamp((1.-pow(farT,scatterRange.z))*hazeWeight.x,0.,1.);
  float ground=clamp((1.-pow(nearT,hazeRange.z))*(1.-pow(max(ray.y,0.),hazeRange.w)*hazeWeight.y)*hazeColor.a,0.,1.);
  float u=1.-.63661977237*acos(clamp(.5+.5*dot(ray,hazeSun),0.,1.));
  float height=pow(farT,scatterRange.w);
  vec3 air=texture2D(hazeTable,vec2(u,.5+.5*height)).rgb*scattered*(1.-ground)+hazeColor.rgb*ground;
  vec3 fogged=lit*(1.-scattered)*(1.-ground)+air;
  return mix(fogged,max(fogged,lit),hazeWeight.z);
}`;

export function atmosphereTable(env: Params, sun: Vector3, vertex: string, own: Own, type: string) {
    const s = env.sky,
        rgba = (c: Params) => new Vector4(c.R, c.G, c.B, c.A);
    const target = own(new RenderTarget(192, 96, { depthBuffer: false, type }));
    const ray = s.StaticRayleighScatteringCoeff;
    const solar = env.ScatterSunColor ?? env.MainLightDiffuseColor;
    const uniforms = {
        sun: { value: sun },
        flareTint: {
            value:
                env.FakeFlareIsEnable && env.FakeFlareColor
                    ? rgba(env.FakeFlareColor).multiplyScalar(env.FakeFlareColor.A)
                    : new Vector4(),
        },
        flareSize: { value: new Vector2(env.FakeFlareScaleX ?? 1, env.FakeFlareRadiusY ?? 0.5) },
        flux: { value: env.ScatterSunColor?.A ?? env.MainLightIntensity },
        height: { value: 0 },
        ray: { value: new Vector3(ray.X, ray.Y, ray.Z) },
        air: {
            value: new Vector4(
                s.StaticRayleighBaseHeight ?? 16,
                s.StaticMieBaseHeight ?? 1.2,
                s.StaticMieScatteringCoeff ?? 0.004,
                s.DynamicMieSymmetricalProp ?? 0.8
            ),
        },
        gains: { value: new Vector2(s.DynamicRayleighAmplifier, s.DynamicMieAmplifier) },
        radii: { value: new Vector2(s.RadiusGround ?? 6360, s.RadiusAtmosphere ?? 6420) },
        sunColor: { value: new Color(solar.R, solar.G, solar.B) },
        azimuth: { value: ['0', '6', '12'].map(k => rgba(s['ArbitraryColor' + k] ?? { R: 1, G: 1, B: 1, A: 0 })) },
        elevation: {
            value: ['A', 'B', 'C', 'D'].map(k =>
                rgba(env['AglSkyArbitraryColorZenith' + k] ?? s['ArbitraryColorZenith' + k])
            ),
        },
    };
    const material = own(
        new ShaderMaterial({
            uniforms,
            vertexShader: vertex,
            depthTest: false,
            depthWrite: false,
            fragmentShader: `varying vec2 coord;uniform vec3 ray,sun,sunColor;uniform vec4 flareTint;uniform vec2 flareSize;uniform float flux,height;
    uniform vec4 air,azimuth[3],elevation[4];uniform vec2 gains,radii;
    float exitShell(vec3 p,vec3 d){
      float b=dot(p,d),c=(radii.y-length(p))*(radii.y+length(p));
      return c/(sqrt(max(0.,b*b+c))+b);
    }
    vec2 densities(vec3 p){return exp(-max(0.,length(p)-radii.x)/air.xy);}
    vec3 extinction(vec2 optical){
      return exp(-ray*optical.x-air.z*optical.y/.9);
    }
    void main(){
      float mu=coord.x*2.-1.,y=max(0.,coord.y*2.-1.);
      vec3 dir=vec3(sqrt(max(0.,1.-y*y)),y,0.);
      vec3 origin=vec3(0.,radii.x+max(.001,height),0.);
      float stepKm=exitShell(origin,dir)/24.;
      vec2 viewDepth=vec2(0.);vec3 sumRay=vec3(0.),sumMie=vec3(0.);
      for(int i=0;i<24;i++){
        float distanceKm=(float(i)+.5)*stepKm;
        vec3 p=origin+dir*distanceKm;vec2 sampleDepth=densities(p)*stepKm;
        float solarCos=clamp((origin.y*sun.y+distanceKm*mu)/length(p),-1.,1.);
        vec3 radial=vec3(0.,length(p),0.);
        vec3 solar=vec3(sqrt(max(0.,1.-solarCos*solarCos)),solarCos,0.);
        float rayStep=exitShell(radial,solar)/8.;vec2 toSun=vec2(0.);
        for(int j=0;j<8;j++)toSun+=densities(radial+solar*((float(j)+.5)*rayStep))*rayStep;
        vec3 trans=extinction(toSun+viewDepth+.5*sampleDepth);
        sumRay+=trans*sampleDepth.x;sumMie+=trans*sampleDepth.y;viewDepth+=sampleDepth;
      }
      float g=air.w,rayPhase=.0596831031*(1.+mu*mu);
      float miePhase=.1193662062*(1.-g*g)*(1.+mu*mu)/((2.+g*g)*pow(1.+g*g-2.*g*mu,1.5));
      vec4 horizon=mix(azimuth[1],mu>0.?azimuth[0]:azimuth[2],abs(mu));
      vec3 tint=mix(sunColor,horizon.rgb,horizon.a);
      vec4 z=y<.5?mix(elevation[0],elevation[1],2.*y):
        y<.8660254?mix(elevation[1],elevation[2],(y-.5)/.3660254):
        mix(elevation[2],elevation[3],(y-.8660254)/.1339746);
      vec3 scatter=flux*(ray*sumRay*rayPhase*gains.x+air.z*sumMie*miePhase*gains.y);
      ${
          env.StarIsEnable
              ? `
      float airglow=mix(.18,.012,smoothstep(0.,.28,y));
      vec3 sky=tint*scatter*.15+z.rgb*(airglow*z.a/12.5663706);`
              : env.disc
                ? `
      float backlight=pow(max(0.,mu),5.);
      vec3 twilight=tint*scatter*.20+elevation[0].rgb;
      vec3 upper=mix(elevation[1].rgb,elevation[2].rgb,smoothstep(.35,.85,y));
      vec3 sky=upper+twilight*exp(-8.*y);
      float glow=exp(-y/max(flareSize.y,.001));
      sky+=(elevation[1].rgb+flareTint.rgb*flareSize.x)*(.6+backlight)*glow;
      sky+=tint*.18*pow(max(0.,mu),16.);`
                : 'vec3 sky=mix(tint,z.rgb,z.a)*scatter;'
      }
      gl_FragColor=vec4(sky,1.);
    }`,
        })
    );
    return { target, material, height: uniforms.height };
}
