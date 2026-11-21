// Unit tests for src/utils/descriptor_json.js.
//
// The descriptor serialization (deep copy with GPU objects reduced to
// { __id, __class }, then JSON.stringify) moved out of webgpu_inspector.js into
// this module. The panel and the local capture store parse these strings, so
// they must not change: these tests compare the module against a frozen copy of
// the original inspector code on representative descriptors and on the edge
// cases its rules produce.
//
// Run with: node --test "test/unit/*.test.js"

import { test } from "node:test";
import assert from "node:assert/strict";
import { stringifyDescriptor } from "../../src/utils/descriptor_json.js";

// The original WebGPUInspector._duplicateObject/_duplicateArray (replaceGpuObjects = true).
function refIsPrimitive(obj) {
  return !obj || obj.constructor === String || obj.constructor === Number || obj.constructor === Boolean;
}
function refIsTypedArray(obj) {
  return !!obj && (obj instanceof ArrayBuffer || ArrayBuffer.isView(obj));
}
function refIsArray(obj) {
  return obj && obj.constructor === Array;
}
function referenceDuplicateArray(array) {
  const newArray = new Array(array.length);
  for (let i = 0, l = array.length; i < l; ++i) {
    const x = array[i];
    if (refIsPrimitive(x)) {
      newArray[i] = x;
    } else if (x.__id !== undefined) {
      newArray[i] = { __id: x.__id, __class: x.constructor.name };
    } else if (refIsTypedArray(x)) {
      newArray[i] = x;
    } else if (refIsArray(x)) {
      newArray[i] = referenceDuplicateArray(x);
    } else if (x instanceof Object) {
      newArray[i] = referenceDuplicateObject(x);
    } else {
      newArray[i] = x;
    }
  }
  return newArray;
}
function referenceDuplicateObject(object) {
  const obj = {};
  for (const key in object) {
    if (key.startsWith("_")) {
      continue;
    }
    const x = object[key];
    if (x === undefined) {
      continue;
    }
    if (refIsPrimitive(x)) {
      obj[key] = x;
    } else if (x.__id !== undefined) {
      obj[key] = { __id: x.__id, __class: x.constructor.name };
    } else if (x.label !== undefined) {
      obj[key] = x;
    } else if (refIsTypedArray(x)) {
      obj[key] = x;
    } else if (refIsArray(x)) {
      obj[key] = referenceDuplicateArray(x);
    } else if (x instanceof Object) {
      obj[key] = referenceDuplicateObject(x);
    } else {
      obj[key] = x;
    }
  }
  return obj;
}

// Stand-ins for wrapped GPU objects: the inspector gives each a non-enumerable __id.
let nextId = 1;
function gpu(className, props) {
  const C = { [className]: class {} }[className];
  const o = new C();
  Object.defineProperty(o, "__id", { value: nextId++, enumerable: false, writable: true });
  Object.assign(o, props ?? {});
  return o;
}

function reference(descriptor) {
  return JSON.stringify(referenceDuplicateObject(descriptor));
}

function check(descriptor) {
  assert.equal(stringifyDescriptor(descriptor), reference(descriptor));
}

const device = gpu("GPUDevice");
const buffer = gpu("GPUBuffer", { label: "uniforms" });
const texture = gpu("GPUTexture");
const view = gpu("GPUTextureView");
const sampler = gpu("GPUSampler");
const layout = gpu("GPUBindGroupLayout");
const module = gpu("GPUShaderModule");
const pipelineLayout = gpu("GPUPipelineLayout");

test("bind group", () => {
  check({
    label: "material",
    layout,
    entries: [
      { binding: 0, resource: { buffer, offset: 256, size: 64 } },
      { binding: 1, resource: view },
      { binding: 2, resource: sampler },
      { binding: 3, resource: buffer },
    ]
  });
});

test("render pipeline", () => {
  check({
    label: "opaque",
    layout: pipelineLayout,
    vertex: {
      module,
      entryPoint: "vs",
      constants: { scale: 2, enabled: true },
      buffers: [
        { arrayStride: 32, stepMode: "vertex", attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x2" },
        ] },
        null,
        undefined,
      ]
    },
    fragment: {
      module,
      targets: [
        null,
        { format: "bgra8unorm", writeMask: 0xF, blend: {
          color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
          alpha: { srcFactor: "one", dstFactor: "zero" } } },
      ]
    },
    primitive: { topology: "triangle-list", cullMode: undefined, frontFace: "ccw" },
    depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less", depthBias: 0 },
    multisample: { count: 4, alphaToCoverageEnabled: false },
  });
  check({ layout: "auto", compute: { module, entryPoint: "main" } });
});

test("textures, buffers, views, samplers, layouts", () => {
  check({ size: [512, 512, 1], format: "rgba8unorm", usage: 0x16, mipLevelCount: 10, viewFormats: ["rgba8unorm-srgb"] });
  check({ size: { width: 4, height: 4 }, format: "depth32float", usage: 16, label: "" });
  check({ size: 1024, usage: 0x48, mappedAtCreation: false, label: "vb" });
  check({ dimension: "2d-array", baseArrayLayer: 1, arrayLayerCount: 2, aspect: "all" });
  check({ magFilter: "linear", minFilter: "linear", mipmapFilter: "nearest", maxAnisotropy: 16, compare: undefined });
  check({ entries: [
    { binding: 0, visibility: 3, buffer: { type: "uniform", hasDynamicOffset: true } },
    { binding: 1, visibility: 2, texture: { sampleType: "float", viewDimension: "2d" } },
    { binding: 2, visibility: 2, sampler: {} },
    { binding: 3, visibility: 4, storageTexture: { access: "write-only", format: "rgba8unorm" } },
  ] });
  check({ bindGroupLayouts: [layout, null, layout] });
  check({ code: "@vertex fn vs() -> @builtin(position) vec4f { return vec4f(); }", label: "shader",
    compilationHints: [{ entryPoint: "vs", layout: pipelineLayout }] });
});

test("device and render bundle descriptors", () => {
  check({ requiredFeatures: ["timestamp-query"], requiredLimits: { maxBindGroups: 4 },
    defaultQueue: { label: "queue" }, features: ["a", "b"], limits: { maxTextureDimension2D: 8192 } });
  check({ colorFormats: ["bgra8unorm"], depthStencilFormat: "depth24plus", sampleCount: 1,
    commands: [
      { method: "setPipeline", args: [{ __id: 4, __class: "GPURenderPipeline" }], result: undefined },
      { method: "setBindGroup", args: [0, { __id: 5, __class: "GPUBindGroup" }, [0, 256]] },
      { method: "draw", args: [3, 1, 0, 0] },
    ] });
});

test("the copy's rules are reproduced exactly", () => {
  // Keys starting with "_" are dropped, but only outside arrays.
  check({ _private: 1, __id_like: 2, visible: 3, nested: { _x: 1, y: 2 }, list: [{ _x: 1, y: 2 }] });
  // A labeled object is kept as-is: its own "_" keys and GPU objects inside it are not rewritten.
  check({ thing: { label: "kept", _hidden: 1, inner: buffer, deeper: { _a: 1 } } });
  // ...but inside an array, a labeled object is copied like any other.
  check({ things: [{ label: "copied", _hidden: 1, inner: buffer }] });
  // GPU objects nested in arrays of arrays.
  check({ grid: [[buffer, texture], [null, 1, "x", true]] });
  // Typed arrays, ArrayBuffers and DataViews are serialized as JSON does.
  check({ data: new Uint32Array([1, 2, 3]), raw: new ArrayBuffer(8), view: new DataView(new ArrayBuffer(4)),
    offsets: [new Float32Array([0.5])] });
  // Falsy values are kept; undefined values are dropped (null in arrays).
  check({ zero: 0, empty: "", no: false, nothing: null, gone: undefined, list: [undefined, 0, null] });
  // Plain objects that carry an __id (already-reduced references) are reduced again.
  check({ ref: { __id: 9, __class: "GPUBuffer" } });
  // Boxed primitives.
  // eslint-disable-next-line no-new-wrappers
  check({ boxed: new Number(3), str: new String("s"), flag: new Boolean(false) });
});

test("class instances, inherited keys, functions and toJSON", () => {
  class Options {
    constructor() {
      this.a = 1;
      this._b = 2;
    }
  }
  const inherited = Object.create({ fromProto: 1 });
  inherited.own = 2;
  const nullProto = Object.create(null);
  nullProto.x = 1;
  nullProto._y = 2;
  class List extends Array {}
  const list = List.from([1, buffer]);
  check({ options: new Options(), inherited, nullProto, list, fn() {}, when: new Date(0),
    withToJSON: { toJSON() { return "replaced"; }, kept: 1 } });
  // The same objects at the top level.
  check(new Options());
  check(inherited);
  check(nullProto);
  check([1, 2]);
  check({ toJSON() { return "x"; }, a: 1 });
});

test("a missing descriptor serializes as an empty object", () => {
  assert.equal(stringifyDescriptor(undefined), "{}");
  assert.equal(stringifyDescriptor(null), "{}");
  assert.equal(stringifyDescriptor(undefined), reference(undefined));
});

test("a descriptor that can't be serialized returns null", () => {
  const original = console.log;
  console.log = () => {};
  try {
    const cyclic = { a: 1 };
    cyclic.self = cyclic;
    assert.equal(stringifyDescriptor(cyclic), null);
    assert.equal(stringifyDescriptor({ big: 1n }), null);
  } finally {
    console.log = original;
  }
});
