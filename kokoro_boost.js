/*
 * Makes Kokoro several times faster in browsers without changing how it sounds.
 *
 * About 80% of its time goes into wide convolutions, where every output sample needs one big matrix
 * product per filter tap (up to 11). By the convolution theorem the same result takes about two products
 * per sample in the frequency domain, whatever the filter width. This rewrites the downloaded model that
 * way: whole-number convolutions (slow in browsers) become ordinary ones, and the wide ones become
 * overlap-save FFT convolutions built from plain matrix products.
 */

//#############################//
//  Just enough protobuf       //
//#############################//

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Read a message into [field, value] pairs; nested messages and strings stay as byte views. */
function decode(bytes) {
    const fields = [];
    let at = 0;
    const varint = () => {
        let value = 0, scale = 1, byte;
        do {
            byte = bytes[at++];
            value += (byte & 127) * scale;
            scale *= 128;
        } while (byte & 128);
        return value;
    };
    while (at < bytes.length) {
        const tag = varint();
        const start = at;
        const wire = tag & 7;
        if (wire === 2) {
            const length = varint();
            fields.push([tag >>> 3, bytes.subarray(at, at + length)]);
            at += length;
        } else {
            if (wire === 0) varint();
            else if (wire === 5) at += 4;
            else if (wire === 1) at += 8;
            else throw new Error('Unexpected model format');
            // Numbers are kept exactly as they were written
            fields.push([tag >>> 3, bytes.subarray(start, at), wire]);
        }
    }
    return fields;
}

function varintBytes(value) {
    if (value < 0) {
        const out = [];
        for (let rest = BigInt.asUintN(64, BigInt(value)); ;) {
            const low = Number(rest & 127n);
            rest >>= 7n;
            out.push(rest ? low | 128 : low);
            if (!rest) return out;
        }
    }
    const out = [];
    while (value > 127) {
        out.push(value % 128 | 128);
        value = Math.floor(value / 128);
    }
    out.push(value);
    return out;
}

/** Collects chunks without copying, so a big model is only assembled once. */
class Writer {
    parts = [];
    size = 0;
    raw(bytes) {
        this.parts.push(bytes);
        this.size += bytes.length;
        return this;
    }
    bytes(field, bytes) {
        return this.raw(varintBytes(field * 8 + 2)).raw(varintBytes(bytes.length)).raw(bytes);
    }
    text(field, text) {
        return this.bytes(field, encoder.encode(text));
    }
    int(field, value) {
        return this.raw(varintBytes(field * 8)).raw(varintBytes(value));
    }
    nested(field, writer) {
        this.raw(varintBytes(field * 8 + 2)).raw(varintBytes(writer.size));
        for (const part of writer.parts) this.raw(part);
        return this;
    }
    field([field, value, wire = 2]) {
        return wire === 2 ? this.bytes(field, value) : this.raw(varintBytes(field * 8 + wire)).raw(value);
    }
    finish() {
        const result = new Uint8Array(this.size);
        let at = 0;
        for (const part of this.parts) {
            result.set(part, at);
            at += part.length;
        }
        return result;
    }
}

const readVarints = bytes => {
    const values = [];
    for (let at = 0; at < bytes.length;) {
        let value = 0n, shift = 0n, byte;
        do {
            byte = bytes[at++];
            value |= BigInt(byte & 127) << shift;
            shift += 7n;
        } while (byte & 128);
        values.push(Number(BigInt.asIntN(64, value)));
    }
    return values;
};

//#############################//
//  ONNX pieces                //
//#############################//

const FLOAT = 1, UINT8 = 2, INT8 = 3, INT64 = 7;

function readNode(bytes) {
    const node = { bytes, input: [], output: [], name: '', op: '', attributes: [] };
    for (const [field, value] of decode(bytes)) {
        if (field === 1) node.input.push(decoder.decode(value));
        else if (field === 2) node.output.push(decoder.decode(value));
        else if (field === 3) node.name = decoder.decode(value);
        else if (field === 4) node.op = decoder.decode(value);
        else if (field === 5) node.attributes.push(value);
    }
    return node;
}

function readInts(node, wanted) {
    for (const attribute of node.attributes) {
        const fields = decode(attribute);
        if (decoder.decode(fields.find(([field]) => field === 1)[1]) !== wanted) continue;
        return fields.filter(([field]) => field === 8).flatMap(([, value]) => readVarints(value));
    }
    return [];
}

function readTensor(bytes) {
    const tensor = { dims: [], type: 0, name: '', raw: null };
    for (const [field, value] of decode(bytes)) {
        if (field === 1) tensor.dims.push(...readVarints(value));
        else if (field === 2) tensor.type = readVarints(value)[0];
        else if (field === 8) tensor.name = decoder.decode(value);
        else if (field === 9) tensor.raw = value;
        // Tiny tensors may be stored in a field for their own type instead
        else if (field === 4) tensor.raw = value;
        else if (field === 5) tensor.raw = Uint8Array.from(readVarints(value), x => x & 255);
    }
    return tensor;
}

function values(tensor) {
    if (!tensor?.raw) throw new Error('Unexpected weights in the model');
    if (tensor.type === UINT8) return tensor.raw;
    if (tensor.type === INT8) return new Int8Array(tensor.raw.buffer, tensor.raw.byteOffset, tensor.raw.length);
    if (tensor.type === FLOAT) return new Float32Array(tensor.raw.slice().buffer);
    throw new Error('Unexpected weights in the model');
}

function writeTensor(name, dims, data) {
    const writer = new Writer();
    for (const dim of dims) writer.int(1, dim);
    writer.int(2, data instanceof Float32Array ? FLOAT : INT64).text(8, name);
    return writer.bytes(9, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
}

function writeNode(op, input, output, name, { attributes = [], ints = {}, int = {} } = {}) {
    const writer = new Writer();
    for (const item of input) writer.text(1, item);
    writer.text(2, output).text(3, name).text(4, op);
    for (const attribute of attributes) writer.bytes(5, attribute);
    for (const [key, list] of Object.entries(ints)) {
        const attribute = new Writer().text(1, key);
        for (const value of list) attribute.int(8, value);
        writer.nested(5, attribute.int(20, 7));
    }
    for (const [key, value] of Object.entries(int)) {
        writer.nested(5, new Writer().text(1, key).int(3, value).int(20, 2));
    }
    return { input, output: [output], writer };
}

//#############################//
//  Frequency-domain maths     //
//#############################//

/** Real-valued transforms: complex products are done with three real ones (Karatsuba) instead of four. */
function transforms(length, taps) {
    const useful = length - taps + 1;
    const points = [];
    for (let f = 0; f <= length / 2; f++) {
        if (f === 0 || f === length / 2) points.push([f, 'real']);
        else points.push([f, 'a'], [f, 'b'], [f, 'sum']);
    }
    const forward = new Float32Array(points.length * length);
    const inverse = new Float32Array(useful * points.length);
    points.forEach(([f, kind], p) => {
        for (let n = 0; n < length; n++) {
            const angle = 2 * Math.PI * f * n / length;
            const [re, im] = [Math.cos(angle), -Math.sin(angle)];
            forward[p * length + n] = kind === 'b' ? im : kind === 'sum' ? re + im : re;
        }
        for (let n = 0; n < useful; n++) {
            const angle = 2 * Math.PI * f * n / length;
            const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
            const value = { real: cos, a: 2 * (cos + sin), b: 2 * (sin - cos), sum: -2 * sin }[kind];
            inverse[n * points.length + p] = value / length;
        }
    });
    return { useful, points, forward, inverse };
}

/** Filters [out, in, taps] to one [in, out] matrix per frequency point. */
function transformFilters(weights, channels, taps, length, points) {
    const result = new Float32Array(points.length * channels * channels);
    points.forEach(([f, kind], p) => {
        const wave = Array.from({ length: taps }, (_, j) => {
            const angle = 2 * Math.PI * f * j / length;
            return kind === 'b' ? Math.sin(angle) : kind === 'sum' ? Math.cos(angle) + Math.sin(angle) : Math.cos(angle);
        });
        const base = p * channels * channels;
        for (let out = 0, from = 0; out < channels; out++) {
            for (let into = 0; into < channels; into++) {
                let sum = 0;
                for (let j = 0; j < taps; j++) sum += weights[from++] * wave[j];
                result[base + into * channels + out] = sum;
            }
        }
    });
    return result;
}

//#############################//
//  The rewrite                //
//#############################//

/**
 * @param {Uint8Array} model the quantized Kokoro ONNX file
 * @returns {Uint8Array} an equivalent model that runs faster in browsers
 */
export function boostKokoro(model) {
    const top = decode(model);
    const graph = decode(top.find(([field]) => field === 7)[1]);
    const nodes = graph.filter(([field]) => field === 1).map(([, bytes]) => readNode(bytes));
    const tensors = new Map();
    for (const [field, bytes] of graph) {
        if (field === 5) {
            const tensor = readTensor(bytes);
            tensors.set(tensor.name, { ...tensor, bytes });
        }
    }
    const outputs = graph.filter(([field]) => field === 12)
        .map(([, bytes]) => decoder.decode(decode(bytes).find(([field]) => field === 1)[1]));

    const maker = new Map();
    const users = new Map();
    for (const node of nodes) {
        for (const name of node.output) maker.set(name, node);
        for (const name of node.input) users.set(name, [...(users.get(name) ?? []), node]);
    }
    const only = name => {
        const list = users.get(name) ?? [];
        return list.length === 1 ? list[0] : null;
    };

    const added = new Map(); // New weights and constants, by name
    const constant = (name, dims, data) => {
        if (!added.has(name)) added.set(name, writeTensor(name, dims, data));
        return name;
    };
    const ints = (...list) => constant('boost_i_' + list.join('_').replaceAll('-', 'm'), [list.length], BigInt64Array.from(list, BigInt));

    /** Undo the quantization of one convolution, following the pattern the quantizer always writes. */
    function convolution(node) {
        const source = maker.get(node.input[0]);
        let next = only(node.output[0]);
        let bias = null;
        if (next?.op === 'Add') {
            let step = maker.get(next.input.find(name => name !== node.output[0]));
            while (step && step.op !== 'Div') step = maker.get(step.input[0]);
            bias = tensors.get(step?.input[0]);
            if (!bias) return null;
            next = only(next.output[0]);
        }
        const scale = next?.op === 'Cast' ? only(next.output[0]) : null;
        if (source?.op !== 'DynamicQuantizeLinear' || scale?.op !== 'Mul') return null;
        const scales = maker.get(scale.input.find(name => name !== next.output[0]));
        const weightScale = tensors.get(scales?.input.find(name => tensors.has(name)));
        const packed = tensors.get(node.input[1]);
        if (!weightScale || !packed) return null;

        const quantized = values(packed);
        const zero = node.input[3] ? values(tensors.get(node.input[3])) : [0];
        const factor = values(weightScale);
        const weights = new Float32Array(quantized.length);
        const each = quantized.length / packed.dims[0];
        for (let i = 0; i < weights.length; i++) {
            const channel = Math.floor(i / each);
            weights[i] = (quantized[i] - zero[zero.length > 1 ? channel : 0]) * factor[factor.length > 1 ? channel : 0];
        }
        return { input: source.input[0], output: scale.output[0], last: scale, dims: packed.dims, weights, bias };
    }

    function fftConvolution(node, { input, output, dims: [channels, , taps], weights, bias }) {
        const dilation = readInts(node, 'dilations')[0] ?? 1;
        const length = taps === 11 ? 32 : 16;
        const { useful, points, forward, inverse } = transforms(length, taps);
        const row = dilation * channels;
        const made = [];
        const add = (op, inputs, name, options) => {
            const id = name === output ? output : `${node.name}/boost_${name}`;
            made.push(writeNode(op, inputs, id, `${node.name}/boost_${op}_${made.length}`, options));
            return id;
        };

        const shape = add('Shape', [input], 'shape');
        const time = add('Slice', [shape, ints(2), ints(3)], 'time');
        const frames = add('Div', [add('Add', [time, ints(useful * dilation - 1)], 'up'), ints(useful * dilation)], 'frames');
        // One spare block, so the last frame can borrow its overlap from it
        const blocks = add('Add', [frames, ints(1)], 'blocks');
        const total = add('Mul', [blocks, ints(useful * dilation)], 'total');
        const before = dilation * (taps - 1) / 2;
        const after = add('Sub', [add('Sub', [total, time], 'room'), ints(before)], 'after');
        const pads = add('Concat', [ints(0, 0), ints(before), ints(0, 0), after], 'pads', { int: { axis: 0 } });

        // Time first, so everything after this moves whole rows of memory at once
        let x = add('Pad', [input, pads], 'padded');
        x = add('Transpose', [x], 'rows', { ints: { perm: [0, 2, 1] } });
        x = add('Reshape', [x, add('Concat', [blocks, ints(useful, row)], 'blockshape', { int: { axis: 0 } })], 'blocked');
        const head = add('Slice', [x, ints(0), ints(-1), ints(0)], 'head');
        const overlap = add('Slice', [x, ints(1, 0), ints(2 ** 31, taps - 1), ints(0, 1)], 'overlap');
        x = add('Concat', [head, overlap], 'framed', { int: { axis: 1 } });

        x = add('MatMul', [constant(`boost_forward_${length}_${taps}`, [points.length, length], forward), x], 'spectrum');
        x = add('Transpose', [x], 'bypoint', { ints: { perm: [1, 0, 2] } });
        x = add('Reshape', [x, ints(points.length, -1, channels)], 'points');
        const filters = transformFilters(weights, channels, taps, length, points);
        x = add('MatMul', [x, constant(`${node.name}/boost_filters`, [points.length, channels, channels], filters)], 'product');
        x = add('Reshape', [x, ints(points.length, -1, row)], 'productrows');
        x = add('Transpose', [x], 'byframe', { ints: { perm: [1, 0, 2] } });
        x = add('MatMul', [constant(`boost_inverse_${length}_${taps}`, [useful, points.length], inverse), x], 'samples');

        x = add('Reshape', [x, ints(1, -1, channels)], 'joined');
        x = add('Transpose', [x], 'channels', { ints: { perm: [0, 2, 1] } });
        if (!bias) {
            add('Slice', [x, ints(0), time, ints(2)], output);
        } else {
            x = add('Slice', [x, ints(0), time, ints(2)], 'cut');
            add('Add', [x, constant(`${node.name}/boost_bias`, [1, channels, 1], values(bias))], output);
        }
        return made;
    }

    const replaced = new Map();
    let boosted = 0;
    for (const node of nodes) {
        if (node.op !== 'ConvInteger') continue;
        const plain = convolution(node);
        if (!plain) continue;
        const [out, into, taps] = plain.dims;
        const pads = readInts(node, 'pads');
        const dilation = readInts(node, 'dilations')[0] ?? 1;
        const wide = plain.dims.length === 3 && out === into && out >= 128 && [3, 7, 11].includes(taps)
            && node.name.includes('generator') && pads.length === 2 && pads.every(pad => pad === dilation * (taps - 1) / 2);
        if (wide) {
            replaced.set(plain.last, fftConvolution(node, plain));
            boosted++;
        } else {
            const weights = constant(`${node.name}/boost_weights`, plain.dims, plain.weights);
            const inputs = [plain.input, weights, ...(plain.bias ? [plain.bias.name] : [])];
            replaced.set(plain.last, [writeNode('Conv', inputs, plain.output, `${node.name}/boost`, { attributes: node.attributes })]);
        }
    }
    if (!boosted) throw new Error('This model has nothing to speed up');

    // Keep only what still leads to the output; the old whole-number steps fall away here
    const needed = new Set(outputs);
    const kept = [];
    for (const node of nodes.flatMap(node => replaced.get(node) ?? [node]).reverse()) {
        if (!node.output.some(name => needed.has(name))) continue;
        for (const name of node.input) needed.add(name);
        kept.push(node);
    }
    kept.reverse();

    const newGraph = new Writer();
    for (const node of kept) node.writer ? newGraph.nested(1, node.writer) : newGraph.bytes(1, node.bytes);
    for (const field of graph) {
        // Fields 1 and 5 are rebuilt; 13 describes in-between results that may no longer exist
        if (![1, 5, 13].includes(field[0])) newGraph.field(field);
    }
    for (const tensor of tensors.values()) if (needed.has(tensor.name)) newGraph.bytes(5, tensor.bytes);
    for (const [name, writer] of added) if (needed.has(name)) newGraph.nested(5, writer);

    const result = new Writer();
    for (const field of top) field[0] === 7 ? result.nested(7, newGraph) : result.field(field);
    return result.finish();
}
