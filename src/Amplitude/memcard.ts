import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { SceneContext, SceneDesc } from '../SceneBase.js';
import { SceneGfx } from '../viewer.js';
import { IconRenderer, IconSys, parsePs2Icon } from '../Frequency/ps2icon.js';
import { fileCache } from './scenes.js';

/** The memory card icon file and the `icon.sys` settings the game's configuration gives it. */
export interface MemcardInfo extends IconSys {
    /** The path of the icon file. */
    icon: string;
}

class MemoryCardIconSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await fileCache(context);
        const info = cache.manifest!.memcard;
        return new IconRenderer(device, parsePs2Icon(await cache.fetch(info.icon)), info);
    }
}

/** The memory card icon scene. */
export const memoryCardIconSceneDesc = new MemoryCardIconSceneDesc(
    'MemoryCardIcon',
    'Memory card icon',
);
