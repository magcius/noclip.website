import type { Params } from './types.js';
import { Vector3 } from './gfx/model.js';
import type { Box3, PerspectiveCamera } from './gfx/model.js';
import type { ResortRenderer } from './gfx/device.js';

export const courseClip = { near: 0.12, far: 12000 };

export function updateCourseProjection(camera: PerspectiveCamera, native: ArrayLike<number> | undefined) {
    camera.isOrthographicCamera = native?.[15] === 1;
    camera.isPerspectiveCamera = !camera.isOrthographicCamera;
    if (native && camera.isOrthographicCamera) {
        const halfWidth = 1 / native[0];
        const halfHeight = 1 / native[5];
        const centerX = -native[12] * halfWidth;
        const centerY = -native[13] * halfHeight;
        camera.projectionMatrix.makeOrthographic(
            centerX - halfWidth,
            centerX + halfWidth,
            centerY + halfHeight,
            centerY - halfHeight,
            camera.near,
            camera.far
        );
    } else {
        camera.updateProjectionMatrix();
        if (!native || (!native[8] && !native[9])) return;
        const p = camera.projectionMatrix.elements;
        p[0] = native[0];
        p[5] = native[5];
        p[8] = native[8];
        p[9] = native[9];
    }
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
}

export function courseClipping(
    camera: PerspectiveCamera,
    bounds: Box3,
    updateProjection: () => void,
    minimumNear = courseClip.near,
    seaHeight?: number,
    projection?: Params
) {
    const center = bounds.getCenter(new Vector3());
    const radius = bounds.getSize(new Vector3()).length() * 0.5;
    const empty = bounds.isEmpty();
    return () => {
        const eye = camera.position;
        const nearest = empty ? 0 : bounds.distanceToPoint(eye);
        const farthest = eye.distanceTo(center) + radius;
        const p = camera.projectionMatrix.elements;
        const cornerRay = Math.hypot(1, 1 / p[0], 1 / p[5]);
        const precisionNear = (nearest * nearest) / (0xffffff * 0.01);
        const safeDistance = seaHeight === undefined ? nearest : Math.min(nearest, Math.abs(eye.y - seaHeight));
        const near =
            projection?.IsReversedZ && !camera.isOrthographicCamera
                ? minimumNear
                : Math.max(
                      minimumNear,
                      seaHeight === undefined
                          ? Math.min(safeDistance / (2 * cornerRay), precisionNear)
                          : safeDistance / (2 * cornerRay)
                  );
        const far =
            projection?.IsOverwriteFar && !camera.isOrthographicCamera && nearest < projection.Far
                ? projection.Far
                : Math.max(courseClip.far, farthest + 1);
        if (camera.near === near && camera.far === far) return;
        camera.near = near;
        camera.far = far;
        updateProjection();
    };
}

export function courseViewport(renderer: ResortRenderer, bloom: Params, profile: Params) {
    const size = renderer.viewport;
    let sized = false;
    return (width: number, height: number) => {
        if (sized && size.width === width && size.height === height) return;
        renderer.setDrawingBufferSize(width, height);
        bloom.resize(profile);
        sized = true;
    };
}
