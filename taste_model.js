/*
 * Learns which slider positions someone likes from their ratings, then gently steers voices that way.
 *
 * It is a small logistic model over the sliders, their squares and their pairs, so it can learn both
 * "not too fast" and "high is fine, but only when small". Before any ratings it simply prefers staying
 * near home, and it needs only a few dozen ratings to become useful.
 */

const SLIDERS = ['pitch', 'size', 'speed', 'melody', 'warmth', 'bounce', 'breath', 'robot'];
const HOME = { bounce: 0, breath: 0, robot: 0 };
const FURTHEST = 0.4; // How far a slider may be steered, where 1 is from the middle to the end

export const RATINGS = { love: 1, okay: 0.5, nope: 0 };

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const sigmoid = x => 1 / (1 + Math.exp(-x));

/** Sliders as distances from home: -1 to 1, or 0 to 1 for the extras. */
const toPoint = voice => SLIDERS.map(name => name in HOME ? (voice[name] ?? 0) / 100 : (voice[name] ?? 50) / 50 - 1);

const pairs = SLIDERS.flatMap((_, i) => SLIDERS.slice(i).map((_, j) => [i, i + j]));
const features = x => [1, ...x, ...pairs.map(([i, j]) => x[i] * x[j])];

/** What to believe before hearing anything: home is good, far away is worse. */
const prior = [1.5, ...SLIDERS.map(() => 0), ...pairs.map(([i, j]) => i === j ? -1 : 0)];
const trust = [0.2, ...SLIDERS.map(() => 0.35), ...pairs.map(([i, j]) => i === j ? 0.35 : 0.7)];

/** Solve a small symmetric system (Cholesky). */
function solve(matrix, vector) {
    const n = vector.length;
    const l = matrix.map(row => [...row]);
    const x = [...vector];
    for (let i = 0; i < n; i++) {
        for (let j = 0; j <= i; j++) {
            let sum = l[i][j];
            for (let k = 0; k < j; k++) sum -= l[i][k] * l[j][k];
            l[i][j] = i === j ? Math.sqrt(sum) : sum / l[j][j];
        }
    }
    for (let i = 0; i < n; i++) {
        for (let k = 0; k < i; k++) x[i] -= l[i][k] * x[k];
        x[i] /= l[i][i];
    }
    for (let i = n - 1; i >= 0; i--) {
        for (let k = i + 1; k < n; k++) x[i] -= l[k][i] * x[k];
        x[i] /= l[i][i];
    }
    return x;
}

/**
 * @param {{voice: object, rating: number}[]} ratings rating is 0 to 1, see RATINGS
 * @returns {{weights: number[], count: number}}
 */
export function trainTaste(ratings) {
    let weights = [...prior];
    const rows = ratings.map(({ voice, rating }) => ({ f: features(toPoint(voice)), rating }));
    // Newton's method: a handful of steps reaches the exact best fit
    for (let step = 0; step < 12; step++) {
        const gradient = weights.map((w, i) => trust[i] * (prior[i] - w));
        const curve = weights.map((_, i) => weights.map((_, j) => i === j ? trust[i] : 0));
        for (const { f, rating } of rows) {
            const p = sigmoid(f.reduce((sum, value, i) => sum + value * weights[i], 0));
            const spread = p * (1 - p);
            for (let i = 0; i < f.length; i++) {
                gradient[i] += (rating - p) * f[i];
                for (let j = 0; j < f.length; j++) curve[i][j] += spread * f[i] * f[j];
            }
        }
        const change = solve(curve, gradient);
        weights = weights.map((w, i) => w + clamp(change[i], -2, 2));
    }
    return { weights, count: ratings.length };
}

/** Chance (0 to 1) that this voice will be liked. */
export function predictTaste(voice, model) {
    return sigmoid(features(toPoint(voice)).reduce((sum, value, i) => sum + value * model.weights[i], 0));
}

/** Move a voice towards what is liked, staying close to what the sliders ask for. */
export function followTaste(voice, model) {
    if (!model?.count) return voice;
    const start = toPoint(voice);
    const x = [...start];
    const confidence = model.count / (model.count + 15);
    for (let step = 0; step < 40; step++) {
        const slope = SLIDERS.map((_, i) => model.weights[i + 1]);
        pairs.forEach(([i, j], k) => {
            const w = model.weights[1 + SLIDERS.length + k];
            slope[i] += w * x[j];
            slope[j] += w * x[i];
        });
        for (let i = 0; i < x.length; i++) {
            const name = SLIDERS[i];
            // Extras stay off when they are off
            if (name in HOME && start[i] === 0) continue;
            x[i] += 0.05 * (slope[i] * confidence - 2.5 * (x[i] - start[i]));
            x[i] = clamp(x[i], Math.max(name in HOME ? 0 : -1, start[i] - FURTHEST), Math.min(1, start[i] + FURTHEST));
        }
    }
    const result = { ...voice };
    SLIDERS.forEach((name, i) => { result[name] = name in HOME ? x[i] * 100 : (x[i] + 1) * 50; });
    return result;
}

/** A voice worth asking about: somewhere new, more often in areas the model is unsure of. */
export function suggestVoice(model, random = Math.random) {
    let best = null;
    for (let i = 0; i < 12; i++) {
        const voice = {};
        for (const name of SLIDERS) {
            if (name === 'bounce') voice[name] = Math.round(random() * 80);
            else if (name in HOME) voice[name] = random() < 0.2 ? Math.round(random() * 80) : 0;
            else voice[name] = Math.round(5 + random() * 90);
        }
        const doubt = 1 - Math.abs(predictTaste(voice, model) - 0.5) * 2 + random() * 0.6;
        if (!best || doubt > best.doubt) best = { voice, doubt };
    }
    return best.voice;
}
