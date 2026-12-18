import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { SceneContext, SceneDesc } from '../SceneBase.js';
import { SceneGfx } from '../viewer.js';
import { IconRenderer, IconSys, parsePs2Icon } from './ps2icon.js';

const bgLevel = 128;
const iconSys: IconSys = {
    bgColors: [
        [bgLevel, 0, 0],
        [0, bgLevel, 0],
        [0, 0, bgLevel],
        [bgLevel, bgLevel, bgLevel],
    ],
    transparency: 96,
    lightDirs: [
        [0.5, 0.5, 0.5],
        [0, -0.4, -0.1],
        [-0.5, -0.5, 0.5],
    ],
    lightColors: [
        [0.48, 0.48, 0.03],
        [0.5, 0.33, 0.2],
        [0.14, 0.14, 0.38],
    ],
    ambient: [0.5, 0.5, 0.5],
};

class MemoryCardIconSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const data = await context.dataFetcher.fetchData('Frequency/mc/freq1.icn');
        return new IconRenderer(device, parsePs2Icon(data), iconSys);
    }
}

/** The memory card icon scene. */
export const memoryCardIconSceneDesc = new MemoryCardIconSceneDesc(
    'MemoryCardIcon',
    'Memory card icon',
);
