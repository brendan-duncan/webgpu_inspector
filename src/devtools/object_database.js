import { Actions, PanelActions } from "../utils/actions.js";
import { Signal } from "../utils/signal.js";
import * as GPU from "./gpu_objects/index.js";
import { contextOfId } from "../utils/worker_context.js";

export class ObjectDatabase {
  constructor(port) {
    this.port = port;
    this.frameTime = 0;
    this.errorCount = 0;

    this.allObjects = new Map();
    this.adapters = new Map();
    this.devices = new Map();
    this.canvasContexts = new Map();
    this.samplers = new Map();
    this.textures = new Map();
    this.textureViews = new Map();
    this.buffers = new Map();
    this.bindGroups = new Map();
    this.bindGroupLayouts = new Map();
    this.shaderModules = new Map();
    this.pipelineLayouts = new Map();
    this.renderPipelines = new Map();
    this.computePipelines = new Map();
    this.renderBundles = new Map();
    this.pendingRenderPipelines = new Map();
    this.pendingComputePipelines = new Map();
    this.validationErrors = new Map();

    this.capturedObjects = new Map();

    // Inspected Web Workers by context index (the page is context 0): { name, parent, url, terminated }.
    // An object's context is encoded in its id; see utils/worker_context.js.
    this.workerContexts = new Map();

    this.inspectedObject = null;

    this.onDeleteObject = new Signal();
    this.onResolvePendingObject = new Signal();
    this.onAddObject = new Signal();
    this.onDeltaFrameTime = new Signal();
    this.onEndFrame = new Signal();
    this.onAdapterInfo = new Signal();
    this.onObjectLabelChanged = new Signal();
    this.onValidationError = new Signal();
    // Emitted with (id, object, reason) when a resource an object references was destroyed.
    this.onObjectInvalidated = new Signal();
    this.onCapturedObjectsChanged = new Signal();
    // Emitted with the leak record when an object is garbage collected without destroy().
    this.onLeakedObject = new Signal();
    // Buffers, textures and devices garbage collected without destroy(): snapshots
    // of what the objects were, since the objects themselves are deleted next.
    this.leakedObjects = [];

    this.totalTextureMemory = 0;
    this.totalBufferMemory = 0;

    this.deltaFrameTime = -1;
    this.cpuFrameTime = -1;        // main-thread submit time of the last frame (ms)
    this.gpuFrameTime = -1;        // GPU busy time of the last captured frame (ms); set by CaptureData
    this.refreshPeriod = 0;        // estimated display refresh interval (ms)
    this.skippedFrames = 0;        // frames dropped in the last interval
    this.totalSkippedFrames = 0;   // cumulative dropped frames since load

    const self = this;

    port.addListener((message) => {
      switch (message.action) {
        case Actions.DeltaTime:
          this.deltaFrameTime = message.deltaTime;
          this.cpuFrameTime = message.cpuTime ?? -1;
          this.refreshPeriod = message.refresh ?? 0;
          this.skippedFrames = message.skipped ?? 0;
          this.totalSkippedFrames += (message.skipped ?? 0);
          this.onDeltaFrameTime.emit();
          break;
        case Actions.WorkerCreated:
          self.workerContexts.set(message.context, {
            name: message.name || `Worker ${message.context}`,
            parent: message.parent ?? 0,
            url: message.url ?? "",
            terminated: false
          });
          break;
        case Actions.WorkerTerminated:
          self._removeWorkerContext(message.context);
          break;
        case Actions.GarbageCollectedLeak: {
          const object = self.getObject(message.id);
          if (object) {
            const record = {
              id: object.id,
              type: object.constructor.className,
              label: object.label,
              bytes: object.constructor.className === "Buffer" ? (object.size ?? 0)
                : object.getGpuSize ? Math.max(0, object.getGpuSize()) : 0,
              stacktrace: object.stacktrace,
              time: performance.now(),
            };
            // Keep the most recent ones; a leak in a render loop never stops.
            if (self.leakedObjects.length >= 10000) {
              self.leakedObjects.shift();
            }
            self.leakedObjects.push(record);
            self.onLeakedObject.emit(record);
          }
          break;
        }
        case Actions.ValidationError: {
          const errorMessage = message.message;
          const stacktrace = message.stacktrace;
          const objectId = message.id ?? 0;
          if (self.validationErrors.has(errorMessage)) {
            return;
          }
          const errorObj = new GPU.ValidationError(++self.errorCount, objectId, errorMessage, stacktrace);
          self.validationErrors.set(errorMessage, errorObj);
          self.onValidationError.emit(errorObj);
          break;
        }
        // Sent when the page calls destroy(), so the GPU resource really is gone and anything
        // referencing it is now unusable.
        case Actions.DeleteObject:
          self._deleteObject(message.id, true, true);
          break;
        // Sent when the page's wrapper object was garbage collected. That says nothing about the
        // underlying GPU resource: a pipeline keeps its layout and shader modules alive internally,
        // and a bind group keeps its layout and resources alive, long after the page drops its own
        // references. So drop the object from the database, but don't invalidate its dependents.
        case Actions.DeleteObjects: {
          const objects = message.idList;
          for (const id of objects) {
            self._deleteObject(id, true, false);
          }
          break;
        }
        case Actions.ResolveAsyncObject:
          self._resolvePendingObject(message.id);
          break;
        case Actions.ObjectSetLabel:
          self._setObjectLabel(message.id, message.label);
          break;
        case Actions.AddObject: {
          const pending = !!message.pending;
          const id = message.id;
          const parent = message.parent;
          const stacktrace = message.stacktrace ?? "";
          let descriptor = null;
          try {
            descriptor = message.descriptor ? JSON.parse(message.descriptor) : null;
          } catch (e) {
            break;
          }
          switch (message.type) {
            case "Adapter": {
              const obj = new GPU.Adapter(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "Device": {
              const obj = new GPU.Device(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "CanvasContext": {
              // configure() can be called more than once on a context (e.g. on
              // resize). Update the existing entry's descriptor rather than
              // creating a duplicate.
              const prevContext = self.canvasContexts.get(id);
              if (prevContext) {
                prevContext.descriptor = descriptor;
                return;
              }
              const obj = new GPU.CanvasContext(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "ShaderModule": {
              const obj = new GPU.ShaderModule(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              obj.size = descriptor?.code?.length ?? 0;
              break;
            }
            case "Buffer": {
              const obj = new GPU.Buffer(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              obj.size = descriptor?.size ?? 0;
              this.totalBufferMemory += obj.size;
              break;
            }
            case "Texture": {
              const prevTexture = self.textures.get(id);
              if (prevTexture) {
                let size = prevTexture.getGpuSize();
                if (size != -1) {
                  this.totalTextureMemory -= size;
                }
                prevTexture.descriptor = descriptor;
                size = prevTexture.getGpuSize();
                if (size != -1) {
                  this.totalTextureMemory += size;
                }
                return;
              }
              const obj = new GPU.Texture(id, descriptor, stacktrace);
              const size = obj.getGpuSize();
              if (size != -1) {
                this.totalTextureMemory += size;
              }
              self._addObject(obj, parent, pending);
              break;
            }
            case "TextureView": {
              const prevView = self.textureViews.get(id);
              if (prevView) {
                prevView.descriptor = descriptor;
                return;
              }
              const obj = new GPU.TextureView(id, parent, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "Sampler": {
              const obj = new GPU.Sampler(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "BindGroup": {
              const obj = new GPU.BindGroup(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "BindGroupLayout": {
              const obj = new GPU.BindGroupLayout(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "RenderPipeline": {
              const obj = new GPU.RenderPipeline(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "ComputePipeline": {
              const obj = new GPU.ComputePipeline(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "PipelineLayout": {
              const obj = new GPU.PipelineLayout(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            }
            case "RenderBundle": {
              const obj = new GPU.RenderBundle(id, descriptor, stacktrace);
              self._addObject(obj, parent, pending);
              break;
            
            }
          }
          break;
        }
      }
    });
  }

  // The display name of the worker that owns an object, or null for the page's objects.
  getContextName(id) {
    const context = contextOfId(id);
    if (context === 0) {
      return null;
    }
    return this.workerContexts.get(context)?.name ?? `Worker ${context}`;
  }

  // A worker was terminated or closed: drop its objects, and those of the workers it
  // created (which ended with it).
  _removeWorkerContext(context) {
    if (!context) {
      return;
    }
    const removed = new Set([context]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const [index, info] of this.workerContexts) {
        if (!removed.has(index) && removed.has(info.parent)) {
          removed.add(index);
          grew = true;
        }
      }
    }
    for (const index of removed) {
      const info = this.workerContexts.get(index);
      if (info) {
        info.terminated = true;
      }
    }
    const ids = [];
    for (const id of this.allObjects.keys()) {
      if (removed.has(contextOfId(id))) {
        ids.push(id);
      }
    }
    for (const id of ids) {
      this._deleteObject(id, true, false);
    }
  }

  requestTextureData(texture, mipLevel) {
    if (texture.imageDataPending[mipLevel]) {
      return;
    }
    texture.imageDataPending[mipLevel] = true;
    this.port.postMessage({ action: PanelActions.RequestTexture, id: texture.id, mipLevel: mipLevel ?? 0, captureId: this.captureId });
  }

  removeErrorsForObject(id) {
    const map = this.validationErrors;
    for (const key of map.keys()) {
      const error = map.get(key);
      if (error.object === id) {
        map.delete(key);
        this.onDeleteObject.emit(id, error);
      }
    }
  }

  findObjectErrors(id) {
    const errors = [];
    for (const error of this.validationErrors.values()) {
      if (error.object === id) {
        errors.push(error);
      }
    }
    return errors;
  }

  _deleteOldRecycledObjects(objectList) {
    const recycleTime = 200;
    const time = performance.now();
    const numBindGroups = objectList.length;
    for (let i = numBindGroups - 1; i >= 0; --i) {
      const obj = objectList[i];
      if (!obj || (time - obj._deletionTime > recycleTime)) {
        objectList = objectList.splice(i, 1);
      }
    }
    return objectList;
  }

  reset() {
    this.allObjects = new Map();
    this.adapters = new Map();
    this.devices = new Map();
    this.canvasContexts = new Map();
    this.samplers = new Map();
    this.textures = new Map();
    this.textureViews = new Map();
    this.buffers = new Map();
    this.bindGroups = new Map();
    this.bindGroupLayouts = new Map();
    this.shaderModules = new Map();
    this.pipelineLayouts = new Map();
    this.renderPipelines = new Map();
    this.computePipelines = new Map();
    this.renderBundles = new Map();
    this.pendingRenderPipelines = new Map();
    this.pendingComputePipelines = new Map();
    this.frameTime = 0;
    this.totalTextureMemory = 0;
    this.totalBufferMemory = 0;
    this.leakedObjects = [];
    this.workerContexts = new Map();
  }

  getObjectDependencies(object) {
    const dependencies = [];
    const id = object.id;

    if (object instanceof GPU.ShaderModule) {
      this.renderPipelines.forEach((rp) => {
        const descriptor = rp.descriptor;
        if (descriptor?.vertex?.module?.__id == id) {
          dependencies.push(rp);
        } else if (descriptor?.fragment?.module?.__id == id) {
          dependencies.push(rp);
        }
      });
      this.computePipelines.forEach((cp) => {
        const descriptor = cp.descriptor;
        if (descriptor?.compute?.module?.__id == id) {
          dependencies.push(cp);
        }
      });
    } else if (object instanceof GPU.Buffer || object instanceof GPU.Texture) {
      const isTexture = object instanceof GPU.Texture;
      this.bindGroups.forEach((bg) => {
        const entries = bg.descriptor?.entries;
        if (entries) {
          for (const entry of entries) {
            const resource = entry.resource;
            if (isTexture && resource.constructor === String) {
              if (resource.__id == id) {
                dependencies.push(bg);
                break;
              }
            } else if (resource?.buffer) {
              const id = resource.buffer.__id;
              if (id == id) {
                dependencies.push(bg);
              }
              break;
            }
          }
        }
      });
    }
    return dependencies;
  }

  getObject(id) {
    if (id === undefined || id === null) {
      return null;
    }
    if (this.inspectedObject?.id === id) {
      return this.inspectedObject;
    }
    return this.allObjects.get(id) || this.capturedObjects.get(id);
  }

  getTextureFromView(view) {
    if (!view) {
      return null;
    }
    if (view.__texture) {
      return view.__texture;
    }
    if (view.texture) {
      view.__texture = this.getObject(view.texture);
    }
    return view.__texture;
  }

  clearCapturedObjects() {
    this.capturedObjects.forEach((obj) => {
      obj.decrementReferenceCount();
    });
    this.capturedObjects.clear();
    this.onCapturedObjectsChanged.emit();
  }

  _setObjectLabel(id, label) {
    const object = this.getObject(id);
    if (object) {
      object.label = label;
      this.onObjectLabelChanged.emit(id, object, label);
    }
  }

  _addObject(object, parent, pending) {
    const id = object.id;
    this.allObjects.set(id, object);
    if (object instanceof GPU.Adapter) {
      this.adapters.set(id, object);
    } else if (object instanceof GPU.Device) {
      this.devices.set(id, object);
    } else if (object instanceof GPU.CanvasContext) {
      this.canvasContexts.set(id, object);
    } else if (object instanceof GPU.Sampler) {
      this.samplers.set(id, object);
    } else if (object instanceof GPU.Texture) {
      this.textures.set(id, object);
    } else if (object instanceof GPU.TextureView) {
      this.textureViews.set(id, object);
      // TextureView.texture is the parent texture's id, not a {__id} reference like the ids inside a
      // descriptor, so this dependency was never being established.
      object.addDependency(this.getObject(object.texture));
      object.incrementDepenencyReferenceCount();
    } else if (object instanceof GPU.Buffer) {
      this.buffers.set(id, object);
    } else if (object instanceof GPU.BindGroup) {
      this.bindGroups.set(id, object);
      object.addDependency(this.getObject(object.descriptor.layout.__id ));
      for (const entry of object.descriptor.entries) {
        if (entry.resource?.buffer) {
          object.addDependency(this.getObject(entry.resource.buffer.__id));
        } else {
          object.addDependency(this.getObject(entry.resource.__id));
        }
      }
      object.incrementDepenencyReferenceCount();
    } else if (object instanceof GPU.BindGroupLayout) {
      this.bindGroupLayouts.set(id, object);
    } else if (object instanceof GPU.PipelineLayout) {
      this.pipelineLayouts.set(id, object);
    } else if (object instanceof GPU.ShaderModule) {
      this.shaderModules.set(id, object);
    } else if (object instanceof GPU.RenderPipeline) {
      if (pending) {
        this.pendingRenderPipelines.set(id, object);
      } else {
        this.renderPipelines.set(id, object);
      }
      object.addDependency(this.getObject(object.descriptor.layout.__id));
      object.addDependency(this.getObject(object.descriptor.vertex?.module?.__id));
      object.addDependency(this.getObject(object.descriptor.fragment?.module?.__id));
      object.incrementDepenencyReferenceCount();
    } else if (object instanceof GPU.ComputePipeline) {
      (pending ? this.pendingComputePipelines : this.computePipelines).set(id, object);
      object.addDependency(this.getObject(object.descriptor.layout?.__id));
      object.addDependency(this.getObject(object.descriptor.compute?.module?.__id));
      object.incrementDepenencyReferenceCount();
    } else if (object instanceof GPU.RenderBundle) {
      this.renderBundles.set(id, object);
      object.commands = object.descriptor?.commands ?? [];
      if (object.descriptor?.commands) {
        delete object.descriptor.commands;
      }
      for (const command of object.commands) {
        command.object = object;
        if (command.method === "setPipeline" ||
            command.method === "setVertexBuffer" ||
            command.method === "setIndexBuffer" ||
            command.method === "drawIndirect" ||
            command.method === "drawIndexedIndirect") {
          object.addDependency(this.getObject(command.args[0].__id));
        } else if (command.method === "setBindGroup") {
          object.addDependency(this.getObject(command.args[1].__id));
        }
      }
      object.incrementDepenencyReferenceCount();
    }

    this.onAddObject.emit(object, pending);
  }

  _resolvePendingObject(id) {
    const object = this.allObjects.get(id);
    if (object instanceof GPU.RenderPipeline) {
      this.pendingRenderPipelines.delete(id);
      this.renderPipelines.set(id, object);
      this.onResolvePendingObject.emit(id, object);
    } else if (object instanceof GPU.ComputePipeline) {
      this.pendingComputePipelines.delete(id);
      this.computePipelines.set(id, object);
      this.onResolvePendingObject.emit(id, object);
    }
  }

  // 'destroyed' means the page explicitly destroyed this object, as opposed to the database dropping it
  // because it was garbage collected or its last reference went away. Only an explicit destroy tells us
  // anything about the objects built from this one; see _deleteDependents.
  _deleteObject(id, force, destroyed) {
    const object = this.allObjects.get(id);
    if (!object) {
      return;
    }

    const self = this;
    object.decrementReferenceCount((obj) => {
      if (obj === object) {
        return;
      }
      self._deleteObject(obj.id);
    });

    if (!force && object.referenceCount > 0) {
      return;
    }

    object._deletionTime = performance.now();

    let doDelete = true;

    if (object instanceof GPU.Adapter) {
      this.adapters.delete(id, object);
    } else if (object instanceof GPU.Device) {
      this.devices.delete(id, object);
    } else if (object instanceof GPU.CanvasContext) {
      this.canvasContexts.delete(id, object);
    } else if (object instanceof GPU.Sampler) {
      this.samplers.delete(id, object);
    } else if (object instanceof GPU.Texture) {
      this.textures.delete(id, object);
      const size = object.getGpuSize();
      if (size != -1) {
        this.totalTextureMemory -= size;
      }
    } else if (object instanceof GPU.TextureView) {
      this.textureViews.delete(id, object);
    } else if (object instanceof GPU.Buffer) {
      this.buffers.delete(id, object);
      const size = object.size;
      this.totalBufferMemory -= size ?? 0;
    } else if (object instanceof GPU.BindGroup) {
      this.bindGroups.delete(id, object);
    } else if (object instanceof GPU.BindGroupLayout) {
      this.bindGroupLayouts.delete(id, object);
    } else if (object instanceof GPU.PipelineLayout) {
      this.pipelineLayouts.delete(id, object);
    } else if (object instanceof GPU.RenderBundle) {
      this.renderBundles.delete(id, object);
    } else if (object instanceof GPU.ShaderModule) {
      object.isDestroyed = true;
      this.shaderModules.delete(id, object);
    } else if (object instanceof GPU.RenderPipeline) {
      this.pendingRenderPipelines.delete(id, object);
      this.renderPipelines.delete(id, object);
    } else if (object instanceof GPU.ComputePipeline) {
      this.computePipelines.delete(id, object);
      this.pendingComputePipelines.delete(id, object);
    }

    if (doDelete) {
      // Remove this object from allObjects before reaching its dependents: deleting a dependent
      // decrements this object's reference count again, and the early-out above is what stops that from
      // deleting it a second time.
      this.allObjects.delete(id);
      this._deleteDependents(object, destroyed);
      this.onDeleteObject.emit(id, object);
    }
  }

  // Nothing reports the destruction of a texture view or a bind group: WebGPU has no destroy() for them,
  // so the page only sees them collected some time later, if at all. Their parent's destruction is
  // observable though, so propagate it: a view cannot outlive its texture, and a bind group holding a
  // destroyed resource still exists but can no longer be used, so that one is flagged rather than deleted.
  _deleteDependents(object, destroyed) {
    for (const dependency of object.dependencies) {
      dependency.dependents.delete(object);
    }

    if (object.dependents.size === 0) {
      return;
    }

    // Only an explicit destroy() invalidates dependents. Without it, this object is leaving the database
    // for a reason that says nothing about whether the GPU resource behind it is still alive: garbage
    // collection of the page's wrapper, or its reference count hitting zero here. Layouts and shader
    // modules in particular are routinely dropped by the page right after the pipeline is created, and
    // the pipeline goes on working fine.
    if (!destroyed) {
      object.dependents.clear();
      return;
    }

    const reason = `references destroyed ${object.constructor.className} ${object.idName}`;

    // Snapshot: deleting a dependent mutates this set.
    for (const dependent of [...object.dependents]) {
      if (dependent.isDeleted) {
        continue;
      }

      if (dependent instanceof GPU.TextureView) {
        // The texture is gone, so the view is genuinely gone with it, and whatever holds the view
        // (bind groups, render bundles) is invalid in turn.
        this._deleteObject(dependent.id, true, true);
      } else if (!dependent.isInvalid) {
        dependent.invalidReason = reason;
        this.onObjectInvalidated.emit(dependent.id, dependent, reason);
      }
    }

    object.dependents.clear();
  }
}
