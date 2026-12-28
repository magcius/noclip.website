import type { Params } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import {
    Camera,
    FloatType,
    Mesh,
    NearestFilter,
    PlaneGeometry,
    RedFormat,
    RenderTarget,
    Scene,
    ShaderMaterial,
    Texture,
    Vector2,
    Vector3,
} from './gfx/model.js';

export const hiZMode = 2860662181;
export const maxLevels = 8;

const corner = new Vector3();

export function reflectionVolume(dst: Params, view: Params, limit: number) {
    dst.makeEmpty();
    if (view.near >= limit) return dst;
    const p = view.projectionMatrix.elements;
    for (const z of [view.near, Math.min(view.far, limit)]) {
        const w = p[15] - p[11] * z;
        for (let x = -1; x <= 1; x += 2)
            for (let y = -1; y <= 1; y += 2) {
                corner.set((x * w + z * p[8] - p[12]) / p[0], (y * w + z * p[9] - p[13]) / p[5], -z);
                dst.expandByPoint(corner.applyMatrix4(view.matrixWorld));
            }
    }
    return dst;
}

export function depthLayout(width: number, height: number) {
    const rows = new Int32Array(maxLevels + 1),
        sizes = [
            [1, 0],
            [1, 0],
        ],
        passes = [];
    for (let level = 1; level <= maxLevels && (width > 1 || height > 1); level++) {
        const input = new Vector2(width, height);
        width = Math.ceil(width / 2);
        height = Math.ceil(height / 2);
        const size = sizes[level & 1];
        rows[level] = size[1];
        size[0] = Math.max(size[0], width);
        size[1] += height;
        passes.push({ level, input, width, height });
    }
    return { rows, sizes, passes };
}

export function depthPyramid(renderer: ResortRenderer) {
    const targets = [0, 1].map(
        () =>
            new RenderTarget(1, 1, {
                depthBuffer: false,
                format: RedFormat,
                type: FloatType,
                minFilter: NearestFilter,
                magFilter: NearestFilter,
            })
    );
    const scene = new Scene(),
        camera = new Camera();
    const u = {
        source: { value: null as Texture | null },
        extent: { value: null as Texture | null },
        rows: { value: new Vector2() },
    };
    const material = new ShaderMaterial({
        uniforms: u,
        depthTest: false,
        depthWrite: false,
        vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
        fragmentShader: `
        uniform highp sampler2D source;
        uniform ivec2 extent, rows;
        float readZ(ivec2 p) {
            return texelFetch(source, min(p,extent-1) + ivec2(0,rows.x), 0).r;
        }
        void main() {
            ivec2 p = (ivec2(gl_FragCoord.xy)-ivec2(0,rows.y))*2;
            vec4 z = vec4(readZ(p),readZ(p+ivec2(1,0)),readZ(p+ivec2(0,1)),readZ(p+1));
            #ifdef USE_REVERSEDEPTHBUF
                gl_FragColor = vec4(max(max(z.x,z.y),max(z.z,z.w)));
            #else
                gl_FragColor = vec4(min(min(z.x,z.y),min(z.z,z.w)));
            #endif
        }`,
    });
    const quad = new Mesh(new PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    scene.add(quad);
    let layout: Params, width: number, height: number;
    return {
        update(depth: Texture) {
            if (width !== depth.image.width || height !== depth.image.height) {
                width = depth.image.width;
                height = depth.image.height;
                layout = depthLayout(width, height);
                for (const [i, size] of layout.sizes.entries()) targets[i].setSize(size[0], Math.max(1, size[1]));
            }
            const clear = renderer.autoClear;
            renderer.autoClear = false;
            try {
                for (const pass of layout.passes) {
                    const { level, input } = pass;
                    const dest = targets[level & 1];
                    dest.viewport.set(0, layout.rows[level], pass.width, pass.height);
                    renderer.setRenderTarget(dest);
                    u.source.value = level === 1 ? depth : targets[(level - 1) & 1].texture;
                    u.extent.value = input;
                    u.rows.value.set(layout.rows[level - 1], layout.rows[level]);
                    renderer.render(scene, camera);
                }
            } finally {
                renderer.autoClear = clear;
            }
        },
        bind(uniforms: Params) {
            uniforms.hiZEven.value = targets[0].texture;
            uniforms.hiZOdd.value = targets[1].texture;
            uniforms.hiZRows.value = layout.rows;
            uniforms.hiZLevels.value = layout.passes.length;
        },
        dispose() {
            quad.geometry.dispose();
            material.dispose();
            for (const rt of targets) rt.dispose();
        },
    };
}

export const hiZShader = `
uniform highp sampler2D hiZEven,hiZOdd;
uniform int hiZRows[${maxLevels + 1}],hiZLevels;
uniform float depthThickness,ssrRoughness;

float cellExit(vec2 pos,vec2 inv,vec2 delta) {
    vec2 times=mix(pos*inv,vec2(2.),lessThan(abs(delta),vec2(1.e-8)));
    return min(times.x,times.y);
}

vec4 traceReflection(vec3 origin,vec3 direction,vec4 clip,vec2 size) {
    float limit=ssrDistance.w;
    if(direction.z>0.) limit=min(limit,(-viewDepth(nearDepth)-origin.z)/direction.z);
    if(limit<=0.) return vec4(0.);
    vec4 endClip=projectionMatrix*vec4(origin+direction*limit,1.);
    if(endClip.w<=0.) return vec4(0.);
    vec3 start=clip.xyz/clip.w, finish=endClip.xyz/endClip.w;
    vec2 p=(start.xy*.5+.5)*size, delta=(finish.xy-start.xy)*.5*size;
    vec2 inv=sign(delta)/max(abs(delta),vec2(1.e-8));
    float stop=min(1.,cellExit(step(vec2(0.),delta)*size-p,inv,delta));
    if(stop*max(abs(delta.x),abs(delta.y))<=1.) return vec4(0.);
    float z0=windowDepth(start.z), dz=windowDepth(finish.z)-z0;
    vec2 bias=sign(delta)*.005, side=step(vec2(0.),delta);
    float t=cellExit(floor(p)+side+bias-p,inv,delta);
    float previous=t;
    bool receding=inFront(z0,z0+dz);
    int level=0;
    for(int i=0;i<SSR_ITERATIONS;i++) {
        vec2 pos=p+t*delta;
        float rayZ=z0+dz*t;
        if(t>=stop||rayZ<=0.||rayZ>=1.) break;
        float width=float(1<<level);
        vec2 test=clamp(pos+bias,vec2(0.),size-.001);
        float z=farDepth;
        if(level==0) {
            z=texelFetch(sceneDepth,ivec2(test),0).r;
        } else {
            ivec2 cell=(ivec2(test)>>level)+ivec2(0,hiZRows[level]);
            if((level&1)==0) z=texelFetch(hiZEven,cell,0).r;
            else z=texelFetch(hiZOdd,cell,0).r;
        }
        bool behind=level==0 && viewDepth(rayZ)-viewDepth(z)>depthThickness+.5+.01*viewDepth(rayZ);
        if(inFront(rayZ,z)||behind) {
            vec2 boundary=(floor(test/width)+side)*width;
            float advance=cellExit(boundary-pos,inv,delta);
            float plane=receding&&!behind ? (z-rayZ)/dz : 1000.;
            previous=t;
            t+=min(advance,plane);
            if(t>=stop) break;
            if(advance<plane) {
                level=min(level+1,hiZLevels);
                continue;
            }
        }
        if(level>0) {
            level--;
            continue;
        }
        vec2 uv=(p+delta*t)/size;
        if(inFront(textureLod(sceneDepth,uv,0.).r,z0+dz*t)) {
            t=mix(t,previous,.6);
            uv=(p+delta*t)/size;
        }
        float fullZ=textureLod(sceneDepth,uv,0.).r;
        if(fullZ<=0.||fullZ>=1.) break;
        float depth=viewDepth(z0+dz*t);
        float mismatch=clamp(abs(viewDepth(fullZ)-depth)*20.,0.,1.);
        float confidence=1.-mismatch*(1.-clamp(depth*.02-1.,0.,1.));
        vec2 edge=min(uv,1.-uv);
        float fade=smoothstep(0.,.05,min(edge.x,edge.y))*confidence;
        fade*=clamp((ssrDistance.y+origin.z)/(ssrDistance.y-ssrDistance.x),0.,1.);
        fade*=clamp((ssrDistance.w-limit*t)/(ssrDistance.w-ssrDistance.z),0.,1.);
        return vec4(textureLod(sceneColor,uv,0.).rgb*fade,fade);
    }
    return vec4(0.);
}`;
