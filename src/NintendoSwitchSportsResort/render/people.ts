import type { LightActor, MarkTextures, Own, Params, ReadAsset, Release, TextureLookup } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import { Group } from './gfx/model.js';
import { sportsmates } from './sportsmates.js';
import { flightTextures } from './flight/textures.js';

export async function golfPeople(
    renderer: ResortRenderer,
    read: ReadAsset,
    own: Own,
    course: Params,
    npcLod: Params,
    release: Release,
    signal: AbortSignal,
    illuminate: LightActor,
    shared: Params
) {
    if (!course.spectators.some((a: Params) => a.body)) return null;
    const folder = 'assets/flight/people/';
    const { textures, colors } = await read(folder + 'golf.json');
    const maps = await flightTextures(renderer, read, own, textures, signal, {}, null, folder);
    const people = await flightPeople(
        read,
        maps.get,
        own,
        {
            spectators: course.spectators,
            lighting: course.lighting,
            peopleColors: colors,
            npcLod,
        },
        maps.mark,
        release,
        signal,
        illuminate,
        {},
        null,
        shared
    );
    return {
        ...people,
        finish() {
            people.finish();
            maps.flush();
        },
    };
}

export async function flightPeople(
    read: ReadAsset,
    texture: TextureLookup,
    own: Own,
    course: Params,
    mark: MarkTextures,
    release: Release,
    signal: AbortSignal,
    illuminate: LightActor,
    bindings: Params,
    vertexBytes: ArrayBuffer | null,
    shared: Params
) {
    const parent = new Group();
    const bodies = await sportsmates(
        course.spectators,
        course.peopleColors,
        course.npcLod,
        read,
        texture,
        mark,
        own,
        release,
        parent,
        signal,
        illuminate,
        bindings,
        vertexBytes,
        course.lighting,
        shared
    );
    return { parent, begin: bodies.begin, add: bodies.add, finish: bodies.finish };
}
