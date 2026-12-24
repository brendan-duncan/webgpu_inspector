// WebGPU assigns dynamic offsets in increasing binding-number order, independent
// of the declaration order of either the layout or the bind group.
export function dynamicBindingIndices(entries) {
  const bindings = [];
  for (const entry of entries ?? []) {
    if (entry.buffer?.hasDynamicOffset) bindings.push(Number(entry.binding));
  }
  bindings.sort((a, b) => a - b);
  return new Map(bindings.map((binding, index) => [binding, index]));
}

export function bindingOffset(base, index, offsets) {
  return Number(base ?? 0) + (index === undefined ? 0 : offsets?.[index] ?? 0);
}

// Typed array offsets and sizes are in elements. DataView and raw buffers use bytes.
export function writeBufferBytes(data, offset = 0, size) {
  const stride = data.BYTES_PER_ELEMENT ?? 1;
  const start = offset * stride;
  const length = size === undefined ? data.byteLength - start : size * stride;
  return new Uint8Array(data.buffer ?? data, (data.byteOffset ?? 0) + start, length);
}

// The last few bytes of an unpadded buffer cannot be copied by copyBufferToBuffer.
// Pad the destination only when those bytes actually exist in the source.
export function copyRangeSize(buffer, offset, size) {
  if (offset < 0 || offset % 4 || size <= 0) return 0;
  return Math.max(0, Math.min(Math.ceil(size / 4), Math.floor((buffer.size - offset) / 4)) * 4);
}
