import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import ArrayBufferSlice from '../../ArrayBufferSlice.js';
import { parseStage, placeStages, Stage, vertexStride } from '../map.js';

const directory = new URL('../../../data/ShadowTowerAbyss/', import.meta.url);
const files = readdirSync(directory).filter((name) => /^m\d{4}m\.stm$/.test(name));
assert.equal(files.length, 42);

let triangles = 0;
const mixes = new Set<string>();
const graph = new Map<number, Stage['links']>();
for (const name of files) {
    const bytes = readFileSync(new URL(name, directory));
    const stage = parseStage(new ArrayBufferSlice(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    graph.set(Number(name.slice(1, 5)), stage.links);
    const vertexCount = stage.vertices.length / vertexStride;
    assert(stage.vertices.every(Number.isFinite), name);
    assert(stage.indices.length > 0 && stage.indices.length % 3 === 0, name);
    assert(stage.indices.every((index) => index < vertexCount), name);
    assert.equal(stage.draws.reduce((sum, draw) => sum + draw.count, 0), stage.indices.length, name);
    assert(stage.textures.size > 0, name);
    for (const [material, layers] of stage.animations) {
        assert(stage.draws.some((draw) => draw.texture === material), name);
        assert(layers.every((layer) => stage.textures.has(layer.texture)), name);
        mixes.add(material);
    }
    if (name === 'm0092m.stm') {
        const falls = stage.animations.get('TXMIX092')!;
        assert.deepEqual(falls.map((layer) => layer.stepV), [-64, -64, -128, -150]);
        assert.deepEqual(falls.map((layer) => layer.blend), [0x2A, 0x42, 0x48, 0x01]);
        assert.equal(stage.animations.get('TXMIX094')![0].waveU, 10);
    }
    if (name === 'm0010m.stm') {
        assert.equal(vertexCount, 29930);
        assert.equal(stage.indices.length / 3, 20530);
        assert(stage.draws.every((draw) => stage.textures.has(draw.texture)));
    }
    triangles += stage.indices.length / 3;
}
const origins = placeStages(graph);
assert.equal(mixes.size, 8);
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
console.log(`Verified ${files.length} stages, ${triangles} triangles, ${mixes.size} animated materials and ${seams.size} stitched-map seams`);
