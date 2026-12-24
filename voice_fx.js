/*
 * Turns one natural voice into many characters.
 * Speech is cut into single vocal pulses which are re-spaced (pitch), resized (body size)
 * and repeated or skipped (speed), so each of those can change without affecting the others.
 */

/** All sliders are 0-100. 50 leaves the voice as it is, except where 0 means "off". */
export const defaultVoiceFx = {
    pitch: 50, // Low to high
    size: 50, // Tiny to giant
    speed: 50, // Slow to fast
    melody: 50, // Monotone to dramatic
    bounce: 0, // Off to sing-song
    warmth: 50, // Crisp to velvety
    breath: 0, // Off to whispery
    robot: 0, // Off to toy robot
};

export const voiceFxPresets = {
    'Natural': {},
    'Velvet': { pitch: 44, size: 56, speed: 40, warmth: 85, breath: 12 },
    'Cosy Mii': { pitch: 60, size: 36, speed: 46, melody: 58, bounce: 30, warmth: 65 },
    'Tiny friend': { pitch: 78, size: 14, speed: 56, melody: 66, bounce: 45, warmth: 55 },
    'Gentle giant': { pitch: 24, size: 86, speed: 34, warmth: 75 },
    'Bedtime whisper': { pitch: 46, size: 50, speed: 30, melody: 38, warmth: 65, breath: 40 },
    'Drama star': { pitch: 56, size: 46, speed: 50, melody: 92, bounce: 35 },
    'Toy robot': { pitch: 60, size: 38, speed: 48, melody: 8, bounce: 40, robot: 70 },
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const slide = (value, low, high) => {
    const t = clamp(value, 0, 100) / 50 - 1;
    return t < 0 ? Math.pow(low, -t) : Math.pow(high, t);
};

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

/**
 * @param {number} rushed how much faster than normal the input was spoken; the result is back at normal pace
 * @returns {Float32Array} a new voice at the same sample rate
 */
export function applyVoiceFx(samples, sampleRate, settings = {}, rushed = 1) {
    const fx = { ...defaultVoiceFx, ...settings };
    const pitchScale = slide(fx.pitch, 0.6, 1.8);
    const bodyScale = slide(fx.size, 1.35, 0.76); // Above 1 is a smaller body
    const speed = slide(fx.speed, 0.65, 1.6) / rushed;
    const melody = clamp(fx.melody, 0, 100) / 50;
    const breath = clamp(fx.breath, 0, 100) / 100;
    const robot = clamp(fx.robot, 0, 100) / 100;

    const track = trackPitch(samples, sampleRate);
    const voiced = Array.from(track).filter(x => x > 0).sort((a, b) => a - b);
    const middle = voiced.length ? voiced[Math.floor(voiced.length / 2)] : 150;
    const pulses = findPulses(samples, sampleRate, track);
    const bounce = bounceTrack(track, clamp(fx.bounce, 0, 100) / 100);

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
            const target = middle * pitchScale * Math.pow(pulse.pitch / middle, melody) * bounce[frame];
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

    // Warmth: fuller lows and softer highs, or the reverse
    const warmth = clamp(fx.warmth, 0, 100) / 50 - 1;
    const low = lowpass(output, sampleRate, 260);
    const mid = lowpass(output, sampleRate, 2800);
    output = output.map((x, i) => x + low[i] * warmth * 0.5 - (x - mid[i]) * warmth * 0.65);

    let energy = 0;
    for (const x of output) energy += x * x;
    const gain = energy > 0 ? 0.1 / Math.sqrt(energy / output.length) : 0;
    const knee = 0.6;
    return output.map(x => {
        const level = Math.abs(x * gain);
        return Math.sign(x) * (level <= knee ? level : knee + 0.35 * Math.tanh((level - knee) / 0.35));
    });
}
