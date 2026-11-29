import BaseDSP from "./BaseDSP";
import { assert, assertExists, nArray } from "../../util";
import { IS_DEVELOPMENT } from "../../BuildVersion";
import {SceneAudioContext} from "../../viewer";
import {clamp, lerp} from "../../MathHelpers";

/**
 * volMode === SPU_VOICE_DIRECT: [-0x4000,0x3fff]
 * Negative values are reversed phase.
 *
 * All others define a sweep rate: [0x00,0x7f]
 * Higher values are exponentially slower.
 * Lowest value reaches 0-32767 as quickly as possible (about three samples).
 * Highest value prevents that ADSR phase ticking entirely (constant level).
 */
export interface SpuVolume {

    left?: number;
    right?: number;
}

/**
 * Combines Sweep/ADSR function mode (linear/exponential) direction and phase
 * inversion in one enum (not actually representative of a single register).
 */
export enum SpuRateMode {
    SPU_VOICE_DIRECT,
    // N/R: Normal/Reversed Phase.
    SPU_VOICE_LINEARIncN,
    SPU_VOICE_LINEARIncR,
    SPU_VOICE_LINEARDecN,
    SPU_VOICE_LINEARDecR,
    SPU_VOICE_EXPIncN,
    SPU_VOICE_EXPIncR,
    SPU_VOICE_EXPDec
}

/**
 * Stereo pair of the SpuRateMode.
 */
export interface SpuVolumeRateMode {
    left?: SpuRateMode;
    right?: SpuRateMode;
}

/**
 * Sound buffer pointer alternative which enables sharing the buffer
 * asset reference and using it as a DecodedBuffer cache key.
 */
export interface SampleBufferAndOffset {
    buffer: Uint8Array;
    offset: number;
}

/**
 * "High-level" voice attribute register structure.
 * Supports partial register writes, retaining the prior value of undefined attributes.
 */
export interface SpuVoiceAttr {
    /**
     * Bitmask of voices to apply set attributes to.
     */
    voiceMask: number;

    /**
     * Direct volume or sweep rates of each channel.
     */
    volume?: SpuVolume;

    /**
     * Volume sweep mode.
     * When not SPU_VOICE_DIRECT, the volume parameter above is interpreted as
     * a sweep rate.
     */
    volMode?: SpuVolumeRateMode;

    /**
     * The current volume output level.
     * Writable in the original hardware, but the SPU library in OSDSND does not
     * permit actually setting it. This has little utility since it gets clobbered
     * by the hardware volume sweep generator. Kept for posterity.
     */
    volumeX?: SpuVolume;

    /**
     * Raw pitch register as 2.12 fixed-point multiple of 48kHz [0x00,0x3fff].
     * 0x800 === 24kHz
     * 0x1000 === 48kHz
     * 0x2000 === 96kHz
     */
    pitch?: number;

    /**
     * Alternative to setting raw pitch as interval of (note - sampleNote).
     * Upper 8 bits is the MIDI note number, lower 8 bits is 1/128 of a semitone.
     */
    note?: number;
    sampleNote?: number;

    /**
     * The current envelope (ADSR) output level.
     * Writable in the original hardware, but the SPU library in OSDSND does not
     * permit actually setting it. This has little utility since it gets clobbered
     * by the hardware envelope generator. Kept for posterity.
     */
    envx?: number;

    /**
     * Address of sample in sound buffer.
     */
    addr?: SampleBufferAndOffset;

    /**
     * Loop start address if not specified with flag 0x4 in the sample data.
     */
    loopAddr?: number;

    /**
     * Envelope rate modes
     */
    aMode?: SpuRateMode;
    sMode?: SpuRateMode;
    rMode?: SpuRateMode;

    /**
     * Envelope rates
     * Higher values are exponentially slower.
     * Lowest value reaches 0-32767 as quickly as possible (about three samples).
     * Highest value prevents that ADSR phase ticking entirely (constant level).
     */
    ar?: number; // [0x00,0x7f]
    dr?: number; // [0x00,0xf]
    sr?: number; // [0x00,0x7f]
    rr?: number; // [0x00,0x1f]
    sl?: number; // [0x00,0xf]

    /**
     * Raw ADSR registers (packs all 8 fields above)
     * https://psx-spx.consoledev.net/soundprocessingunitspu/#spu-volume-and-adsr-generator
     */
    adsr1?: number;
    adsr2?: number;
}

enum RateMode {
    Linear,
    Exponential
}

enum RateDirection {
    Increasing,
    Decreasing
}

/**
 * [Internal] Unpacked adsr1/adsr2.
 */
interface ADSRRegisters {
    ar: number; // Attack rate [0x00,0x7f]
    ar_m: RateMode; // Attack rate mode
    dr: number; // Decay rate [0x00,0xf]
    sr: number; // Sustain rate [0x00,0x7f]
    sl: number; // Sustain level [0x00,0xf]
    sr_s: RateDirection; // Sustain rate sign
    sr_m: RateMode; // Sustain rate mode
    rr: number; // Release rate [0x00,0x1f]
    rr_m: RateMode; // Release rate mode
}

/**
 * [Internal] Makes a default instant-on/instant-off ADSR configuration.
 */
function makeADSRRegisters(): ADSRRegisters {
    return {
        ar: 0,
        ar_m: RateMode.Linear,
        dr: 0xf,
        sr: 0x7f,
        sl: 0xf,
        sr_s: RateDirection.Decreasing,
        sr_m: RateMode.Linear,
        rr: 0,
        rr_m: RateMode.Linear,
    };
}

/**
 * [Internal] Type of gain automation event shadow record.
 *
 * See findGainValueAtTime for application information.
 */
enum GainEventType {
    LinearRampToValueAtTime,
    SetTargetAtTime,
    SetValueAtTime,
}

/**
 * [Internal] Shadow record of gain automation event.
 *
 * See findGainValueAtTime for application information.
 */
interface GainEvent {
    type: GainEventType,
    value: number,
    targetValue: number, // For SetTargetAtTime
    time: number, // Time at which `value` is prevalent
    timeConstant: number, // For SetTargetAtTime
}

/**
 * [Internal] Inserts a gain automation event into the list while maintaining time sort.
 *
 * See findGainValueAtTime for application information.
 */
function insertGainEvent(gainEvents: GainEvent[], event: GainEvent): void {
    if (gainEvents.length === 0) {
        gainEvents.push(event);
    } else {
        let endIdx = 0;
        for (; endIdx < gainEvents.length && gainEvents[endIdx].time <= event.time; ++endIdx) {}
        gainEvents.splice(endIdx, 0, event);
        if (endIdx > 0 && event.type === GainEventType.LinearRampToValueAtTime &&
            gainEvents[endIdx - 1].type === GainEventType.SetTargetAtTime) {
            // Convert SetTarget to SetValue according to spec:
            // > If the preceding event is a SetTarget event, 𝑇0 and 𝑉0 are chosen
            // > from the current time and value of SetTarget automation. That is,
            // > if the SetTarget event has not started, 𝑇0 is the start time of
            // > the event, and 𝑉0 is the value just before the SetTarget event starts.
            // > In this case, the LinearRampToValue event effectively replaces the
            // > SetTarget event.
            gainEvents[endIdx - 1].type = GainEventType.SetValueAtTime;
        }
    }
}

/**
 * [Internal] Evaluates gain value based on a record of automation events.
 * Returns the computed value, event index proceeding the query time, and true if to cancel with linear ramp.
 *
 * Useful for:
 * - Initializing envelope state for the Release phase.
 * - Implementing an alternative to cancelAndHoldAtTime for Firefox.
 */
function findGainValueAtTime(gainEvents: GainEvent[], time: number): [number, number, boolean] {
    if (gainEvents.length === 0)
        return [0, -1, false];
    let endIdx = 0;
    for (; endIdx < gainEvents.length && gainEvents[endIdx].time <= time; ++endIdx) {}
    if (endIdx === 0)
        return [0, 0, false];
    if (gainEvents[endIdx - 1].type === GainEventType.SetTargetAtTime) {
        const setTarget = gainEvents[endIdx - 1];
        const value = setTarget.targetValue + (setTarget.value - setTarget.targetValue) *
            Math.exp(-((time - setTarget.time) / setTarget.timeConstant));
        return [value, endIdx === gainEvents.length ? -1 : endIdx, false];
    }
    if (endIdx < gainEvents.length && gainEvents[endIdx].type === GainEventType.LinearRampToValueAtTime) {
        const linearRamp = gainEvents[endIdx];
        const startTime = gainEvents[endIdx - 1].time;
        const value = lerp(gainEvents[endIdx - 1].value,
            linearRamp.value, (time - startTime) / (linearRamp.time - startTime));
        return [value, endIdx, true];
    }
    const value = gainEvents[endIdx - 1].value;
    return [value, endIdx === gainEvents.length ? -1 : endIdx, false];
}

/**
 * [Internal] Structure to hold AudioNode references and register values for
 * deferred key-on.
 */
interface SPUVoice {
    index: number;
    sourceNode: AudioBufferSourceNode | null;
    adsrGainNode: GainNode | null;
    keyGainEvents: GainEvent[];
    leftGainNode: GainNode;
    rightGainNode: GainNode;
    channelMergerNode: ChannelMergerNode;
    addr: SampleBufferAndOffset | null;
    pitch: number;
    adsr: ADSRRegisters;
    centerNote: number;
    keyOn: boolean;
}

/**
 * [Internal] Cacheable values from decoding SPU-ADPCM sample data.
 */
interface DecodedBuffer {
    audioBuffer: AudioBuffer;
    loop: boolean;
    loopStart: number;
    loopEnd: number;
}

/**
 * [Internal] Owns SPU-ADPCM data and caches decoded segments of audio.
 */
interface SampleBuffer {
    decodedBuffers: Map<number, DecodedBuffer>;
}

/**
 * [Internal] State structure for iteratively scheduling envelope automations.
 */
interface EnvelopeState {
    voice: SPUVoice; // Voice for debugging
    sample: number; // Sample index
    level: number; // Level as signed 16-bit integer
    complete: boolean; // Ticking complete (reached infinitely held constant)
    needsCancel: boolean; // Last automation was setTargetAtTime (issue cancel-and-hold before proceeding)
}

/**
 * Base implementation of SPU2 on top of Web Audio.
 *
 * Provides voice spawning / tracking as AudioNodes and ADPCM sample caching.
 *
 * Intended to be subclassed by a specific IOP driver reimplementation which
 * handles game messages and sequence scheduling, rather than used directly.
 */
export abstract class SPU2 extends BaseDSP {
    static readonly NUM_VOICES: number = 24;
    static readonly VOICE_SAMPLE_RATE: number = 48000;
    private voices: SPUVoice[] = [];
    private sampleBuffers: Map<Uint8Array, SampleBuffer> = new Map<Uint8Array, SampleBuffer>();

    protected constructor(audioContext: SceneAudioContext) {
        super(audioContext);
    }

    private static spuLogFormat(voice: SPUVoice, msg: any): string {
        return `[v:${voice.index}]${msg}`;
    }

    private static debugVoice(voice: SPUVoice, msg: any): void {
        if (IS_DEVELOPMENT) {
            //console.debug(SPU2.spuLogFormat(voice, msg));
        }
    }

    private constructVoice(index: number): SPUVoice {
        const leftGainNode = this.audioContext.audioContext.createGain();
        leftGainNode.gain.value = 1;
        const rightGainNode = this.audioContext.audioContext.createGain();
        rightGainNode.gain.value = 1;

        const channelMergerNode = this.audioContext.audioContext.createChannelMerger(2);
        leftGainNode.connect(channelMergerNode, 0, 0);
        rightGainNode.connect(channelMergerNode, 0, 1);
        channelMergerNode.connect(this.audioContext.mainGainNode);

        return {
            index,
            sourceNode: null,
            adsrGainNode: null,
            keyGainEvents: [],
            leftGainNode,
            rightGainNode,
            channelMergerNode,
            addr: null,
            pitch: 1.0,
            adsr: makeADSRRegisters(),
            centerNote: 0xC000,
            keyOn: false,
        };
    }

    public override start() {
        super.start();
        this.voices = nArray(SPU2.NUM_VOICES, this.constructVoice.bind(this));
    }

    public override stop(): void {
        this.voices = [];
        return super.stop();
    }

    static readonly SPU_ADPCM_COEFS = [
        0.0,         0.0,
        0.9375,      0.0,
        1.796875,    -0.8125,
        1.53125,     -0.859375,
        1.90625,     -0.9375,
        0.46875,     -0.0,
        0.8984375,   -0.40625,
        0.765625,    -0.4296875,
        0.953125,    -0.46875,
        0.234375,    -0.0,
        0.44921875,  -0.203125,
        0.3828125,   -0.21484375,
        0.4765625,   -0.234375,
        0.5,         -0.9375,
        0.234375,    -0.9375,
        0.109375,    -0.9375,
    ];

    static readonly NUM_BLOCK_SAMPLES = 28;

    private decodeSample(data: Uint8Array, offset: number): DecodedBuffer {
        assert((offset % 16) === 0, "Offset must be a multiple of 16");
        assert((data.length % 16) === 0, "Data length must be a multiple of 16");
        assert(offset < data.length, "Offset must be within bounds of data");

        const startBlock = offset / 16 >>> 0;
        let endBlock = data.length / 16 >>> 0;
        let loopStartBlock = startBlock;
        let loop = false;

        for (let i = startBlock; i < endBlock; ++i) {
            const flags = data[i * 16 + 1];
            if (flags & 0x4) {
                // Set loop start address
                loopStartBlock = i;
            }
            if ((flags & 0x3) === 0x1) {
                // Oneshot end
                endBlock = i + 1;
                loop = false;
                break;
            } else if ((flags & 0x3) === 0x3) {
                // Loop end
                endBlock = i + 1;
                loop = true;
                break;
            }
        }

        const numFrames = (endBlock - startBlock) * SPU2.NUM_BLOCK_SAMPLES;
        const audioBuffer = this.audioContext.audioContext.createBuffer(1, numFrames, SPU2.VOICE_SAMPLE_RATE);
        const channelData = audioBuffer.getChannelData(0);

        let h1 = 0;
        let h2 = 0;

        let sOut = 0;
        for (let i = startBlock; i < endBlock; ++i) {
            let coefIndex = (data[i * 16] >>> 4) & 0xf;
            if (coefIndex > 5)
                coefIndex = 0;

            let shiftFactor = data[i * 16] & 0xf;
            if (shiftFactor > 12)
                shiftFactor = 9;
            shiftFactor = (20 - shiftFactor) & 0xff;

            const flags = data[i * 16 + 1];

            for (let s = 0; s < SPU2.NUM_BLOCK_SAMPLES; ++s) {
                let sample = 0;

                if (flags < 0x07)
                {
                    const nibbles = data[i * 16 + 2 + ((s / 2) >>> 0)];

                    sample = ((s & 1) === 1
                        ? ((nibbles >>> 4) << 28 >> 28)
                        : ((nibbles & 0xf) << 28 >> 28));
                    sample <<= shiftFactor;
                    sample += ((SPU2.SPU_ADPCM_COEFS[coefIndex * 2] * h1 + SPU2.SPU_ADPCM_COEFS[coefIndex * 2 + 1] * h2) * 256) >> 0;
                    sample >>= 8;
                }

                channelData[sOut] = sample / 32768.0;
                ++sOut;

                h2 = h1;
                h1 = sample;
            }
        }

        return {
            audioBuffer,
            loop,
            loopStart: (loopStartBlock - startBlock) * SPU2.NUM_BLOCK_SAMPLES / SPU2.VOICE_SAMPLE_RATE,
            loopEnd: (endBlock - startBlock) * SPU2.NUM_BLOCK_SAMPLES / SPU2.VOICE_SAMPLE_RATE
        };
    }

    protected getSampleBuffer(addr: SampleBufferAndOffset): DecodedBuffer {
        let sampleBuffer = this.sampleBuffers.get(addr.buffer);
        if (sampleBuffer === undefined) {
            sampleBuffer = {
                decodedBuffers: new Map<number, DecodedBuffer>()
            };
            this.sampleBuffers.set(addr.buffer, sampleBuffer);
        }
        let buffer = sampleBuffer.decodedBuffers.get(addr.offset);
        if (buffer !== undefined) {
            return buffer;
        } else {
            buffer = this.decodeSample(addr.buffer, addr.offset);
            sampleBuffer.decodedBuffers.set(addr.offset, buffer);
            return buffer;
        }
    }

    private makeAudioBufferSource(addr: SampleBufferAndOffset): AudioBufferSourceNode {
        const buffer = this.getSampleBuffer(addr);
        const source = this.audioContext.audioContext.createBufferSource();
        source.buffer = buffer.audioBuffer;
        source.loop = buffer.loop;
        source.loopStart = buffer.loopStart;
        source.loopEnd = buffer.loopEnd;
        return source;
    }

    private static _scheduleRampTo(baseTime: number, gainNode: GainNode, gainEvents: GainEvent[] | null, state: EnvelopeState, target: number, rate: number, rateMask: number, direction: RateDirection, mode: RateMode, phaseInvert: boolean) {
        if (state.complete)
            return;
        if (state.needsCancel) {
            SPU2.debugVoice(state.voice, `  [ADSR][CancelAndHold]`);
            assert(gainEvents !== null);
            const time = baseTime + state.sample / SPU2.VOICE_SAMPLE_RATE;
            const [value, cancelIdx, cancelWithRamp] = findGainValueAtTime(gainEvents, time);
            if (cancelWithRamp)
                gainNode.gain.linearRampToValueAtTime(value, time);
            else
                gainNode.gain.setValueAtTime(value, time);
            if (cancelIdx !== -1) {
                gainNode.gain.cancelScheduledValues(gainEvents[cancelIdx].time);
                gainEvents.length = cancelIdx;
            }
            state.needsCancel = false;
            insertGainEvent(gainEvents, {
                type: cancelWithRamp ? GainEventType.LinearRampToValueAtTime : GainEventType.SetValueAtTime,
                value,
                targetValue: value,
                time,
                timeConstant: 0
            });
        }

        // References:
        // https://psx-spx.consoledev.net/soundprocessingunitspu/#envelope-operation-depending-on-shiftstepmodedirection
        // https://github.com/stenzek/duckstation/blob/31ab18b25ffa3b19ddd6d4fa92e8f8a12320a79b/src/core/spu.cpp#L1737
        phaseInvert = phaseInvert && !(direction === RateDirection.Decreasing && mode === RateMode.Exponential);
        let counterIncrement = 0x8000;
        const baseStep = 7 - (rate & 0x3);
        const decreasingXorPhaseInvert =
            (direction === RateDirection.Decreasing && !phaseInvert) ||
            (direction !== RateDirection.Decreasing && phaseInvert);
        let step = (decreasingXorPhaseInvert ||
            (direction === RateDirection.Decreasing && mode === RateMode.Exponential))
            ? ~baseStep : baseStep;
        if (rate < 44) {
            step <<= 11 - (rate >> 2);
        } else if (rate >= 48) {
            counterIncrement >>= (rate >> 2) - 11;
            if ((rate & rateMask) !== rateMask) {
                counterIncrement = Math.max(counterIncrement, 1);
            } else {
                // All bits set => locked in as constant level, no further automations to schedule.
                SPU2.debugVoice(state.voice, `  [ADSR]  Complete`);
                state.complete = true;
                return;
            }
        }

        function linearRamp(thisIncrement: number, thisStep: number, thisTarget: number) {
            // Easily-solved linear equation to accurately match the ramp performed by the original
            // hardware (sans quantization errors).
            const stepAdj = thisStep * thisIncrement / 0x8000;
            const targetSample = (thisTarget - state.level) / stepAdj + state.sample;
            const value = thisTarget / 0x7fff;
            const time = baseTime + targetSample / SPU2.VOICE_SAMPLE_RATE;
            gainNode.gain.linearRampToValueAtTime(value, time);
            state.sample = targetSample;
            state.level = thisTarget;
            SPU2.debugVoice(state.voice, `  [ADSR]  Linear (${state.sample},${state.level})`);
            if (gainEvents !== null)
                insertGainEvent(gainEvents, {
                    type: GainEventType.LinearRampToValueAtTime,
                    value,
                    targetValue: value,
                    time,
                    timeConstant: 0
                });
        }

        function exponentialDecayRamp() {
            // SPU exponential decay is extremely difficult to accurately implement in Web Audio.
            // The original hardware iteratively multiplies its decay rate by the current output level,
            // incurring quantization errors every few samples, stretching out until a 1:1 linear
            // decay is reached. (Yes I know per-sample AudioWorklets are an option, but it's really
            // not worth the processing expense or complexity).
            //
            // Instead, some magic values and basic rate combination provide a close-enough fit
            // timeConstant to be used with the exponential decay of setTargetAtTime. This is
            // well within 1ms sample error for the first 95% of the decay on a typical note's timing,
            // though lacking the linear decay at the end, meaning the note runs longer (theoretically
            // infinitely longer due to asymptotic convergence). However, by this point the level is
            // way too low to matter, and Web Audio stops processing nodes below an inaudible gain threshold.
            //
            // Web Audio was never going to be sample-accurate anyway.
            const delta = state.level - target;
            if (delta === 0)
                return;
            const stepAdj = step * counterIncrement / 0x8000;
            const approximateSampleCount = (-180000 / stepAdj * delta / 0x7fff) >>> 0;
            const timeConstant = approximateSampleCount / 5.2 / SPU2.VOICE_SAMPLE_RATE;
            const value = state.level / 0x7fff;
            const targetValue = target / 0x7fff;
            const time = baseTime + state.sample / SPU2.VOICE_SAMPLE_RATE;
            gainNode.gain.setTargetAtTime(targetValue, time, timeConstant);
            state.sample += approximateSampleCount;
            state.level = target;
            state.needsCancel = true;
            SPU2.debugVoice(state.voice, `  [ADSR]  Exponential ${timeConstant} (${state.sample},${state.level})`);
            if (gainEvents !== null)
                insertGainEvent(gainEvents, {
                    type: GainEventType.SetTargetAtTime,
                    value,
                    targetValue,
                    time,
                    timeConstant
                });
        }

        if (mode === RateMode.Exponential) {
            if (direction === RateDirection.Decreasing) {
                exponentialDecayRamp();
            } else {
                // Exponential increasing on the other hand is super easy.
                // It's a two-part piecewise-linear function around y === 0x6000.
                if (state.level < 0x6000) {
                    if (target <= 0x6000) {
                        linearRamp(counterIncrement, step, target);
                        return;
                    } else {
                        linearRamp(counterIncrement, step, 0x6000);
                    }
                }
                if (rate < 40) {
                    linearRamp(counterIncrement, step >> 2, target);
                } else if (rate >= 44) {
                    linearRamp(counterIncrement >> 2, step, target);
                } else {
                    linearRamp(counterIncrement >> 1, step >> 1, target);
                }
            }
        } else {
            linearRamp(counterIncrement, step, target);
        }
    }

    private static _scheduleKeyOnADSR(time: number, voice: SPUVoice) {
        if (!voice.adsrGainNode)
            return;

        const adsr = voice.adsr;
        const state: EnvelopeState = {
            voice,
            sample: 0,
            level: 0,
            complete: false,
            needsCancel: false
        };

        voice.keyGainEvents.length = 0;
        insertGainEvent(voice.keyGainEvents, {
            type: GainEventType.SetValueAtTime,
            value: 0,
            targetValue: 0,
            time,
            timeConstant: 0
        });

        SPU2.debugVoice(voice, `  [ADSR][Attack]`);
        SPU2._scheduleRampTo(time, voice.adsrGainNode, voice.keyGainEvents, state, 0x7fff, adsr.ar & 0x7f, 0x7f, RateDirection.Increasing, adsr.ar_m, false);
        if (state.complete) {
            assert(state.sample !== 0, `Key-on for voice ${voice.index} didn't seem to schedule anything`);
            return;
        }

        SPU2.debugVoice(voice, `  [ADSR][Decay]`);
        const decayTarget = Math.min((adsr.sl + 1) * 0x800, 0x7fff);
        SPU2._scheduleRampTo(time, voice.adsrGainNode, voice.keyGainEvents, state, decayTarget, (adsr.dr & 0xf) << 2, 0x1f << 2, RateDirection.Decreasing, RateMode.Exponential, false);
        if (state.complete) {
            assert(state.sample !== 0, `Key-on for voice ${voice.index} didn't seem to schedule anything`);
            return;
        }

        SPU2.debugVoice(voice, `  [ADSR][Sustain]`);
        const sustainTarget = adsr.sr_s === RateDirection.Increasing ? 0x7fff : 0x0;
        SPU2._scheduleRampTo(time, voice.adsrGainNode, voice.keyGainEvents, state, sustainTarget, adsr.sr & 0x7f, 0x7f, adsr.sr_s, adsr.sr_m, false);

        //assert(state.sample !== 0, `Key-on for voice ${voice.index} didn't seem to schedule anything`);
    }

    private static _scheduleKeyOffADSR(time: number, voice: SPUVoice) {
        if (!voice.adsrGainNode)
            return;

        const adsr = voice.adsr;

        const [level, cancelIdx, cancelWithRamp] = findGainValueAtTime(voice.keyGainEvents, time);

        const state: EnvelopeState = {
            voice,
            sample: 0,
            level: (level * 0x7fff) >>> 0,
            complete: false,
            needsCancel: false
        };

        SPU2.debugVoice(voice, `  [ADSR][CancelAndHold]`);
        if (cancelWithRamp)
            voice.adsrGainNode.gain.linearRampToValueAtTime(level, time);
        else
            voice.adsrGainNode.gain.setValueAtTime(level, time);
        if (cancelIdx !== -1)
            voice.adsrGainNode.gain.cancelScheduledValues(voice.keyGainEvents[cancelIdx].time);

        voice.keyGainEvents.length = 0;
        insertGainEvent(voice.keyGainEvents, {
            type: GainEventType.SetValueAtTime,
            value: level,
            targetValue: 0,
            time,
            timeConstant: 0
        });

        SPU2.debugVoice(voice, `  [ADSR][Release]`);
        SPU2._scheduleRampTo(time, voice.adsrGainNode, voice.keyGainEvents, state, 0, (adsr.rr & 0x1f) << 2, 0x1f << 2, RateDirection.Decreasing, adsr.rr_m, false);

        //assert(state.sample !== 0, `Key-off for voice ${voice.index} didn't seem to schedule anything`);
    }

    static readonly SPU_NTABLE = [
        0x8000, 0x879C, 0x8FAC, 0x9837,
        0xA145, 0xAADC, 0xB504, 0xBFC8,
        0xCB2F, 0xD744, 0xE411, 0xF1A1
    ];

    static readonly SPU_FTABLE = [
        0x8000, 0x800E, 0x801D, 0x802C,
        0x803B, 0x804A, 0x8058, 0x8067,
        0x8076, 0x8085, 0x8094, 0x80A3,
        0x80B1, 0x80C0, 0x80CF, 0x80DE,
        0x80ED, 0x80FC, 0x810B, 0x811A,
        0x8129, 0x8138, 0x8146, 0x8155,
        0x8164, 0x8173, 0x8182, 0x8191,
        0x81A0, 0x81AF, 0x81BE, 0x81CD,
        0x81DC, 0x81EB, 0x81FA, 0x8209,
        0x8218, 0x8227, 0x8236, 0x8245,
        0x8254, 0x8263, 0x8272, 0x8282,
        0x8291, 0x82A0, 0x82AF, 0x82BE,
        0x82CD, 0x82DC, 0x82EB, 0x82FA,
        0x830A, 0x8319, 0x8328, 0x8337,
        0x8346, 0x8355, 0x8364, 0x8374,
        0x8383, 0x8392, 0x83A1, 0x83B0,
        0x83C0, 0x83CF, 0x83DE, 0x83ED,
        0x83FD, 0x840C, 0x841B, 0x842A,
        0x843A, 0x8449, 0x8458, 0x8468,
        0x8477, 0x8486, 0x8495, 0x84A5,
        0x84B4, 0x84C3, 0x84D3, 0x84E2,
        0x84F1, 0x8501, 0x8510, 0x8520,
        0x852F, 0x853E, 0x854E, 0x855D,
        0x856D, 0x857C, 0x858B, 0x859B,
        0x85AA, 0x85BA, 0x85C9, 0x85D9,
        0x85E8, 0x85F8, 0x8607, 0x8617,
        0x8626, 0x8636, 0x8645, 0x8655,
        0x8664, 0x8674, 0x8683, 0x8693,
        0x86A2, 0x86B2, 0x86C1, 0x86D1,
        0x86E0, 0x86F0, 0x8700, 0x870F,
        0x871F, 0x872E, 0x873E, 0x874E,
        0x875D, 0x876D, 0x877D, 0x878C
    ];

    private static note2pitch(sampleNoteNum: number, sampleNoteSemitones: number, noteNum: number, noteSemitones: number): number {
        const noteDelta = ((noteNum + (((noteSemitones + sampleNoteSemitones) & 0xffff) >>> 7)) - sampleNoteNum) << 16 >> 16;
        const octaveDelta = noteDelta / 12;
        let octaveBase = octaveDelta - 2;
        let toneDelta = noteDelta % 12;
        if (toneDelta < 0) {
            toneDelta += 12;
            octaveBase = octaveDelta - 3;
        }
        if (octaveBase < 0) {
            octaveBase = -octaveBase;
            return (((SPU2.SPU_NTABLE[toneDelta] * SPU2.SPU_FTABLE[(noteSemitones + sampleNoteSemitones) & 0x7f] >>> 16) + (1 << (octaveBase - 1))) >>> octaveBase) & 0xffff;
        }
        return 0x3fff;
    }

    private static _setVoiceAttr(time: number, attr: SpuVoiceAttr, voice: SPUVoice) {
        const oldRR = voice.adsr.rr;
        const oldRRM = voice.adsr.rr_m;

        if (attr.volume !== undefined) {
            // TODO: Inverted phase?
            if (attr.volume.left !== undefined) {
                assert(attr.volume.left >= 0 && attr.volume.left <= 0x3fff);
                voice.leftGainNode.gain.setValueAtTime(attr.volume.left / 0x3fff, time);
            }
            if (attr.volume.right !== undefined) {
                assert(attr.volume.right >= 0 && attr.volume.right <= 0x3fff);
                voice.rightGainNode.gain.setValueAtTime(attr.volume.right / 0x3fff, time);
            }
        }
        if (attr.addr !== undefined) {
            voice.addr = attr.addr;
        }
        if (attr.pitch !== undefined) {
            voice.pitch = attr.pitch / 0x1000;
            if (voice.sourceNode !== null) {
                voice.sourceNode.playbackRate.setValueAtTime(voice.pitch, time);
            }
        }
        if (attr.sampleNote !== undefined) {
            voice.centerNote = attr.sampleNote;
        }
        if (attr.note !== undefined) {
            voice.pitch = SPU2.note2pitch((voice.centerNote >>> 8) & 0xff, voice.centerNote & 0xff, (attr.note >>> 8) & 0xff, attr.note & 0xff);
            if (voice.sourceNode !== null) {
                voice.sourceNode.playbackRate.setValueAtTime(voice.pitch, time);
            }
        }
        if (attr.adsr1 !== undefined) {
            voice.adsr.sl = (attr.adsr1 >>> 0) & 0xf;
            voice.adsr.dr = (attr.adsr1 >>> 4) & 0xf;
            voice.adsr.ar = (attr.adsr1 >>> 8) & 0x7f;
            voice.adsr.ar_m = ((attr.adsr1 >>> 15) & 0x1) ? RateMode.Exponential : RateMode.Linear;
        }
        if (attr.adsr2 !== undefined) {
            voice.adsr.rr = (attr.adsr2 >>> 0) & 0x1f;
            voice.adsr.rr_m = ((attr.adsr2 >>> 5) & 0x1) ? RateMode.Exponential : RateMode.Linear;
            voice.adsr.sr = (attr.adsr2 >>> 6) & 0x7f;
            voice.adsr.sr_s = ((attr.adsr2 >>> 14) & 0x1) ? RateDirection.Decreasing : RateDirection.Increasing;
            voice.adsr.sr_m = ((attr.adsr2 >>> 15) & 0x1) ? RateMode.Exponential : RateMode.Linear;
        }
        if (attr.ar !== undefined) {
            voice.adsr.ar = clamp(attr.ar, 0, 0x7f);
            voice.adsr.ar_m = attr.aMode === SpuRateMode.SPU_VOICE_EXPIncN
                ? RateMode.Exponential
                : RateMode.Linear;
        }
        if (attr.dr !== undefined) {
            voice.adsr.dr = clamp(attr.dr, 0, 0xf);
        }
        if (attr.sr !== undefined) {
            voice.adsr.sr = clamp(attr.sr, 0, 0x7f);
            voice.adsr.sr_s = RateDirection.Decreasing;
            voice.adsr.sr_m = RateMode.Linear;
            if (attr.sMode !== undefined) {
                switch (attr.sMode) {
                    case SpuRateMode.SPU_VOICE_EXPIncN:
                        voice.adsr.sr_s = RateDirection.Increasing;
                        voice.adsr.sr_m = RateMode.Exponential;
                        break;
                    case SpuRateMode.SPU_VOICE_LINEARIncN:
                        voice.adsr.sr_s = RateDirection.Increasing;
                        voice.adsr.sr_m = RateMode.Linear;
                        break;
                    case SpuRateMode.SPU_VOICE_EXPDec:
                        voice.adsr.sr_s = RateDirection.Decreasing;
                        voice.adsr.sr_m = RateMode.Exponential;
                        break;
                    default:
                        break;
                }
            }
        }
        if (attr.rr !== undefined) {
            voice.adsr.rr = clamp(attr.rr, 0, 0x1f);
            voice.adsr.rr_m = attr.rMode === SpuRateMode.SPU_VOICE_EXPDec
                ? RateMode.Exponential
                : RateMode.Linear;
        }
        if (attr.sl !== undefined) {
            voice.adsr.sl = clamp(attr.sl, 0, 0xf);
        }

        if (!voice.keyOn && (voice.adsr.rr !== oldRR || voice.adsr.rr_m != oldRRM)) {
            // If release values changed during keyoff, reschedule keyoff
            this._scheduleKeyOffADSR(time, voice);
        }
    }

    public setVoiceAttr(time: number, attr: SpuVoiceAttr) {
        for (let i = 0; i < SPU2.NUM_VOICES; ++i) {
            if (attr.voiceMask & (1 << i)) {
                const voice = this.voices[i];
                SPU2._setVoiceAttr(time, attr, voice);
            }
        }
    }

    private _setVoiceKeyOn(time: number, voice: SPUVoice) {
        if (voice.keyOn)
            return;
        voice.keyOn = true;
        if (voice.sourceNode !== null)
            voice.sourceNode.stop(time);
        const addr = assertExists(voice.addr)
        voice.sourceNode = this.makeAudioBufferSource(addr);
        voice.sourceNode.playbackRate.value = voice.pitch;
        voice.adsrGainNode = this.audioContext.audioContext.createGain();
        voice.adsrGainNode.gain.value = 0;
        voice.adsrGainNode.connect(voice.leftGainNode);
        voice.adsrGainNode.connect(voice.rightGainNode);
        voice.sourceNode.connect(voice.adsrGainNode);
        SPU2._scheduleKeyOnADSR(time, voice);
        voice.sourceNode.start(time);
    }

    public setKeyOn(time: number, voiceMask: number) {
        for (let i = 0; i < SPU2.NUM_VOICES; ++i) {
            if (voiceMask & (1 << i)) {
                const voice = this.voices[i];
                this._setVoiceKeyOn(time, voice);
            }
        }
    }

    public setKeyOnWithAttr(time: number, attr: SpuVoiceAttr) {
        for (let i = 0; i < SPU2.NUM_VOICES; ++i) {
            if (attr.voiceMask & (1 << i)) {
                const voice = this.voices[i];
                if (voice.sourceNode !== null) {
                    voice.sourceNode.stop(time);
                    voice.sourceNode = null;
                }
                SPU2._setVoiceAttr(time, attr, voice);
                this._setVoiceKeyOn(time, voice);
            }
        }
    }

    private static _setVoiceKeyOff(time: number, voice: SPUVoice) {
        if (!voice.keyOn)
            return;
        voice.keyOn = false;
        this._scheduleKeyOffADSR(time, voice);
    }

    public setKeyOff(time: number, voiceMask: number) {
        for (let i = 0; i < SPU2.NUM_VOICES; ++i) {
            if (voiceMask & (1 << i)) {
                const voice = this.voices[i];
                SPU2._setVoiceKeyOff(time, voice);
            }
        }
    }
}
