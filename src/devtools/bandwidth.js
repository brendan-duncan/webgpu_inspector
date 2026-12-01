/**
 * The bandwidth model: how many bytes a frame moves between render-target
 * memory and the GPU's working memory, without measuring anything.
 *
 * A render pass loads each attachment whose loadOp is "load" and stores each
 * whose storeOp is "store". On a tile-based GPU (Apple, Mali, Adreno, PowerVR)
 * those are real copies between memory and the tile, once per pass, and for a
 * renderer with many full-screen passes they are often what the frame costs.
 * On an immediate-mode GPU the same numbers are the size of the targets each
 * pass has to read from and write back to memory, which is still what limits
 * a bandwidth-bound pass.
 *
 *   loaded = pixels x bytes per pixel x samples   for each attachment loaded
 *   stored = pixels x bytes per pixel x samples   for each attachment stored
 *          + pixels x bytes per pixel             for each resolve target
 *
 * with color and depth-stencil counted apart (a depth and a stencil aspect
 * each have their own load and store op), plus the bytes the frame's texture
 * copies move. The frame's totals are also given in "full-screen
 * equivalents": one is one load or one store of a target the size and format
 * of the canvas (or of the frame's largest render target when the capture has
 * no canvas), so "38 full-screen equivalents" reads as 38 trips of the screen
 * through memory.
 *
 * DOM-free. render_graph.js attaches attachmentBandwidth / copyBandwidth to
 * each pass; summarizeBandwidth totals a graph's nodes.
 */
import { formatBytes, formatByteSize } from "./capture_model.js";

// A target at least this share of the reference target's pixels is "full-screen".
export const FULL_SCREEN_SHARE = 0.9;

function _mipSize(texture, mip) {
  if (texture.getMipSize) {
    const size = texture.getMipSize(mip);
    return [Math.max(1, size[0] ?? 1), Math.max(1, size[1] ?? 1)];
  }
  return [Math.max(1, (texture.width ?? 1) >> mip), Math.max(1, (texture.height ?? 1) >> mip)];
}

/**
 * What one render pass attachment loads and stores.
 * @param {Object} params
 * @param {"color"|"depthStencil"} params.kind
 * @param {Object} params.attachment - the GPURenderPassColorAttachment or
 *   GPURenderPassDepthStencilAttachment as captured
 * @param {Object} params.texture - the texture the attachment's view is of
 * @param {Object} [params.viewDescriptor]
 * @param {Object} [params.resolveTexture] - the resolve target's texture
 * @param {number} [params.index] - color attachment index
 * @returns {Object} { kind, index, format, width, height, sampleCount,
 *   bytesPerPixel, loadOp, storeOp, resolve, readOnly, loadBytes, storeBytes,
 *   resolveBytes, knownFormat }; a depth-stencil attachment has
 *   depthLoadOp/depthStoreOp/stencilLoadOp/stencilStoreOp for the aspects its
 *   format has, and loadOp/storeOp summarize them ("load" if any aspect loads,
 *   "store" if any stores). storeBytes includes resolveBytes.
 */
export function attachmentBandwidth({ kind, attachment, texture, viewDescriptor, resolveTexture, index }) {
  const mip = viewDescriptor?.baseMipLevel ?? 0;
  const [width, height] = _mipSize(texture, mip);
  const sampleCount = texture.sampleCount ?? 1;
  const format = texture.format ?? "";
  const bytes = formatBytes(format);
  const pixels = width * height;
  const out = {
    kind,
    format,
    width,
    height,
    sampleCount,
    bytesPerPixel: bytes.total,
    loadOp: null,
    storeOp: null,
    resolve: false,
    loadBytes: 0,
    storeBytes: 0,
    resolveBytes: 0,
    knownFormat: bytes.known,
  };
  if (kind === "color") {
    out.index = index ?? 0;
    out.loadOp = attachment.loadOp ?? null;
    out.storeOp = attachment.storeOp ?? null;
    if (attachment.loadOp === "load") {
      out.loadBytes = pixels * bytes.color * sampleCount;
    }
    if (attachment.storeOp !== "discard") {
      out.storeBytes = pixels * bytes.color * sampleCount;
    }
    if (attachment.resolveTarget) {
      out.resolve = true;
      const resolveBytes = formatBytes(resolveTexture?.format ?? format);
      out.resolveBytes = pixels * resolveBytes.color;
      out.storeBytes += out.resolveBytes;
    }
    return out;
  }

  // Depth-stencil: each aspect the format has loads and stores on its own. A
  // read-only aspect is read from memory and never written back.
  const aspects = [];
  if (bytes.depth > 0) {
    const readOnly = !!attachment.depthReadOnly;
    out.depthLoadOp = readOnly ? null : (attachment.depthLoadOp ?? null);
    out.depthStoreOp = readOnly ? null : (attachment.depthStoreOp ?? null);
    aspects.push({ bytes: bytes.depth, readOnly, loadOp: attachment.depthLoadOp, storeOp: attachment.depthStoreOp });
  }
  if (bytes.stencil > 0) {
    const readOnly = !!attachment.stencilReadOnly;
    out.stencilLoadOp = readOnly ? null : (attachment.stencilLoadOp ?? null);
    out.stencilStoreOp = readOnly ? null : (attachment.stencilStoreOp ?? null);
    aspects.push({ bytes: bytes.stencil, readOnly, loadOp: attachment.stencilLoadOp, storeOp: attachment.stencilStoreOp });
  }
  let loads = false;
  let stores = false;
  for (const aspect of aspects) {
    if (aspect.readOnly || aspect.loadOp === "load") {
      loads = true;
      out.loadBytes += pixels * aspect.bytes * sampleCount;
    }
    if (!aspect.readOnly && aspect.storeOp === "store") {
      stores = true;
      out.storeBytes += pixels * aspect.bytes * sampleCount;
    }
  }
  out.readOnly = aspects.length > 0 && aspects.every((a) => a.readOnly);
  out.loadOp = aspects.length ? (loads ? "load" : "clear") : null;
  out.storeOp = aspects.length ? (stores ? "store" : "discard") : null;
  return out;
}

function _extent(value, fill) {
  if (Array.isArray(value)) {
    return [value[0] ?? fill, value[1] ?? fill, value[2] ?? fill];
  }
  if (value && typeof value === "object") {
    return [value.width ?? fill, value.height ?? fill, value.depthOrArrayLayers ?? fill];
  }
  return [fill, fill, fill];
}

/**
 * The bytes a texture copy command moves (read once, written once).
 * copyBufferToBuffer and the other encoder commands return null: they move
 * buffer bytes, not render-target memory.
 * @param {string} method
 * @param {Array} args - the command's arguments as captured
 * @param {(id:number)=>Object} getObject
 * @returns {{bytes:number, width:number, height:number, layers:number, format:string}|null}
 */
export function copyBandwidth(method, args, getObject) {
  let textureRef = null;
  let size = null;
  if (method === "copyTextureToTexture" || method === "copyTextureToBuffer") {
    textureRef = args?.[0];
    size = args?.[2];
  } else if (method === "copyBufferToTexture") {
    textureRef = args?.[1];
    size = args?.[2];
  } else {
    return null;
  }
  const texture = getObject(textureRef?.texture?.__id);
  if (!texture) {
    return null;
  }
  const [mw, mh] = _mipSize(texture, textureRef.mipLevel ?? 0);
  const [width, height, layers] = _extent(size, 1);
  const w = Math.min(width, mw) || mw;
  const h = Math.min(height, mh) || mh;
  const bytes = formatBytes(texture.format);
  return { bytes: w * h * Math.max(1, layers) * bytes.total, width: w, height: h, layers: Math.max(1, layers), format: texture.format ?? "" };
}

/** A node's attachments summed: { loadBytes, storeBytes, resolveBytes, color, depthStencil }. */
export function sumAttachments(attachments) {
  const out = {
    loadBytes: 0,
    storeBytes: 0,
    resolveBytes: 0,
    color: { loadBytes: 0, storeBytes: 0 },
    depthStencil: { loadBytes: 0, storeBytes: 0 },
  };
  for (const a of attachments ?? []) {
    out.loadBytes += a.loadBytes;
    out.storeBytes += a.storeBytes;
    out.resolveBytes += a.resolveBytes;
    const part = a.kind === "color" ? out.color : out.depthStencil;
    part.loadBytes += a.loadBytes;
    part.storeBytes += a.storeBytes;
  }
  return out;
}

/** The size a render node rasterizes at: its first attachment's. */
export function nodeTarget(node) {
  const a = node?.attachments?.[0];
  return a ? { width: a.width, height: a.height, sampleCount: a.sampleCount } : null;
}

/**
 * The reference target full-screen equivalents are measured against: the
 * canvas, or the frame's largest color target (largest depth target if it
 * renders no color at all).
 * @returns {{width:number, height:number, bytesPerPixel:number, format:string,
 *   source:"canvas"|"largest target"}|null}
 */
export function referenceTarget(nodes, canvas) {
  if (canvas && canvas.width > 0 && canvas.height > 0) {
    const bpp = formatBytes(canvas.format).total || 4;
    return { width: canvas.width, height: canvas.height, bytesPerPixel: bpp, format: canvas.format ?? "", source: "canvas" };
  }
  let best = null;
  let bestRank = -1;
  for (const node of nodes) {
    for (const a of node.attachments ?? []) {
      // Any color target outranks any depth target.
      const rank = a.width * a.height + (a.kind === "color" ? 1e15 : 0);
      if (rank > bestRank) {
        bestRank = rank;
        best = a;
      }
    }
  }
  if (!best) {
    return null;
  }
  return { width: best.width, height: best.height, bytesPerPixel: best.bytesPerPixel || 4, format: best.format, source: "largest target" };
}

/**
 * The frame's bandwidth, from a render graph's nodes (each render node's
 * `attachments`, each transfer node's `copyBytes`).
 * @param {Object[]} nodes
 * @param {{canvas?:Object}} [options] - canvas from captureCanvas()
 * @returns {Object} { loadBytes, storeBytes, resolveBytes, copyBytes,
 *   totalBytes, color, depthStencil, reference, fullScreenEquivalents,
 *   fullScreenPasses, passes, unknownFormats } — totalBytes counts a copy
 *   twice (read and written); passes is every node that moves bytes, largest
 *   first, as { node, loadBytes, storeBytes, copyBytes, bytes }.
 */
export function summarizeBandwidth(nodes, options = {}) {
  const out = {
    loadBytes: 0,
    storeBytes: 0,
    resolveBytes: 0,
    copyBytes: 0,
    totalBytes: 0,
    color: { loadBytes: 0, storeBytes: 0 },
    depthStencil: { loadBytes: 0, storeBytes: 0 },
    reference: referenceTarget(nodes, options.canvas),
    fullScreenEquivalents: null,
    fullScreenPasses: { count: 0, passes: [] },
    passes: [],
    unknownFormats: [],
  };
  const unknown = new Set();
  const referencePixels = out.reference ? out.reference.width * out.reference.height : 0;
  for (const node of nodes) {
    let load = 0;
    let store = 0;
    let copy = 0;
    if (node.kind === "render") {
      const sum = sumAttachments(node.attachments);
      load = sum.loadBytes;
      store = sum.storeBytes;
      out.resolveBytes += sum.resolveBytes;
      out.color.loadBytes += sum.color.loadBytes;
      out.color.storeBytes += sum.color.storeBytes;
      out.depthStencil.loadBytes += sum.depthStencil.loadBytes;
      out.depthStencil.storeBytes += sum.depthStencil.storeBytes;
      for (const a of node.attachments ?? []) {
        if (!a.knownFormat && a.format) {
          unknown.add(a.format);
        }
      }
      const target = nodeTarget(node);
      if (target && referencePixels > 0 && target.width * target.height >= FULL_SCREEN_SHARE * referencePixels) {
        out.fullScreenPasses.count++;
        out.fullScreenPasses.passes.push({ node, width: target.width, height: target.height });
      }
    } else if (node.kind === "transfer") {
      copy = node.copyBytes ?? 0;
    }
    out.loadBytes += load;
    out.storeBytes += store;
    out.copyBytes += copy;
    const bytes = load + store + 2 * copy;
    if (bytes > 0) {
      out.passes.push({ node, loadBytes: load, storeBytes: store, copyBytes: copy, bytes });
    }
  }
  out.totalBytes = out.loadBytes + out.storeBytes + 2 * out.copyBytes;
  out.passes.sort((a, b) => b.bytes - a.bytes);
  out.unknownFormats = [...unknown];
  if (out.reference) {
    const one = out.reference.width * out.reference.height * out.reference.bytesPerPixel;
    const fse = (bytes) => Math.round(bytes / one * 100) / 100;
    out.fullScreenEquivalents = {
      load: fse(out.loadBytes),
      store: fse(out.storeBytes),
      copy: fse(2 * out.copyBytes),
      total: fse(out.totalBytes),
    };
  }
  return out;
}

/** "loads 12.0 MB, stores 24.0 MB", for tooltips and messages. */
export function describeBandwidth({ loadBytes = 0, storeBytes = 0, copyBytes = 0 }) {
  const parts = [];
  if (loadBytes > 0) {
    parts.push(`loads ${formatByteSize(loadBytes)}`);
  }
  if (storeBytes > 0) {
    parts.push(`stores ${formatByteSize(storeBytes)}`);
  }
  if (copyBytes > 0) {
    parts.push(`copies ${formatByteSize(copyBytes)}`);
  }
  return parts.join(", ");
}
