import type { Params } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import {
    Camera,
    HalfFloatType,
    Mesh,
    PlaneGeometry,
    RGFormat,
    RenderTarget,
    Scene,
    ShaderMaterial,
    Texture,
    Vector4,
} from './gfx/model.js';

export function ambientOcclusion(renderer: ResortRenderer, vertexShader: string) {
    const mask = new RenderTarget(1, 1, { type: HalfFloatType, format: RGFormat, depthBuffer: false });
    const u = {
        depth: { value: null as Texture | null },
        inverse: { value: null as Texture | null },
        settings: { value: new Vector4() },
        limits: { value: new Vector4() },
        pairs: { value: 5 },
    };
    const material = new ShaderMaterial({
        uniforms: u,
        vertexShader,
        depthTest: false,
        depthWrite: false,
        fragmentShader: `uniform sampler2D depth;uniform mat4 inverse;
      uniform vec4 settings,limits;uniform int pairs;
      vec3 point(ivec2 cell,ivec2 size){
        cell=clamp(cell,ivec2(0),size-1);
        vec2 uv=(vec2(cell)+.5)/vec2(size);
        float z=texelFetch(depth,cell,0).r;
        #ifdef USE_REVERSEDEPTHBUF
            z=1.-z;
        #endif
        vec4 p=inverse*vec4(uv*2.-1.,z*2.-1.,1.);
        return p.xyz/p.w;
      }
      float sampleAO(vec3 p,vec3 n,ivec2 cell,ivec2 size){
        vec3 delta=point(cell,size)-p;
        return clamp(settings.w*(dot(n,delta)-settings.y)/(.0001+dot(delta,delta)),0.,1.);
      }
      void main(){
        ivec2 size=textureSize(depth,0);
        ivec2 cell=min(ivec2(gl_FragCoord.xy)*2+1,size-1);
        vec3 p=point(cell,size);float z=-p.z;
        if(z>=limits.x){gl_FragColor=vec4(1.,z,0.,1.);return;}
        vec3 left=p-point(cell-ivec2(1,0),size),right=point(cell+ivec2(1,0),size)-p;
        vec3 down=p-point(cell-ivec2(0,1),size),up=point(cell+ivec2(0,1),size)-p;
        vec3 dx=cell.x>0&&(cell.x==size.x-1||abs(left.z)<abs(right.z))?left:right;
        vec3 dy=cell.y>0&&(cell.y==size.y-1||abs(down.z)<abs(up.z))?down:up;
        vec3 n=cross(dx,dy);
        float normSq=dot(n,n);
        if(normSq==0.){gl_FragColor=vec4(1.,z,0.,1.);return;}
        n*=inversesqrt(normSq);
        float radius=min(settings.x*limits.y/z,settings.z);
        float turn=10.*(gl_FragCoord.x*gl_FragCoord.y+3.*mod(gl_FragCoord.x,gl_FragCoord.y))+9.42;
        float sum=0.;
        for(int i=0;i<pairs;i++){
          float fraction=(float(i)+.5)/float(pairs);
          float angle=turn+9.42*fraction;
          ivec2 offset=ivec2(roundEven(vec2(cos(angle)*limits.z,sin(angle))*radius*fraction*vec2(size)));
          sum+=sampleAO(p,n,cell+offset,size)+sampleAO(p,n,cell-offset,size);
        }
        float reach=clamp(radius*float(size.y)*.5-1.,0.,1.);
        gl_FragColor=vec4(1.-reach*limits.w*sum/(2.*float(pairs)),z,0.,1.);
      }`,
    });
    const scene = new Scene(),
        camera = new Camera();
    scene.add(new Mesh(new PlaneGeometry(2, 2), material));
    return function render(depth: Texture, view: Params, config: Params, width: number, height: number) {
        mask.setSize(Math.max(1, Math.ceil(width / 2)), Math.max(1, Math.ceil(height / 2)));
        u.depth.value = depth;
        u.inverse.value = view.projectionMatrixInverse;
        u.settings.value.set(
            config.AlchemyRadius,
            config.AlchemyBias,
            config.AlchemyMaxRadius,
            config.AlchemyDetectionIntensity ?? 1
        );
        u.limits.value.set(
            config.AoFar,
            0.5 * view.projectionMatrix.elements[5],
            1 / view.aspect,
            config.AlchemyDensity ?? 1
        );
        u.pairs.value = config.AlchemySamplePairNum ?? 5;
        renderer.setRenderTarget(mask);
        renderer.render(scene, camera);
        return mask.texture;
    };
}
