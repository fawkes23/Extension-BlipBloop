// Runs the Kokoro voice bundled with SillyTavern off the main thread, so the chat never freezes.
import { applyVoiceFx } from './voice_fx.js';
import { tasteVoice } from './voice_taste.js';
import { boostKokoro } from './kokoro_boost.js';

const SAMPLE_RATE = 24000;
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const SMALL_MODEL_URL = `https://huggingface.co/${MODEL}/resolve/main/onnx/model_quantized.onnx`;

// Kokoro's work grows with how long the speech lasts, so it talks fast and applyVoiceFx() stretches it back
const RUSH = 1.3;

let tts = null;
let runModel = null;
let british = true;
let queue = Promise.resolve();

/** Download the small model, or reuse the copy SillyTavern's own Kokoro voice may have saved. */
async function fetchSmallModel() {
    // The same storage and name that the bundled library uses, so the file is only ever downloaded once
    const storage = await self.caches?.open('transformers-cache').catch(() => null);
    const saved = await storage?.match(SMALL_MODEL_URL);
    if (saved) return new Uint8Array(await saved.arrayBuffer());

    const response = await fetch(SMALL_MODEL_URL);
    if (!response.ok) throw new Error(`Could not download the voices (${response.status})`);
    const total = Number(response.headers.get('content-length')) || 92361116;
    const parts = [];
    let received = 0;
    for (const reader = response.body.getReader(); ;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        received += value.length;
        self.postMessage({ progress: Math.min(99, Math.round(received / total * 100)) });
    }
    const file = new Blob(parts);
    await storage?.put(SMALL_MODEL_URL, new Response(file, { headers: { 'content-length': String(file.size) } }))
        .catch(error => console.warn('<Blip extension> Could not save the voices for next time', error));
    return new Uint8Array(await file.arrayBuffer());
}

/** Hand the library our faster version whenever it asks for the small model, without storing that one. */
async function serveBoostedModel() {
    let model = await fetchSmallModel();
    self.postMessage({ progress: 100 });
    try {
        model = boostKokoro(model);
    } catch (error) {
        console.warn('<Blip extension> Using the voices at normal speed', error);
    }
    const isModel = request => String(request?.url ?? request) === SMALL_MODEL_URL;
    const answer = () => new Response(model, { headers: { 'content-length': String(model.length) } });

    const realFetch = self.fetch;
    self.fetch = (request, options) => isModel(request) ? Promise.resolve(answer()) : realFetch(request, options);
    const realOpen = self.caches?.open;
    if (realOpen) {
        self.caches.open = async name => {
            const storage = await realOpen.call(self.caches, name);
            return {
                match: async (request, options) => isModel(request) ? answer() : storage.match(request, options),
                put: async (request, response) => isModel(request) ? undefined : storage.put(request, response),
            };
        };
    }
    return () => {
        model = null; // Several hundred MB, and the engine has its own copy by now
        self.fetch = realFetch;
        if (realOpen) delete self.caches.open;
    };
}

async function load({ device, dtype }) {
    const finish = dtype === 'q8' ? await serveBoostedModel() : () => { };
    const { KokoroTTS } = await import('../../tts/lib/kokoro.web.js');
    tts = await KokoroTTS.from_pretrained(MODEL, {
        device,
        dtype,
        progress_callback: item => {
            if (item.status === 'progress' && item.file?.endsWith('.onnx')) {
                self.postMessage({ progress: Math.round(item.progress) });
            }
        },
    });
    finish();
    const tokenizer = tts.tokenizer;
    tts.tokenizer = (phonemes, options) => tokenizer(naturalSounds(phonemes, british), options);
    runModel = tts.model;
}

/**
 * Kokoro learned gliding vowels and "ch"/"j" as single symbols, but receives them spelled out in two.
 * Using the symbols it knows makes words come out rounder and more natural.
 */
function naturalSounds(phonemes, british) {
    const pairs = [
        ['eɪ', 'A'], ['aɪ', 'I'], ['ɔɪ', 'Y'], ['aʊ', 'W'], ['əʊ', 'Q'], ['oʊ', british ? 'Q' : 'O'],
        ['dʒ', 'ʤ'], ['tʃ', 'ʧ'], ['ɐ', 'ə'], ...(british ? [['iə', 'ɪə']] : []),
    ];
    return pairs.reduce((text, [from, to]) => text.replaceAll(from, to), phonemes);
}

/** Let Kokoro prepare its inputs for a voice without generating any sound. */
async function prepareInputs(text, voice) {
    let captured;
    british = voice.startsWith('b');
    tts.model = async inputs => {
        captured = inputs;
        return { waveform: { data: new Float32Array(1) } };
    };
    await tts.generate(text, { voice, speed: RUSH });
    return captured;
}

async function speak({ text, voice }) {
    const mix = voice.voiceA === voice.voiceB ? 0 : (voice.mix ?? 0) / 100;
    const inputs = await prepareInputs(text, mix > 0.5 ? voice.voiceB : voice.voiceA);
    if (mix > 0 && mix < 1) {
        const other = await prepareInputs(text, mix > 0.5 ? voice.voiceA : voice.voiceB);
        const amount = mix > 0.5 ? 1 - mix : mix;
        const style = inputs.style.data;
        for (let i = 0; i < style.length; i++) style[i] += (other.style.data[i] - style[i]) * amount;
    }
    const { waveform } = await runModel(inputs);
    return trimSilence(applyVoiceFx(waveform.data, SAMPLE_RATE, tasteVoice(voice), RUSH));
}

/** Kokoro pads each line with silence, which would leave the typing hanging. */
function trimSilence(samples) {
    const loud = x => Math.abs(x) > 0.01;
    let start = samples.findIndex(loud);
    if (start < 0) return samples.slice(0, 1);
    let end = samples.length - 1;
    while (!loud(samples[end])) end--;
    start = Math.max(0, start - SAMPLE_RATE * 0.03);
    return samples.slice(start, end + SAMPLE_RATE * 0.12);
}

self.onmessage = ({ data }) => {
    // One at a time: the model can't share its inputs between two lines
    queue = queue.then(async () => {
        try {
            if (data.action === 'load') {
                await load(data);
                self.postMessage({ id: data.id, multiCore: self.crossOriginIsolated });
            } else {
                const samples = await speak(data);
                self.postMessage({ id: data.id, samples, sampleRate: SAMPLE_RATE }, [samples.buffer]);
            }
        } catch (error) {
            self.postMessage({ id: data.id, error: error?.message ?? String(error) });
        }
    });
};
