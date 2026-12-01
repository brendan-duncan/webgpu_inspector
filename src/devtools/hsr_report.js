/**
 * Hidden-surface removal: what in a pass stops the GPU from skipping fragments
 * that end up hidden.
 *
 * A tile-based deferred renderer (Apple GPUs, PowerVR) sorts a pass's opaque
 * geometry per tile before shading anything, so each pixel is shaded once
 * however the draws were ordered. An immediate-mode GPU gets part of that from
 * early depth testing. Both stop working for a draw whose fragment shader
 *
 *   - can `discard` (alpha testing): whether the fragment exists isn't known
 *     until the shader has run, so it can neither hide what is behind it nor
 *     be skipped up front;
 *   - writes @builtin(frag_depth): its depth isn't known until it has run;
 *   - or whose pipeline uses alpha-to-coverage, which is the same thing done
 *     through the sample mask.
 *
 * Such draws are shaded in full, and on a TBDR they also force the opaque
 * draws submitted before them in the pass to be resolved first. So the order
 * that works is: opaque first, then alpha-tested, then blended.
 *
 * Per render pass this reports the share of draws like that, and three rules:
 *
 *   opaque-after-alpha-test   an opaque draw follows alpha-tested draws in a pass
 *   discard-in-opaque-pass    more than half the draws of a depth-writing pass can discard
 *   bound-never-written       a color attachment no draw in the pass can write
 *                             (writeMask 0 in every pipeline), still loaded or
 *                             cleared, and stored
 *
 * Whether a shader can discard is read from its syntax tree, following calls
 * from the entry point, so a `discard` in a function the entry point never
 * reaches (or in a comment) doesn't count. A shader that fails to parse falls
 * back to a text search.
 *
 * DOM-free.
 */
import { WgslParser, WgslReflect } from "wgsl_reflect/wgsl_reflect.module.js";

const DRAW_METHODS = new Set(["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]);

const DISCARD_SHARE = 0.5;

// module object -> Map(entry point name -> features)
const _featureCache = new WeakMap();

function _moduleCode(module) {
  return module?.code ?? module?.descriptor?.code ?? "";
}

function _regexFeatures(code) {
  // Comments would match too; strip them first.
  const text = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  return { discard: /\bdiscard\b/.test(text), fragDepth: /\bfrag_depth\b/.test(text), method: "text" };
}

function _hasAttribute(node, name) {
  return (node.attributes ?? []).some((a) => a?.name === name);
}

function _astFeatures(module, code, entryPoint) {
  const ast = new WgslParser().parse(code);
  const functions = new Map();
  for (const node of ast) {
    if (node?.astNodeType === "function") {
      functions.set(node.name, node);
    }
  }
  const entry = (entryPoint ? functions.get(entryPoint) : null) ??
    [...functions.values()].find((f) => _hasAttribute(f, "fragment"));
  if (!entry) {
    return null;
  }
  // discard, in the entry point or anything it calls.
  let discard = false;
  const seen = new Set([entry.name]);
  const stack = [entry];
  while (stack.length && !discard) {
    const fn = stack.pop();
    fn.search((node) => {
      const type = node?.astNodeType;
      if (type === "discard") {
        discard = true;
      } else if ((type === "callExpr" || type === "call") && functions.has(node.name) && !seen.has(node.name)) {
        seen.add(node.name);
        stack.push(functions.get(node.name));
      }
    });
  }
  // frag_depth is an output of the entry point: its return value, or a member
  // of the struct it returns. Reflection resolves both.
  let reflection = null;
  try {
    reflection = module?.reflection ?? null;
  } catch (e) {
    reflection = null;
  }
  reflection ??= new WgslReflect(code);
  const info = (reflection.entry?.fragment ?? []).find((f) => f.name === entry.name);
  const fragDepth = (info?.outputs ?? []).some((o) => o.locationType === "builtin" && o.location === "frag_depth");
  return { discard, fragDepth, method: "ast" };
}

/**
 * What a fragment entry point does that defeats early depth testing and
 * hidden-surface removal.
 * @param {Object} module - a captured ShaderModule ({ code } or { descriptor: { code } })
 * @param {string} [entryPoint] - default: the module's @fragment function
 * @returns {{discard:boolean, fragDepth:boolean, method:"ast"|"text"}}
 */
export function fragmentFeatures(module, entryPoint) {
  const code = _moduleCode(module);
  if (!code) {
    return { discard: false, fragDepth: false, method: "text" };
  }
  const key = entryPoint ?? "";
  let cache = module && typeof module === "object" ? _featureCache.get(module) : null;
  if (cache?.code !== code) {
    cache = { code, entries: new Map() };
    if (module && typeof module === "object") {
      _featureCache.set(module, cache);
    }
  }
  let features = cache.entries.get(key);
  if (!features) {
    try {
      features = _astFeatures(module, code, entryPoint);
    } catch (e) {
      features = null;
    }
    features ??= _regexFeatures(code);
    cache.entries.set(key, features);
  }
  return features;
}

function _usesDepth(depthStencil) {
  return !!depthStencil && (!!depthStencil.depthWriteEnabled ||
    (depthStencil.depthCompare !== undefined && depthStencil.depthCompare !== "always"));
}

/**
 * The hidden-surface-removal picture of one render pass.
 * @param {Object} descriptor - the beginRenderPass descriptor
 * @param {Object[]} commands - the pass's commands (after begin, before end)
 * @param {Object} resolver - { getObject, getBundleCommands? }
 * @returns {Object} {
 *   depthWrites,          the pass has a writable depth attachment and a draw that writes it
 *   draws,                draws seen (bundle draws included when their commands are captured)
 *   lateDraws,            draws that can discard, write frag_depth or use alpha-to-coverage
 *   lateShare,            lateDraws / draws
 *   byFeature,            { discard, fragDepth, alphaToCoverage } draw counts
 *   opaqueAfterAlphaTest, opaque depth-writing draws that follow an alpha-tested one
 *   lateCommands,         Set of the late draws' command records
 *   opaqueAfterCommands,  the opaqueAfterAlphaTest draws' command records
 *   neverWritten,         [{ index }] color attachments every draw masks out
 *   textFallback          a shader could not be parsed, so a text search was used
 * }
 */
export function analyzePassHsr(descriptor, commands, resolver) {
  const getObject = (id) => (id === undefined || id === null ? null : resolver.getObject(id));
  const colorCount = (descriptor?.colorAttachments ?? []).length;
  const ds = descriptor?.depthStencilAttachment;
  const out = {
    depthWrites: false,
    draws: 0,
    lateDraws: 0,
    lateShare: 0,
    byFeature: { discard: 0, fragDepth: 0, alphaToCoverage: 0 },
    opaqueAfterAlphaTest: 0,
    lateCommands: new Set(),
    opaqueAfterCommands: [],
    neverWritten: [],
    textFallback: false,
  };
  // Per color attachment: whether any draw can write it; unknown pipelines count as writing.
  const written = new Array(colorCount).fill(false);
  const pipelineCache = new Map();
  const pipelineInfo = (id) => {
    if (pipelineCache.has(id)) {
      return pipelineCache.get(id);
    }
    const d = getObject(id)?.descriptor ?? null;
    let info = null;
    if (d) {
      const features = d.fragment
        ? fragmentFeatures(getObject(d.fragment.module?.__id), d.fragment.entryPoint)
        : { discard: false, fragDepth: false, method: "ast" };
      const targets = d.fragment?.targets ?? [];
      info = {
        discard: features.discard,
        fragDepth: features.fragDepth,
        alphaToCoverage: !!d.multisample?.alphaToCoverageEnabled,
        textFallback: features.method === "text" && !!d.fragment,
        blended: targets.some((t) => t?.blend),
        depthWrite: !!d.depthStencil?.depthWriteEnabled,
        usesDepth: _usesDepth(d.depthStencil),
        masks: targets.map((t) => (t ? (t.writeMask ?? 0xF) : 0)),
        hasFragment: !!d.fragment,
      };
    }
    pipelineCache.set(id, info);
    return info;
  };

  let sawLateDepthDraw = false;
  let unknownDraws = false;
  const draw = (command, pipelineId) => {
    out.draws++;
    const info = pipelineInfo(pipelineId);
    if (!info) {
      unknownDraws = true;
      written.fill(true);
      return;
    }
    for (let i = 0; i < colorCount; ++i) {
      if (info.hasFragment && (info.masks[i] ?? 0xF) !== 0) {
        written[i] = true;
      }
    }
    if (info.textFallback) {
      out.textFallback = true;
    }
    const late = info.discard || info.fragDepth || info.alphaToCoverage;
    if (info.depthWrite) {
      out.depthWrites = true;
    }
    if (late) {
      out.lateDraws++;
      out.lateCommands.add(command);
      if (info.discard) {
        out.byFeature.discard++;
      }
      if (info.fragDepth) {
        out.byFeature.fragDepth++;
      }
      if (info.alphaToCoverage) {
        out.byFeature.alphaToCoverage++;
      }
      if (info.usesDepth) {
        sawLateDepthDraw = true;
      }
    } else if (sawLateDepthDraw && info.depthWrite && !info.blended) {
      out.opaqueAfterAlphaTest++;
      out.opaqueAfterCommands.push(command);
    }
  };

  const walk = (list, state) => {
    for (const command of list) {
      const method = command.method;
      if (method === "setPipeline") {
        state.pipeline = command.args?.[0]?.__id;
      } else if (DRAW_METHODS.has(method)) {
        draw(command, state.pipeline);
      } else if (method === "executeBundles") {
        for (const ref of command.args?.[0] ?? []) {
          const bundle = resolver.getBundleCommands?.(ref?.__id) ?? getObject(ref?.__id)?.commands ?? null;
          if (!bundle) {
            unknownDraws = true;
            written.fill(true);
            continue;
          }
          walk(bundle, { pipeline: undefined });
        }
        // executeBundles clears the pass's state.
        state.pipeline = undefined;
      }
    }
  };
  walk(commands ?? [], { pipeline: undefined });

  const depthWritable = !!ds && !ds.depthReadOnly;
  out.depthWrites = out.depthWrites && depthWritable;
  out.lateShare = out.draws ? out.lateDraws / out.draws : 0;
  if (out.draws > 0 && !unknownDraws) {
    for (let i = 0; i < colorCount; ++i) {
      if (descriptor.colorAttachments[i] && !written[i]) {
        out.neverWritten.push({ index: i });
      }
    }
  }
  return out;
}

/**
 * The hidden-surface-removal findings of one pass.
 * @param {Object} hsr - from analyzePassHsr; hsr.rasterized / hsr.rasterizedLate
 *   (fragment counts from a GPU replay) are used when present
 * @param {string} label - the pass's name
 * @returns {Array<{rule:string, severity:string, title:string, message:string, commands:Object[]}>}
 */
export function hsrFindings(hsr, label) {
  const findings = [];
  if (!hsr) {
    return findings;
  }
  const features = [];
  if (hsr.byFeature.discard) {
    features.push(`${hsr.byFeature.discard} can discard`);
  }
  if (hsr.byFeature.fragDepth) {
    features.push(`${hsr.byFeature.fragDepth} write frag_depth`);
  }
  if (hsr.byFeature.alphaToCoverage) {
    features.push(`${hsr.byFeature.alphaToCoverage} use alpha-to-coverage`);
  }
  const fragmentShare = hsr.rasterized > 0 && hsr.rasterizedLate !== undefined
    ? ` They rasterize ${(hsr.rasterizedLate / hsr.rasterized * 100).toFixed(0)}% of the pass's fragments.`
    : "";
  const fallback = hsr.textFallback ? " (A shader could not be parsed, so its discard was found by text search and may be in unreachable code.)" : "";
  if (hsr.depthWrites && hsr.opaqueAfterAlphaTest > 0) {
    findings.push({
      rule: "opaque-after-alpha-test",
      severity: "medium",
      title: "Opaque after alpha-tested",
      message: `${label}: ${hsr.opaqueAfterAlphaTest} opaque draw(s) come after draws whose fragment shader can discard or write depth (${features.join(", ")}). ` +
        `A fragment that may discard can't hide what is behind it until it has been shaded, so a tile-based GPU has to finish the geometry before it first, and an immediate-mode GPU loses early depth rejection for what follows behind it. Draw the pass's opaque geometry first, then the alpha-tested, then the blended.${fallback}`,
      commands: hsr.opaqueAfterCommands,
    });
  }
  if (hsr.depthWrites && hsr.draws > 0 && hsr.lateShare > DISCARD_SHARE) {
    findings.push({
      rule: "discard-in-opaque-pass",
      severity: "medium",
      title: "Most draws can discard",
      message: `${label}: ${hsr.lateDraws} of ${hsr.draws} draws (${(hsr.lateShare * 100).toFixed(0)}%) in this depth-writing pass use a fragment shader that can discard or write depth (${features.join(", ")}).${fragmentShare} ` +
        `Hidden-surface removal and early depth testing are off for those draws: every fragment they rasterize is shaded. Keep discard out of the shader variant used for opaque materials (a separate pipeline for alpha-tested ones), or lay depth down first in a prepass and draw with depthCompare "equal".${fallback}`,
      commands: [...hsr.lateCommands],
    });
  }
  if (hsr.neverWritten.length) {
    const indices = hsr.neverWritten.map((t) => t.index).join(", ");
    findings.push({
      rule: "bound-never-written",
      severity: "low",
      title: "Attachment never written",
      message: `${label}: color attachment${hsr.neverWritten.length === 1 ? "" : "s"} ${indices} ${hsr.neverWritten.length === 1 ? "is" : "are"} bound, but every draw in the pass uses a pipeline with writeMask 0 for ${hsr.neverWritten.length === 1 ? "it" : "them"}, so nothing can change ${hsr.neverWritten.length === 1 ? "it" : "them"}. ` +
        `The pass still loads or clears ${hsr.neverWritten.length === 1 ? "it" : "them"} and stores ${hsr.neverWritten.length === 1 ? "it" : "them"} again. Leave ${hsr.neverWritten.length === 1 ? "it" : "them"} out of the pass, or at least use storeOp "discard" if the contents aren't needed afterwards.`,
      commands: [],
    });
  }
  return findings;
}
