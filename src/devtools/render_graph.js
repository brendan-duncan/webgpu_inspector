/**
 * The render graph of a captured frame: the frame's passes as nodes and the
 * resources they read and write as the edges between them.
 *
 * A capture is a flat list of commands, which says what the frame *did* but
 * not what depends on what. The dependencies are there, spread across three
 * places: a render pass's attachments say what it renders to and whether it
 * loads what was there before, the bind groups bound at each draw and dispatch
 * say what it reads, and the copy commands name a source and a destination.
 * Roll those up per pass and the frame becomes a directed graph, which makes it
 * easy to see that a pass writes something nothing reads, that a result is
 * overwritten before it is used, or where the frame's critical path runs.
 *
 * Two things make it a graph and not just "which passes touched texture 12":
 *
 *   Subresources. Texture edges are keyed on the mip level and array layer a
 *   pass actually touched, not on the texture. A bloom chain writes mip N and
 *   reads mip N-1 of one texture; keyed on the texture alone it would collapse
 *   into a single node with a self-loop.
 *
 *   Versions. A pass that loads an attachment and stores it again both reads
 *   and writes the same resource, so a graph over resources has cycles. Each
 *   write instead starts a new *version* of the resource, and edges run from
 *   the version's producer to its readers. Version 0 is what the resource held
 *   on entry to the capture: reads of it come from a previous frame or a pass
 *   outside the captured range, and are reported as external inputs rather
 *   than as edges. queue.writeBuffer / writeTexture start a host version, which
 *   is likewise an input rather than an edge.
 *
 * Passes are ordered as the GPU runs them — command buffers in submit() order
 * — not as they were recorded, since a frame may encode several command
 * encoders and submit them in a different order.
 *
 * This module is deliberately free of DOM dependencies so it can be unit
 * tested; render_graph_view.js renders what it returns.
 */

import { executionOrder, formatByteSize, raiseSeverity } from "./capture_model.js";
import { attachmentBandwidth, copyBandwidth, sumAttachments } from "./bandwidth.js";

// The walk over the capture is in execution order; exported from here too,
// where it used to live.
export { executionOrder };

const DRAW_METHODS = new Set(["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]);
const DISPATCH_METHODS = new Set(["dispatchWorkgroups", "dispatchWorkgroupsIndirect"]);
const TRANSFER_METHODS = new Set(["copyBufferToBuffer", "copyBufferToTexture", "copyTextureToBuffer",
  "copyTextureToTexture", "clearBuffer", "resolveQuerySet"]);
const HOST_WRITE_METHODS = new Set(["writeBuffer", "writeTexture", "copyExternalImageToTexture"]);

// wgsl_reflect ResourceType values.
const RESOURCE_UNIFORM = 0;
const RESOURCE_STORAGE = 1;
const RESOURCE_TEXTURE = 3;
const RESOURCE_STORAGE_TEXTURE = 5;

const GPU_BUFFER_USAGE_MAP_READ = 0x0001;
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_STORAGE = 0x0080;

// A texture view reads every subresource it covers; past this many the edges
// are capped so a huge texture array can't blow up the graph.
const MAX_VIEW_SUBRESOURCES = 256;

// How many of a pass's draws are kept for the rules that look at its shape
// (a pass with one full-target draw); they only need to tell one from many.
const MAX_DRAW_LIST = 2;

/**
 * Walk a capture's command list, in execution order, into one RawPass per
 * render pass, compute pass and encoder-level copy, plus host-write markers.
 *
 * @param {Object[]} commands - the capture's flat command list
 * @param {Object} resolver
 * @param {(id:number)=>Object} resolver.getObject - resolve a captured object id
 * @param {(view:Object)=>Object} [resolver.getTextureFromView] - resolve a TextureView to its Texture
 * @param {(bundleId:number)=>Object[]|null} [resolver.getBundleCommands] - a render bundle's commands
 * @returns {{passes: Object[], warnings: string[]}}
 */
export function collectFramePasses(commands, resolver) {
  const warnings = [];
  const warned = new Set();
  const warn = (message) => {
    if (!warned.has(message)) {
      warned.add(message);
      warnings.push(message);
    }
  };
  const ctx = new _Resolver(resolver, warn);

  const passes = [];
  let current = null;
  let renderIndex = 0;
  let computeIndex = 0;
  // Debug groups pushed on the command encoder name the passes inside them
  // when the pass itself has no label.
  const groupStack = [];

  const finishPass = () => {
    if (current) {
      current.accesses = _mergeAccesses(current.accesses);
      passes.push(current);
      current = null;
    }
  };

  for (const { command, index } of executionOrder(commands, warn)) {
    const method = command.method;
    const args = command.args ?? [];

    if (method === "beginRenderPass" || method === "beginComputePass") {
      finishPass();
      const render = method === "beginRenderPass";
      const passLabel = args[0]?.label;
      const fallback = render ? `Render Pass ${renderIndex}` : `Compute Pass ${computeIndex}`;
      const group = groupStack.length ? groupStack[groupStack.length - 1] : null;
      current = {
        kind: render ? "render" : "compute",
        label: passLabel || (group ? `${group} (${fallback})` : fallback),
        command,
        commandIndex: index,
        durationMs: typeof command.duration === "number" ? command.duration : null,
        draws: 0,
        accesses: [],
        unresolvedReads: 0,
        state: _newPassState(),
        // Render passes: what each attachment loads and stores (bandwidth.js),
        // and the pass's first draws, for the rules that look at a pass's shape.
        attachments: [],
        drawList: [],
        usesBundles: false,
      };
      if (render) {
        renderIndex++;
        ctx.addAttachmentAccesses(current, args[0]);
      } else {
        computeIndex++;
      }
      continue;
    }

    if (current) {
      if (method === "end") {
        finishPass();
        continue;
      }
      _applyPassCommand(ctx, current, current.state, command);
      if (method === "executeBundles") {
        current.usesBundles = true;
        for (const ref of args[0] ?? []) {
          const bundleCommands = ctx.getBundleCommands(ref?.__id);
          if (!bundleCommands) {
            warn("A render bundle's commands are not in the capture, so what its draws read is missing from the graph.");
            continue;
          }
          // A bundle starts from empty state and leaves the pass's state cleared.
          const bundleState = _newPassState();
          for (const bundleCommand of bundleCommands) {
            _applyPassCommand(ctx, current, bundleState, bundleCommand);
          }
        }
        current.state = _newPassState();
      }
      continue;
    }

    if (method === "pushDebugGroup" && command.class === "GPUCommandEncoder") {
      groupStack.push(args[0]);
      continue;
    }
    if (method === "popDebugGroup" && command.class === "GPUCommandEncoder") {
      groupStack.pop();
      continue;
    }

    if (TRANSFER_METHODS.has(method)) {
      const pass = {
        kind: "transfer",
        label: method,
        command,
        commandIndex: index,
        durationMs: null,
        draws: 0,
        accesses: [],
        unresolvedReads: 0,
      };
      ctx.addTransferAccesses(pass, command);
      pass.copyBytes = copyBandwidth(method, args, (id) => ctx.getObject(id))?.bytes ?? 0;
      if (pass.accesses.length) {
        const target = pass.accesses.find((a) => a.mode !== "read") ?? pass.accesses[0];
        pass.label = `${method} → ${target.resource.label}`;
        pass.accesses = _mergeAccesses(pass.accesses);
        passes.push(pass);
      }
      continue;
    }

    if (HOST_WRITE_METHODS.has(method)) {
      const accesses = ctx.hostWriteAccesses(command);
      if (accesses.length) {
        passes.push({ kind: "host", label: method, command, commandIndex: index, accesses });
      }
    }
  }
  finishPass();

  for (const pass of passes) {
    delete pass.state;
  }
  return { passes, warnings };
}

function _newPassState() {
  return { pipeline: undefined, bindGroups: [], vertexBuffers: [], indexBuffer: null };
}

function _applyPassCommand(ctx, pass, state, command) {
  const method = command.method;
  const args = command.args ?? [];
  if (method === "setPipeline") {
    state.pipeline = args[0]?.__id;
  } else if (method === "setBindGroup") {
    state.bindGroups[args[0]] = args[1]?.__id;
  } else if (method === "setVertexBuffer") {
    state.vertexBuffers[args[0]] = args[1]?.__id;
  } else if (method === "setIndexBuffer") {
    state.indexBuffer = args[0]?.__id;
  } else if (DRAW_METHODS.has(method) || DISPATCH_METHODS.has(method)) {
    pass.draws++;
    if (DRAW_METHODS.has(method) && pass.drawList && pass.drawList.length < MAX_DRAW_LIST) {
      pass.drawList.push(ctx.drawInfo(method, args, state.pipeline));
    }
    ctx.addPipelineAccesses(pass, state, method);
    if (method.endsWith("Indirect")) {
      ctx.addIndirectAccess(pass, args[0]?.__id);
    }
  }
}

/**
 * Collapse a pass's accesses to one per subresource: the same texture sampled
 * by a hundred draws is one read. Read + write becomes readwrite; a write only
 * counts as replacing the contents if every write to it did and nothing read
 * it first.
 */
function _mergeAccesses(accesses) {
  const byKey = new Map();
  for (const access of accesses) {
    const existing = byKey.get(access.resource.key);
    if (!existing) {
      byKey.set(access.resource.key, { ...access, usages: [access.usage] });
      continue;
    }
    if (existing.mode !== access.mode) {
      existing.mode = "readwrite";
    }
    existing.discards = !!existing.discards && !!access.discards && existing.mode === "write";
    existing.dropped = !!existing.dropped && !!access.dropped;
    existing.resolved = !!existing.resolved || !!access.resolved;
    if (!existing.usages.includes(access.usage)) {
      existing.usages.push(access.usage);
    }
  }
  const merged = [];
  for (const access of byKey.values()) {
    access.usage = access.usages.join(", ");
    delete access.usages;
    merged.push(access);
  }
  return merged;
}

/** Turns object references in command arguments into graph resources. */
class _Resolver {
  constructor(resolver, warn) {
    this._getObject = resolver.getObject;
    this._getTextureFromView = resolver.getTextureFromView ?? ((view) => this._getObject(view?.texture?.__id ?? view?.texture));
    this._getBundleCommands = resolver.getBundleCommands ?? ((id) => this._getObject(id)?.commands ?? null);
    this._warn = warn;
    this._resources = new Map();
    this._pipelineBindings = new Map();
  }

  getObject(id) {
    return id === undefined || id === null ? null : this._getObject(id);
  }

  getBundleCommands(id) {
    return id === undefined ? null : this._getBundleCommands(id);
  }

  /** What the shape rules need of one draw: its size and whether it uses depth. */
  drawInfo(method, args, pipelineId) {
    const indirect = method.endsWith("Indirect");
    const depthStencil = this.getObject(pipelineId)?.descriptor?.depthStencil;
    return {
      method,
      count: indirect ? null : (typeof args[0] === "number" ? args[0] : null),
      instances: indirect ? null : (args[1] ?? 1),
      pipeline: pipelineId,
      usesDepth: !!depthStencil && (!!depthStencil.depthWriteEnabled ||
        (depthStencil.depthCompare !== undefined && depthStencil.depthCompare !== "always")),
    };
  }

  // --------------------------------------------------------------- resources

  bufferResource(id) {
    const key = `buffer:${id}`;
    let resource = this._resources.get(key);
    if (resource) {
      return resource;
    }
    const buffer = this.getObject(id);
    const size = buffer?.descriptor?.size ?? 0;
    const usage = buffer?.descriptor?.usage ?? 0;
    resource = {
      key,
      objectId: id,
      object: buffer,
      type: "buffer",
      label: buffer?.label ? `"${buffer.label}"` : `Buffer ${id}`,
      detail: size ? _formatBytes(size) : "",
      bytes: size,
      // A MAP_READ buffer exists to be read back by the host: a write to it
      // is consumed even though no pass reads it.
      sink: (usage & GPU_BUFFER_USAGE_MAP_READ) ? "read back" : null,
      size,
    };
    this._resources.set(key, resource);
    return resource;
  }

  textureResource(texture, mip, layer) {
    const id = texture.id;
    const key = `texture:${id}:m${mip}:l${layer}`;
    let resource = this._resources.get(key);
    if (resource) {
      return resource;
    }
    const name = texture.label ? `"${texture.label}"` : (id < 0 ? "Canvas Texture" : `Texture ${id}`);
    const multiMip = (texture.mipLevelCount ?? 1) > 1;
    const multiLayer = texture.dimension !== "3d" && (texture.depthOrArrayLayers ?? 1) > 1;
    const sub = [multiMip ? `mip ${mip}` : "", multiLayer ? `layer ${layer}` : ""].filter(Boolean).join(" ");
    const [w, h] = texture.getMipSize ? texture.getMipSize(mip) : [texture.width, texture.height];
    const bytes = texture.getGpuSize ? Math.max(0, texture.getGpuSize()) : 0;
    resource = {
      key,
      objectId: id,
      object: texture,
      type: "texture",
      label: sub ? `${name} ${sub}` : name,
      objectLabel: name,
      detail: `${w}x${h} ${texture.format ?? ""}`.trim(),
      bytes,
      // Canvas textures (negative ids) are what the frame is for.
      sink: id < 0 ? "presented" : null,
      mip,
      layer,
      width: w,
      height: h,
    };
    this._resources.set(key, resource);
    return resource;
  }

  /** The texture a view reference in command args points at, with the view's descriptor. */
  resolveView(ref) {
    if (!ref || ref.__id === undefined) {
      return null;
    }
    const view = this.getObject(ref.__id);
    let texture = null;
    if (ref.__texture?.__id !== undefined) {
      texture = this.getObject(ref.__texture.__id);
    }
    if (!texture && view) {
      texture = this._getTextureFromView(view);
    }
    if (!texture) {
      return null;
    }
    return { texture, viewDescriptor: view?.descriptor ?? {} };
  }

  /** Every (mip, layer) subresource a texture view covers. */
  viewSubresources(texture, viewDescriptor, { singleMip = false } = {}) {
    const desc = viewDescriptor ?? {};
    const textureLayers = texture.dimension === "3d" ? 1 : (texture.depthOrArrayLayers ?? 1);
    const textureMips = texture.mipLevelCount ?? 1;
    const baseMip = desc.baseMipLevel ?? 0;
    const mipCount = singleMip ? 1 : (desc.mipLevelCount ?? Math.max(1, textureMips - baseMip));
    const baseLayer = desc.baseArrayLayer ?? 0;
    const viewDimension = desc.dimension ??
      (texture.dimension === "2d" && textureLayers > 1 ? "2d-array" : (texture.dimension ?? "2d"));
    const singleLayerView = viewDimension === "1d" || viewDimension === "2d" || viewDimension === "3d";
    const layerCount = desc.arrayLayerCount ?? (singleLayerView ? 1 : Math.max(1, textureLayers - baseLayer));
    const out = [];
    for (let m = baseMip; m < baseMip + mipCount; ++m) {
      for (let l = baseLayer; l < baseLayer + layerCount; ++l) {
        if (out.length >= MAX_VIEW_SUBRESOURCES) {
          this._warn("A texture view covers more subresources than the graph tracks; some of its mip levels or layers are left out.");
          return out;
        }
        out.push(this.textureResource(texture, m, l));
      }
    }
    return out;
  }

  /** The subresources a copy's texture region ({texture, mipLevel, origin}) touches. */
  copySubresources(copyTexture, copySize) {
    const texture = this.getObject(copyTexture?.texture?.__id);
    if (!texture) {
      return { resources: [], full: false };
    }
    const mip = copyTexture.mipLevel ?? 0;
    const origin = _extent3D(copyTexture.origin, 0);
    const size = _extent3D(copySize, 1);
    const resources = [];
    if (texture.dimension === "3d") {
      resources.push(this.textureResource(texture, mip, 0));
    } else {
      for (let l = origin[2]; l < origin[2] + size[2]; ++l) {
        resources.push(this.textureResource(texture, mip, l));
      }
    }
    const [mw, mh, md] = texture.getMipSize ? texture.getMipSize(mip) : [texture.width, texture.height, 1];
    const full = origin[0] === 0 && origin[1] === 0 && size[0] >= mw && size[1] >= mh &&
      (texture.dimension !== "3d" || (origin[2] === 0 && size[2] >= md));
    return { resources, full };
  }

  // ---------------------------------------------------------------- accesses

  addAttachmentAccesses(pass, descriptor) {
    const colorAttachments = descriptor?.colorAttachments ?? [];
    for (let index = 0; index < colorAttachments.length; ++index) {
      const attachment = colorAttachments[index];
      if (!attachment) {
        continue;
      }
      const target = this.resolveView(attachment.view);
      if (!target) {
        pass.unresolvedReads++;
        continue;
      }
      const resolveTarget = attachment.resolveTarget ? this.resolveView(attachment.resolveTarget) : null;
      const [resource] = this.viewSubresources(target.texture, target.viewDescriptor, { singleMip: true });
      const load = attachment.loadOp === "load";
      const info = attachmentBandwidth({
        kind: "color",
        index,
        attachment,
        texture: target.texture,
        viewDescriptor: target.viewDescriptor,
        resolveTexture: resolveTarget?.texture,
      });
      info.resource = resource;
      pass.attachments.push(info);
      pass.accesses.push({
        resource,
        mode: load ? "readwrite" : "write",
        usage: load ? "color attachment (load)" : "color attachment",
        discards: !load,
        dropped: attachment.storeOp === "discard",
        resolved: !!resolveTarget,
        msaa: (target.texture.sampleCount ?? 1) > 1,
      });
      if (resolveTarget) {
        const [resolveResource] = this.viewSubresources(resolveTarget.texture, resolveTarget.viewDescriptor, { singleMip: true });
        info.resolveResource = resolveResource;
        pass.accesses.push({ resource: resolveResource, mode: "write", usage: "resolve target", discards: true });
      }
    }

    const ds = descriptor?.depthStencilAttachment;
    if (ds) {
      const target = this.resolveView(ds.view);
      if (!target) {
        pass.unresolvedReads++;
        return;
      }
      const [resource] = this.viewSubresources(target.texture, target.viewDescriptor, { singleMip: true });
      const info = attachmentBandwidth({
        kind: "depthStencil",
        attachment: ds,
        texture: target.texture,
        viewDescriptor: target.viewDescriptor,
      });
      info.resource = resource;
      pass.attachments.push(info);
      const readOnly = !!ds.depthReadOnly && (ds.stencilReadOnly || !_hasStencil(target.texture.format));
      if (readOnly) {
        pass.accesses.push({ resource, mode: "read", usage: "depth-stencil attachment (read-only)" });
        return;
      }
      // An aspect not in the format has no load op; it neither loads nor clears.
      const aspects = [];
      if (_hasDepth(target.texture.format) && !ds.depthReadOnly) {
        aspects.push({ loadOp: ds.depthLoadOp, storeOp: ds.depthStoreOp });
      }
      if (_hasStencil(target.texture.format) && !ds.stencilReadOnly) {
        aspects.push({ loadOp: ds.stencilLoadOp, storeOp: ds.stencilStoreOp });
      }
      const load = aspects.some((a) => a.loadOp === "load") || aspects.length === 0;
      pass.accesses.push({
        resource,
        mode: load ? "readwrite" : "write",
        usage: load ? "depth-stencil attachment (load)" : "depth-stencil attachment",
        discards: !load,
        dropped: aspects.length > 0 && aspects.every((a) => a.storeOp === "discard"),
        msaa: (target.texture.sampleCount ?? 1) > 1,
      });
    }
  }

  addPipelineAccesses(pass, state, method) {
    const pipelineInfo = this._pipelineInfo(state.pipeline);

    if (DRAW_METHODS.has(method)) {
      const vertexSlots = pipelineInfo?.vertexSlots;
      state.vertexBuffers.forEach((id, slot) => {
        if (id === undefined || (vertexSlots && !vertexSlots.has(slot))) {
          return;
        }
        pass.accesses.push({ resource: this.bufferResource(id), mode: "read", usage: "vertex" });
      });
      if ((method === "drawIndexed" || method === "drawIndexedIndirect") && state.indexBuffer !== null && state.indexBuffer !== undefined) {
        pass.accesses.push({ resource: this.bufferResource(state.indexBuffer), mode: "read", usage: "index" });
      }
    }
    state.bindGroups.forEach((bindGroupId, groupIndex) => {
      if (bindGroupId === undefined) {
        return;
      }
      this._addBindGroupAccesses(pass, groupIndex, bindGroupId, pipelineInfo);
    });
  }

  addIndirectAccess(pass, bufferId) {
    if (bufferId !== undefined) {
      pass.accesses.push({ resource: this.bufferResource(bufferId), mode: "read", usage: "indirect" });
    }
  }

  _addBindGroupAccesses(pass, groupIndex, bindGroupId, pipelineInfo) {
    const bindGroup = this.getObject(bindGroupId);
    const entries = bindGroup?.descriptor?.entries;
    if (!entries) {
      pass.unresolvedReads++;
      return;
    }
    const layoutEntries = this.getObject(bindGroup.descriptor.layout?.__id)?.descriptor?.entries ?? null;
    for (const entry of entries) {
      const reflected = pipelineInfo?.bindings?.get(`${groupIndex}:${entry.binding}`);
      // With the pipeline's shaders reflected, a binding they never touch is
      // not a dependency, even though the bind group carries it.
      if (pipelineInfo?.bindings && !reflected) {
        continue;
      }
      const layoutEntry = layoutEntries?.find((e) => e.binding === entry.binding) ?? null;
      const ref = entry.resource;

      const bufferId = ref?.buffer?.__id ?? (ref?.__class === "GPUBuffer" ? ref.__id : undefined);
      if (bufferId !== undefined) {
        const resource = this.bufferResource(bufferId);
        const { mode, usage } = _bufferBindingAccess(layoutEntry, reflected, resource.object?.descriptor?.usage ?? 0);
        pass.accesses.push({ resource, mode, usage });
        continue;
      }

      const object = this.getObject(ref?.__id);
      const className = object?.constructor?.className ?? ref?.__class;
      if (className === "Sampler" || className === "GPUSampler" || className === "GPUExternalTexture") {
        continue;
      }
      if (className === "TextureView" || className === "GPUTextureView") {
        const target = this.resolveView(ref);
        if (!target) {
          pass.unresolvedReads++;
          continue;
        }
        const { mode, usage } = _textureBindingAccess(layoutEntry, reflected);
        for (const resource of this.viewSubresources(target.texture, target.viewDescriptor)) {
          pass.accesses.push({ resource, mode, usage });
        }
        continue;
      }
      if (ref !== undefined) {
        pass.unresolvedReads++;
      }
    }
  }

  /**
   * What a pipeline's shaders statically use: the (group, binding) pairs with
   * their reflected resource type and access, and the vertex buffer slots.
   * null fields mean "unknown" — every binding is then assumed used.
   */
  _pipelineInfo(pipelineId) {
    if (pipelineId === undefined) {
      return null;
    }
    if (this._pipelineBindings.has(pipelineId)) {
      return this._pipelineBindings.get(pipelineId);
    }
    const descriptor = this.getObject(pipelineId)?.descriptor;
    let info = null;
    if (descriptor) {
      info = { bindings: new Map(), vertexSlots: null };
      const stages = descriptor.compute
        ? [["compute", descriptor.compute]]
        : [["vertex", descriptor.vertex], ["fragment", descriptor.fragment]];
      for (const [stage, stageDesc] of stages) {
        if (!stageDesc) {
          continue;
        }
        const module = this.getObject(stageDesc.module?.__id);
        let reflection = null;
        try {
          reflection = module?.reflection ?? null;
        } catch (e) {
          reflection = null;
        }
        const entries = reflection?.entry?.[stage];
        const entry = entries?.length
          ? (stageDesc.entryPoint ? entries.find((e) => e.name === stageDesc.entryPoint) : null) ?? entries[0]
          : null;
        if (!entry) {
          info.bindings = null;
          break;
        }
        for (const resource of entry.resources ?? []) {
          const key = `${resource.group}:${resource.binding}`;
          const previous = info.bindings.get(key);
          // The same binding seen from two stages: the more permissive access wins.
          if (!previous || (previous.access === "read" && resource.access && resource.access !== "read")) {
            info.bindings.set(key, { resourceType: resource.resourceType, access: resource.access });
          }
        }
      }
      if (descriptor.vertex?.buffers) {
        info.vertexSlots = new Set();
        descriptor.vertex.buffers.forEach((layout, slot) => {
          if (layout) {
            info.vertexSlots.add(slot);
          }
        });
      }
    }
    this._pipelineBindings.set(pipelineId, info);
    return info;
  }

  addTransferAccesses(pass, command) {
    const method = command.method;
    const args = command.args ?? [];
    if (method === "copyBufferToBuffer") {
      // copyBufferToBuffer(src, srcOffset, dst, dstOffset, size) or the
      // shorter copyBufferToBuffer(src, dst, size?).
      const short = args[1]?.__id !== undefined;
      const src = args[0]?.__id;
      const dst = short ? args[1]?.__id : args[2]?.__id;
      const dstOffset = short ? 0 : (args[3] ?? 0);
      const size = short ? args[2] : args[4];
      if (src !== undefined) {
        pass.accesses.push({ resource: this.bufferResource(src), mode: "read", usage: "copy src" });
      }
      if (dst !== undefined) {
        const resource = this.bufferResource(dst);
        const full = dstOffset === 0 && (size === undefined || size >= resource.size);
        pass.accesses.push({ resource, mode: "write", usage: "copy dst", discards: full && resource.size > 0 });
      }
    } else if (method === "clearBuffer") {
      const id = args[0]?.__id;
      if (id !== undefined) {
        const resource = this.bufferResource(id);
        const offset = args[1] ?? 0;
        const size = args[2];
        const full = offset === 0 && (size === undefined || size >= resource.size);
        pass.accesses.push({ resource, mode: "write", usage: "clear dst", discards: full });
      }
    } else if (method === "resolveQuerySet") {
      const id = args[3]?.__id;
      if (id !== undefined) {
        pass.accesses.push({ resource: this.bufferResource(id), mode: "write", usage: "query resolve dst" });
      }
    } else if (method === "copyBufferToTexture") {
      const src = args[0]?.buffer?.__id;
      if (src !== undefined) {
        pass.accesses.push({ resource: this.bufferResource(src), mode: "read", usage: "copy src" });
      }
      const { resources, full } = this.copySubresources(args[1], args[2]);
      for (const resource of resources) {
        pass.accesses.push({ resource, mode: "write", usage: "copy dst", discards: full });
      }
    } else if (method === "copyTextureToBuffer") {
      for (const resource of this.copySubresources(args[0], args[2]).resources) {
        pass.accesses.push({ resource, mode: "read", usage: "copy src" });
      }
      const dst = args[1]?.buffer?.__id;
      if (dst !== undefined) {
        pass.accesses.push({ resource: this.bufferResource(dst), mode: "write", usage: "copy dst" });
      }
    } else if (method === "copyTextureToTexture") {
      for (const resource of this.copySubresources(args[0], args[2]).resources) {
        pass.accesses.push({ resource, mode: "read", usage: "copy src" });
      }
      const { resources, full } = this.copySubresources(args[1], args[2]);
      for (const resource of resources) {
        pass.accesses.push({ resource, mode: "write", usage: "copy dst", discards: full });
      }
    }
  }

  hostWriteAccesses(command) {
    const args = command.args ?? [];
    if (command.method === "writeBuffer") {
      const id = args[0]?.__id;
      return id === undefined ? [] : [{ resource: this.bufferResource(id), mode: "write", usage: "host write" }];
    }
    const destination = command.method === "writeTexture" ? args[0] : args[1];
    const size = command.method === "writeTexture" ? args[3] : args[2];
    return this.copySubresources(destination, size).resources
      .map((resource) => ({ resource, mode: "write", usage: "host write" }));
  }
}

function _bufferBindingAccess(layoutEntry, reflected, bufferUsage) {
  const type = layoutEntry?.buffer ? (layoutEntry.buffer.type ?? "uniform") : null;
  if (type === "uniform" || (!type && reflected?.resourceType === RESOURCE_UNIFORM)) {
    return { mode: "read", usage: "uniform" };
  }
  if (type === "read-only-storage") {
    return { mode: "read", usage: "storage (read-only)" };
  }
  if (reflected?.resourceType === RESOURCE_STORAGE && reflected.access === "read") {
    return { mode: "read", usage: "storage (read-only)" };
  }
  if (!type && !reflected) {
    // Neither the layout nor the shaders say how the binding is used; the
    // buffer's own usage flags are the last hint.
    if ((bufferUsage & GPU_BUFFER_USAGE_STORAGE) === 0) {
      return { mode: "read", usage: (bufferUsage & GPU_BUFFER_USAGE_UNIFORM) ? "uniform" : "buffer" };
    }
  }
  return { mode: "readwrite", usage: "storage" };
}

function _textureBindingAccess(layoutEntry, reflected) {
  const storageAccess = layoutEntry?.storageTexture
    ? (layoutEntry.storageTexture.access ?? "write-only")
    : (reflected?.resourceType === RESOURCE_STORAGE_TEXTURE ? reflected.access : null);
  if (storageAccess === "write-only" || storageAccess === "write") {
    return { mode: "write", usage: "storage texture (write)" };
  }
  if (storageAccess === "read-only" || storageAccess === "read") {
    return { mode: "read", usage: "storage texture (read)" };
  }
  if (storageAccess) {
    return { mode: "readwrite", usage: "storage texture" };
  }
  if (reflected && reflected.resourceType !== RESOURCE_TEXTURE && reflected.resourceType !== RESOURCE_STORAGE_TEXTURE) {
    return { mode: "read", usage: "texture" };
  }
  return { mode: "read", usage: "sampled" };
}

function _hasDepth(format) {
  return !!format && format.includes("depth");
}

function _hasStencil(format) {
  return !!format && format.includes("stencil");
}

function _extent3D(value, fill) {
  if (Array.isArray(value)) {
    return [value[0] ?? fill, value[1] ?? fill, value[2] ?? fill];
  }
  if (value && typeof value === "object") {
    return [value.width ?? value.x ?? fill, value.height ?? value.y ?? fill, value.depthOrArrayLayers ?? value.z ?? fill];
  }
  return [fill, fill, fill];
}

function _formatBytes(bytes) {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

// ---------------------------------------------------------------------------
// Graph construction
// ---------------------------------------------------------------------------

/**
 * Build the graph from a frame's passes in execution order (as returned by
 * collectFramePasses).
 * @param {Object[]} passes
 * @returns {Object} graph - { nodes, resources, edges, externalInputs,
 *   hostInputs, unreadNodes, criticalPath, criticalPathMs, warnings }
 */
export function buildRenderGraph(passes) {
  const resources = new Map();
  const nodes = [];
  const edges = [];
  // The version each resource currently holds, as the walk moves through the frame.
  const current = new Map();

  const resourceOf = (raw) => {
    let r = resources.get(raw.key);
    if (!r) {
      r = { ...raw, versions: [], uses: [], first: Infinity, last: -1, externalInput: false, hostInput: false };
      // Version 0: whatever the resource held when the capture started.
      r.versions.push({ resource: r, index: 0, producer: null, host: false, readers: [], dropped: false });
      resources.set(raw.key, r);
      current.set(raw.key, r.versions[0]);
    }
    return r;
  };

  for (const pass of passes) {
    if (pass.kind === "host") {
      // A queue write replaces what the resource held with host data: later
      // reads depend on the upload, not on whatever pass wrote it before.
      for (const access of pass.accesses) {
        const resource = resourceOf(access.resource);
        // `after`: the ordinal of the last pass before the upload.
        const version = { resource, index: resource.versions.length, producer: null, host: true, readers: [], dropped: false, after: nodes.length - 1 };
        resource.versions.push(version);
        current.set(resource.key, version);
      }
      continue;
    }

    const node = {
      ordinal: nodes.length,
      kind: pass.kind,
      label: pass.label,
      command: pass.command,
      commandIndex: pass.commandIndex,
      draws: pass.draws ?? 0,
      reads: [],
      writes: [],
      inputs: [],
      outputs: [],
      durationMs: pass.durationMs ?? null,
      unresolvedReads: pass.unresolvedReads ?? 0,
      unread: false,
      pathMs: 0,
      attachments: pass.attachments ?? [],
      drawList: pass.drawList ?? [],
      usesBundles: !!pass.usesBundles,
      loadBytes: 0,
      storeBytes: 0,
      copyBytes: pass.copyBytes ?? 0,
    };
    if (node.attachments.length) {
      const sum = sumAttachments(node.attachments);
      node.loadBytes = sum.loadBytes;
      node.storeBytes = sum.storeBytes;
    }
    nodes.push(node);

    // Accesses are applied in two rounds: every read against the versions the
    // pass began with, then every write. A write that keeps what was there (an
    // attachment loaded, a copy into part of a texture) depends on the previous
    // version too: that is the edge an accumulating target hangs on.
    for (const access of pass.accesses) {
      if (access.mode === "write" && access.discards) {
        continue;
      }
      const resource = resourceOf(access.resource);
      const version = current.get(resource.key);
      const isRead = access.mode !== "write";
      if (isRead) {
        const use = _makeUse(node, resource, access, version);
        node.reads.push(use);
        resource.uses.push(use);
        _touch(resource, node);
      }
      if (!version.readers.includes(node)) {
        version.readers.push(node);
      }
      if (version.producer && version.producer !== node) {
        const edge = { from: version.producer, to: node, version, usage: access.usage };
        edges.push(edge);
        version.producer.outputs.push(edge);
        node.inputs.push(edge);
      } else if (!version.producer) {
        if (version.host) {
          resource.hostInput = true;
        } else {
          resource.externalInput = true;
        }
      }
    }

    for (const access of pass.accesses) {
      if (access.mode === "read") {
        continue;
      }
      const resource = resourceOf(access.resource);
      const version = { resource, index: resource.versions.length, producer: node, host: false, readers: [], dropped: !!access.dropped };
      resource.versions.push(version);
      current.set(resource.key, version);
      const use = _makeUse(node, resource, access, version);
      node.writes.push(use);
      resource.uses.push(use);
      _touch(resource, node);
    }
  }

  for (const node of nodes) {
    node.unread = node.writes.length > 0 &&
      node.writes.every((w) => w.version.readers.length === 0 && !w.resource.sink);
  }

  const list = [...resources.values()].filter((r) => r.uses.length > 0);
  const graph = {
    nodes,
    resources: list,
    edges,
    externalInputs: list.filter((r) => r.externalInput),
    hostInputs: list.filter((r) => r.hostInput),
    unreadNodes: nodes.filter((n) => n.unread),
    criticalPath: [],
    criticalPathMs: 0,
    warnings: [],
  };
  _computeCriticalPath(graph);

  if (nodes.some((n) => n.writes.some((u) => u.usage.startsWith("storage") && u.mode === "readwrite"))) {
    graph.warnings.push("Storage bindings declared read_write are counted as written: shader reflection shows what a binding may do, not whether this dispatch or draw actually wrote it, so some write edges may be dependencies that are not really there.");
  }
  const unresolved = nodes.reduce((n, p) => n + p.unresolvedReads, 0);
  if (unresolved) {
    graph.warnings.push(`${unresolved} binding${unresolved === 1 ? "" : "s"} could not be resolved to a resource, so some edges are missing: the graph is a lower bound on the frame's dependencies.`);
  }
  if (nodes.length && !nodes.some((n) => n.durationMs !== null)) {
    graph.warnings.push("The capture has no GPU pass timings, so there is no critical path. Capture with \"Profile Passes\" to get one.");
  }
  return graph;
}

function _makeUse(node, resource, access, version) {
  return {
    node,
    resource,
    mode: access.mode,
    usage: access.usage,
    version,
    discards: !!access.discards,
    dropped: !!access.dropped,
    resolved: !!access.resolved,
    msaa: !!access.msaa,
  };
}

function _touch(resource, node) {
  resource.first = Math.min(resource.first, node.ordinal);
  resource.last = Math.max(resource.last, node.ordinal);
}

/**
 * The longest chain of dependent passes by GPU time. Nodes are in execution
 * order and every edge runs forward, so one backwards sweep is enough: a
 * node's path is its own duration plus the longest path of anything that
 * consumes it.
 */
function _computeCriticalPath(graph) {
  const next = new Map();
  let head = null;
  let best = 0;
  for (let i = graph.nodes.length - 1; i >= 0; i--) {
    const node = graph.nodes[i];
    let bestChild = null;
    let bestChildMs = 0;
    for (const edge of node.outputs) {
      if (edge.to.ordinal <= node.ordinal) {
        continue;
      }
      if (edge.to.pathMs > bestChildMs) {
        bestChildMs = edge.to.pathMs;
        bestChild = edge.to;
      }
    }
    node.pathMs = (node.durationMs ?? 0) + bestChildMs;
    next.set(node, bestChild);
    if (node.pathMs > best) {
      best = node.pathMs;
      head = node;
    }
  }
  if (!head || best <= 0) {
    return;
  }
  const path = [];
  for (let n = head; n; n = next.get(n) ?? null) {
    path.push(n);
  }
  graph.criticalPath = path;
  graph.criticalPathMs = best;
}

/** Classes of usage, for coloring an access in the chart and keying the legend. */
export function usageClass(usage) {
  if (usage.includes("attachment") || usage.startsWith("resolve")) {
    return "attachment";
  }
  if (usage.endsWith(" src") || usage.endsWith(" dst") || usage === "host write") {
    return "transfer";
  }
  if (usage.startsWith("storage")) {
    return "storage";
  }
  if (usage.startsWith("sampled") || usage.startsWith("texture")) {
    return "sampled";
  }
  if (usage.startsWith("vertex") || usage.startsWith("index") || usage.startsWith("indirect") || usage.startsWith("uniform")) {
    return "input";
  }
  return "other";
}

/**
 * The chart's rows: one per texture or buffer object, gathering the uses of
 * all its subresources, so a mip chain or cube map is one row rather than
 * dozens. Ordered by the node that first touched it, then the last, so rows
 * sit next to the pass that created them and the frame reads as a staircase.
 */
export function groupResourceRows(resources) {
  const rows = new Map();
  for (const resource of resources) {
    const key = `${resource.type}:${resource.objectId}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        objectId: resource.objectId,
        object: resource.object,
        type: resource.type,
        label: resource.objectLabel ?? resource.label,
        detail: resource.type === "texture" ? _textureDetail(resource.object) : resource.detail,
        bytes: resource.bytes,
        sink: resource.sink,
        subresources: [],
        uses: [],
        first: Infinity,
        last: -1,
        externalInput: false,
        hostInput: false,
      };
      rows.set(key, row);
    }
    row.subresources.push(resource);
    row.uses.push(...resource.uses);
    row.first = Math.min(row.first, resource.first);
    row.last = Math.max(row.last, resource.last);
    row.externalInput = row.externalInput || resource.externalInput;
    row.hostInput = row.hostInput || resource.hostInput;
  }
  return [...rows.values()].sort((a, b) => a.first - b.first || b.last - a.last || b.bytes - a.bytes || a.label.localeCompare(b.label));
}

function _textureDetail(texture) {
  if (!texture) {
    return "";
  }
  const parts = [`${texture.resolutionString ?? `${texture.width}x${texture.height}`} ${texture.format ?? ""}`.trim()];
  if ((texture.mipLevelCount ?? 1) > 1) {
    parts.push(`${texture.mipLevelCount} mips`);
  }
  if ((texture.sampleCount ?? 1) > 1) {
    parts.push(`${texture.sampleCount}x MSAA`);
  }
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

const SEVERITY_RANK = { high: 3, medium: 2, low: 1, info: 0 };
const RULE_ORDER = ["read-after-discard", "overwritten-before-read", "msaa-store", "unread-store", "mergeable-passes",
  "reopened-target", "copy-through-pass"];
// The rules whose cost is render-target bandwidth: a load or a store that need
// not happen. On a tile-based GPU each is a real copy of the target between
// memory and the tile, so they are raised one severity level there.
export const BANDWIDTH_RULES = new Set(["unread-store", "msaa-store", "mergeable-passes", "reopened-target", "copy-through-pass"]);
// Vertex counts of a full-target draw: one big triangle, a strip quad, two triangles.
const FULL_TARGET_VERTEX_COUNTS = new Set([3, 4, 6]);

/** One finding per rule, naming the first case and counting the rest. */
class _Folded {
  constructor() {
    this.first = null;
    this.count = 0;
    this.nodes = [];
    this.subjects = [];
  }

  add(node, subject) {
    if (!this.first) {
      this.first = node;
    }
    this.count++;
    if (this.nodes.length < 64 && !this.nodes.includes(node)) {
      this.nodes.push(node);
    }
    if (this.subjects.length < 3 && !this.subjects.includes(subject)) {
      this.subjects.push(subject);
    }
  }

  get subjectText() {
    const rest = this.count - this.subjects.length;
    const names = this.subjects.join(", ");
    return rest > 0 ? `${names} and ${rest} more` : names;
  }
}

function _count(n, one, many) {
  return `${n} ${n === 1 ? one : many || `${one}s`}`;
}

/**
 * Performance rules over the render graph. The graph knows exactly which
 * version of a subresource nothing reads, so these state it rather than
 * approximate it from usage flags.
 *
 * @param {Object} graph
 * @param {Object} [options]
 * @param {boolean} [options.tileBased] - the capture's GPU renders in tiles
 *   (classifyGpu): the bandwidth rules are raised one severity level
 * @returns {{findings: Object[], byNode: Map<Object, Object[]>}} findings are
 *   { rule, severity, confidence, message, node, count, nodes } and, for the
 *   rules that have them, bytes (what the finding costs or would save) and
 *   details (one structured entry per case)
 */
export function analyzeRenderGraph(graph, options = {}) {
  const findings = [];
  const tileBased = options.tileBased === true;
  const blind = graph.nodes.some((n) => n.unresolvedReads > 0);
  const blindClause = blind ? ", and some of the frame's bindings could not be resolved to a resource at all" : "";

  const add = (rule, severity, confidence, message, folded, extra) => {
    const finding = { rule, severity, confidence, message, node: folded.first, count: folded.count, nodes: folded.nodes, ...extra };
    if (tileBased && BANDWIDTH_RULES.has(rule)) {
      finding.severity = raiseSeverity(severity);
      finding.raisedForTileBasedGpu = finding.severity !== severity;
    }
    findings.push(finding);
  };

  // unread-store: an attachment stored to memory that no later pass reads.
  {
    const folded = new _Folded();
    for (const node of graph.nodes) {
      for (const write of node.writes) {
        if (usageClass(write.usage) !== "attachment" || write.usage === "resolve target") {
          continue;
        }
        if (write.dropped || write.resource.sink || write.resolved) {
          continue;
        }
        if (write.version.readers.length) {
          continue;
        }
        if (node.unresolvedReads && node.writes.length === 1) {
          continue;
        }
        folded.add(node, write.resource.label);
      }
    }
    if (folded.count) {
      add("unread-store", "medium", blind ? "medium" : "high",
        `${_count(folded.count, "attachment write")} in the frame ${folded.count === 1 ? "is" : "are"} stored to memory that no later pass reads: ${folded.subjectText}. ` +
        `storeOp: "discard" skips the write, which on a tiled GPU (most mobile and Apple GPUs) is much of the cost of a pass. ` +
        `The graph only sees this capture, so a result the next frame consumes (a history buffer, for example) will look unread here${blindClause}.`, folded);
    }
  }

  // msaa-store: a multisampled attachment stored although it is resolved.
  {
    const folded = new _Folded();
    for (const node of graph.nodes) {
      for (const write of node.writes) {
        if (!write.resolved || write.dropped || !write.msaa) {
          continue;
        }
        if (write.version.readers.length) {
          continue;
        }
        folded.add(node, write.resource.label);
      }
    }
    if (folded.count) {
      add("msaa-store", "medium", blind ? "medium" : "high",
        `${_count(folded.count, "multisampled attachment")} ${folded.count === 1 ? "is" : "are"} stored as well as resolved, and nothing reads the multisampled contents: ${folded.subjectText}. ` +
        `With a resolveTarget set, storeOp: "discard" on the MSAA attachment keeps only the resolved result and saves writing every sample to memory${blindClause}.`, folded);
    }
  }

  // overwritten-before-read: a result replaced before anything read it.
  {
    const folded = new _Folded();
    for (const resource of graph.resources) {
      for (let i = 0; i < resource.versions.length - 1; i++) {
        const version = resource.versions[i];
        const next = resource.versions[i + 1];
        if (!version.producer || version.readers.length || version.dropped) {
          continue;
        }
        // Only when the next write keeps nothing: a partial write still
        // depends on what was there. A host upload always replaces the range
        // it writes, but not necessarily the whole resource, so it is skipped.
        const replaces = next.producer?.writes.find((w) => w.version === next)?.discards;
        if (!replaces) {
          continue;
        }
        folded.add(version.producer, `${resource.label} (${next.producer.label} replaces it)`);
      }
    }
    if (folded.count) {
      add("overwritten-before-read", "high", blind ? "medium" : "high",
        `${_count(folded.count, "result")} ${folded.count === 1 ? "is" : "are"} replaced before anything reads ${folded.count === 1 ? "it" : "them"}: ${folded.subjectText}. ` +
        `The work is done and thrown away — the first write can be dropped, or the two passes merged${blindClause}.`, folded);
    }
  }

  // read-after-discard: a pass reads contents the producer discarded. WebGPU
  // zeroes a discarded attachment, so the reader sees zeros, not the result.
  {
    const folded = new _Folded();
    for (const node of graph.nodes) {
      for (const read of node.reads) {
        if (read.version.dropped && read.version.producer) {
          folded.add(node, `${read.resource.label} (discarded by ${read.version.producer.label})`);
        }
      }
    }
    if (folded.count) {
      add("read-after-discard", "high", "high",
        `${_count(folded.count, "read")} ${folded.count === 1 ? "uses" : "use"} an attachment that the pass which rendered it ended with storeOp: "discard": ${folded.subjectText}. ` +
        `WebGPU zeroes discarded contents, so the reader sees zeros rather than what was rendered. Use storeOp: "store" on the producing pass.`, folded);
    }
  }

  // mergeable-passes and reopened-target: a render pass that loads an
  // attachment an earlier render pass stored. Either the two can be recorded
  // as one pass (mergeable-passes), or something makes the store and reload
  // necessary as the frame is written, and the finding says what (reopened-target).
  {
    const mergeable = new _Folded();
    const reopened = new _Folded();
    const mergeDetails = [];
    const reopenDetails = [];
    let mergeBytes = 0;
    let reopenBytes = 0;
    const accessCache = new Map();
    const access = (node) => {
      let map = accessCache.get(node);
      if (!map) {
        map = _accessMap(node);
        accessCache.set(node, map);
      }
      return map;
    };
    for (const later of graph.nodes) {
      if (later.kind !== "render") {
        continue;
      }
      // The attachments it loads, by the render pass that stored what is loaded.
      const byProducer = new Map();
      for (const attachment of later.attachments) {
        if (attachment.loadOp !== "load" && !attachment.readOnly) {
          continue;
        }
        const key = attachment.resource.key;
        const version = later.reads.find((u) => u.resource.key === key)?.version;
        const producer = version?.producer;
        if (!producer || producer.kind !== "render" || producer === later || version.dropped) {
          continue;
        }
        const wrote = producer.attachments.some((t) => t.resource.key === key || t.resolveResource?.key === key);
        if (!wrote) {
          continue;
        }
        let list = byProducer.get(producer);
        if (!list) {
          list = [];
          byProducer.set(producer, list);
        }
        list.push(attachment);
      }
      for (const [earlier, loaded] of byProducer) {
        const plan = _mergePlan(graph, earlier, later, access);
        const names = loaded.map((t) => t.resource.label).join(", ");
        if (plan.mergeable) {
          const moves = plan.moved.map((m) => `move ${m.node.label} ${m.where === "before" ? `before ${earlier.label}` : `after ${later.label}`}`);
          const tail = [`saves ${formatByteSize(plan.bytes)}`, ...moves].join("; ");
          mergeable.add(later, `${later.label} into ${earlier.label} (${names}; ${tail})`);
          mergeBytes += plan.bytes;
          mergeDetails.push({
            earlier,
            later,
            attachments: loaded.map((t) => t.resource.label),
            bytesSaved: plan.bytes,
            moved: plan.moved,
            notes: plan.notes,
          });
        } else {
          const bytes = loaded.reduce((sum, t) => sum + t.loadBytes, 0);
          reopened.add(later, `${later.label} reloads ${names} (${formatByteSize(bytes)}) stored by ${earlier.label}: ${plan.text}`);
          reopenBytes += bytes;
          reopenDetails.push({
            earlier,
            later,
            attachments: loaded.map((t) => t.resource.label),
            reloadBytes: bytes,
            reason: plan.code,
            reasonText: plan.text,
            blockedBy: plan.blockedBy ?? null,
          });
        }
      }
    }
    if (mergeable.count) {
      const anyMoved = mergeDetails.some((d) => d.moved.length > 0);
      const notes = [...new Set(mergeDetails.flatMap((d) => d.notes))];
      add("mergeable-passes", "medium", "medium",
        `${_count(mergeable.count, "render pass", "render passes")} ${mergeable.count === 1 ? "loads" : "load"} what an earlier pass stored and could be recorded into that pass: ${mergeable.subjectText}. ` +
        `Recorded as one pass, the attachments stay in tile memory and a store and a load both go away (${formatByteSize(mergeBytes)} in all)` +
        `${anyMoved ? "; the passes named to move sit between the two and use none of what the first renders, so they can run earlier or later" : ""}.` +
        `${notes.length ? ` ${notes.join(" ")}` : ""}`, mergeable, { bytes: mergeBytes, details: mergeDetails });
    }
    if (reopened.count) {
      add("reopened-target", "low", "medium",
        `${_count(reopened.count, "render pass", "render passes")} ${reopened.count === 1 ? "reloads" : "reload"} an attachment an earlier pass stored, and the two can't simply be merged: ${reopened.subjectText}. ` +
        `Each is a store and a reload of the target (${formatByteSize(reopenBytes)} reloaded in all), which on a tiled GPU is a round trip through memory. ` +
        `The reason given is what would have to change: read the value another way (a copy made once, depth reconstructed from another target), reorder the pass that samples in between, or give the passes the same attachments.`,
        reopened, { bytes: reopenBytes, details: reopenDetails });
    }
  }

  // copy-through-pass: a pass that is one full-target draw sampling a texture
  // of the same size and format as the new target it clears and writes.
  {
    const folded = new _Folded();
    const details = [];
    let bytes = 0;
    for (const node of graph.nodes) {
      if (node.kind !== "render" || node.draws !== 1 || node.usesBundles || node.drawList.length !== 1) {
        continue;
      }
      const draw = node.drawList[0];
      if (!FULL_TARGET_VERTEX_COUNTS.has(draw.count) || draw.instances !== 1) {
        continue;
      }
      const colors = node.attachments.filter((t) => t.kind === "color");
      if (!colors.length || !colors.every((t) => t.loadOp === "clear")) {
        continue;
      }
      if (node.attachments.some((t) => t.kind === "depthStencil") && draw.usesDepth) {
        continue;
      }
      const target = colors[0];
      const source = node.reads.find((u) =>
        u.resource.type === "texture" && usageClass(u.usage) === "sampled" &&
        u.resource.key !== target.resource.key && u.version.producer &&
        u.resource.width === target.width && u.resource.height === target.height &&
        (u.resource.object?.format ?? "") === target.format &&
        (u.resource.object?.sampleCount ?? 1) === 1);
      if (!source) {
        continue;
      }
      folded.add(node, `${node.label} (samples ${source.resource.label}, stores ${formatByteSize(node.storeBytes)})`);
      bytes += node.storeBytes;
      details.push({ node, source: source.resource.label, target: target.resource.label, storeBytes: node.storeBytes });
    }
    if (folded.count) {
      add("copy-through-pass", "low", "low",
        `${_count(folded.count, "render pass", "render passes")} ${folded.count === 1 ? "is" : "are"} a single ${folded.count === 1 ? "draw" : "draw each"} of 3, 4 or 6 vertices that samples a texture of the same size and format as the new target it clears and writes: ${folded.subjectText}. ` +
        `Such a pass stores a whole new target (${formatByteSize(bytes)} in all) to change one image into another. A blended draw into the source, or the same draw as the last draw of the pass that renders the source (or the first of the pass that consumes the result), does it without the extra store and load. ` +
        `The draw is taken to cover the target from its vertex count; check that it does.`, folded, { bytes, details });
    }
  }

  findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || RULE_ORDER.indexOf(a.rule) - RULE_ORDER.indexOf(b.rule));

  const byNode = new Map();
  for (const f of findings) {
    for (const node of f.nodes) {
      const list = byNode.get(node);
      if (list) {
        list.push(f);
      } else {
        byNode.set(node, [f]);
      }
    }
  }
  return { findings, byNode };
}

/**
 * What a node touches, by subresource key: whether it reads it, writes it,
 * and whether any of that is other than as a render pass attachment (sampled,
 * a storage binding, a copy), which is what forbids it from being an
 * attachment of the same pass.
 */
function _accessMap(node) {
  const map = new Map();
  const note = (use, write) => {
    let entry = map.get(use.resource.key);
    if (!entry) {
      entry = { resource: use.resource, read: false, write: false, sampled: false };
      map.set(use.resource.key, entry);
    }
    if (write) {
      entry.write = true;
    } else {
      entry.read = true;
    }
    if (use.usage.split(", ").some((u) => usageClass(u) !== "attachment")) {
      entry.sampled = true;
    }
  };
  for (const use of node.reads) {
    note(use, false);
  }
  for (const use of node.writes) {
    note(use, true);
  }
  return map;
}

/**
 * The first resource two nodes can't be reordered across: one writes it and
 * the other reads or writes it. null when they are independent.
 */
function _conflict(accessA, accessB) {
  for (const [key, a] of accessA) {
    const b = accessB.get(key);
    if (b && (a.write || b.write)) {
      return { resource: a.resource, a, b };
    }
  }
  return null;
}

function _verb(entry) {
  return entry.sampled ? "samples" : (entry.write ? "writes" : "reads");
}

/**
 * Whether two render passes — the later loading attachments the earlier
 * stored — can be recorded as one, and if not, why.
 *
 * They can when:
 *   - neither samples an attachment the merged pass would write (a pass can't
 *     read what it is rendering to),
 *   - every node between them can be moved out of the way: before the first
 *     if it uses nothing the first writes (and writes nothing the first
 *     uses), else after the second on the same terms,
 *   - one pass's attachments are a subset of the other's, at one size and
 *     sample count, and the later pass loads the shared ones rather than
 *     clearing them.
 *
 * @returns {Object} { mergeable: true, bytes, moved: [{node, where}], notes }
 *   or { mergeable: false, code, text, blockedBy? } with code one of
 *   "samples-earlier-attachment", "intervening-pass", "different-attachments",
 *   "clears-shared-attachment", "shared-resource"
 */
function _mergePlan(graph, earlier, later, access) {
  const A = new Map(earlier.attachments.map((t) => [t.resource.key, t]));
  const B = new Map(later.attachments.map((t) => [t.resource.key, t]));
  const accessA = access(earlier);
  const accessB = access(later);
  // An attachment stays read-only in the merged pass only if every pass that
  // has it has it read-only; a read-only depth buffer may also be sampled.
  const readOnlyIn = (map, key) => !map.has(key) || map.get(key).readOnly === true;
  const writable = (key) => !(readOnlyIn(A, key) && readOnlyIn(B, key));
  const fail = (code, text, blockedBy) => ({ mergeable: false, code, text, blockedBy });

  // The later pass samples what the earlier renders to (or resolves into).
  for (const [key, t] of A) {
    if (accessB.get(key)?.sampled && writable(key)) {
      return fail("samples-earlier-attachment", `it samples ${t.resource.label}, which ${earlier.label} renders to, and a pass can't sample its own attachment`);
    }
    const resolveKey = t.resolveResource?.key;
    if (resolveKey && accessB.get(resolveKey)?.sampled) {
      return fail("samples-earlier-attachment", `it samples ${t.resolveResource.label}, which ${earlier.label} resolves into at its end`);
    }
  }
  for (const [key, t] of B) {
    if (accessA.get(key)?.sampled && writable(key)) {
      return fail("samples-earlier-attachment", `${earlier.label} samples ${t.resource.label}, which ${later.label} renders to`);
    }
  }

  // Every node in between has to move out: before the earlier pass, or after the later.
  const moved = [];
  const movedAfter = [];
  for (let k = earlier.ordinal + 1; k < later.ordinal; k++) {
    const node = graph.nodes[k];
    const accessK = access(node);
    const withEarlier = _conflict(accessK, accessA);
    // Going before the earlier pass also means passing every node already sent after.
    const withAfter = movedAfter.map((n) => _conflict(accessK, access(n))).find(Boolean) ?? null;
    if (!withEarlier && !withAfter) {
      moved.push({ node, where: "before" });
      continue;
    }
    const withLater = _conflict(accessK, accessB);
    if (!withLater) {
      moved.push({ node, where: "after" });
      movedAfter.push(node);
      continue;
    }
    const isAttachment = (c) => !!c && (A.has(c.resource.key) || B.has(c.resource.key) ||
      [...A.values(), ...B.values()].some((t) => t.resolveResource?.key === c.resource.key));
    const onAttachment = [withEarlier, withLater].find(isAttachment);
    if (onAttachment) {
      return fail("intervening-pass", `${node.label} ${_verb(onAttachment.a)} ${onAttachment.resource.label} in between`, node);
    }
    const first = withEarlier ?? withAfter;
    return fail("intervening-pass",
      `${node.label} runs in between and can't move: it uses ${first.resource.label}, which ${withEarlier ? earlier.label : "a pass before it"} ${_verb(first.b)}, and ${later.label} uses its ${withLater.resource.label}`, node);
  }

  // The attachment sets.
  const ta = earlier.attachments[0];
  const tb = later.attachments[0];
  if (ta.width !== tb.width || ta.height !== tb.height || ta.sampleCount !== tb.sampleCount) {
    const size = (t) => `${t.width}x${t.height}${t.sampleCount > 1 ? ` ${t.sampleCount}x` : ""}`;
    return fail("different-attachments", `the passes render at different sizes or sample counts (${size(ta)} and ${size(tb)})`);
  }
  const onlyA = [...A.keys()].filter((key) => !B.has(key));
  const onlyB = [...B.keys()].filter((key) => !A.has(key));
  const shared = [...B.keys()].filter((key) => A.has(key));
  if (!shared.length || (onlyA.length && onlyB.length)) {
    const resolved = onlyB.map((key) => B.get(key)).find((t) =>
      earlier.attachments.some((x) => x.resolveResource?.key === t.resource.key));
    if (resolved) {
      return fail("different-attachments",
        `${resolved.resource.label} is what ${earlier.label} resolves its multisampled attachment into; to merge, ${later.label} would have to draw into the multisampled attachment before the resolve`);
    }
    const list = (keys, map) => keys.map((key) => map.get(key).resource.label).join(", ");
    return fail("different-attachments",
      `their attachment sets differ (only ${earlier.label} has ${list(onlyA, A) || "nothing"}; only ${later.label} has ${list(onlyB, B) || "nothing"})`);
  }
  for (const key of shared) {
    const t = B.get(key);
    if (t.loadOp !== "load" && !t.readOnly) {
      return fail("clears-shared-attachment", `${later.label} clears ${t.resource.label} instead of loading it`);
    }
    const version = later.reads.find((u) => u.resource.key === key)?.version;
    const sameAsEarlier = earlier.reads.find((u) => u.resource.key === key)?.version === version;
    if (version && version.producer !== earlier && !(sameAsEarlier && !accessA.get(key)?.write)) {
      return fail("intervening-pass", `${version.producer?.label ?? "a queue write"} writes ${t.resource.label} in between`, version.producer ?? undefined);
    }
  }

  // Anything else one writes that the other uses can't share a pass either
  // (a render pass is one usage scope).
  for (const [key, b] of accessB) {
    if (A.has(key) || B.has(key)) {
      continue;
    }
    const a = accessA.get(key);
    if (a && (a.write || b.write)) {
      return fail("shared-resource", `${a.write ? earlier.label : later.label} writes ${b.resource.label}, which the other pass uses, and one pass can't do both`);
    }
  }

  let bytes = 0;
  for (const key of shared) {
    const a = A.get(key);
    const b = B.get(key);
    // The resolve still happens once, at the end of the merged pass.
    bytes += (a.storeBytes - a.resolveBytes) + b.loadBytes;
  }
  const notes = [];
  if (onlyA.length || onlyB.length) {
    const smaller = onlyA.length ? later : earlier;
    notes.push(`A pipeline has to match its pass's attachments, so the pipelines ${smaller.label} draws with need the other pass's extra attachments declared (color targets with writeMask 0, a depth-stencil state that neither tests nor writes).`);
  }
  if (shared.some((key) => A.get(key).kind === "depthStencil" && !!A.get(key).readOnly !== !!B.get(key).readOnly)) {
    notes.push("The depth-stencil attachment is read-only in only one of the two; merged, it is writable and that pass's pipelines keep depthWriteEnabled false.");
  }
  const uploads = [];
  for (const use of later.reads) {
    if (use.version.host && use.version.after >= earlier.ordinal && accessA.has(use.resource.key) && !uploads.includes(use.resource.label)) {
      uploads.push(use.resource.label);
    }
  }
  if (uploads.length) {
    notes.push(`Both passes read ${uploads.slice(0, 3).join(", ")}${uploads.length > 3 ? ` and ${uploads.length - 3} more` : ""}, rewritten by a queue write between them; merged, each pass's data needs its own buffer or offset.`);
  }
  return { mergeable: true, bytes, moved, notes };
}

/**
 * Convenience: collect the passes and build the graph in one call.
 * @returns {Object} graph with the collection warnings prepended
 */
export function buildFrameRenderGraph(commands, resolver) {
  const { passes, warnings } = collectFramePasses(commands, resolver);
  const graph = buildRenderGraph(passes);
  graph.warnings.unshift(...warnings);
  return graph;
}
