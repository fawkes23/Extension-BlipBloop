/*
 * The taste behind the sliders.
 *
 * A slider never sets a raw number. The middle is always a voice that is known to sound lovely, and
 * moving away from it steers through voices that belong together: a higher voice also gets a smaller body
 * and softer highs, a slower one gets calmer, and so on. The further out, the harder it is held back.
 */

/** All sliders are 0-100. 50 is home, except bounce, breath and robot, which are extras that start at 0. */
export const defaultSliders = {
    pitch: 50, size: 50, speed: 50, melody: 50, bounce: 0, warmth: 50, breath: 0, robot: 0,
};

/**
 * Where each speaker sounds best. Fitted numerically to four hand-picked recordings: pitch and body are
 * multiples of the natural voice (body above 1 is smaller), low is how much bass is added and high how
 * much is taken off the top.
 */
const homes = {
    bf_emma: { pitch: 1, body: 1, speed: 0.965, low: 0.3, high: 0.2 },
    bm_george: { pitch: 1, body: 1, speed: 0.957, low: 0.3, high: 0.3 },
    bf_isabella: { pitch: 1.12, body: 1.12, speed: 0.899, low: 0.1, high: 0.3 },
    bf_lily: { pitch: 1.24, body: 1.24, speed: 0.901, low: 0, high: 0.4 },
};
const elsewhere = { pitch: 1, body: 1, speed: 0.96, low: 0.25, high: 0.3 };
const CUTOFF = 6500;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const extra = value => clamp(value, 0, 100) / 100;

/** -1 to 1 with fine control near home and longer steps further out. */
function lean(value) {
    const t = clamp(value, 0, 100) / 50 - 1;
    return t * (0.7 + 0.3 * Math.abs(t));
}

/** Position between two extremes on a log scale, so up and down feel equally strong. */
const between = (value, low, high) => {
    const t = lean(value);
    return t < 0 ? -t * Math.log(low) : t * Math.log(high);
};

/** Leaves small values alone and eases large ones towards a limit instead of cutting them off. */
export function ease(value, free, limit) {
    const size = Math.abs(value);
    if (size <= free) return value;
    const room = limit - free;
    return Math.sign(value) * (free + room * Math.tanh((size - free) / room));
}

/**
 * @param {object} voice sliders plus voiceA, voiceB and mix
 * @returns {object} exact settings for applyVoiceFx()
 */
export function tasteVoice(voice = {}) {
    const slider = { ...defaultSliders, ...voice };
    const mix = extra(slider.mix ?? 0);
    const a = homes[slider.voiceA] ?? elsewhere;
    const b = homes[slider.voiceB] ?? elsewhere;
    const blend = key => a[key] * (1 - mix) + b[key] * mix;
    const home = key => Math.exp(Math.log(a[key]) * (1 - mix) + Math.log(b[key]) * mix);

    let pitch = between(slider.pitch, 0.72, 1.42);
    let body = between(slider.size, 1.25, 0.8);
    let pace = between(slider.speed, 0.78, 1.35);
    let melody = Math.exp(between(slider.melody, 0.45, 1.7));
    const bounce = extra(slider.bounce);
    const breath = extra(slider.breath);
    const robot = extra(slider.robot);

    // Pitch and body pull on each other, and may only drift so far apart: beyond that it sounds like a trick
    [pitch, body] = [pitch + body * 0.15, body + pitch * 0.35];
    const gap = pitch - body;
    const correction = (gap - ease(gap, 0.12, 0.26)) / 2;
    pitch -= correction;
    body += correction;

    // Little ones chatter, big ones amble, and whispers take their time
    pace += pitch * 0.12 - breath * 0.08;

    // Lively melody and bounce share one budget of movement; rushing or whispering calms it
    melody *= (1 - breath * 0.25) * (1 - Math.max(0, pace) * 0.3) * (1 - robot * 0.8);
    const spring = bounce * 0.8 / Math.max(1, melody);

    // Small voices need more velvet on top, big ones less at the bottom, fast ones a little more bite
    const small = pitch + body;
    const warmth = lean(slider.warmth);
    const high = blend('high') + warmth * (warmth < 0 ? 0.4 : 0.25) + Math.max(0, small) * 0.4
        - Math.max(0, pace) * 0.3 + (melody - 1) * 0.08;
    const low = blend('low') + warmth * 0.3 + Math.min(0, small) * 0.4;

    return {
        pitch: home('pitch') * Math.exp(pitch),
        body: home('body') * Math.exp(body),
        speed: home('speed') * Math.exp(pace),
        melody,
        bounce: spring,
        low: clamp(low, 0, 0.7),
        high: clamp(high, -0.1, 0.7),
        cutoff: CUTOFF * Math.exp(-Math.max(0, small) * 0.3 - warmth * 0.15),
        breath: breath * 0.6,
        robot: robot * 0.75,
    };
}

/** One click for a whole voice: the four this was all built around. */
export const voicePresets = {
    'Velvet Emma': { voiceA: 'bf_emma', mix: 0 },
    'Velvet George': { voiceA: 'bm_george', mix: 0 },
    'Cosy Isabella': { voiceA: 'bf_isabella', mix: 0 },
    'Little Lily': { voiceA: 'bf_lily', mix: 0 },
};

/** Characters any of the voices can play. */
export const characterPresets = {
    'Tiny friend': { pitch: 72, size: 18, speed: 58, melody: 64, bounce: 40 },
    'Gentle giant': { pitch: 22, size: 84, speed: 36, warmth: 62 },
    'Bedtime whisper': { pitch: 44, speed: 34, melody: 40, warmth: 66, breath: 65 },
    'Bouncy Mii': { pitch: 60, size: 40, speed: 58, melody: 64, bounce: 75 },
    'Drama star': { pitch: 54, melody: 92, bounce: 30 },
    'Toy robot': { pitch: 60, size: 36, melody: 20, bounce: 40, robot: 70 },
};
