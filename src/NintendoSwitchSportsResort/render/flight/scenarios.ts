import type { Disposable, Params, Period, Progress } from '../types.js';
import type { CourseView, Frame, LoadedView } from '../course.js';
import { MathUtils, PerspectiveCamera } from '../gfx/model.js';
import { setupFlightCamera } from './world.js';

export const islandMoveSpeed = 0.03;
export const layerOrder = ['Terrain', 'Scenery', 'Spectators', 'Water', 'Particles', 'Sky'];

export function scenarioCache(signal: AbortSignal) {
    const values = new Map();
    signal.addEventListener('abort', () => values.clear(), { once: true });
    return function once<T>(key: string, load: () => Promise<T>): Promise<T> {
        signal.throwIfAborted();
        if (!values.has(key))
            values.set(
                key,
                load().catch(error => {
                    values.delete(key);
                    throw error;
                })
            );
        return values.get(key);
    };
}

export function islandCache(signal: AbortSignal) {
    const once = scenarioCache(signal),
        resources = new Set<Disposable>(),
        models = new Map();
    signal.addEventListener(
        'abort',
        () => {
            for (const resource of resources) resource.dispose();
            resources.clear();
        },
        { once: true }
    );
    function own<T extends Disposable>(resource: T) {
        if (signal.aborted) resource.dispose();
        else resources.add(resource);
        return resource;
    }
    function acquireModel(name: string, load: () => Promise<Params>) {
        signal.throwIfAborted();
        let model = models.get(name);
        if (!model) {
            model = { data: load(), geometry: new Set(), users: 0 };
            models.set(name, model);
        }
        model.users++;
        return {
            data: model.data,
            own<T extends Disposable>(geometry: T) {
                model.geometry.add(geometry);
                return geometry;
            },
            dispose() {
                if (--model.users) return;
                models.delete(name);
                for (const geometry of model.geometry) geometry.dispose();
                model.geometry.clear();
            },
        };
    }
    return { signal, own, once, acquireModel };
}

export function islandScenarios(
    base: Params,
    signal: AbortSignal,
    report: Progress,
    build: (
        period: Period,
        signal: AbortSignal,
        report: Progress,
        getFrame: () => Frame | undefined
    ) => Promise<LoadedView>
): CourseView {
    const camera = new PerspectiveCamera();
    setupFlightCamera(camera, base.course);
    camera.updateMatrixWorld();

    let active: { period: Period; view: LoadedView; controller: AbortController } | null = null,
        pending: AbortController | null = null,
        lastFrame: Frame | undefined;
    const visible = () => (pending ? null : active?.view);
    const layers = layerOrder.map((name, i) => ({
        name,
        visible: true,
        setVisible(visible: boolean) {
            this.visible = visible;
            active?.view.layers[i].setVisible(visible);
        },
    }));
    signal.addEventListener(
        'abort',
        () => {
            pending?.abort();
            active?.controller.abort();
            pending = active = null;
        },
        { once: true }
    );

    return {
        initialMatrix: new Float32Array(camera.matrixWorld.elements),
        fovY: MathUtils.degToRad(camera.fov),
        moveSpeed: islandMoveSpeed,
        layers,
        get frame() {
            return visible()?.frame ?? null;
        },
        draw(...args) {
            lastFrame = args;
            visible()?.draw(...args);
        },
        setWireframe(enabled) {
            visible()?.setWireframe(enabled);
        },
        setAnimationPaths(colors) {
            visible()?.setAnimationPaths(colors);
        },
        async setPhysics(name, enabled) {
            await visible()?.setPhysics(name, enabled);
        },
        async setScenario(period, onProgress) {
            signal.throwIfAborted();
            pending?.abort();
            if (active?.period === period) {
                if (pending) active.view.resume();
                pending = null;
                report(1);
                onProgress(1);
                return true;
            }
            const request = (pending = new AbortController());
            const progress = (value: number) => {
                if (request.signal.aborted) return;
                report(value);
                onProgress(value);
            };
            progress(0);
            try {
                const view = await build(period, request.signal, progress, () => lastFrame);
                if (request.signal.aborted) return false;
                layers.forEach((layer, i) => view.layers[i].setVisible(layer.visible));
                active?.controller.abort();
                active = { period, view, controller: request };
                pending = null;
                progress(1);
                return true;
            } catch (error) {
                if (request.signal.aborted) return false;
                request.abort();
                pending = null;
                active?.view.resume();
                report(1);
                throw error;
            }
        },
    };
}
