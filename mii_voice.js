/*
 * Mii-style speech: eSpeak NG (WebAssembly) followed by a small "toy robot" effect chain.
 * No SillyTavern or DOM dependencies, so it also runs in Node for tuning.
 */

import ESpeakNg from './vendor/espeak-ng/espeak-ng.js';

const VARIANT_PATH = '/usr/local/share/espeak-ng-data/voices/!v/mii';

// 'gmw/en' is British English; the plain 'en-gb' name makes eSpeak ignore our custom voice
export const miiAccents = {
    'gmw/en': 'British',
    'en-gb-x-rp': 'British (posh)',
    'en-gb-scotland': 'Scottish',
    'en-us': 'American',
};

/** All sliders are 0-100. */
export const defaultMiiVoice = {
    language: 'gmw/en',
    pitch: 66, // Low to high voice
    speed: 46, // Slow to fast
    depth: 30, // Small, thin body to large, deep body
    tone: 40, // Soft to bright
    melody: 55, // Monotone to expressive
    bounce: 45, // Even to sing-song, word by word
    robot: 0, // Clean to metallic
};

export const miiVoicePresets = {
    'Sweet': {},
    'Tiny': { pitch: 86, speed: 50, depth: 8, tone: 44, melody: 65, bounce: 60 },
    'Bubbly': { pitch: 76, speed: 60, depth: 22, tone: 50, melody: 80, bounce: 80 },
    'Sleepy': { pitch: 56, speed: 22, depth: 36, tone: 22, melody: 35, bounce: 25 },
    'Gentle giant': { pitch: 34, speed: 34, depth: 66, tone: 30, melody: 50, bounce: 45 },
    'Cheeky lad': { pitch: 48, speed: 58, depth: 44, tone: 46, melody: 65, bounce: 65 },
    'Granny': { pitch: 60, speed: 28, depth: 46, tone: 34, melody: 70, bounce: 55 },
    'Toy robot': { pitch: 70, speed: 46, depth: 24, tone: 50, melody: 15, bounce: 50, robot: 40 },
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
        cutoff: curve(voice.tone, 1900, 3800, 8000),
        melody: clamp(voice.melody, 0, 100) / 100,
        bounce: clamp(voice.bounce, 0, 100) / 100,
        robot: clamp(voice.robot, 0, 100) / 100,
    };
}

const escapeXml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Lift and drop neighbouring words so speech skips along instead of droning. */
function addBounce(text, bounce) {
    if (!bounce) return escapeXml(text);
    const pattern = [1, -0.5, 0.45, -0.8];
    let index = 0;
    const words = text.split(/(\s+)/).map(part => {
        if (!/[\p{L}\p{N}]/u.test(part)) return escapeXml(part);
        const shift = Math.round(pattern[index++ % pattern.length] * bounce * 40);
        return `<prosody pitch="${shift < 0 ? '' : '+'}${shift}%">${escapeXml(part)}</prosody>`;
    });
    return words.join('');
}

/** eSpeak voice variant: no natural wobble, scaled vocal tract. */
function buildVariant({ frequency, formantScale, melody }) {
    // Speech averages well above the base pitch, so lower it to keep the slider honest
    const base = frequency / (1.05 + melody * 0.65);
    const top = base * (1 + melody * 0.9);
    const formants = [];
    for (let i = 0; i <= 8; i++) {
        formants.push(`formant ${i} ${Math.round(formantScale * 100)} 100 100`);
    }
    return [
        'language variant',
        'name mii',
        `pitch ${Math.round(base)} ${Math.round(top)}`,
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
    } else if (type === 'allpass') {
        b0 = a2; b1 = -2 * cos; b2 = a0;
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
    let output = biquad(samples, sampleRate, 'highpass', 120, 0.7);

    // Smear each sharp vocal pulse in time: same tone, far less buzz
    for (const frequency of [350, 700, 1300, 2100, 3000, 4200]) {
        output = biquad(output, sampleRate, 'allpass', frequency, 0.8);
    }
    output = biquad(output, sampleRate, 'peaking', 3000, 0.8, -5);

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

    // Even loudness between voices; only the tallest peaks are gently rounded off
    let energy = 0;
    for (const sample of output) energy += sample * sample;
    const gain = energy > 0 ? 0.16 / Math.sqrt(energy / output.length) : 0;
    const knee = 0.6;
    for (let i = 0; i < output.length; i++) {
        const level = Math.abs(output[i] * gain);
        const limited = level <= knee ? level : knee + (0.95 - knee) * Math.tanh((level - knee) / (0.95 - knee));
        output[i] = Math.sign(output[i]) * limited;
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
        arguments: ['-v', `${voice.language}+mii`, '-s', String(voice.wordsPerMinute), '-m', '-w', '/mii.wav', '--', addBounce(text, voice.bounce)],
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
