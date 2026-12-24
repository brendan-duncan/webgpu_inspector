import { Actions } from "../utils/actions.js";
import { ObjectDatabase } from "./object_database.js";
import { MessagePort } from "../utils/message_port.js";
import { Div } from "./widget/div.js";
import { Widget } from "./widget/widget.js";
import { TabWidget } from "./widget/tab_widget.js";
import { TextureUtils } from "../utils/texture_utils.js";
import { Window } from "./widget/window.js";
import { CapturePanel } from "./capture_panel.js";
import { RecorderPanel } from "./recorder_panel.js";
import { InspectPanel } from "./inspect_panel.js";
import { Signal } from "../utils/signal.js";
import { decodeBase64 } from "../utils/base64.js";
import { TextureFormatInfo } from "../utils/texture_format_info.js";
import { Texture } from "./gpu_objects/texture.js";
import { GPUObjectRef } from "./gpu_objects/gpu_object_ref.js";
import { takeCaptureHandoff } from "../utils/capture_handoff.js";

export class InspectorWindow extends Window {
  constructor() {
    super();

    // chrome.devtools is only available when this page is loaded as a DevTools
    // panel. When opened standalone (e.g. via "Open in New Window" from a
    // capture tab), it is undefined; the panel still works as a capture viewer.
    const tabId = (typeof chrome !== "undefined" && chrome.devtools?.inspectedWindow)
      ? chrome.devtools.inspectedWindow.tabId
      : 0;
    this.isStandalone = !tabId;
    // readyAction posts PanelReady on every (re)connect, so a service-worker
    // restart re-registers this port in the background without requiring the
    // user to trigger a message first.
    this.port = new MessagePort("webgpu-inspector-panel", tabId, null, Actions.PanelReady);
    this.database = new ObjectDatabase(this.port);
    this.classList.add("main-window");
    this._selectedObject = null;
    this._inspectedObject = null;

    this.adapter = null;
    this.device = null;

    this.onTextureLoaded = new Signal();
    this.onTextureDataChunkLoaded = new Signal();

    this._tabs = new TabWidget(this);

    const inspectorPanel = new Div(null, { class: "inspector_panel" });
    this._tabs.addTab("🔍 Inspect", inspectorPanel);
    this._inspectPanel = new InspectPanel(this, inspectorPanel);

    const capturePanel = new Div(null, { class: "capture_panel" });
    this._tabs.addTab("🖼️ Capture", capturePanel);
    this._capturePanel = new CapturePanel(this, capturePanel);

    const recorderPanel = new Div(null, { class: "recorder_panel" });
    this._tabs.addTab("🔵 Record", recorderPanel);
    this._recorderPanel = new RecorderPanel(this, recorderPanel);

    const version = "__buildVersion";
    new Widget("a", this._tabs.headerElement, { text: `v${version}`,
      href: "https://github.com/brendan-duncan/webgpu_inspector/blob/main/README.md",
      target: "_blank",
      style: "color: rgb(127 181 205); text-decoration: none; padding-top: 5px; font-size: 10pt; float: right; margin-right: 10px;" 
    });

    const self = this;
    this.port.addListener((message) => {
      switch (message.action) {
        case Actions.CaptureReadFailed: {
          if (!message.captureId && message.id !== undefined) {
            const texture = self.database.getObject(message.id);
            if (texture) texture.imageDataPending[message.mipLevel ?? 0] = false;
          }
          break;
        }
        case Actions.CaptureTextureData: {
          const id = message.id;
          const passId = message.passId;
          const mipLevel = message.mipLevel ?? 0;
          const offset = message.offset;
          const size = message.size;
          const index = message.index;
          const count = message.count;
          const chunk = message.chunk;
          const data = self._capturePanel.captureStream(message.captureId);
          if (message.captureId && !data) return;
          self._captureTextureData(id, passId, mipLevel, offset, size, index, count, chunk, data);
          break;
        }
      }
    });

    this.initialize();
    this._loadPendingCapture();
  }

  async _loadPendingCapture() {
    try {
      const hash = (typeof window !== "undefined" && window.location.hash) || "";
      const match = /pendingCapture=([^&]+)/.exec(hash);
      if (!match) {
        return;
      }
      const key = decodeURIComponent(match[1]);
      const text = await takeCaptureHandoff(key);
      if (!text) {
        return;
      }
      // Activate the Capture tab and feed the JSON through the existing
      // import flow as if the user had loaded it from disk.
      this._tabs.activeTab = 1;
      const label = key.replace(/^webgpu_inspector_pending_capture_/, "") || "imported";
      this._capturePanel._importCaptureJson(text, label);
    } catch (e) {
      console.error("Failed to load pending capture:", e);
    }
  }

  async initialize() {
    // PanelReady is sent automatically by MessagePort on every (re)connect.

    if (!navigator.gpu) {
      return;
    }

    this.adapter = await navigator.gpu.requestAdapter();
    if (!this.adapter) {
      return;
    }

    const features = [];
    const limits = {};
    for (const key of this.adapter.features) {
      features.push(key);
    }
    const exclude = new Set(["minSubgroupSize", "maxSubgroupSize"]);
    for (const key in this.adapter.limits) {
      if (!exclude.has(key)) {
        limits[key] = this.adapter.limits[key];
      }
    }

    this.device = await this.adapter.requestDevice({requiredFeatures: features, requiredLimits: limits});

    this.textureUtils = new TextureUtils(this.device);   
  }

  /** Switch the window to the Capture panel. */
  showCapturePanel() {
    this._tabs.activeTab = 1;
  }

  inspectObject(object) {
    if (!object) {
      return;
    }
    this._tabs.activeTab = 0;
    this._inspectPanel.inspectObject(object);
  }

  _captureTextureData(id, passId, mipLevel, offset, size, index, count, chunk, capture) {
    const object = (capture?.database ?? this.database).getObject(id);
    if (!(object instanceof Texture)) {
      // The live resource may have been deleted before its payload arrived.
      capture?.readFailed({ id, mipLevel, count: index === count - 1 ? 1 : 0, chunkCount: 1 });
      return;
    }

    let data;
    try {
      data = decodeBase64(chunk);
    } catch (e) {
      console.error("Error decoding texture chunk:", e);
      return;
    }
    this.onTextureDataChunkLoaded.emit(id, passId, mipLevel, offset, size, index, count, chunk, capture);

    let bytes = null;
    if (count === 1 && offset === 0 && data.length === size) {
      bytes = data;
    } else {
      // Readbacks of one texture from several passes are sent chunk by chunk in
      // separate tasks and can interleave, so assemble each (passId, mipLevel) apart.
      const key = `${passId}:${mipLevel}`;
      object._pendingImageData ??= new Map();
      let pending = object._pendingImageData.get(key);
      if (!pending || pending.bytes.length !== size || pending.loaded.length !== count) {
        pending = { bytes: new Uint8Array(size), loaded: new Array(count).fill(false) };
        object._pendingImageData.set(key, pending);
        object.isImageDataLoaded[mipLevel] = false;
      }
      if (offset + data.length > size) {
        console.log("TEXTURE IMAGE DATA SET ERROR", id, passId, mipLevel, offset, data.length, size);
        object._pendingImageData.delete(key);
        return;
      }
      pending.bytes.set(data, offset);
      pending.loaded[index] = true;
      if (pending.loaded.indexOf(false) !== -1) {
        return;
      }
      object._pendingImageData.delete(key);
      bytes = pending.bytes;
    }

    // imageData is the texture's latest captured contents. A render pass
    // attachment readback (passId >= 0) is also kept per pass, so the pass's
    // thumbnail, attachment view and texture viewer show that pass's contents
    // rather than whatever a later pass left in the texture.
    object.imageData[mipLevel] = bytes;
    object.isImageDataLoaded[mipLevel] = true;
    object.imageDataPending[mipLevel] = false;
    object._layerRanges = null;
    if (passId >= 0) {
      object.passImageData ??= new Map();
      object.passImageData.set(passId, { mipLevel, bytes });
    }
    this._createTexture(object, passId, mipLevel, capture);
  }

  /**
   * Create a GPU texture on the panel's device to hold a copy of a captured
   * texture (depth formats are stored as r32float, multisampled ones resolved).
   * @returns {GPUObjectRef}
   */
  _createCaptureGpuTexture(texture) {
    const usage = texture.descriptor.usage;
    const format = texture.descriptor.format;
    const sampleCount = texture.descriptor.sampleCount;
    const formatInfo = TextureFormatInfo[format];
    const gpuFormat = formatInfo.isDepthStencil ? "r32float" : format;
    texture.descriptor.format = gpuFormat;
    texture.descriptor.usage = (usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    texture.descriptor.sampleCount = 1;
    try {
      return new GPUObjectRef(this.device.createTexture(texture.descriptor));
    } finally {
      texture.descriptor.usage = usage;
      texture.descriptor.format = format;
      texture.descriptor.sampleCount = sampleCount;
    }
  }

  _writeCaptureGpuTexture(texture, gpuTextureRef, data, mipLevel) {
    const bytesPerRow = texture.getBytesPerRow(mipLevel);
    const size = texture.getMipSize(mipLevel);
    const { blockWidth, blockHeight } = TextureFormatInfo[texture.format];
    const rowsPerImage = Math.ceil(size[1] / blockHeight);
    size[0] = Math.ceil(size[0] / blockWidth) * blockWidth;
    size[1] = rowsPerImage * blockHeight;
    this.device.queue.writeTexture(
      {
        texture: gpuTextureRef.object,
        mipLevel
      },
      data,
      {
        offset: 0,
        bytesPerRow,
        rowsPerImage
      },
      size);
  }

  /**
   * Upload the per-pass contents of `texture` for render pass attachment
   * `passId` into its own GPU texture (texture.passGpuTextures). Returns the
   * GPUObjectRef, or null when there is no data for that pass.
   */
  createPassTexture(texture, passId) {
    const entry = texture.passImageData?.get(passId);
    if (!entry || !this.device) {
      return null;
    }
    texture.passGpuTextures ??= new Map();
    const previous = texture.passGpuTextures.get(passId);
    if (previous) {
      // A capture tab that showed the earlier contents holds its own reference.
      previous.removeReference();
    }
    const ref = this._createCaptureGpuTexture(texture);
    this._writeCaptureGpuTexture(texture, ref, entry.bytes, entry.mipLevel ?? 0);
    texture.passGpuTextures.set(passId, ref);
    return ref;
  }

  _createTexture(texture, passId, mipLevel, capture) {
    if (!this.device) {
      capture?.captureTextureLoaded();
      return;
    }

    if (!texture.gpuTexture) {
      texture.gpuTexture = this._createCaptureGpuTexture(texture);
    }
    this._writeCaptureGpuTexture(texture, texture.gpuTexture, texture.imageData[mipLevel], mipLevel);

    if (passId >= 0) {
      this.createPassTexture(texture, passId);
    }

    this.onTextureLoaded.emit(texture, passId, capture);
  }
}


async function main() {
  new InspectorWindow();
}

main();
