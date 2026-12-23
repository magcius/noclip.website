import type { Params, Period, Progress } from '../types.js';
import { Color, Vector3 } from '../gfx/model.js';
import { effectLighting } from '../effects.js';
import { scenarioCache } from '../flight/scenarios.js';

export function golfEnvironment(day: Params, profile: Params) {
    const env: Params = { ...profile, MainLightDirLongitude: day.MainLightDirLongitude };
    if (profile.SunLensFlareIsManualDir)
        env.SunLensFlareLongitude += day.MainLightDirLongitude - profile.MainLightDirLongitude;
    return env;
}

export function golfLightUniforms(day: Params, direction: Vector3) {
    const effects = effectLighting(day, direction);
    const noon = effects.skyLight.value.clone();
    const bounce = { value: new Vector3() };
    const fog = { value: 0 },
        density = { value: 0 };
    const useSky = { value: false };
    const backdrop = { color: new Color(), emissive: new Color() };
    const brightness = (c: Params) => Math.max(c.r, c.g, c.b);
    function update(env: Params) {
        const light = effectLighting(env, direction);
        for (const key of ['sunLight', 'skyLight', 'groundLight'] as const) effects[key].value.copy(light[key].value);
        const sky = effects.skyLight.value;
        bounce.value.set(sky.r / noon.r, sky.g / noon.g, sky.b / noon.b);
        density.value = env.ProjShadowDensity;
        fog.value = env.NoiseFogMaxAlpha * env.NoiseFogFarStrength;
        useSky.value = env !== day;
        backdrop.color.setScalar(brightness(sky) / brightness(noon));
        backdrop.emissive.setScalar(useSky.value ? 0 : 1);
    }
    update(day);
    return { effects, bounce, density, fog, useSky, backdrop, update };
}

export function golfScenarios<T>(
    day: T,
    signal: AbortSignal,
    load: (period: Period, once: ReturnType<typeof scenarioCache>) => Promise<T>,
    apply: (sky: T) => void
) {
    const once = scenarioCache(signal);
    let current = 'day',
        revision = 0;
    return async (period: Period, progress: Progress) => {
        const request = ++revision;
        const stale = () => signal.aborted || revision !== request;
        if (stale()) return false;
        if (period !== current) {
            progress(0);
            let sky;
            try {
                sky = period === 'day' ? day : await once('sky/' + period, () => load(period, once));
            } catch (error) {
                if (stale()) return false;
                throw error;
            }
            if (stale()) return false;
            apply(sky);
            current = period;
        }
        progress(1);
        return true;
    };
}
