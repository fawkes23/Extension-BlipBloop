/*
 * Decides who says what, and how.
 * "Quoted" text belongs to the character (or persona) whose turn it is, *asterisk* text to the narrator.
 */

const SHORT = 30;
const LONG = 220;

const hasWords = text => /[\p{L}\p{N}]/u.test(text);
const blank = text => text.replace(/[^\n]/g, ' ');

/** Cut a message into quoted, starred and unmarked stretches. Positions refer to the original message. */
function markParts(message, partial) {
    // More asterisks may follow, and how many decides what they mean
    if (partial) message = message.replace(/\*+$/, '');
    // Same length as the original, so positions stay valid
    const text = message
        .replace(/```[\s\S]*?(```|$)/g, blank)
        .replace(/[“”„«»]/g, '"');
    const parts = [];
    let hasQuotes = false;
    let safe = 0; // Everything before this can no longer change while the message is still arriving
    let offset = 0;
    for (const line of text.split('\n')) {
        let quoted = false;
        let starred = false;
        let dangling = false; // An asterisk still waiting for its partner
        let start = 0;
        const flush = end => {
            const kind = quoted ? 'quote' : starred ? 'star' : 'plain';
            const raw = line.slice(start, end);
            if (hasWords(raw)) parts.push({ kind, raw, start: offset + start, end: offset + end });
            start = end;
        };
        safe = offset;
        for (let i = 0; i < line.length; i++) {
            // An unopened quote mark after a digit means inches
            if (line[i] === '"' && (quoted || !/\d/.test(line[i - 1] ?? ''))) {
                flush(quoted ? i + 1 : i);
                quoted = !quoted;
                hasQuotes = true;
                if (!quoted && !starred && !dangling) safe = offset + i + 1;
            } else if (line[i] === '*') {
                const first = i;
                while (line[i + 1] === '*') i++;
                // Inside quotes, or doubled, asterisks only mean emphasis
                if (quoted || i - first === 1) continue;
                const mayOpen = !starred && /\S/.test(line[i + 1] ?? '');
                const opens = mayOpen && line.indexOf('*', i + 1) > 0;
                dangling ||= mayOpen && !opens;
                if (starred || opens) {
                    flush(starred ? i + 1 : first);
                    starred = !starred;
                    if (!starred && !dangling) safe = offset + i + 1;
                }
            }
        }
        flush(line.length);
        offset += line.length + 1;
    }
    if (!partial) return { parts, hasQuotes };

    const settled = parts.filter(part => part.end <= safe);
    // Until a quote shows up we can't know whether unmarked text is narration
    const unsure = hasQuotes ? -1 : settled.findIndex(part => part.kind === 'plain');
    return { parts: unsure < 0 ? settled : settled.slice(0, unsure), hasQuotes };
}

/** Sentence-sized pieces: short ones are joined, very long ones cut at a pause. */
function splitSentences(raw) {
    const pieces = [];
    for (let piece of raw.match(/.*?(?<!\b(?:Mr|Mrs|Ms|Dr|St))[.!?…]+["*]*(?=\s|$)|.+$/gs) ?? []) {
        while (piece.length > LONG) {
            const window = piece.slice(0, LONG);
            const pause = Math.max(...[...',;:—'].map(mark => window.lastIndexOf(mark)));
            const cut = (pause > LONG / 3 ? pause : window.lastIndexOf(' ') > 0 ? window.lastIndexOf(' ') : LONG - 1) + 1;
            pieces.push(piece.slice(0, cut));
            piece = piece.slice(cut);
        }
        const last = pieces.length - 1;
        if (last >= 0 && (pieces[last].length < SHORT || !hasWords(piece))) pieces[last] += piece;
        else pieces.push(piece);
    }
    return pieces;
}

const clean = raw => raw.replace(/["*_~`#]+/g, '').replace(/\s+/g, ' ').trim();

/**
 * Text with no marks follows the message's style: next to quotes it is narration,
 * and in a message without any quotes it is the character talking.
 * @param {string} message
 * @param {{partial?: boolean}} options partial: the message is still arriving, only return what is settled
 * @returns {{speaker: 'character'|'narrator', kind: string, text: string, context: string, end: number}[]}
 */
export function planSpeech(message, { partial = false } = {}) {
    const { parts, hasQuotes } = markParts(message, partial);
    const chunks = [];
    for (const { kind, raw, start } of parts) {
        const speaker = kind === 'quote' || (kind === 'plain' && !hasQuotes) ? 'character' : 'narrator';
        let end = start;
        for (const piece of splitSentences(raw)) {
            end += piece.length;
            if (hasWords(piece)) chunks.push({ speaker, kind, text: clean(piece), context: clean(raw), end });
        }
    }
    return chunks;
}

/** How far each feeling moves the sliders at full strength; voice_taste.js keeps the result pleasant. */
export const emotionShifts = {
    neutral: {},
    joy: { pitch: 13, speed: 10, melody: 22, bounce: 25, warmth: 6 },
    love: { pitch: 3, speed: -11, melody: 8, warmth: 25, breath: 20 },
    sadness: { pitch: -11, speed: -20, melody: -25, bounce: -28, warmth: 11, breath: 14 },
    anger: { pitch: -7, speed: 13, melody: 28, bounce: -28, warmth: -28 },
    fear: { pitch: 17, speed: 20, melody: 11, warmth: -8, breath: 28 },
    surprise: { pitch: 20, speed: 8, melody: 34, bounce: 11 },
    disgust: { pitch: -10, speed: -10, melody: 14, bounce: -17, warmth: -17 },
};

/**
 * Colour a voice with a detected feeling. The character's own sliders stay the starting point.
 * @param {object} voice sliders, see voice_taste.js
 * @param {{label: string, score: number}} emotion classifier result
 * @param {number} strength 0-100, set by the user
 */
export function applyEmotion(voice, emotion, strength = 60) {
    const shifts = emotionShifts[emotion?.label?.toLowerCase()];
    // Unsure guesses fade out, so one odd word can't flip the voice
    const confidence = Math.min(1, Math.max(0, ((emotion?.score ?? 0) - 0.4) / 0.4));
    if (!shifts || !confidence) return { ...voice };
    const amount = confidence * strength / 100;
    const result = { ...voice };
    for (const [slider, shift] of Object.entries(shifts)) {
        result[slider] = Math.round(Math.min(100, Math.max(0, (voice[slider] ?? 0) + shift * amount)));
    }
    return result;
}

/** SillyTavern's detector knows 28 feelings; the voices use these seven. */
const emotionGroups = {
    joy: ['joy', 'amusement', 'excitement', 'optimism', 'pride', 'relief', 'approval'],
    love: ['love', 'admiration', 'caring', 'gratitude', 'desire'],
    sadness: ['sadness', 'grief', 'remorse', 'disappointment'],
    anger: ['anger', 'annoyance', 'disapproval'],
    fear: ['fear', 'nervousness', 'embarrassment'],
    surprise: ['surprise', 'realization', 'confusion', 'curiosity'],
    disgust: ['disgust'],
    neutral: ['neutral'],
};

/** Add up related feelings, so "amused, excited, happy" counts as clear joy. */
export function groupEmotions(results) {
    let best = { label: 'neutral', score: 0 };
    for (const [label, members] of Object.entries(emotionGroups)) {
        const score = results.reduce((sum, item) => sum + (members.includes(item.label) ? item.score : 0), 0);
        if (score > best.score) best = { label, score };
    }
    return best;
}
