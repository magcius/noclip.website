import type { SceneContext } from '../SceneBase.js';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';

interface KinokoModule {
    FS: {
        mkdirTree(path: string): void;
        writeFile(path: string, data: Uint8Array): void;
    };
    HEAPF32: Float32Array;
    _malloc(size: number): number;
    _free(ptr: number): void;
    _kinoko_init(course: number, character: number, vehicle: number): number;
    _kinoko_step(buttons: number, stickX: number, stickY: number, trick: number, outPose: number): number;
    _kinoko_get_pose(outPose: number): number;
}

export interface KinokoKartPose {
    position: [number, number, number];
    rotation: [number, number, number, number];
}

const COURSE_IDS: Record<string, number> = {
    castle_course: 0,
    farm_course: 1,
    kinoko_course: 2,
    volcano_course: 3,
    factory_course: 4,
    shopping_course: 5,
    boardcross_course: 6,
    truck_course: 7,
    beginner_course: 8,
    senior_course: 9,
    ridgehighway_course: 10,
    treehouse_course: 11,
    koopa_course: 12,
    rainbow_course: 13,
    desert_course: 14,
    water_course: 15,
    old_peach_gc: 16,
    old_mario_gc: 17,
    old_waluigi_gc: 18,
    old_donkey_gc: 19,
    old_falls_ds: 20,
    old_desert_ds: 21,
    old_garden_ds: 22,
    old_town_ds: 23,
    old_mario_sfc: 24,
    old_obake_sfc: 25,
    old_mario_64: 26,
    old_sherbet_64: 27,
    old_koopa_64: 28,
    old_donkey_64: 29,
    old_koopa_gba: 30,
    old_heyho_gba: 31,
    venice_battle: 32,
    block_battle: 33,
    casino_battle: 34,
    skate_battle: 35,
    sand_battle: 36,
    old_CookieLand_gc: 37,
    old_House_ds: 38,
    old_battle4_sfc: 39,
    old_battle3_gba: 40,
    old_matenro_64: 41,
    ring_mission: 54,
};

function toBytes(buffer: { arrayBuffer: ArrayBufferLike; byteOffset: number; byteLength: number }): Uint8Array {
    return new Uint8Array(buffer.arrayBuffer, buffer.byteOffset, buffer.byteLength);
}

export class KinokoPhysics {
    public pose: KinokoKartPose = {
        position: [0, 0, 0],
        rotation: [0, 0, 0, 1],
    };

    private accumulator = 0;
    private previousTime: number | null = null;
    private readonly posePtr: number;

    constructor(private readonly module: KinokoModule, private readonly context: SceneContext) {
        this.posePtr = module._malloc(7 * Float32Array.BYTES_PER_ELEMENT);
        if (!this.posePtr)
            throw new Error('Kinoko could not allocate kart pose memory.');
        this.readPose();
    }

    private readPose(): void {
        const result = this.module._kinoko_get_pose(this.posePtr);
        if (result !== 0)
            throw new Error(`Kinoko could not read the kart pose (error ${result}).`);
        const offset = this.posePtr >>> 2;
        const values = this.module.HEAPF32.slice(offset, offset + 7);
        this.pose = {
            position: [values[0], values[1], values[2]],
            rotation: [values[3], values[4], values[5], values[6]],
        };
    }

    public update(timeMilliseconds: number): void {
        if (this.previousTime === null) {
            this.previousTime = timeMilliseconds;
            return;
        }

        const elapsed = Math.max(0, Math.min(0.25, (timeMilliseconds - this.previousTime) / 1000));
        this.previousTime = timeMilliseconds;
        this.accumulator += elapsed;

        const keys = this.context.inputManager.keysDown;
        while (this.accumulator >= 1 / 60) {
            const gamepad = Array.from(navigator.getGamepads()).find((pad) => pad !== null) ?? null;
            const accelerate = keys.has('KeyW') || keys.has('ArrowUp') || !!gamepad?.buttons[0]?.pressed;
            const brake = keys.has('KeyS') || keys.has('ArrowDown') || !!gamepad?.buttons[1]?.pressed;
            const drift = keys.has('Space') || !!gamepad?.buttons[4]?.pressed;
            const left = keys.has('KeyA') || keys.has('ArrowLeft');
            const right = keys.has('KeyD') || keys.has('ArrowRight');

            let buttons = 0;
            if (accelerate) buttons |= 1;
            if (brake) buttons |= 2;
            if (drift) buttons |= 2;

            const keyboardStickX = left === right ? 0 : (left ? -1 : 1);
            const stickX = keyboardStickX !== 0 ? keyboardStickX : Math.max(-1, Math.min(1, gamepad?.axes[0] ?? 0));
            const result = this.module._kinoko_step(buttons, stickX, 0, 0, this.posePtr);
            if (result !== 0)
                throw new Error(`Kinoko simulation failed (error ${result}).`);
            this.readPose();
            this.accumulator -= 1 / 60;
        }
    }

    public destroy(): void {
        this.module._free(this.posePtr);
    }
}

export async function createKinokoPhysics(context: SceneContext, courseId: string, commonBuffer?: ArrayBufferSlice, courseBuffer?: ArrayBufferSlice): Promise<KinokoPhysics> {
    const course = COURSE_IDS[courseId];
    if (course === undefined)
        throw new Error(`Kinoko does not have a course mapping for ${courseId}.`);

    const [common, courseArchive] = await Promise.all([
        commonBuffer ?? context.dataFetcher.fetchData('MarioKartWii/Race/Common.szs'),
        courseBuffer ?? context.dataFetcher.fetchData(`MarioKartWii/Race/Course/${courseId}.szs`),
    ]);

    const appBaseURL = new URL('./', window.location.href);
    const moduleURL = new URL('kinoko/kinoko.mjs', appBaseURL).href;
    const moduleFactory = (await import(/* webpackIgnore: true */ moduleURL)).default;
    const module: KinokoModule = await moduleFactory({
        locateFile: (path: string) => new URL(`kinoko/${path}`, appBaseURL).href,
    });

    module.FS.mkdirTree('/Race/Course');
    module.FS.writeFile('/Race/Common.szs', toBytes(common));
    module.FS.writeFile(`/Race/Course/${courseId}.szs`, toBytes(courseArchive));

    const result = module._kinoko_init(course, 0, 1);
    if (result !== 0)
        throw new Error(`Kinoko could not initialize the ${courseId} race (error ${result}).`);

    return new KinokoPhysics(module, context);
}
