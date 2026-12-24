/*
 * Mii-style speech: eSpeak NG (WebAssembly) followed by a small "toy robot" effect chain.
 * No SillyTavern or DOM dependencies, so it also runs in Node for tuning.
 */

import ESpeakNg from './vendor/espeak-ng/espeak-ng.js';

const VARIANT_PATH = '/usr/local/share/espeak-ng-data/voices/!v/mii';

/** All sliders are 0-100 with 50 as the neutral middle. */
export const defaultMiiVoice = {
    language: 'en-us',
    pitch: 50, // Low to high voice
    speed: 50, // Slow to fast
    depth: 50, // Small, thin body to large, deep body
    tone: 50, // Muffled to bright
    melody: 20, // Monotone to expressive
    robot: 35, // Clean to metallic
};

export const miiVoicePresets = {
    'Neutral': {},
    'Child': { pitch: 82, speed: 56, depth: 18, tone: 62, melody: 35 },
    'Young woman': { pitch: 66, speed: 54, depth: 36, tone: 56, melody: 25 },
    'Young man': { pitch: 36, speed: 52, depth: 62, melody: 15 },
    'Grumpy elder': { pitch: 22, speed: 30, depth: 76, tone: 36, melody: 10, robot: 45 },
    'Deadpan robot': { pitch: 45, speed: 46, melody: 0, robot: 85 },
    'Squeaky gremlin': { pitch: 97, speed: 74, depth: 4, tone: 72, melody: 50 },
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** Exponential slider: low at 0, middle at 50, high at 100. */
function curve(value, low, middle, high) {
    const t = clamp(value, 0, 100) / 50 - 1;
    return middle * Math.pow(t < 0 ? middle / low : high / middle, t);
}

export function resolveMiiVoice(settings = {}) {
    const voice = { ...defaultMiiVoice, ...settings };
    return {
        language: voice.language,
        frequency: curve(voice.pitch, 85, 190, 420),
        wordsPerMinute: Math.round(curve(voice.speed, 100, 170, 300)),
        formantScale: curve(voice.depth, 1.32, 1.08, 0.84),
        cutoff: curve(voice.tone, 2600, 5000, 9000),
        melody: clamp(voice.melody, 0, 100) / 100,
        robot: clamp(voice.robot, 0, 100) / 100,
    };
}

/** eSpeak voice variant: steady pitch, no natural wobble, scaled vocal tract. */
function buildVariant({ frequency, formantScale, melody }) {
    const top = frequency * (1 + melody * 0.6);
    const formants = [];
    for (let i = 0; i <= 8; i++) {
        formants.push(`formant ${i} ${Math.round(formantScale * 100)} 100 100`);
    }
    return [
        'language variant',
        'name mii',
        `pitch ${Math.round(frequency)} ${Math.round(top)}`,
        'flutter 0',
        'roughness 0',
        ...formants,
        '',
    ].join('\n');
}

let wasmModule = null;

/** Compile the engine once; every later sentence reuses it. */
function getWasmModule(loadWasm) {
    wasmModule ??= loadWasm().then(bytes => WebAssembly.compile(bytes)).catch(error => {
        wasmModule = null;
        throw error;
    });
    return wasmModule;
}

async function loadWasmFromUrl() {
    const response = await fetch(new URL('./vendor/espeak-ng/espeak-ng.wasm', import.meta.url));
    if (!response.ok) throw new Error(`Could not load the eSpeak NG engine (${response.status})`);
    return response.arrayBuffer();
}

function parseWav(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // eSpeak always writes a plain 44-byte header followed by 16-bit mono PCM
    const sampleRate = view.getUint32(24, true);
    const samples = new Float32Array(Math.floor((bytes.byteLength - 44) / 2));
    for (let i = 0; i < samples.length; i++) {
        samples[i] = view.getInt16(44 + i * 2, true) / 32768;
    }
    return { samples, sampleRate };
}

function biquad(samples, sampleRate, type, frequency, q, gainDb = 0) {
    const w = 2 * Math.PI * Math.min(frequency, sampleRate * 0.45) / sampleRate;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * q);
    const gain = Math.pow(10, gainDb / 40);
    let b0, b1, b2, a0 = 1 + alpha, a2 = 1 - alpha;
    if (type === 'lowpass') {
        b1 = 1 - cos; b0 = b2 = b1 / 2;
    } else if (type === 'highpass') {
        b1 = -(1 + cos); b0 = b2 = -b1 / 2;
    } else { // peaking
        b0 = 1 + alpha * gain; b1 = -2 * cos; b2 = 1 - alpha * gain;
        a0 = 1 + alpha / gain; a2 = 1 - alpha / gain;
    }
    const a1 = -2 * cos;
    const output = new Float32Array(samples.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        const y = (b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
        x2 = x1; x1 = x; y2 = y1; y1 = y;
        output[i] = y;
    }
    return output;
}

export function applyMiiEffect(samples, sampleRate, { cutoff, robot }) {
    let output = biquad(samples, sampleRate, 'highpass', 170, 0.7);
    output = biquad(output, sampleRate, 'peaking', 1100, 1.1, 4);

    // Short fixed echoes give the hollow, metallic colour without hurting clarity
    const short = Math.round(sampleRate * 0.0043);
    const long = Math.round(sampleRate * 0.0091);
    const dry = output;
    output = new Float32Array(dry.length);
    for (let i = 0; i < dry.length; i++) {
        const echo = (i >= short ? output[i - short] * 0.55 : 0) + (i >= long ? dry[i - long] * 0.35 : 0);
        output[i] = dry[i] + echo * robot;
    }

    output = biquad(output, sampleRate, 'lowpass', cutoff, 0.7);

    let peak = 0;
    for (const sample of output) peak = Math.max(peak, Math.abs(sample));
    if (peak > 0) {
        for (let i = 0; i < output.length; i++) {
            output[i] = Math.tanh(output[i] / peak * 1.6) / Math.tanh(1.6) * 0.85;
        }
    }
    return output;
}

/** @returns {Promise<{samples: Float32Array, sampleRate: number}>} */
export async function synthesizeMii(text, settings = {}, loadWasm = loadWasmFromUrl) {
    const voice = resolveMiiVoice(settings);
    const compiled = await getWasmModule(loadWasm);
    const errors = [];
    const espeak = await ESpeakNg({
        // '--' keeps text beginning with a dash from being read as an option
        arguments: ['-v', `${voice.language}+mii`, '-s', String(voice.wordsPerMinute), '-w', '/mii.wav', '--', text],
        instantiateWasm: (imports, done) => {
            WebAssembly.instantiate(compiled, imports).then(instance => done(instance, compiled));
            return {};
        },
        // Runs after the bundled voice data is unpacked and before speech starts
        onRuntimeInitialized() {
            this.FS.writeFile(VARIANT_PATH, buildVariant(voice));
        },
        print: () => { },
        printErr: line => errors.push(line),
    });
    let wav;
    try {
        wav = espeak.FS.readFile('/mii.wav');
    } catch {
        throw new Error(`eSpeak NG produced no audio: ${errors.join(' ')}`);
    }
    const { samples, sampleRate } = parseWav(wav);
    return { samples: applyMiiEffect(samples, sampleRate, voice), sampleRate };
}
