/*
 * Turns one natural voice into many characters.
 * Speech is cut into single vocal pulses which are re-spaced (pitch), resized (body size)
 * and repeated or skipped (speed), so each of those can change without affecting the others.
 */

import { ease } from './voice_taste.js';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
function lowpass(samples, sampleRate, frequency) {
    const output = new Float32Array(samples.length);
    const a = 1 - Math.exp(-2 * Math.PI * frequency / sampleRate);
    let y = 0;
    for (let i = 0; i < samples.length; i++) {
        y += a * (samples[i] - y);
        output[i] = y;
    }
    return output;
}

/** Splits off the lows without shifting them in time, so they can be mixed back in cleanly. */
function lows(samples, sampleRate, frequency) {
    return lowpass(lowpass(samples, sampleRate, frequency).reverse(), sampleRate, frequency).reverse();
}

/** Second-order Butterworth filter. */
function butterworth(samples, sampleRate, type, frequency) {
    const w = 2 * Math.PI * frequency / sampleRate;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) * Math.SQRT1_2;
    const b1 = type === 'low' ? 1 - cos : -(1 + cos);
    const b0 = Math.abs(b1) / 2;
    const output = new Float32Array(samples.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < samples.length; i++) {
        const x = samples[i];
        const y = (b0 * x + b1 * x1 + b0 * x2 + 2 * cos * y1 - (1 - alpha) * y2) / (1 + alpha);
        x2 = x1; x1 = x; y2 = y1; y1 = y;
        output[i] = y;
    }
    return output;
}

const HOP_SECONDS = 0.01;

/** Pitch every 10 ms, 0 where there is no clear pitch (s, f, silence...). */
export function trackPitch(samples, sampleRate) {
    const step = Math.max(1, Math.floor(sampleRate / 6000));
    const rate = sampleRate / step;
    const smooth = lowpass(lowpass(samples, sampleRate, 900), sampleRate, 900);
    const small = new Float32Array(Math.floor(samples.length / step));
    for (let i = 0; i < small.length; i++) small[i] = smooth[i * step];

    const size = Math.round(rate * 0.03);
    const minLag = Math.floor(rate / 450);
    const maxLag = Math.ceil(rate / 65);
    const frames = Math.ceil(samples.length / sampleRate / HOP_SECONDS);
    const track = new Float32Array(frames);
    const scores = new Float32Array(maxLag + 2);
    for (let frame = 0; frame < frames; frame++) {
        const start = Math.round(frame * HOP_SECONDS * rate - (size + maxLag) / 2);
        if (start < 0 || start + size + maxLag + 1 >= small.length) continue;
        let energy = 0;
        for (let i = 0; i < size; i++) energy += small[start + i] ** 2;
        if (energy / size < 2e-5) continue;
        let best = 0;
        for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
            let sum = 0, other = 0;
            for (let i = 0; i < size; i++) {
                sum += small[start + i] * small[start + i + lag];
                other += small[start + i + lag] ** 2;
            }
            scores[lag] = sum / (Math.sqrt(energy * other) || 1);
            if (lag >= minLag && lag <= maxLag) best = Math.max(best, scores[lag]);
        }
        if (best < 0.6) continue;
        // The first strong peak is the true pitch; later ones are its multiples
        for (let lag = minLag; lag <= maxLag; lag++) {
            const [a, b, c] = [scores[lag - 1], scores[lag], scores[lag + 1]];
            if (b >= best * 0.88 && b >= a && b >= c) {
                const bend = a - 2 * b + c;
                track[frame] = rate / (lag + (bend ? 0.5 * (a - c) / bend : 0));
                break;
            }
        }
    }
    // Remove single-frame mistakes
    return track.map((value, i) => {
        const near = [track[i - 2], track[i - 1], value, track[i + 1], track[i + 2]].filter(x => x > 0).sort((a, b) => a - b);
        return near.length < 3 ? 0 : near[Math.floor(near.length / 2)];
    });
}

/** Mark the centre of every vocal pulse. */
function findPulses(samples, sampleRate, track) {
    const smooth = lowpass(samples, sampleRate, 700);
    const pulses = [];
    let position = 0;
    let wasVoiced = false;
    while (position < samples.length) {
        const pitch = track[Math.floor(position / sampleRate / HOP_SECONDS)] || 0;
        const period = pitch ? sampleRate / pitch : sampleRate * 0.005;
        if (pitch) {
            const reach = Math.round(period * (wasVoiced ? 0.2 : 0.5));
            let best = -Infinity, found = Math.round(position);
            for (let i = Math.max(0, found - reach), end = Math.min(samples.length, found + reach + 1); i < end; i++) {
                if (smooth[i] > best) { best = smooth[i]; found = i; }
            }
            position = Math.max(found, pulses.length ? pulses[pulses.length - 1].position + period * 0.5 : 0);
        }
        pulses.push({ position, period, pitch });
        wasVoiced = pitch > 0;
        position += period;
    }
    return pulses;
}

/** Give each syllable-sized voiced stretch its own little lift or drop. */
function bounceTrack(track, amount) {
    const pattern = [1, -0.6, 0.5, -0.9, 0.7, -0.4];
    const output = new Float32Array(track.length).fill(1);
    if (!amount) return output;
    let note = 0, since = 0;
    let current = 1;
    for (let i = 0; i < track.length; i++) {
        since = track[i] ? since + 1 : 0;
        if (since === 1 || since > 22) {
            current = Math.pow(2, pattern[note++ % pattern.length] * amount * 4 / 12);
            since = 1;
        }
        // Glide between notes so the jumps sound playful, not glitchy
        output[i] = i ? output[i - 1] + (current - output[i - 1]) * 0.22 : current;
    }
    return output;
}

/** No voice may leave the range where speech stays pleasant (Hz). */
const COMFORT = { middle: 175, free: 0.5, limit: 0.75 };

/**
 * @param {object} fx exact settings from tasteVoice()
 * @param {number} rushed how much faster than normal the input was spoken; the result is back at normal pace
 * @returns {Float32Array} a new voice at the same sample rate
 */
export function applyVoiceFx(samples, sampleRate, fx, rushed = 1) {
    const { body: bodyScale, melody, breath, robot } = fx;
    const speed = fx.speed / rushed;

    const track = trackPitch(samples, sampleRate);
    const voiced = Array.from(track).filter(x => x > 0).sort((a, b) => a - b);
    const middle = voiced.length ? voiced[Math.floor(voiced.length / 2)] : 150;
    const goal = COMFORT.middle * Math.exp(ease(Math.log(middle * fx.pitch / COMFORT.middle), COMFORT.free, COMFORT.limit));
    const pulses = findPulses(samples, sampleRate, track);
    const bounce = bounceTrack(track, fx.bounce);

    let output = new Float32Array(Math.ceil(samples.length / speed) + sampleRate / 10 | 0);
    let index = 0;
    for (let time = 0; time * speed < samples.length;) {
        const source = time * speed;
        while (index + 1 < pulses.length
            && Math.abs(pulses[index + 1].position - source) <= Math.abs(pulses[index].position - source)) index++;
        const pulse = pulses[index];
        let period = pulse.period;
        let body = 1;
        let centre = pulse.position;
        if (pulse.pitch) {
            const frame = Math.min(track.length - 1, Math.floor(pulse.position / sampleRate / HOP_SECONDS));
            const target = goal * Math.pow(pulse.pitch / middle, melody) * bounce[frame];
            period = sampleRate / clamp(target, 50, 900);
            body = bodyScale;
        } else {
            // Never repeat hiss exactly, or it turns into a buzz
            centre = source + (Math.random() - 0.5) * sampleRate * 0.003;
            body = Math.sqrt(bodyScale);
        }
        const half = pulse.period / body;
        const gain = Math.min(1.6, period / half);
        for (let i = Math.ceil(-half); i <= half; i++) {
            const to = Math.round(time) + i;
            const from = centre + i * body;
            const whole = Math.floor(from);
            if (to < 0 || to >= output.length || whole < 0 || whole + 1 >= samples.length) continue;
            const value = samples[whole] + (samples[whole + 1] - samples[whole]) * (from - whole);
            output[to] += value * gain * (0.5 + 0.5 * Math.cos(Math.PI * i / half));
        }
        time += period;
    }

    if (breath) {
        // Hiss that follows the loudness of the voice
        const level = lowpass(output.map(Math.abs), sampleRate, 25);
        const noise = new Float32Array(output.length).map(() => Math.random() * 2 - 1);
        const dull = lowpass(noise, sampleRate, 1200);
        const airy = lowpass(noise.map((x, i) => x - dull[i]), sampleRate, 5000);
        output = output.map((x, i) => x * (1 - breath * 0.65) + airy[i] * level[i] * breath * 2.2);
    }

    if (robot) {
        const delay = Math.round(sampleRate * 0.006);
        for (let i = delay; i < output.length; i++) output[i] += output[i - delay] * robot * 0.6;
    }

    // Velvet: fuller lows, softer highs, and nothing sharp above them
    output = butterworth(output, sampleRate, 'high', 70);
    const low = lows(output, sampleRate, 260);
    output = output.map((x, i) => x + low[i] * fx.low);
    const smooth = lows(output, sampleRate, 3000);
    output = output.map((x, i) => x - (x - smooth[i]) * fx.high);
    output = butterworth(output, sampleRate, 'low', fx.cutoff);

    let energy = 0;
    for (const x of output) energy += x * x;
    const gain = energy > 0 ? 0.1 / Math.sqrt(energy / output.length) : 0;
    const knee = 0.6;
    return output.map(x => {
        const level = Math.abs(x * gain);
        return Math.sign(x) * (level <= knee ? level : knee + 0.35 * Math.tanh((level - knee) / 0.35));
    });
}
