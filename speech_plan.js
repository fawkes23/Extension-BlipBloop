/*
 * Decides who says what, and how.
 * "Quoted" text belongs to the character (or persona) whose turn it is, *asterisk* text to the narrator.
 */

const hasWords = text => /[\p{L}\p{N}]/u.test(text);

/**
 * Text with no marks follows the message's style: next to quotes it is narration,
 * and in a message without any quotes it is the character talking.
 * @returns {{speaker: 'character'|'narrator', text: string}[]}
 */
export function splitSpeakers(message) {
    const text = message
        .replace(/```[\s\S]*?(```|$)/g, ' ')
        .replace(/[“”„«»]/g, '"');
    const parts = [];
    let hasQuotes = false;
    for (const line of text.split(/\n+/)) {
        let quoted = false;
        let starred = false;
        let buffer = '';
        const flush = () => {
            const kind = quoted ? 'quote' : starred ? 'star' : 'plain';
            if (hasWords(buffer)) parts.push({ kind, text: buffer });
            buffer = '';
        };
        for (let i = 0; i < line.length; i++) {
            const char = line[i];
            // An unopened quote mark after a digit means inches
            if (char === '"' && !(/\d/.test(line[i - 1] ?? '') && !quoted)) {
                flush();
                quoted = !quoted;
                hasQuotes = true;
            } else if (char === '*') {
                let stars = 1;
                while (line[i + 1] === '*') { stars++; i++; }
                // Inside quotes, or doubled, asterisks only mean emphasis
                if (quoted || stars === 2) continue;
                const opens = !starred && /\S/.test(line[i + 1] ?? '') && line.indexOf('*', i + 1) > 0;
                if (starred || opens) {
                    flush();
                    starred = !starred;
                }
            } else {
                buffer += char;
            }
        }
        flush();
    }

    const segments = [];
    for (const { kind, text: raw } of parts) {
        const clean = raw.replace(/[_~`#]+/g, '').replace(/\s+/g, ' ').trim();
        const speaker = kind === 'quote' || (kind === 'plain' && !hasQuotes) ? 'character' : 'narrator';
        const last = segments[segments.length - 1];
        if (last?.speaker === speaker) last.text += ' ' + clean;
        else segments.push({ speaker, text: clean });
    }
    return segments;
}

/** How far each feeling moves the voice_fx.js sliders at full strength. */
export const emotionShifts = {
    neutral: {},
    joy: { pitch: 9, speed: 7, melody: 16, bounce: 18, warmth: 4 },
    love: { pitch: 2, speed: -8, melody: 6, warmth: 18, breath: 14 },
    sadness: { pitch: -8, speed: -14, melody: -18, bounce: -20, warmth: 8, breath: 10 },
    anger: { pitch: -5, speed: 9, melody: 20, bounce: -20, warmth: -20 },
    fear: { pitch: 12, speed: 14, melody: 8, warmth: -6, breath: 20 },
    surprise: { pitch: 14, speed: 6, melody: 24, bounce: 8 },
    disgust: { pitch: -7, speed: -7, melody: 10, bounce: -12, warmth: -12 },
};

/**
 * Colour a voice with a detected feeling. The character's own sliders stay the starting point.
 * @param {object} voice voice_fx.js settings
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
