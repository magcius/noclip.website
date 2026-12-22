import ArrayBufferSlice from "../../ArrayBufferSlice";
import {SceneAudioContext} from "../Scenes";

/**
 * Stub implementation of OsdSnd
 *
 * Full implementation in the osdsys fork: https://github.com/CirrusNeptune/noclip.website/tree/osdsys
 */

export interface HD {}

export function parseHD(data: ArrayBufferSlice, sampleData: Uint8Array): HD {
    return {};
}

export interface SQ {}

export function parseSQ(data: ArrayBufferSlice): SQ {
    return {};
}

export interface SequenceState {}

export class OsdSnd {
    public constructor(audioContext: SceneAudioContext) {}

    public precacheSamples(hd: HD) {}

    public addSQ(hd: HD, sq: SQ): SequenceState {
        return {};
    }

    public removeSQ(seq: SequenceState) {}
    public startSeq(seq: SequenceState) {}
    public stopSeq(seq: SequenceState, overrideRR?: number) {}
    public stopAllSeqs(overrideRR?: number) {}

    public start() {}
    public stop() {}
}
