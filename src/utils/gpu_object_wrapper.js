import { Signal } from "./signal.js";
import { getStacktrace } from "./stacktrace.js";

export const GPUObjectTypes = new Set([
  GPUAdapter,
  GPUDevice,
  GPUBuffer,
  GPUTexture,
  GPUTextureView,
  GPUSampler,
  GPUBindGroupLayout,
  GPUBindGroup,
  GPUPipelineLayout,
  GPUShaderModule,
  GPUComputePipeline,
  GPURenderPipeline,
  GPUCommandBuffer,
  GPUCommandEncoder,
  GPUComputePassEncoder,
  GPURenderPassEncoder,
  GPURenderBundle,
  GPURenderBundleEncoder,
  GPUQueue,
  GPUQuerySet,
  GPUCanvasContext
]);

export const GPUCreateMethods = new Set([
  "createBuffer",
  "createTexture",
  "createSampler",
  "importExternalTexture",
  "createBindGroupLayout",
  "createPipelineLayout",
  "createBindGroup",
  "createShaderModule",
  "createComputePipeline",
  "createRenderPipeline",
  "createComputePipelineAsync",
  "createRenderPipelineAsync",
  "createCommandEncoder",
  "createRenderBundleEncoder",
  "createQuerySet",
  "createView",
]);

// The methods whose stacktrace the "Object Stacktraces" setting records: everything
// that produces a GPU object the Inspect panel lists.
export const GPUStacktraceMethods = new Set([
  ...GPUCreateMethods,
  "requestAdapter",
  "requestDevice",
  "getCurrentTexture",
]);

// How a wrapped method is dispatched, decided once per method at wrap time.
//   Generic      - every call goes through onPreCall/onPostCall.
//   Command      - a pure recording call (draws, copies, most pass state, queue
//                  writes) that the inspector only looks at while a frame capture
//                  is recording. Outside a capture it calls the native method
//                  directly: no argument array, no callbacks.
//   SetPipeline / SetBindGroup - as Command, but a live shader edit can swap in a
//                  replacement pipeline or bind group, which is checked only once
//                  an edit has been made (replacementsActive).
//   EndPass      - as Command, unless the pass carries per-pass timestamp state.
//   Bundle       - a GPURenderBundleEncoder method. Bundles record their commands
//                  for later capture replay on every call, so they always take the
//                  generic path; the kind tells onPostCall so without an instanceof.
export const CallKind = Object.freeze({
  Generic: 0,
  Command: 1,
  SetPipeline: 2,
  SetBindGroup: 3,
  EndPass: 4,
  Bundle: 5,
});

// Live pass ablation (see src/utils/pass_ablation.js): what a render pass
// marked for ablation drops. The mark is the role's number on the pass encoder
// (`__ablate`), so a wrapped method compares one property against a constant
// decided when it was wrapped.
//   Draws - "skip-draws": draw, drawIndexed, drawIndirect, drawIndexedIndirect and
//           executeBundles are not issued, leaving the pass's load, store and
//           fixed overhead.
//   State - "scissor": the pass is given a 1x1 scissor rect when it begins, and
//           the page's own setScissorRect/setViewport are dropped so it stays
//           that way: the geometry is still processed, almost nothing is shaded.
export const AblationRole = Object.freeze({
  None: 0,
  Draws: 1,
  State: 2,
});

const ABLATION_DRAW_METHODS = new Set(["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect", "executeBundles"]);
const ABLATION_STATE_METHODS = new Set(["setScissorRect", "setViewport"]);

export class GPUObjectWrapper {
  constructor(idGenerator) {
    this._idGenerator = idGenerator;
    // Called before and after every wrapped method. Plain callbacks rather than
    // Signals: these fire on every WebGPU call, and Signal.emit costs a
    // rest-parameter array plus a Map iterator per emit (~10ns, against ~5ns for
    // a direct call) for what is always a single listener — the inspector.
    // onPreCall returning true suppresses the underlying call.
    this.onPreCall = null;
    this.onPostCall = null;
    // The promise signals fire only on the async entry points (requestAdapter,
    // requestDevice, createPipelineAsync, mapAsync), so they stay Signals.
    this.onPromise = new Signal();
    this.onPromiseResolve = new Signal();
    // Fired when an async entry point's promise rejects, with
    // (object, method, args, id, error, stacktrace). The rejection still reaches
    // the page; this only lets the inspector clean up (e.g. a pending async pipeline).
    this.onPromiseReject = new Signal();
    // Mirrors the inspector's "a frame capture is recording" state. While false,
    // CallKind.Command methods skip onPreCall/onPostCall entirely.
    this.captureActive = false;
    this.suspended = false;
    // Set once a live shader edit has created a replacement pipeline or bind group;
    // until then setPipeline/setBindGroup have nothing to substitute.
    this.replacementsActive = false;
    // Two independent stacktrace switches, because they differ by orders of
    // magnitude in cost. recordObjectStacktraces captures where each GPU object is
    // created: only the creation methods (GPUStacktraceMethods) pay, at most a few
    // hundred captures per frame on a busy page. recordCommandStacktraces captures
    // every call, for a frame capture that asked for per-command stacktraces; it
    // covers the thousands of setBindGroup/draw calls a frame makes, so it is only
    // raised for the captured frames. One flag used to serve both, which made the
    // panel's "Object Stacktraces" setting capture a stacktrace on every draw and
    // bind group set: ~5us each, enough to halve the frame rate of a page issuing a
    // few thousand of them.
    this.recordObjectStacktraces = false;
    this.recordCommandStacktraces = false;
    // Live pass ablation, null except while one runs: { active, mode, match,
    // labels, hits }. Every render pass begun while it is set has its label
    // counted in `labels`; while `active`, a pass whose label `match` accepts
    // is ablated in `mode` ("scissor" or "skip-draws") and counted in `hits`.
    // The draw and state methods test `ablation !== null` first, so this costs
    // one comparison per call when nothing is being ablated.
    this.ablation = null;
    this._skipRecord = 0;
    // The unwrapped setScissorRect, for the 1x1 scissor an ablated pass is given.
    this._nativeSetScissorRect = GPURenderPassEncoder.prototype.setScissorRect;
    this._wrapGPUTypes();
  }

  // Called for every beginRenderPass while an ablation is set up.
  _ablatePass(pass, descriptor) {
    const ablation = this.ablation;
    const label = (descriptor && typeof descriptor.label === "string") ? descriptor.label : "";
    if (ablation.labels) {
      ablation.labels.set(label, (ablation.labels.get(label) ?? 0) + 1);
    }
    if (!ablation.active || !pass || !ablation.match(label)) {
      return;
    }
    ablation.hits++;
    if (ablation.mode === "scissor") {
      this._nativeSetScissorRect.call(pass, 0, 0, 1, 1);
      pass.__ablate = AblationRole.State;
    } else {
      pass.__ablate = AblationRole.Draws;
    }
  }

  _wrapGPUTypes() {
    GPU.prototype.requestAdapter = this._wrapMethod("requestAdapter", GPU.prototype.requestAdapter);
    GPU.prototype.getPreferredFormat = this._wrapMethod("getPreferredFormat", GPU.prototype.getPreferredFormat);

    GPUAdapter.prototype.requestDevice = this._wrapMethod("requestDevice", GPUAdapter.prototype.requestDevice);

    GPUDevice.prototype.destroy = this._wrapMethod("destroy", GPUDevice.prototype.destroy);
    GPUDevice.prototype.createBuffer = this._wrapMethod("createBuffer", GPUDevice.prototype.createBuffer);
    GPUDevice.prototype.createTexture = this._wrapMethod("createTexture", GPUDevice.prototype.createTexture);
    GPUDevice.prototype.createSampler = this._wrapMethod("createSampler", GPUDevice.prototype.createSampler);
    GPUDevice.prototype.importExternalTexture = this._wrapMethod("importExternalTexture", GPUDevice.prototype.importExternalTexture);
    GPUDevice.prototype.createBindGroupLayout = this._wrapMethod("createBindGroupLayout", GPUDevice.prototype.createBindGroupLayout);
    GPUDevice.prototype.createPipelineLayout = this._wrapMethod("createPipelineLayout", GPUDevice.prototype.createPipelineLayout);
    GPUDevice.prototype.createBindGroup = this._wrapMethod("createBindGroup", GPUDevice.prototype.createBindGroup);
    GPUDevice.prototype.createShaderModule = this._wrapMethod("createShaderModule", GPUDevice.prototype.createShaderModule);
    GPUDevice.prototype.createComputePipeline = this._wrapMethod("createComputePipeline", GPUDevice.prototype.createComputePipeline);
    GPUDevice.prototype.createRenderPipeline = this._wrapMethod("createRenderPipeline", GPUDevice.prototype.createRenderPipeline);
    GPUDevice.prototype.createComputePipelineAsync = this._wrapMethod("createComputePipelineAsync", GPUDevice.prototype.createComputePipelineAsync);
    GPUDevice.prototype.createRenderPipelineAsync = this._wrapMethod("createRenderPipelineAsync", GPUDevice.prototype.createRenderPipelineAsync);
    GPUDevice.prototype.createCommandEncoder = this._wrapMethod("createCommandEncoder", GPUDevice.prototype.createCommandEncoder);
    GPUDevice.prototype.createRenderBundleEncoder = this._wrapMethod("createRenderBundleEncoder", GPUDevice.prototype.createRenderBundleEncoder);
    GPUDevice.prototype.createQuerySet = this._wrapMethod("createQuerySet", GPUDevice.prototype.createQuerySet);

    GPUBuffer.prototype.mapAsync = this._wrapMethod("mapAsync", GPUBuffer.prototype.mapAsync);
    GPUBuffer.prototype.getMappedRange = this._wrapMethod("getMappedRange", GPUBuffer.prototype.getMappedRange);
    GPUBuffer.prototype.unmap = this._wrapMethod("unmap", GPUBuffer.prototype.unmap);
    GPUBuffer.prototype.destroy = this._wrapMethod("destroy", GPUBuffer.prototype.destroy);

    GPUTexture.prototype.createView = this._wrapMethod("createView", GPUTexture.prototype.createView);
    GPUTexture.prototype.destroy = this._wrapMethod("destroy", GPUTexture.prototype.destroy);

    GPUShaderModule.prototype.getCompilationInfo = this._wrapMethod("getCompilationInfo", GPUShaderModule.prototype.getCompilationInfo);

    GPUComputePipeline.prototype.getBindGroupLayout = this._wrapMethod("getBindGroupLayout", GPUComputePipeline.prototype.getBindGroupLayout);

    GPURenderPipeline.prototype.getBindGroupLayout = this._wrapMethod("getBindGroupLayout", GPURenderPipeline.prototype.getBindGroupLayout);

    GPUCommandEncoder.prototype.beginRenderPass = this._wrapMethod("beginRenderPass", GPUCommandEncoder.prototype.beginRenderPass);
    GPUCommandEncoder.prototype.beginComputePass = this._wrapMethod("beginComputePass", GPUCommandEncoder.prototype.beginComputePass);
    GPUCommandEncoder.prototype.copyBufferToBuffer = this._wrapMethod("copyBufferToBuffer", GPUCommandEncoder.prototype.copyBufferToBuffer, CallKind.Command);
    GPUCommandEncoder.prototype.copyBufferToTexture = this._wrapMethod("copyBufferToTexture", GPUCommandEncoder.prototype.copyBufferToTexture, CallKind.Command);
    GPUCommandEncoder.prototype.copyTextureToBuffer = this._wrapMethod("copyTextureToBuffer", GPUCommandEncoder.prototype.copyTextureToBuffer, CallKind.Command);
    GPUCommandEncoder.prototype.copyTextureToTexture = this._wrapMethod("copyTextureToTexture", GPUCommandEncoder.prototype.copyTextureToTexture, CallKind.Command);
    GPUCommandEncoder.prototype.clearBuffer = this._wrapMethod("clearBuffer", GPUCommandEncoder.prototype.clearBuffer, CallKind.Command);
    GPUCommandEncoder.prototype.resolveQuerySet = this._wrapMethod("resolveQuerySet", GPUCommandEncoder.prototype.resolveQuerySet, CallKind.Command);
    GPUCommandEncoder.prototype.finish = this._wrapMethod("finish", GPUCommandEncoder.prototype.finish);
    GPUCommandEncoder.prototype.pushDebugGroup = this._wrapMethod("pushDebugGroup", GPUCommandEncoder.prototype.pushDebugGroup, CallKind.Command);
    GPUCommandEncoder.prototype.popDebugGroup = this._wrapMethod("popDebugGroup", GPUCommandEncoder.prototype.popDebugGroup, CallKind.Command);
    GPUCommandEncoder.prototype.insertDebugMarker = this._wrapMethod("insertDebugMarker", GPUCommandEncoder.prototype.insertDebugMarker, CallKind.Command);

    GPUComputePassEncoder.prototype.setPipeline = this._wrapMethod("setPipeline", GPUComputePassEncoder.prototype.setPipeline, CallKind.SetPipeline);
    GPUComputePassEncoder.prototype.dispatchWorkgroups = this._wrapMethod("dispatchWorkgroups", GPUComputePassEncoder.prototype.dispatchWorkgroups, CallKind.Command);
    GPUComputePassEncoder.prototype.dispatchWorkgroupsIndirect = this._wrapMethod("dispatchWorkgroupsIndirect", GPUComputePassEncoder.prototype.dispatchWorkgroupsIndirect, CallKind.Command);
    GPUComputePassEncoder.prototype.end = this._wrapMethod("end", GPUComputePassEncoder.prototype.end, CallKind.EndPass);
    GPUComputePassEncoder.prototype.setBindGroup = this._wrapMethod("setBindGroup", GPUComputePassEncoder.prototype.setBindGroup, CallKind.SetBindGroup);
    GPUComputePassEncoder.prototype.pushDebugGroup = this._wrapMethod("pushDebugGroup", GPUComputePassEncoder.prototype.pushDebugGroup, CallKind.Command);
    GPUComputePassEncoder.prototype.popDebugGroup = this._wrapMethod("popDebugGroup", GPUComputePassEncoder.prototype.popDebugGroup, CallKind.Command);
    GPUComputePassEncoder.prototype.insertDebugMarker = this._wrapMethod("insertDebugMarker", GPUComputePassEncoder.prototype.insertDebugMarker, CallKind.Command);

    GPURenderPassEncoder.prototype.setViewport = this._wrapMethod("setViewport", GPURenderPassEncoder.prototype.setViewport, CallKind.Command);
    GPURenderPassEncoder.prototype.setScissorRect = this._wrapMethod("setScissorRect", GPURenderPassEncoder.prototype.setScissorRect, CallKind.Command);
    GPURenderPassEncoder.prototype.setBlendConstant = this._wrapMethod("setBlendConstant", GPURenderPassEncoder.prototype.setBlendConstant, CallKind.Command);
    GPURenderPassEncoder.prototype.setStencilReference = this._wrapMethod("setStencilReference", GPURenderPassEncoder.prototype.setStencilReference, CallKind.Command);
    GPURenderPassEncoder.prototype.beginOcclusionQuery = this._wrapMethod("beginOcclusionQuery", GPURenderPassEncoder.prototype.beginOcclusionQuery, CallKind.Command);
    GPURenderPassEncoder.prototype.endOcclusionQuery = this._wrapMethod("endOcclusionQuery", GPURenderPassEncoder.prototype.endOcclusionQuery, CallKind.Command);
    GPURenderPassEncoder.prototype.executeBundles = this._wrapMethod("executeBundles", GPURenderPassEncoder.prototype.executeBundles, CallKind.Command);
    GPURenderPassEncoder.prototype.end = this._wrapMethod("end", GPURenderPassEncoder.prototype.end, CallKind.EndPass);
    GPURenderPassEncoder.prototype.setPipeline = this._wrapMethod("setPipeline", GPURenderPassEncoder.prototype.setPipeline, CallKind.SetPipeline);
    GPURenderPassEncoder.prototype.setIndexBuffer = this._wrapMethod("setIndexBuffer", GPURenderPassEncoder.prototype.setIndexBuffer, CallKind.Command);
    GPURenderPassEncoder.prototype.setVertexBuffer = this._wrapMethod("setVertexBuffer", GPURenderPassEncoder.prototype.setVertexBuffer, CallKind.Command);
    GPURenderPassEncoder.prototype.draw = this._wrapMethod("draw", GPURenderPassEncoder.prototype.draw, CallKind.Command);
    GPURenderPassEncoder.prototype.drawIndexed = this._wrapMethod("drawIndexed", GPURenderPassEncoder.prototype.drawIndexed, CallKind.Command);
    GPURenderPassEncoder.prototype.drawIndirect = this._wrapMethod("drawIndirect", GPURenderPassEncoder.prototype.drawIndirect, CallKind.Command);
    GPURenderPassEncoder.prototype.drawIndexedIndirect = this._wrapMethod("drawIndexedIndirect", GPURenderPassEncoder.prototype.drawIndexedIndirect, CallKind.Command);
    GPURenderPassEncoder.prototype.setBindGroup = this._wrapMethod("setBindGroup", GPURenderPassEncoder.prototype.setBindGroup, CallKind.SetBindGroup);
    GPURenderPassEncoder.prototype.pushDebugGroup = this._wrapMethod("pushDebugGroup", GPURenderPassEncoder.prototype.pushDebugGroup, CallKind.Command);
    GPURenderPassEncoder.prototype.popDebugGroup = this._wrapMethod("popDebugGroup", GPURenderPassEncoder.prototype.popDebugGroup, CallKind.Command);
    GPURenderPassEncoder.prototype.insertDebugMarker = this._wrapMethod("insertDebugMarker", GPURenderPassEncoder.prototype.insertDebugMarker, CallKind.Command);

    GPUQueue.prototype.submit = this._wrapMethod("submit", GPUQueue.prototype.submit);
    GPUQueue.prototype.writeBuffer = this._wrapMethod("writeBuffer", GPUQueue.prototype.writeBuffer, CallKind.Command);
    GPUQueue.prototype.writeTexture = this._wrapMethod("writeTexture", GPUQueue.prototype.writeTexture, CallKind.Command);
    GPUQueue.prototype.copyExternalImageToTexture = this._wrapMethod("copyExternalImageToTexture", GPUQueue.prototype.copyExternalImageToTexture, CallKind.Command);

    GPUQuerySet.prototype.destroy = this._wrapMethod("destroy", GPUQuerySet.prototype.destroy);

    GPUCanvasContext.prototype.configure = this._wrapMethod("configure", GPUCanvasContext.prototype.configure);
    GPUCanvasContext.prototype.unconfigure = this._wrapMethod("unconfigure", GPUCanvasContext.prototype.unconfigure);
    GPUCanvasContext.prototype.getCurrentTexture = this._wrapMethod("getCurrentTexture", GPUCanvasContext.prototype.getCurrentTexture);

    GPURenderBundleEncoder.prototype.draw = this._wrapMethod("draw", GPURenderBundleEncoder.prototype.draw, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.drawIndexed = this._wrapMethod("drawIndexed", GPURenderBundleEncoder.prototype.drawIndexed, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.drawIndirect = this._wrapMethod("drawIndirect", GPURenderBundleEncoder.prototype.drawIndirect, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.drawIndexedIndirect = this._wrapMethod("drawIndexedIndirect", GPURenderBundleEncoder.prototype.drawIndexedIndirect, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.finish = this._wrapMethod("finish", GPURenderBundleEncoder.prototype.finish, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.insertDebugMarker = this._wrapMethod("insertDebugMarker", GPURenderBundleEncoder.prototype.insertDebugMarker, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.popDebugGroup = this._wrapMethod("popDebugGroup", GPURenderBundleEncoder.prototype.popDebugGroup, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.pushDebugGroup = this._wrapMethod("pushDebugGroup", GPURenderBundleEncoder.prototype.pushDebugGroup, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.setBindGroup = this._wrapMethod("setBindGroup", GPURenderBundleEncoder.prototype.setBindGroup, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.setIndexBuffer = this._wrapMethod("setIndexBuffer", GPURenderBundleEncoder.prototype.setIndexBuffer, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.setPipeline = this._wrapMethod("setPipeline", GPURenderBundleEncoder.prototype.setPipeline, CallKind.Bundle);
    GPURenderBundleEncoder.prototype.setVertexBuffer = this._wrapMethod("setVertexBuffer", GPURenderBundleEncoder.prototype.setVertexBuffer, CallKind.Bundle);
  }

  disableRecording() {
    this._skipRecord++;
  }

  enableRecording() {
    this._skipRecord--;
    if (this._skipRecord < 0) {
      this._skipRecord = 0; // If this happened, we did something wrong and disable/enable calls are unbalanced.
    }
  }

  get isRecordingEnabled() {
    return this._skipRecord === 0;
  }

  _wrapMethod(method, origMethod, kind) {
    const self = this;
    if (typeof origMethod !== "function") return origMethod;
    kind = kind ?? CallKind.Generic;
    // Decided once per wrapped method, not per call: whether this method creates
    // an object whose creation site the "Object Stacktraces" setting records.
    const isCreateMethod = GPUStacktraceMethods.has(method);
    // Handed to onPostCall so it needn't test `object instanceof GPURenderBundleEncoder`.
    const isBundle = kind === CallKind.Bundle;
    // Command-like methods that can bypass the inspector while no capture is recording.
    const hasFastPath = kind === CallKind.Command || kind === CallKind.SetPipeline ||
      kind === CallKind.SetBindGroup || kind === CallKind.EndPass;
    // What a live pass ablation drops of this method, if anything. Render bundle
    // encoders are left alone: a bundle's draws go when its executeBundles does.
    const ablationRole = isBundle ? AblationRole.None
      : ABLATION_DRAW_METHODS.has(method) ? AblationRole.Draws
      : ABLATION_STATE_METHODS.has(method) ? AblationRole.State
      : AblationRole.None;
    const isBeginRenderPass = method === "beginRenderPass";
    // One function per wrapped method, with the fast path at the top rather than a
    // separate wrapper calling into this one: an extra frame would shift the
    // stacktraces a capture records (see stacktrace.js, which skips this frame).
    return function () {
      const object = this;
      if (self.suspended && !self.captureActive && !self.replacementsActive &&
          !self.ablation && method !== "submit" && method !== "finish" &&
          method !== "destroy" && kind !== CallKind.EndPass) {
        return origMethod.apply(object, arguments);
      }

      // A live pass ablation drops this call if the pass is marked for it.
      if (ablationRole !== AblationRole.None && self.ablation !== null && object.__ablate === ablationRole) {
        return undefined;
      }

      // Outside a frame capture, the inspector does nothing for a draw, a copy or a
      // pass state change; it used to build an argument array and run both callbacks
      // (dozens of method-name compares) on every one of them. Call straight through.
      if (hasFastPath && (!self.captureActive || self._skipRecord > 0)) {
        if (kind === CallKind.Command || self._skipRecord > 0) {
          return origMethod.apply(object, arguments);
        }
        if (kind === CallKind.EndPass) {
          // A pass given a timestamp slot by a capture resolves it when it ends,
          // even if the capture stopped recording in between.
          if (object.__timestampCapture === undefined) {
            return origMethod.apply(object, arguments);
          }
        } else if (!self.replacementsActive) {
          return origMethod.apply(object, arguments);
        } else {
          // A live shader edit recreated pipelines and bind groups; substitute the
          // replacement. The record is read off the object (see
          // _trackReplaceableObject in the inspector).
          const index = kind === CallKind.SetPipeline ? 0 : 1;
          const ref = arguments[index]?.__replacementRef;
          if (ref === undefined || !ref.replacement) {
            return origMethod.apply(object, arguments);
          }
          const replaced = Array.prototype.slice.call(arguments);
          replaced[index] = ref.replacement;
          return origMethod.apply(object, replaced);
        }
      }

      // Copying `arguments` dominated the inspector's per-call cost: the
      // `[...arguments]` this used to do goes through the iterator protocol and
      // measured ~208ns, against ~24ns for slice and ~6ns for an indexed copy.
      // A real, mutable Array is required — _preMethodCall rewrites entries and
      // the capture path treats it as an array — so build one directly and fall
      // back to slice for the rare longer argument lists.
      const argCount = arguments.length;
      let args;
      switch (argCount) {
        case 0: args = []; break;
        case 1: args = [arguments[0]]; break;
        case 2: args = [arguments[0], arguments[1]]; break;
        case 3: args = [arguments[0], arguments[1], arguments[2]]; break;
        case 4: args = [arguments[0], arguments[1], arguments[2], arguments[3]]; break;
        case 5: args = [arguments[0], arguments[1], arguments[2], arguments[3], arguments[4]]; break;
        // 6 covers setViewport, the widest signature in the API.
        case 6: args = [arguments[0], arguments[1], arguments[2], arguments[3], arguments[4], arguments[5]]; break;
        default: args = Array.prototype.slice.call(arguments); break;
      }

      if (self._skipRecord > 0) {
        return origMethod.apply(object, args);
      }

      // Allow the arguments to be modified before the method is called.
      if (self.onPreCall !== null && self.onPreCall(object, method, args)) {
        return undefined;
      }

      // Call the original method.
      let result;
      try {
        result = origMethod.apply(object, args);
      } catch (error) {
        // A synchronous WebIDL conversion failure still needs to close our scope.
        if (args.__inspectorScope) object.popErrorScope().catch(console.error);
        throw error;
      }

      if (isBeginRenderPass && self.ablation !== null) {
        self._ablatePass(result, args[0]);
      }

      // Stacktraces are opt-in. Capturing one costs ~16us (see stacktrace.js),
      // which dominates the inspector's overhead on pages that create views or
      // bind groups per frame — this used to fire unconditionally for every create
      // method. The panel's "Object Stacktraces" setting records creation methods
      // only; captures that ask for per-command stacktraces record every call.
      const stacktrace = (self.recordCommandStacktraces || (isCreateMethod && self.recordObjectStacktraces))
        ? getStacktrace() : undefined;

      // If it was an async method it will have returned a Promise
      if (result instanceof Promise) {
        const id = self._idGenerator.getNextId(object);
        self.onPromise.emit(object, method, args, id, stacktrace);
        // Chain rather than wrap in a new Promise: a rejection (mapAsync on a
        // destroyed buffer, a failed requestDevice or createRenderPipelineAsync)
        // must reach the page. The previous wrapper only listened for success, so
        // a rejected call left the page awaiting a promise that never settled.
        return result.then((value) => {
          try {
            self.onPromiseResolve.emit(object, method, args, id, value, stacktrace);
          } catch (e) {
            // The inspector's bookkeeping must never change what the page sees.
            console.error(e);
          }
          return value;
        }, (error) => {
          try {
            self.onPromiseReject.emit(object, method, args, id, error, stacktrace);
          } catch (e) {
            console.error(e);
          }
          throw error;
        });
      }

      // Otherwise it's a synchronous method
      if (self.onPostCall !== null) {
        self.onPostCall(object, method, args, result, stacktrace, isBundle);
      }

      return result;
    };
  }
}
