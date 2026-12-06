import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import ArrayBufferSlice from '../../ArrayBufferSlice.js';
import { parseStage, placeStages, Stage } from '../map.js';

const directory = new URL('../../../data/ShadowTowerAbyss/', import.meta.url);
const files = readdirSync(directory).filter((name) => /^m\d{4}m\.stm$/.test(name));
assert.equal(files.length, 42);

let triangles = 0;
const graph = new Map<number, Stage['links']>();
for (const name of files) {
    const bytes = readFileSync(new URL(name, directory));
    const stage = parseStage(new ArrayBufferSlice(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    graph.set(Number(name.slice(1, 5)), stage.links);
    const vertexCount = stage.vertices.length / 8;
    assert(stage.vertices.every(Number.isFinite), name);
    assert(stage.indices.length > 0 && stage.indices.length % 3 === 0, name);
    assert(stage.indices.every((index) => index < vertexCount), name);
    assert.equal(stage.draws.reduce((sum, draw) => sum + draw.count, 0), stage.indices.length, name);
    assert(stage.textures.size > 0, name);
    if (name === 'm0010m.stm') {
        assert.equal(vertexCount, 29930);
        assert.equal(stage.indices.length / 3, 20530);
        assert(stage.draws.every((draw) => stage.textures.has(draw.texture)));
    }
    triangles += stage.indices.length / 3;
}
const origins = placeStages(graph);
assert.equal(origins.size, 42);
assert.deepEqual(Array.from(origins.get(10)!), [-14850, 1700, 70850]);
const seams = new Set<string>();
for (const [id, links] of graph) {
    const origin = origins.get(id)!;
    for (const [target, delta] of links) {
        const other = origins.get(target)!;
        if (delta.some((v, i) => origin[i] + v !== other[i]))
            seams.add([Math.min(id, target), Math.max(id, target)].join('-'));
    }
}
assert.deepEqual(seams, new Set(['40-70', '80-110']));
console.log(`Verified ${files.length} stages, ${triangles} triangles and ${seams.size} stitched-map seams`);
