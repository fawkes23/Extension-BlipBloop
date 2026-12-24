/*
 * Blip with a voice: the message types itself out exactly as fast as the character says it.
 */

import { messageFormatting, getRequestHeaders, scrollChatToBottom } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { planSpeech, applyEmotion, groupEmotions } from './speech_plan.js';
import { defaultSliders } from './voice_taste.js';
import { followTaste } from './taste_model.js';

export const NARRATOR = '*narrator*';

export const miiVoices = {
    bf_emma: 'Emma (British)', bf_isabella: 'Isabella (British)', bf_lily: 'Lily (British)', bf_alice: 'Alice (British)',
    bm_george: 'George (British)', bm_lewis: 'Lewis (British)', bm_daniel: 'Daniel (British)', bm_fable: 'Fable (British)',
    af_heart: 'Heart (American)', af_bella: 'Bella (American)', af_nicole: 'Nicole (American)', af_sky: 'Sky (American)',
    am_michael: 'Michael (American)', am_puck: 'Puck (American)', am_fenrir: 'Fenrir (American)', am_onyx: 'Onyx (American)',
};

export const defaultMiiVoice = {
    voiceA: 'bf_isabella', voiceB: 'bf_lily', mix: 0, emotion: 60,
    ...defaultSliders,
};

export const defaultNarratorVoice = {
    voiceA: 'bm_george', voiceB: 'bf_emma', mix: 0, emotion: 0,
    ...defaultSliders,
};

/** Little sounds for while a character waits for their next line. Spelled so they are said, not read out as letters. */
const reactionLines = {
    neutral: ['Hmm.', 'Umm.'],
    joy: ['Hee hee!', 'Ha ha ha!'],
    love: ['Aw.', 'Ahh.'],
    sadness: ['Haah.', 'Ohh.'],
    anger: ['Humph!', 'Argh!'],
    fear: ['Eep!', 'Uh oh.'],
    surprise: ['Ooh!', 'Whoa!'],
    disgust: ['Ugh.', 'Bleh.'],
};
const REACT_AFTER = 700; // Shorter waits just sound like a breath
const REACT_AGAIN = 4000; // Doubles each time, so a long wait doesn't become a loop

const EMOTION_TIMEOUT = 1500;
const PAUSE = { same: 0.12, change: 0.3 };

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

//#############################//
//  Voice engine               //
//#############################//

const engines = {
    wasm: { device: 'wasm', dtype: 'q8' },
    webgpu: { device: 'webgpu', dtype: 'fp32' },
};

/**
 * Open the engine in an isolated frame, where the browser allows it to use several processor cores.
 * Works in recent Chrome and Edge on localhost or https; returns null anywhere else.
 */
async function openMultiCore() {
    if (!navigator.serviceWorker || !window.isSecureContext) return null;
    let frame = null;
    try {
        const registration = await navigator.serviceWorker.register(new URL('./engine_sw.js', import.meta.url));
        const script = registration.active ?? registration.waiting ?? registration.installing;
        for (let i = 0; script.state !== 'activated' && i < 50; i++) await wait(100);

        frame = document.createElement('iframe');
        frame.hidden = true;
        frame.src = new URL('./engine.html', import.meta.url).href;
        const opened = new Promise(resolve => {
            const listen = event => {
                if (event.origin !== location.origin || !event.data?.blipEngine) return;
                window.removeEventListener('message', listen);
                resolve({ port: event.ports[0], isolated: event.data.isolated });
            };
            window.addEventListener('message', listen);
            setTimeout(() => { window.removeEventListener('message', listen); resolve(null); }, 5000);
        });
        document.body.append(frame);
        const result = await opened;
        if (result?.isolated) return { link: result.port, close: () => frame.remove() };
    } catch (error) {
        console.debug('<Blip extension> Several cores are not available here', error);
    }
    frame?.remove();
    return null;
}

function openSingleCore() {
    const worker = new Worker(new URL('./mii_worker.js', import.meta.url), { type: 'module' });
    return { link: worker, close: () => worker.terminate() };
}

/** Each helper makes one line at a time. Limited to one core each, two of them share the sentences instead. */
let helpers = [];
let loading = null;
let ready = false;
let onStatus = () => { };

export function setStatusListener(listener) {
    onStatus = listener;
}

class Helper {
    constructor(connection) {
        this.pending = new Map();
        this.nextId = 1;
        this.connection = connection;
        connection.link.onerror = event => this.close(event.message || 'The voice engine could not start');
        connection.link.onmessage = ({ data }) => {
            if (data.fatal) {
                this.close(data.fatal);
                return;
            }
            if (data.progress !== undefined) {
                if (!ready) onStatus(data.progress < 100 ? `Downloading voices… ${data.progress}%` : 'Warming up…');
                return;
            }
            const waiting = this.pending.get(data.id);
            this.pending.delete(data.id);
            if (data.error) waiting?.reject(new Error(data.error));
            else waiting?.resolve(data);
        };
    }

    request(message) {
        return new Promise((resolve, reject) => {
            const id = this.nextId++;
            this.pending.set(id, { resolve, reject });
            this.connection.link.postMessage({ ...message, id });
        });
    }

    close(reason) {
        this.connection.close();
        helpers = helpers.filter(helper => helper !== this);
        for (const { reject } of this.pending.values()) reject(new Error(reason));
        this.pending.clear();
    }
}

function closeHelpers(reason) {
    ready = false;
    loading = null;
    for (const helper of helpers) helper.close(reason);
}

function request(message) {
    if (!helpers.length) return Promise.reject(new Error('The voice engine is not running'));
    return helpers.reduce((a, b) => b.pending.size < a.pending.size ? b : a).request(message);
}

async function start(name) {
    const engine = engines[name] ?? engines.wasm;
    closeHelpers('Voice engine restarted');
    onStatus('Loading voices… (first time downloads them)');
    const multiCore = engine.device === 'wasm' ? await openMultiCore() : null;
    const first = new Helper(multiCore ?? openSingleCore());
    helpers = [first];
    const { multiCore: usesCores } = await first.request({ action: 'load', ...engine });
    console.debug('<Blip extension> Voice engine isolated:', usesCores);

    // The first line is always slow, so get it over with, then measure honestly
    await first.request({ action: 'speak', text: 'Hello.', voice: defaultMiiVoice });
    const began = performance.now();
    const { samples, sampleRate } = await first.request({
        action: 'speak', text: 'Hello there! It is so nice to meet you.', voice: defaultMiiVoice,
    });
    const took = (performance.now() - began) / 1000;
    const lasts = samples.length / sampleRate;
    ready = true;
    onStatus(`Ready. ${lasts.toFixed(1)} s of speech takes ${took.toFixed(1)} s to make${multiCore ? ' using several cores' : ''}`
        + (took > lasts ? ' — slower than talking, so expect pauses.' : '.'));

    const roomy = navigator.hardwareConcurrency >= 4 && (navigator.deviceMemory ?? 8) >= 8;
    if (engine.device === 'wasm' && !multiCore && roomy) {
        const second = new Helper(openSingleCore());
        // Joins once it is loaded; talking doesn't wait for it, or need it
        second.request({ action: 'load', ...engine })
            .then(() => helpers.includes(first) ? helpers.push(second) : second.close('Not needed'))
            .catch(error => second.close(error.message));
    }
}

export function loadVoices({ restart = false } = {}) {
    if (restart) loading = null;
    if (!loading) {
        const attempt = start(extension_settings.blip.miiDevice).catch(error => {
            if (loading === attempt) {
                closeHelpers(error.message);
                onStatus(`Voices could not load: ${error.message}`);
            }
            throw error;
        });
        loading = attempt;
    }
    return loading;
}

//#############################//
//  Feelings                   //
//#############################//

let emotionWarned = false;

async function detectEmotion(text) {
    try {
        const response = await Promise.race([
            fetch('/api/extra/classify', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ text }),
            }),
            // Still downloading or busy: talk calmly instead of keeping everyone waiting
            wait(EMOTION_TIMEOUT).then(() => null),
        ]);
        if (!response) return null;
        if (!response.ok) throw new Error(`status ${response.status}`);
        return groupEmotions((await response.json()).classification);
    } catch (error) {
        if (!emotionWarned) console.warn('<Blip extension> Emotion detection is unavailable, voices stay neutral', error);
        emotionWarned = true;
        return null;
    }
}

let linesInProgress = 0;

let taste = null;

/** Steer every voice towards what the listener likes; null leaves the sliders alone. */
export function setTaste(model) {
    taste = model;
    reactions.clear(); // They were made with the old taste
}

async function render(text, voice) {
    const { samples, sampleRate } = await request({ action: 'speak', text, voice });
    const buffer = audioContext().createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples, 0);
    return buffer;
}

async function makeSound(text, context, voice, onMood = () => { }) {
    voice = followTaste(voice, taste);
    linesInProgress++;
    try {
        const emotion = voice.emotion > 0 ? await detectEmotion(context) : null;
        if (emotion) onMood(emotion.label);
        const buffer = await render(text, emotion ? applyEmotion(voice, emotion, voice.emotion) : voice);
        return { buffer, emotion };
    } finally {
        linesInProgress--;
    }
}

//#############################//
//  Reactions                  //
//#############################//

const reactions = new Map(); // One set of sounds per voice, made in spare moments
let reactionWork = Promise.resolve();

/** Prepare giggles, sighs and grunts for a voice, always letting real lines go first. */
export function prepareReactions(name) {
    const settings = extension_settings.blip.voiceMap[name] ?? extension_settings.blip.voiceMap['default'];
    if (!ready || settings?.audioOrigin !== 'mii' || extension_settings.blip.miiReactions === false) return;
    const voice = settings.audioSettings;
    const key = JSON.stringify(voice);
    if (reactions.has(key)) return;
    const sounds = {};
    reactions.set(key, sounds);
    if (reactions.size > 8) reactions.delete(reactions.keys().next().value);
    reactionWork = reactionWork.then(async () => {
        // One of each mood first, so there is something fitting as soon as possible
        for (const take of [0, 1]) {
            for (const [mood, lines] of Object.entries(reactionLines)) {
                while (linesInProgress) await wait(200);
                if (reactions.get(key) !== sounds) return;
                const shaped = applyEmotion(followTaste(voice, taste), { label: mood, score: 1 }, voice.emotion);
                (sounds[mood] ??= []).push(await render(lines[take], shaped));
            }
        }
    }).catch(error => {
        reactions.delete(key);
        console.warn('<Blip extension> Could not prepare reactions', error);
    });
}

let lastReaction = null;

function pickReaction(name, mood) {
    const { voiceMap, miiReactions } = extension_settings.blip;
    const settings = voiceMap[name] ?? voiceMap['default'];
    if (miiReactions === false || !settings) return null;
    const sounds = reactions.get(JSON.stringify(settings.audioSettings))?.[mood] ?? [];
    const fresh = sounds.filter(sound => sound !== lastReaction);
    const pool = fresh.length ? fresh : sounds;
    lastReaction = pool[Math.floor(Math.random() * pool.length)] ?? null;
    return lastReaction;
}

//#############################//
//  Playing and typing         //
//#############################//

let context = null;
const playing = new Set();

function audioContext() {
    context ??= new AudioContext();
    if (context.state === 'suspended') context.resume();
    return context;
}

function play(buffer, volume) {
    const audio = audioContext();
    const source = audio.createBufferSource();
    const gain = audio.createGain();
    gain.gain.value = volume;
    source.buffer = buffer;
    source.connect(gain).connect(audio.destination);
    source.start();
    playing.add(source);
    source.onended = () => playing.delete(source);
}

/** One message being acted out. */
class Performance {
    constructor(messageId, name, isUser, skipBefore) {
        Object.assign(this, { messageId, name, isUser });
        this.chunks = [];
        this.shown = skipBefore;
        this.skipBefore = skipBefore;
        this.planned = 0;
        this.text = '';
        this.complete = false;
        this.stopped = false;
        this.mood = 'neutral';
        this.wake = () => { };
        this.message = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
        this.reveal = document.createElement('div');
        this.reveal.className = 'blip_reveal';
        this.reveal.title = 'Click to show the whole message';
        this.reveal.addEventListener('click', () => stopTalking());
        this.message?.querySelector('.mes_text')?.after(this.reveal);
        this.message?.classList.add('blip_talking');
        this.type(skipBefore);
    }

    update(text, complete) {
        const { voiceMap, onlyQuote, ignoreAsterisk } = extension_settings.blip;
        this.text = text;
        const plan = planSpeech(text, { partial: !complete });
        for (const chunk of plan.slice(this.planned)) {
            if (chunk.end <= this.skipBefore) continue;
            const settings = chunk.speaker === 'narrator'
                ? voiceMap[NARRATOR]
                : voiceMap[this.name] ?? voiceMap['default'];
            const voice = settings?.audioSettings ?? defaultNarratorVoice;
            chunk.volume = (settings?.audioVolume ?? 100) / 100;
            chunk.typing = settings?.textSpeed ?? 10;
            const silent = (onlyQuote && chunk.kind !== 'quote') || (ignoreAsterisk && chunk.kind === 'star');
            chunk.sound = silent ? null : makeSound(chunk.text, chunk.context, voice, mood => {
                chunk.mood = mood; // Known before the voice is ready, so a reaction can already fit it
            }).catch(error => {
                console.error('<Blip extension> Could not voice a line', error);
                return null;
            });
            this.chunks.push(chunk);
        }
        this.planned = Math.max(this.planned, plan.length);
        this.complete ||= complete;
        this.wake();
    }

    /** Show the message up to a position, closing any open quote or asterisk so it is styled properly. */
    type(position) {
        this.shown = Math.max(this.shown, Math.round(position));
        if (this.shown === this.drawn) return;
        this.drawn = this.shown;
        let text = this.text.slice(0, this.shown);
        for (const mark of ['*', '"']) {
            if (text.split(mark).length % 2 === 0) text = text.trimEnd() + mark;
        }
        this.reveal.innerHTML = text.trim() ? messageFormatting(text, this.name, false, this.isUser, this.messageId) : '…';
        if (extension_settings.blip.autoScrollChatToAnimation) scrollChatToBottom();
    }

    async typeOver(end, seconds) {
        const from = this.shown;
        const began = performance.now();
        while (!this.stopped) {
            const progress = seconds > 0 ? Math.min(1, (performance.now() - began) / 1000 / seconds) : 1;
            this.type(from + (end - from) * progress);
            if (progress >= 1) return;
            await wait(30);
        }
    }

    /** Wait for something, letting the character giggle, sigh or grumble if it takes a while. */
    async waitFor(promise, index) {
        let done = false;
        promise.then(() => { done = true; });
        let patience = REACT_AFTER;
        let again = REACT_AGAIN;
        while (!done && !this.stopped) {
            await Promise.race([promise, wait(patience)]);
            if (done || this.stopped) break;
            this.mood = this.chunks[index]?.mood ?? this.mood;
            const sound = pickReaction(this.name, this.mood);
            const { audioMuted, audioVolume, voiceMap } = extension_settings.blip;
            if (sound && !audioMuted) {
                const volume = ((voiceMap[this.name] ?? voiceMap['default'])?.audioVolume ?? 100) / 100;
                play(sound, volume * audioVolume / 100);
                await wait(sound.duration * 1000 + 150); // Finish the giggle before talking
            }
            patience = again;
            again *= 2;
        }
        return promise;
    }

    async run() {
        let previous = null;
        for (let i = 0; !this.stopped; i++) {
            while (!this.stopped && i >= this.chunks.length && !this.complete) {
                await this.waitFor(new Promise(resolve => { this.wake = resolve; }), i);
            }
            const chunk = this.chunks[i];
            if (this.stopped || !chunk) break;
            const sound = await this.waitFor(Promise.resolve(chunk.sound), i);
            this.mood = chunk.mood ?? this.mood;
            if (this.stopped) break;
            if (previous) await wait(1000 * (previous === chunk.speaker ? PAUSE.same : PAUSE.change));
            if (this.stopped) break;
            previous = chunk.speaker;
            const { audioMuted, audioVolume } = extension_settings.blip;
            if (sound && !audioMuted) play(sound.buffer, chunk.volume * audioVolume / 100);
            await this.typeOver(chunk.end, sound ? sound.buffer.duration : (chunk.end - this.shown) * chunk.typing / 1000);
        }
        this.close();
    }

    close() {
        this.stopped = true;
        this.wake();
        this.reveal.remove();
        this.message?.classList.remove('blip_talking');
    }
}

let performances = [];
let stage = Promise.resolve();
let skipRest = false; // The user cut this message short, so ignore the rest of it as it arrives
let continueFrom = null;

function perform(messageId, name, isUser) {
    const skipBefore = continueFrom?.messageId === messageId ? continueFrom.length : 0;
    const performance = new Performance(messageId, name, isUser, skipBefore);
    performances.push(performance);
    prepareReactions(name);
    // Group members take turns
    stage = stage.then(() => performance.run()).catch(error => {
        console.error('<Blip extension>', error);
        performance.close();
    }).finally(() => {
        performances = performances.filter(item => item !== performance);
    });
    return performance;
}

/** Feed a message to the stage, whether whole or still arriving. */
export function talk(messageId, name, isUser, text, complete) {
    const current = performances.find(item => item.messageId === messageId && !item.stopped && !item.complete);
    if (!current && (skipRest || extension_settings.blip.audioMuted || !text.trim())) return;
    if (!ready) {
        // Never hide a message behind a voice that isn't there yet
        loadVoices().catch(() => { });
        return;
    }
    (current ?? perform(messageId, name, isUser)).update(text, complete);
}

export function stopTalking({ skip = true } = {}) {
    skipRest = skip;
    for (const source of playing) source.stop();
    for (const performance of performances) performance.close();
}

/** Called when a new reply starts. */
export function newReply(type, lastMessageId, lastMessage) {
    if (['swipe', 'regenerate'].includes(type)) stopTalking({ skip: false });
    skipRest = false;
    continueFrom = type === 'continue' ? { messageId: lastMessageId, length: lastMessage.length } : null;
}

export async function previewVoice(voice, volume, text) {
    stopTalking({ skip: false });
    audioContext(); // Must happen during the click, or browsers block the sound
    await loadVoices();
    const { buffer, emotion } = await makeSound(text, text, voice);
    play(buffer, volume);
    return emotion;
}

/** Play exactly these sliders, so a rating is about what was really heard. */
export async function auditionVoice(voice, volume, text) {
    stopTalking({ skip: false });
    audioContext();
    await loadVoices();
    play(await render(text, voice), volume);
}
