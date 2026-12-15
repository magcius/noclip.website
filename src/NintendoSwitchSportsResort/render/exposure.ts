import type { Params } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import {
    AddEquation,
    BufferGeometry,
    Camera,
    CustomBlending,
    HalfFloatType,
    Mesh,
    NearestFilter,
    OneFactor,
    PlaneGeometry,
    RGFormat,
    RedFormat,
    RenderTarget,
    Scene,
    ShaderMaterial,
    Sphere,
    Texture,
    Vector2,
    Vector3,
} from './gfx/model.js';

export function luminanceMeter(renderer: ResortRenderer) {
    const options = {
        type: HalfFloatType,
        format: RedFormat,
        depthBuffer: false,
        minFilter: NearestFilter,
        magFilter: NearestFilter,
    };
    const rows = new RenderTarget(256, 1, options),
        totals = rows.clone();
    const history = [new RenderTarget(1, 1, options), new RenderTarget(1, 1, options)];
    const u = {
        image: { value: null as Texture | null },
        size: { value: new Vector2() },
        range: { value: new Vector2() },
        percentile: { value: new Vector2() },
        limits: { value: new Vector2() },
        rates: { value: new Vector2() },
        radial: { value: false },
        rowCount: { value: 1 },
        bins: { value: rows.texture },
        previous: { value: null as Texture | null },
        reducing: { value: false },
        initialized: { value: false },
        elapsed: { value: 0 },
        compensation: { value: 0 },
    };
    const sample = new ShaderMaterial({
        uniforms: u,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        blending: CustomBlending,
        blendEquation: AddEquation,
        blendSrc: OneFactor,
        blendDst: OneFactor,
        vertexShader: `uniform sampler2D image;uniform vec2 size,range;uniform int rowCount;uniform bool radial;
    varying float weight;
    void main(){
      int i=gl_VertexID/3,width=int(size.x);
      vec2 uv=(vec2(i%width,i/width)+.5)/size;
      float light=dot(textureLod(image,uv,0.).rgb,vec3(.2126,.7152,.0722));
      float q=clamp((log2(max(1.e-8,light))-range.x)/(range.y-range.x),0.,1.);
      weight=radial?max(1.,floor(1000.*(1.-min(length(2.*uv-1.),1.))))/1000.:1.;
      vec2 at=vec2(floor(q*255.),i/256)+.5;
      vec2 delta=gl_VertexID%3==0?vec2(-.82,-.51):gl_VertexID%3==1?vec2(.82,-.51):vec2(0.,.9);
      gl_Position=vec4(2.*(at+delta)/vec2(256,rowCount)-1.,0.,1.);
    }`,
        fragmentShader: 'varying float weight;void main(){gl_FragColor=vec4(weight,0.,0.,1.);}',
    });
    const scan = new ShaderMaterial({
        uniforms: u,
        depthTest: false,
        depthWrite: false,
        vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
        fragmentShader: `uniform sampler2D bins,previous;uniform int rowCount;uniform vec2 range,limits,percentile,rates;
    uniform bool reducing,initialized;uniform float elapsed,compensation;
    void main(){
      if(reducing){
        float count=0.;for(int i=0;i<rowCount;i++)count+=texelFetch(bins,ivec2(int(gl_FragCoord.x),i),0).r;
        gl_FragColor=vec4(count/float(rowCount),0.,0.,1.);return;
      }
      float total=0.;for(int i=0;i<256;i++)total+=texelFetch(bins,ivec2(i,0),0).r;
      vec2 keep=total*percentile;float accumulated=0.,sum=0.;
      for(int i=0;i<256;i++){
        float count=texelFetch(bins,ivec2(i,0),0).r;
        sum+=float(i)*max(0.,min(accumulated+count,keep.y)-max(accumulated,keep.x));accumulated+=count;
      }
      float average=mix(range.x,range.y,sum/max(1.e-10,keep.y-keep.x)/256.);
      float goal=clamp(log2(.18)-average,limits.x,limits.y)+compensation;
      float last=texelFetch(previous,ivec2(0),0).r;
      float speed=goal>=last?rates.x:rates.y;
      float ev=initialized?mix(last,goal,min(1.,speed*(1.-exp(-elapsed)))):goal;
      gl_FragColor=vec4(ev,0.,0.,1.);
    }`,
    });
    const camera = new Camera(),
        scatterScene = new Scene(),
        scanScene = new Scene();
    const geometry = new BufferGeometry(),
        points = new Mesh(geometry, sample);
    geometry.boundingSphere = new Sphere(new Vector3(), 0);
    points.frustumCulled = false;
    scatterScene.add(points);
    scanScene.add(new Mesh(new PlaneGeometry(2, 2), scan));
    let index = 0,
        previousConfig: Params;
    return function measure(sceneTarget: Params, config: Params, limits: Params, dt: number) {
        const reduction = config?.ReductionDenominator ?? 4;
        const width = Math.max(1, Math.ceil(sceneTarget.width / reduction)),
            height = Math.max(1, Math.ceil(sceneTarget.height / reduction));
        const count = width * height,
            n = Math.ceil(count / 256);
        geometry.setDrawRange(0, count * 3);
        rows.setSize(256, n);
        u.size.value.set(width, height);
        u.rowCount.value = n;
        u.image.value = sceneTarget.texture;
        u.radial.value = config?.MeteringMethod === 1;
        u.range.value.set(limits.z, limits.w);
        u.limits.value.set(limits.x, limits.y);
        u.compensation.value = config?.ExposureCompensation ?? 0;
        u.percentile.value.set(config?.ObservePercentRange?.X ?? 0.2, config?.ObservePercentRange?.Y ?? 0.95);
        u.rates.value.set(config?.DarkAdaptationSpeed ?? 1.5, config?.LightAdaptationSpeed ?? 3);
        u.elapsed.value = dt;
        u.initialized.value = config === previousConfig && previousConfig != null;
        previousConfig = config;
        renderer.setRenderTarget(rows);
        renderer.render(scatterScene, camera);
        u.reducing.value = true;
        u.bins.value = rows.texture;
        renderer.setRenderTarget(totals);
        renderer.render(scanScene, camera);
        u.reducing.value = false;
        u.bins.value = totals.texture;
        u.previous.value = history[index].texture;
        index = 1 - index;
        renderer.setRenderTarget(history[index]);
        renderer.render(scanScene, camera);
        return history[index].texture;
    };
}

export const sampleExposureGrid = `
  uniform vec3 gridSize;
  vec2 gridLayer(sampler2D field,vec2 cell,float bin){
    vec2 center=clamp(cell,vec2(.5),gridSize.xy-.5);
    center.y+=clamp(bin,0.,gridSize.z-1.)*gridSize.y;
    return texture2D(field,center/vec2(gridSize.x,gridSize.y*gridSize.z)).rg;
  }
  vec2 gridAt(sampler2D field,vec2 cell,float bin){
    float z=clamp(bin,0.,gridSize.z-1.);
    return mix(gridLayer(field,cell,floor(z)),gridLayer(field,cell,ceil(z)),fract(z));
  }`;

export function courseExposure(renderer: ResortRenderer, globalEV: { value: Texture | null }) {
    const options = { type: HalfFloatType, depthBuffer: false, format: RGFormat };
    const raw = new RenderTarget(1, 1, options),
        filtered = raw.clone();
    const gridSize = { value: new Vector3(1, 1, 1) },
        range = { value: new Vector2(-4, 4) };
    const u = {
        gridSize,
        range,
        base: { value: null as Texture | null },
        glow: { value: null as Texture | null },
        globalEV,
        sampleSize: { value: 8 },
        reduction: { value: 0 },
        bloom: { value: new Vector2() },
    };
    const scatter = new ShaderMaterial({
        uniforms: u,
        transparent: true,
        blending: CustomBlending,
        blendEquation: AddEquation,
        blendSrc: OneFactor,
        blendDst: OneFactor,
        depthTest: false,
        depthWrite: false,
        vertexShader: `uniform vec3 gridSize;uniform vec2 range,bloom;uniform int sampleSize;
    uniform float reduction;uniform sampler2D base,glow,globalEV;varying float logValue;
    void main(){
      int width=int(gridSize.x)*sampleSize;
      int sampleId=gl_VertexID/3;
      ivec2 pixel=ivec2(sampleId%width,sampleId/width),cell=pixel/sampleSize;
      vec2 uv=(vec2(pixel)+.5)/(gridSize.xy*float(sampleSize));
      vec3 color=textureLod(base,uv,reduction).rgb+pow(max(vec3(0.),bloom.x*textureLod(glow,uv,0.).rgb),vec3(bloom.y));
      float light=dot(color,vec3(.2126,.7152,.0722))*exp2(texelFetch(globalEV,ivec2(0),0).r);
      float q=clamp((log2(max(.001,light))-range.x)/(range.y-range.x),0.,1.);
      logValue=floor(q*10000.)/10000.;
      vec2 at=vec2(cell)+.5;
      at.y+=floor(q*(gridSize.z-1.))*gridSize.y;
      vec2 delta=gl_VertexID%3==0?vec2(-.82,-.51):gl_VertexID%3==1?vec2(.82,-.51):vec2(0.,.9);
      gl_Position=vec4(2.*(at+delta)/vec2(gridSize.x,gridSize.y*gridSize.z)-1.,0.,1.);
    }`,
        fragmentShader: 'varying float logValue;void main(){gl_FragColor=vec4(logValue,1.,0.,1.);}',
    });
    const geometry = new BufferGeometry(),
        points = new Mesh(geometry, scatter);
    geometry.boundingSphere = new Sphere(new Vector3(), 0);
    points.frustumCulled = false;
    const accumulation = new Scene(),
        smoothing = new Scene(),
        camera = new Camera();
    accumulation.add(points);
    const smooth = new ShaderMaterial({
        uniforms: { gridSize, field: { value: raw.texture } },
        depthWrite: false,
        depthTest: false,
        vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
        fragmentShader: `uniform sampler2D field;${sampleExposureGrid}
    void main(){
      float z=floor(gl_FragCoord.y/gridSize.y);
      vec2 p=vec2(gl_FragCoord.x,mod(gl_FragCoord.y,gridSize.y)),sum=vec2(0.);
      for(int y=0;y<2;y++)for(int x=0;x<2;x++){
        vec2 cell=p+vec2(x,y)-.5;
        sum+=gridLayer(field,cell,z-1.)+2.*gridLayer(field,cell,z)+gridLayer(field,cell,z+1.);
      }
      gl_FragColor=vec4(sum/16.,0.,1.);
    }`,
    });
    smoothing.add(new Mesh(new PlaneGeometry(2, 2), smooth));
    return {
        gridSize,
        texture: filtered.texture,
        render(
            base: RenderTarget,
            glow: Texture,
            config: Params,
            histMin: number,
            histMax: number,
            strength: number,
            power: number
        ) {
            const res = config.BilateralRes ?? 64,
                slices = config.BilateralSlice ?? 64,
                reduction = config.BilateralReduction ?? 0;
            const x = 8 * Math.ceil(base.width / (8 * res)),
                y = 8 * Math.ceil(base.height / (8 * res));
            gridSize.value.set(x, y, slices);
            range.value.set(histMin, histMax);
            u.sampleSize.value = Math.max(8, 8 * ((res >> 3) >> reduction));
            u.reduction.value = reduction;
            u.base.value = base.texture;
            u.glow.value = glow;
            u.bloom.value.set(strength, power);
            const count = x * y * u.sampleSize.value ** 2;
            geometry.setDrawRange(0, count * 3);
            raw.setSize(x, y * slices);
            filtered.setSize(x, y * slices);
            renderer.setRenderTarget(raw);
            renderer.render(accumulation, camera);
            renderer.setRenderTarget(filtered);
            renderer.render(smoothing, camera);
        },
    };
}
