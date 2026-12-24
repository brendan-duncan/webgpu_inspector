import { CaptureStatistics } from "./capture_statistics.js";
import { StacktraceViewer } from "./stacktrace_viewer.js";
import { formatBytes } from "../utils/format.js";
import {
  Sampler,
  Texture,
  TextureView
} from "./gpu_objects/index.js";
import { Button } from "./widget/button.js";
import { createHelpButton } from "./widget/help_button.js";
import { Checkbox } from "./widget/checkbox.js";
import { collapsible } from "./widget/collapsible.js";
import { Dialog } from "./widget/dialog.js";
import { Div } from "./widget/div.js";
import { NumberInput } from "./widget/number_input.js";
import { Span } from "./widget/span.js";
import { TextArea } from "./widget/text_area.js";
import { TextInput } from "./widget/text_input.js";
import { TimelineWidget } from "./widget/timeline.js";
import { Widget } from "./widget/widget.js";
import { Img } from "./widget/img.js";
import { TabWidget } from "./widget/tab_widget.js";
import { getFlagString } from "../utils/flags.js";
import { Select } from "./widget/select.js";
import { Actions, PanelActions } from "../utils/actions.js";
import { getFormatFromReflection } from "../utils/reflection_format.js";
import { ResourceType, WgslReflect } from "wgsl_reflect/wgsl_reflect.module.js";
import { CaptureData } from "./capture_data.js";
import { ShaderDebugger } from "./shader_debugger.js";
import { CaptureTextureViewer } from "./capture_texture_viewer.js";
import { addShaderAnalysisView, buildFrameShaderAnalysis } from "./shader_analysis_view.js";
import { buildFrameFlameGraph } from "./frame_flamegraph.js";
import { buildFrameRenderGraph } from "./render_graph.js";
import { classifyGpu, rasterAttachment } from "./capture_model.js";
import { buildRenderGraphView } from "./render_graph_view.js";
import { analyzeFrameIssues } from "./frame_issues.js";
import { buildFrameIssuesView, markCommandIssues } from "./frame_issues_view.js";
import { buildMeshView } from "./mesh_view.js";
import { compileAndReplay } from "./frame_replay.js";
import { buildShaderReplayView } from "./shader_replay_view.js";
import { TimingRecorder } from "./timing_capture.js";
import { buildTimingView } from "./timing_view.js";
import { downloadReportHtml } from "./report_export.js";
import { buildBottleneckView } from "./bottleneck_view.js";
import { captureToText, downloadCapture } from "./capture_export.js";
import { isCaptureBinary, decodeCaptureBinary } from "../utils/capture_binary.js";
import { importCaptureJson, parseCaptureText } from "./capture_import.js";
import { putCaptureHandoff } from "../utils/capture_handoff.js";
import { getInspectWorkers, getObjectStacktraces, getLazySampledTextures, setLazySampledTextures } from "../utils/inspector_settings.js";
import { commandArgs, processCommandArgs, renderArgumentsSection, renderCommandSummary } from "./command_args_view.js";
import { renderCommandList, ensureCommandWidget, hasCommandRow } from "./command_list_view.js";

const _inspectButtonStyle = "btn btn-info";

// Slot of a render pass's depth-stencil attachment in its passId range
// (renderPassIndex * 10 + slot); color attachments use their index. Must match
// depthAttachmentSlot in src/webgpu_inspector.js.
const DEPTH_ATTACHMENT_SLOT = 9;

// Resolve after the browser has painted a frame. Double-rAF: the first
// callback runs before the paint, the second after it, so a status-label
// change awaited through this is guaranteed on screen before the next
// blocking phase starts.
function _nextPaint() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

const _statLabelOverrides = {
  apiCalls: "API Calls",
};

function _prettifyStatKey(key) {
  if (_statLabelOverrides[key]) {
    return _statLabelOverrides[key];
  }
  const spaced = key.replace(/([a-z])([A-Z])/g, "$1 $2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

const _byteStatKeys = new Set(["bufferBytesWritten", "totalBytesWritten"]);

const _formatBytes = formatBytes;

function _formatStatValue(key, value) {
  if (_byteStatKeys.has(key)) {
    return _formatBytes(value);
  }
  return Number(value).toLocaleString("en-US");
}

// Groupings for the Frame Statistics panel: title -> ordered field list.
const _statSections = [
  ["API Activity", ["apiCalls", "draw", "drawIndirect", "dispatch", "copyCommands"]],
  ["Passes", ["renderPasses", "computePasses", "colorAttachments", "depthStencilAttachments"]],
  ["Pipeline", ["setPipeline", "vertexShaders", "fragmentShaders", "computeShaders"]],
  ["Bindings", ["setBindGroup", "setVertexBuffer", "setIndexBuffer",
                "uniformBuffers", "storageBuffers", "textures", "samplers"]],
  ["Memory", ["writeBuffer", "writeTexture", "bufferBytesWritten", "totalBytesWritten"]],
  ["Geometry", ["totalInstances", "totalVertices", "totalTriangles", "totalLines", "totalPoints"]],
];

/**
 * Panel for displaying captured WebGPU frames and commands.
 * Provides UI for capturing, viewing, and inspecting GPU operations.
 */
export class CapturePanel {
  /**
   * Creates a new CapturePanel.
   * @param {Object} win - The window object containing port and database references.
   * @param {Widget} parent - The parent DOM element to attach the panel to.
   */
  constructor(win, parent) {
    this.window = win;

    const self = this;
    const port = win.port;

    this.statistics = new CaptureStatistics();

    this._captureData = null;
    this._streams = new Map();
    // Several worker or frame streams can be receiving data concurrently.
    this._captureTabs = [];
    this._activeTabState = null;
    // Imported captures are placed in their own ID namespace so they don't
    // collide with live objects in the database. Each import bumps this by 1B.
    this._nextImportIdOffset = 1_000_000_000;

    const _controlBar = new Div(parent, { class: "control-bar" });

    // Hamburger menu for Save / Load actions. Sits to the left of Capture.
    const menuContainer = new Div(_controlBar, { class: "menu-container" });
    const menuButton = new Widget("button", menuContainer, {
      class: "menu-button",
      title: "Menu"
    });
    menuButton.element.innerHTML = "&#9776;";
    const menuDropdown = new Div(menuContainer, { class: "menu-dropdown" });

    this._saveMenuItem = new Div(menuDropdown, { class: ["menu-item", "disabled"], text: "Save Capture" });
    this._saveMenuItem.element.addEventListener("click", () => {
      if (this._saveMenuItem.element.classList.contains("disabled")) {
        return;
      }
      menuDropdown.element.classList.remove("open");
      const state = self._activeTabState;
      if (!state) {
        return;
      }
      self._loadDeferredTextures(state)
        .then(() => downloadCapture(
          state.frame,
          state.commands,
          state.captureData?.database ?? self.database,
          state.statistics,
          "__buildVersion",
          state.frames
        ))
        .catch((e) => console.error("Failed to save capture:", e));
    });

    const loadMenuItem = new Div(menuDropdown, { class: "menu-item", text: "Load Capture" });
    loadMenuItem.element.addEventListener("click", () => {
      menuDropdown.element.classList.remove("open");
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".wgpuc,.json,application/json,application/octet-stream";
      input.style.display = "none";
      input.addEventListener("change", () => {
        const file = input.files && input.files[0];
        input.remove();
        if (!file) {
          return;
        }
        // Read as bytes: _importCaptureJson sniffs the WGPUCAP magic and falls
        // back to text parsing for legacy JSON/NDJSON captures.
        self._showLoadingOverlay(`Reading ${file.name}...`);
        file.arrayBuffer().then((buffer) => {
          return self._importCaptureJson(new Uint8Array(buffer), file.name);
        }).catch((e) => {
          console.error("Failed to read capture file:", e);
        }).finally(() => {
          self._hideLoadingOverlay();
        });
      });
      document.body.appendChild(input);
      input.click();
    });

    menuButton.element.addEventListener("click", (e) => {
      e.stopPropagation();
      menuDropdown.element.classList.toggle("open");
    });
    // Click anywhere else closes the menu.
    document.addEventListener("click", (e) => {
      if (!menuContainer.element.contains(e.target)) {
        menuDropdown.element.classList.remove("open");
      }
    });

    this._captureButton = new Button(_controlBar, { label: "Capture", class: "btn btn-success", callback: () => this._onCaptureButton() });

    // Capture modes: 0 Immediate, 1 Specific Frame (reloads the page), 2 After
    // Delay (a countdown, then an immediate capture).
    this.captureMode = 0;
    const modes = { "Immediate": 0, "After Delay": 2, "Specific Frame": 1 };

    new Select(_controlBar, {
      options: Object.keys(modes),
      class: "mr-sm",
      onChange: (value) => {
        self.captureMode = modes[value] ?? 0;
        self.captureFrameEdit.style.display = self.captureMode === 1 ? "inline-block" : "none";
        self.captureDelayEdit.style.display = self.captureMode === 2 ? "inline-block" : "none";
        self.captureDelayUnits.style.display = self.captureMode === 2 ? "" : "none";
      }
    });

    this.captureDelaySeconds = 3;
    this.captureDelayEdit = new NumberInput(_controlBar, {
      value: this.captureDelaySeconds,
      min: 0,
      step: 0.5,
      precision: 1,
      style: "max-width: 60px; flex: 0 0 auto;",
      tooltip: "Seconds to wait after pressing Capture, to set up the page (hover a menu, start an animation) first",
      onChange: (value) => {
        self.captureDelaySeconds = Math.max(parseFloat(value) || 0, 0);
      }
    });
    this.captureDelayEdit.style.display = "none";
    this.captureDelayUnits = new Span(_controlBar, { text: "s", class: "text-secondary mr-sm", style: "margin-left: 3px;" });
    this.captureDelayUnits.style.display = "none";

    this.captureSpecificFrame = 0;
    // Cap the width like the Frames input below; NumberInput's root `.dragger` is flex: 1 1 auto
    // and would otherwise stretch this field to fill the toolbar.
    this.captureFrameEdit = new NumberInput(_controlBar, {
      value: this.captureSpecificFrame,
      min: -1,
      step: 1,
      precision: 0,
      class: "mr-sm",
      style: "max-width: 60px;",
      onChange: (value) => {
        self.captureSpecificFrame = Math.max(value, -1);
      }
    });
    if (this.captureMode === 0) {
      this.captureFrameEdit.style.display = "none";
    }

    this.captureFrameCount = 1;
    new Span(_controlBar, { text: "Frames:", class: "text-secondary ml-sm mr-sm" });
    // NumberInput's root `.dragger` is flex: 1 1 auto, which would both stretch
    // these inputs to fill the toolbar and let them shrink small enough that the
    // value text spills out onto the next control. Pin the width and disable
    // grow/shrink so the field is exactly as wide as its longest value.
    new NumberInput(_controlBar, { value: this.captureFrameCount, min: 1, step: 1, precision: 0, class: "mr-sm", style: "max-width: 50px; flex: 0 0 auto;", onChange: (value) => {
      self.captureFrameCount = Math.max(value, 1);
    } });

    // Pause / step the page's requestAnimationFrame loop. A capture of a
    // paused page steps through the frames it captures.
    this._framePaused = false;
    const iconStyle = "width: 15px; height: 15px; filter: invert(1); vertical-align: middle;";
    this._pauseIcon = new Img(null, { src: "img/debug-pause.svg", style: iconStyle });
    this._pauseButton = new Button(_controlBar, {
      children: [this._pauseIcon],
      class: "btn ml-sm capture_icon_button",
      title: "Pause the page's requestAnimationFrame loop; the canvas keeps its last frame",
      callback: () => this._setFramePause(this._framePaused ? "resume" : "pause"),
    });
    this._stepButton = new Button(_controlBar, {
      children: [new Img(null, { src: "img/debug-step-over.svg", style: iconStyle })],
      class: "btn capture_icon_button",
      title: "Step: run one frame of the paused page",
      callback: () => this._setFramePause("step", 1),
    });
    this._stepButton.disabled = true;
    this._pauseStatus = new Span(_controlBar, { class: "text-secondary ml-sm" });

    // Timing Capture: record every frame's timing until stopped, detect
    // hitches, and optionally capture the frame after the first hitch.
    this._timingButton = new Button(_controlBar, {
      label: "Timing Capture",
      class: "btn ml-sm",
      title: "Record every frame's time until stopped, and find the hitches and their likely causes",
      callback: () => this._toggleTimingCapture(),
    });

    this._buildCaptureSettings(menuDropdown);

    this._captureStatus = new Span(_controlBar, { style: "margin-left: 20px; margin-right: 10px;" });

    new Div(_controlBar, { class: "control-bar-spacer" });

    createHelpButton(_controlBar, "https://github.com/brendan-duncan/webgpu_inspector/blob/main/docs/capture.md",
      { title: "Capture documentation" });

    this._capturePanel = new Div(parent, { style: "overflow: hidden; white-space: nowrap; flex: 1 1 auto; min-height: 0; display: flex;" });

    this._captureTab = new TabWidget(this._capturePanel, { class: "capture_tabs", displayCloseButton: true, style: "width: 100%;" });
    this._captureTab.onActiveTabChanged.addListener(this._onCaptureTabChanged, this);
    this._captureTab.onTabClosed.addListener(this._onCaptureTabClosed, this);

    this.window.onTextureLoaded.addListener(this._textureLoaded, this);
    this.window.onTextureDataChunkLoaded.addListener(this._textureDataChunkLoaded, this);

    // These mirror the active tab's per-tab state so the existing render loop
    // (which writes through `this._frameImages` etc.) keeps working unchanged.
    // `_onCaptureTabChanged` rewires them whenever the user switches tabs.
    this._frameImages = null;
    this._frameImageList = [];
    this._lastSelectedCommand = null;
    this._gpuTextureMap = new Map();
    this._passEncoderCommands = new Map();

    port.addListener((message) => {
      if (message.action === Actions.FramePauseState) {
        self._onFramePauseState(message);
      }
    });

    port.addListener(message => {
      const id = message.captureId;
      if (!id) return;
      if (message.action === Actions.CaptureStarted) {
        if (self._streams.has(id)) return;
        const data = new CaptureData(self.window.database, id);
        data.captureTimestampsRequested = message.captureTimestamps;
        self._streams.set(id, data);
        data.onCaptureFrameResults.addListener((frame, commands) => {
          self._captureFrameResults(frame, commands, data);
        });
        data.onUpdateCaptureStatus.addListener(self._updateCaptureStatus, self);
        return;
      }
      const data = self._streams.get(id);
      if (!data) return; // already closed
      switch (message.action) {
        case Actions.CaptureTextureFrames: data.captureTextureFrames(message); break;
        case Actions.CaptureFrameResults: data.captureFrameResults(message); break;
        case Actions.CaptureFrameCommands: data.captureFrameCommands(message); break;
        case Actions.CaptureBuffers: data.captureBuffers(message); break;
        case Actions.CaptureBufferData: data.captureBufferData(message); break;
        case Actions.CaptureBufferPool: data.captureBufferPool(message); break;
        case Actions.CaptureReadFailed: data.readFailed(message); break;
        default: return;
      }
      self._updateCaptureStatus();
    });
  }

  captureStream(id) {
    return this._streams.get(id);
  }

  /**
   * Calculates a clamped width for texture preview based on dimensions.
   * @param {Object} texture - The texture object with width and height.
   * @returns {number} The clamped texture width.
   */
  _clampedTextureWidth(texture) {
    return Math.max(Math.min(Math.max(texture.width, texture.height), 256), 64);
  }

  /**
   * Retrieves an object from the database by ID.
   * @param {number} id - The object ID.
   * @returns {Object|null} The retrieved object or null.
   */
  _getObject(id) {
    return this.database.getObject(id);
  }

  /**
   * Creates a collapsible section that persists its collapsed state.
   * @param {HTMLElement} parent - Parent element.
   * @param {Object} object - Object to store GUI state on.
   * @param {string} property - Property name for storing state.
   * @param {string} label - Label for the collapsible.
   * @param {boolean} collapsed - Initial collapsed state.
   * @returns {collapsible} The collapsible widget.
   */
  _getcollapsibleWithState(parent, object, property, label, collapsed) {
    object.__guistate = object.__guistate || {};
    object.__guistate[property] = object.__guistate[property] ?? collapsed;
    const collabsable = new collapsible(parent, { collapsed: true, label: label, collapsed: object.__guistate[property] });
    collabsable.onExpanded.addListener(() => {
      object.__guistate[property] = false;
    });
    collabsable.onCollapsed.addListener(() => {
      object.__guistate[property] = true;
    });
    return collabsable;
  }

  /**
   * Updates the capture status display.
   */
  _updateCaptureStatus() {
    // Called for every arriving data chunk; write the DOM at most once per frame.
    if (this._captureStatusScheduled) {
      return;
    }
    this._captureStatusScheduled = true;
    requestAnimationFrame(() => {
      this._captureStatusScheduled = false;
      const text = this._captureData?.getCaptureStatus() ?? "";
      if (this._captureStatus.text !== text) {
        this._captureStatus.text = text;
      }
    });
  }

  /**
   * Re-show the selected command's info pane once per frame, after texture data
   * arrives (its texture previews may have been waiting on that data).
   */
  _scheduleSelectedCommandRefresh() {
    if (this._selectedCommandRefreshScheduled) {
      return;
    }
    this._selectedCommandRefreshScheduled = true;
    requestAnimationFrame(() => {
      this._selectedCommandRefreshScheduled = false;
      if (this._activeTabState && this._lastSelectedCommand) {
        this._lastSelectedCommand.element.click();
      }
    });
  }

  /**
   * Gets the database from the window object.
   * @returns {Object} The capture database.
   */
  get database() {
    return this._activeTabState?.captureData?.database ?? this.window.database;
  }

  /**
   * Gets the communication port from the window object.
   * @returns {Object} The message port.
   */
  get port() {
    return this.window.port;
  }

  /**
   * Gets the texture utilities from the window object.
   * @returns {Object} The texture utilities.
   */
  get textureUtils() {
    return this.window.textureUtils;
  }

  /**
   * Processes command arguments, converting internal IDs to readable strings.
   * @param {*} object - The object or arguments to process.
   * @returns {*} The processed arguments.
   */
  _processCommandArgs(object) {
    return processCommandArgs(object, (id) => this._getObject(id));
  }

  /**
   * Filters visible commands based on a search filter.
   * @param {string} filter - The filter string to search for.
   * @param {Array} commands - Array of captured commands.
   */
  _filterCommands(filter, commands) {
    // Rows inside collapsed passes/groups are built lazily; build and expand around every match so
    // the filter finds them. Rows built later get the filter applied by onCommandWidgetCreated.
    if (filter) {
      for (const command of commands) {
        if (!command) {
          break;
        }
        if (!command.widget && hasCommandRow(command) && command.method.includes(filter)) {
          ensureCommandWidget(command);
        }
      }
    }
    for (let commandIndex = 0, numCommands = commands.length; commandIndex < numCommands; ++commandIndex) {
      const command = commands[commandIndex];
      if (!command) {
        break;
      }
      const method = command.method;
      const widget = command.widget;
      if (widget) {
        if (method.includes(filter)) {
          widget.element.style.display = "block";
        } else {
          widget.element.style.display = "none";
        }
      }
    }
  }

  /**
   * Retain each object once for this tab. decrementReferenceCount also
   * releases dependencies, so retain the dependency tree here too.
   */
  _retainCaptureObject(obj) {
    const state = this._activeTabState;
    if (!state || !obj || state.retainedObjects.has(obj.id)) return;
    this.window.database.capturedObjects.set(obj.id, obj);
    obj.incrementReferenceCount();
    obj.incrementDepenencyReferenceCount();
    state.retainedObjects.set(obj.id, obj);
  }

  _captureObjectsFromArgs(args) {
    if (args instanceof Array || args instanceof Object) {
      for (const m in args) {
        const arg = args[m];
        if (arg instanceof Object) {
          if (arg.__id !== undefined) {
            const database = this.window.database;
            const obj = database.getObject(arg.__id);
            this._retainCaptureObject(obj);
            if (obj instanceof TextureView) this._retainCaptureObject(database.getTextureFromView(obj));
          } else {
            this._captureObjectsFromArgs(arg);
          }
        }
      }
    }
  }

  /**
   * Handles capture frame results and builds the UI to display them.
   * @param {number} frame - The frame number.
   * @param {Array<Command>} commands - Array of commands for the frame.
   */
  _captureFrameResults(frame, commands, data) {
    this._captureData = data;
    this._buildCaptureTab({ frame, commands, source: "live", captureData: data, frames: data.frames });
    for (const [passId, textures] of data.renderPassTextures) {
      for (const texture of textures) this._addRenderPassThumbnail(data.tab, texture, passId);
    }
    this._updateCaptureStatus();
  }

  /**
   * Build a tab to display a captured frame. Used for both live captures and
   * captures loaded from a previously-exported JSON file. After this returns,
   * a new tab has been added to the TabWidget and made active; the existing
   * tabs are left intact.
   * @param {Object} init - Tab seed: { frame, commands, source, captureData?, statistics?, importedObjectIds? }
   */
  _buildCaptureTab(init) {
    const frame = init.frame;
    const commands = init.commands;
    const source = init.source || "live";

    // Per-tab state. Lives for the lifetime of the tab. `_onCaptureTabChanged`
    // will re-point `this.*` mirrors at this state when the tab is activated.
    const state = {
      frame,
      source,
      commands,
      statistics: init.statistics || new CaptureStatistics(),
      // Where each captured frame starts in `commands` (saved with the capture).
      frames: init.frames ?? null,
      frameImages: null,
      frameImageList: [],
      passEncoderCommands: new Map(),
      gpuTextureMap: new Map(),
      commandInfoContents: null,
      captureContents: null,
      lastSelectedCommand: null,
      retainedObjects: init.captureData?.database?.retainedObjects ?? new Map(),
      importedObjectIds: init.importedObjectIds || new Set(),
      captureData: init.captureData || null
    };

    // Activate the new state immediately so that render-time click handlers
    // (which write `lastSelectedCommand`, `retainedObjects`, etc.) target
    // this tab. The tab's content won't be visible to the user until addTab +
    // activeTab assignment at the end of the function.
    this._activeTabState = state;
    this._captureCommands = state.commands;
    this._frameImageList = state.frameImageList;
    this._passEncoderCommands = state.passEncoderCommands;
    this._gpuTextureMap = state.gpuTextureMap;
    this.statistics = state.statistics;
    this._lastSelectedCommand = null;

    if (source === "live") {
      if (state.captureData) state.captureData.tab = state;
    }

    const captureContents = new Div(null, { style: "overflow: hidden; white-space: nowrap; height: 100%; min-height: 0; display: flex;" });
    state.captureContents = captureContents;
    captureContents._captureState = state;

    state.frameImages = new Span(captureContents, { class: "capture_frameImages", style: "flex: 0 0 auto;" });
    state.frameImages.style.display = "none";
    this._frameImages = state.frameImages;

    const _frameContents = new Span(captureContents, { class: "capture_frameContents", style: "flex: 0 0 auto; width: 590px; height: 100%; min-height: 0; display: flex; flex-direction: column; overflow: hidden;" });
    const commandInfo = new Span(captureContents, { class: "capture_commandInfo", style: "flex: 1 1 auto; display: flex;" });
    const commandInfoContents = new Div(commandInfo, { style: "flex: 1 1 auto;" });
    state.commandInfoContents = commandInfoContents;

    const self = this;

    const filterArea = new Div(_frameContents, { class: "capture_filterArea" });
    new Span(filterArea, { text: "Filter: ", style: "margin-right: 5px;" });
    this.filterEdit = new TextInput(filterArea, { style: "width: 200px;", placeholder: "Filter", onEdit: (value) => {
      state.commandFilter = value;
      self._filterCommands(value, commands);
    } });
    this._buildReportsMenu(filterArea, state, commands, commandInfoContents);

    // GPU pass timeline. Stays at 0 height until timestamp data arrives, so captures
    // without "Profile Passes" enabled get no layout shift.
    const timeline = new TimelineWidget(_frameContents);
    state.timeline = timeline;
    const populateTimelineFromCommands = () => {
      const timed = [];
      for (const cmd of commands) {
        if (cmd && cmd.duration !== undefined &&
            (cmd.method === "beginRenderPass" || cmd.method === "beginComputePass")) {
          timed.push(cmd);
        }
      }
      if (!timed.length) {
        return false;
      }
      timed.sort((a, b) => a.startTime - b.startTime);
      const budgetMs = this.database.refreshPeriod > 0
        ? this.database.refreshPeriod : this.database.deltaFrameTime;
      timeline.setData({ commands: timed, firstTime: timed[0].startTime, budgetMs });
      return true;
    };
    // Imported captures and late-rebuilt live tabs already have the data on the
    // command records. Scan eagerly so the timeline shows up immediately.
    const hadData = populateTimelineFromCommands();
    if (!hadData && init.captureData?.captureTimestampsRequested) {
      // Show a visible placeholder so the user can tell the timeline is wired up
      // and is just waiting on the async timestamp readback (or knows the adapter
      // didn't grant the feature when the placeholder never gets replaced).
      timeline.showPlaceholder("Profile Passes: waiting for GPU timestamp data...");
    }
    if (init.captureData) {
      // Live captures: timestamp readback finishes asynchronously after the tab is
      // built. Listen for the signal and re-scan when it lands.
      init.captureData.onTimestampDataReady.addListener(() => {
        populateTimelineFromCommands();
      });
    }

    this._lastSelectedCommand = null;
    this.statistics.reset();

    const renderResult = renderCommandList(_frameContents, commands, {
      getDisplayName: (id, className) => {
        if (id === undefined) {
          return "<>";
        }
        const obj = this._getObject(id);
        if (obj?.label) {
          return className ? `${className}("${obj.label}", id:${obj.idName})` : `"${obj.label}"(id:${obj.idName})`;
        } else if (obj?.name) {
          return `${obj.label || obj.name}(id:${obj.idName})`;
        }
        return className ? `${className}(id:${id})` : `id:${id}`;
      },
      onCommandRendered: (command) => {
        this._captureObjectsFromArgs(command.args);
        this.statistics.updateStats(this.database, command);
      },
      // Rows are built lazily (e.g. when a collapsed pass is expanded): apply the active filter and
      // any frame-issue marker to each new row.
      onCommandWidgetCreated: (command) => {
        const widget = command.widget;
        if (!widget) {
          return;
        }
        if (state.commandFilter) {
          widget.element.style.display = command.method.includes(state.commandFilter) ? "block" : "none";
        }
        const issues = state.frameIssues?.byCommand?.get(command);
        if (issues) {
          markCommandIssues(new Map([[command, issues]]), () => this._showFrameIssues(state));
        }
      },
      onSelectCommand: (command, commandIndex, cmd) => {
        this._lastSelectedCommand = cmd;
        this._showCaptureCommandInfo(command, "", commandInfoContents);
      },
      supportsRenderBundles: true,
      getBundleCommands: (bundleId) => this._getObject(bundleId)?.commands ?? null,
      decoratePassHeaderText: (kind, passIndex, command, baseText) => {
        let text = baseText;
        if (kind === "render" || kind === "compute") {
          const label = command.args?.[0]?.label;
          if (label) {
            text += ` "${label}"`;
          }
          if (command.duration !== undefined) {
            text += ` Duration:${command.duration}ms`;
          }
        }
        return text;
      },
      autoSelectFirst: false
    }, state);

    state.passEncoderCommands = renderResult.passEncoderCommands;
    this._passEncoderCommands = renderResult.passEncoderCommands;

    // Select the first command once passEncoderCommands is in place, so any command-info lookups
    // that consult it (e.g. pipeline state) see the fully populated map.
    renderResult.firstCommandWidget?.element.click();

    // Run the frame rules now so their markers are in the command list from the start.
    this._analyzeFrameIssues(state);

    // For imported captures, the live texture-streaming path that normally
    // uploads pixel data to GPU and builds left-pane thumbnails never fires.
    // Rebuild both now from the serialized mip data.
    if (source !== "live") {
      this._uploadImportedTextureData(state);
      this._buildImportedRenderPassThumbnails(state);
    }

    // Add the tab and make it the active one. The first tab is auto-activated
    // by addTab (which fires onActiveTabChanged); subsequent tabs need an
    // explicit activeTab assignment to switch focus.
    this._captureTabs.push(state);
    const wasFirst = this._captureTab.numTabs === 0;
    const tabLabel = source === "live" ? `Frame ${frame}` : source;
    const handle = this._captureTab.addTab(tabLabel, captureContents);
    state.tabHandle = handle;
    state.tabLabel = tabLabel;
    this._installCaptureTabContextMenu(handle, state);
    if (!wasFirst) {
      this._captureTab.activeTab = this._captureTab.numTabs - 1;
    }

    this.database.onCapturedObjectsChanged.emit();
  }

  /**
   * The capture settings, in the ☰ menu below Save / Load so the control bar
   * keeps only the controls used on every capture.
   * @param {Div} menu - the menu's dropdown
   */
  _buildCaptureSettings(menu) {
    new Div(menu, { class: "menu-separator" });
    new Div(menu, { class: "menu-heading", text: "Capture Settings" });
    const row = () => new Div(menu, { class: "menu-setting" });

    this.passLabel = "";
    new TextInput(row(), { placeholder: "Pass label regex", title: "Limit readbacks to matching pass labels",
      onEdit: value => { this.passLabel = value; } });
    // Total staging budget for this capture, shared across all requested frames.
    this.maxCaptureMB = 256;
    const budget = row();
    new Span(budget, { text: "Readback budget (MB, 0 unlimited)" });
    new NumberInput(budget, { value: this.maxCaptureMB, min: 0, step: 16, precision: 0,
      style: "width: 60px;", onChange: value => { this.maxCaptureMB = value; } });

    // Captured buffer bytes can dominate a capture; cap them when needed.
    this.maxBufferSizeMB = 1;
    this.useMaxBufferSize = false;
    let r = row();
    const useMaxBufferSizeBtn = new Checkbox(r, { value: this.useMaxBufferSize, title: "Use Max Buffer Size",
      label: "Max Buffer Size (MB)" });
    const maxBufferSizeInput = new NumberInput(r, { value: this.maxBufferSizeMB, min: 0, step: 1, precision: 0,
        style: "width: 60px; flex: 0 0 auto;", onChange: (value) => {
      this.maxBufferSizeMB = Math.max(value, 0);
    } });
    maxBufferSizeInput.disabled = !this.useMaxBufferSize;
    useMaxBufferSizeBtn.input.onChange.addListener((value) => {
      this.useMaxBufferSize = value;
      maxBufferSizeInput.disabled = !value;
    });

    // Texture pixel data dominates the size of a capture (full-res render
    // targets). Off by default so the texture viewer has full data; enable to
    // skip textures larger than the limit and keep captures small.
    this.maxTextureSizeMB = 16;
    this.useMaxTextureSize = false;
    r = row();
    const useMaxTextureSizeBtn = new Checkbox(r, { value: this.useMaxTextureSize,
      title: "Skip capturing textures larger than this size",
      label: "Max Texture Size (MB)" });
    const maxTextureSizeInput = new NumberInput(r, { value: this.maxTextureSizeMB, min: 0, step: 1, precision: 0,
        style: "width: 60px; flex: 0 0 auto;", onChange: (value) => {
      this.maxTextureSizeMB = Math.max(value, 0);
    } });
    maxTextureSizeInput.disabled = !this.useMaxTextureSize;
    useMaxTextureSizeBtn.input.onChange.addListener((value) => {
      this.useMaxTextureSize = value;
      maxTextureSizeInput.disabled = !value;
    });

    // Static sampled textures (ones the frame can't write) are read back only when a
    // view needs them, instead of every one being read back during the capture.
    this.lazySampledTextures = getLazySampledTextures();
    const lazyTexturesBtn = new Checkbox(row(), { value: this.lazySampledTextures,
      title: "Read back textures the frame only samples (not render or storage targets, not written in the frame) when they're first viewed, instead of during the capture",
      label: "Lazy Load Sampled Textures" });
    lazyTexturesBtn.input.onChange.addListener((value) => {
      this.lazySampledTextures = value;
      setLazySampledTextures(value);
    });

    // Stacktraces per recorded command are useful but can dominate the payload size
    // when a frame contains thousands of commands. Off by default; opt in here.
    this.captureStacktraces = false;
    const stacktraceBtn = new Checkbox(row(), { value: this.captureStacktraces,
      title: "Record a stacktrace for every captured command", label: "Stacktraces" });
    stacktraceBtn.input.onChange.addListener((value) => {
      this.captureStacktraces = value;
    });

    // Profile Passes injects timestamp queries around each render/compute pass so the
    // panel can report per-pass GPU duration and render a frame timeline. Requires the
    // page's adapter to support the "timestamp-query" feature; the page-side guard in
    // webgpu_inspector.js silently skips the injection when it doesn't.
    this.captureTimestamps = true;
    const timestampsBtn = new Checkbox(row(), { checked: this.captureTimestamps,
      title: "Inject GPU timestamp queries to measure per-pass duration",
      label: "Profile Passes" });
    timestampsBtn.input.onChange.addListener((value) => {
      this.captureTimestamps = value;
    });

    this.captureOnHitch = false;
    const captureOnHitch = new Checkbox(row(), { value: this.captureOnHitch, label: "Capture on hitch",
      tooltip: "While Timing Capture records, capture the frame after the first hitch" });
    captureOnHitch.input.onChange.addListener((value) => {
      this.captureOnHitch = value;
    });
  }

  /**
   * The Capture button: capture now, or in After Delay mode start (or cancel)
   * the countdown to a capture.
   */
  _onCaptureButton() {
    if (this._captureCountdown) {
      this._cancelCaptureCountdown();
      return;
    }
    if (this.captureMode !== 2 || this.captureDelaySeconds <= 0) {
      this._startCapture();
      return;
    }
    const end = performance.now() + this.captureDelaySeconds * 1000;
    const tick = () => {
      const left = (end - performance.now()) / 1000;
      if (left <= 0) {
        this._cancelCaptureCountdown();
        this._startCapture({ frame: -1 });
        return;
      }
      this._captureButton.text = `Capturing in ${left.toFixed(1)} s`;
    };
    this._captureButton.element.title = "Click to cancel the delayed capture";
    this._captureButton.element.classList.add("btn-warning");
    this._captureCountdown = setInterval(tick, 100);
    tick();
  }

  _cancelCaptureCountdown() {
    clearInterval(this._captureCountdown);
    this._captureCountdown = null;
    this._captureButton.text = "Capture";
    this._captureButton.element.title = "";
    this._captureButton.element.classList.remove("btn-warning");
  }

  /**
   * Request a frame capture with the control bar's settings.
   * @param {Object} [overrides] - { frame, frameCount } to override the
   *   capture mode and frame count (capture-on-hitch captures the next frame).
   */
  _startCapture(overrides = {}) {
    try {
      const frame = overrides.frame ?? (this.captureMode === 1 ? this.captureSpecificFrame : -1);
      // The UI works in MB; the capture protocol is in bytes.
      const maxBufferSize = this.useMaxBufferSize ? Math.max(1, Math.round(this.maxBufferSizeMB * 1024 * 1024)) : -1;
      // -1 keeps the full-resolution texture pixels the texture viewer needs;
      // enabling the cap skips textures larger than it to shrink the capture.
      const maxTextureSize = this.useMaxTextureSize ? Math.max(1, Math.round(this.maxTextureSizeMB * 1024 * 1024)) : -1;

      // Send the capture request to the backend with the specified frame count and buffer size.
      // A specific-frame capture (frame >= 0) reloads the page to initialize
      // the inspector, so it carries the "Inspect Workers" setting the same
      // way the Inspect panel's Start button does.
      this.port.postMessage({
        action: PanelActions.Capture,
        requestId: crypto.randomUUID(),
        passLabel: this.passLabel,
        maxCaptureSize: this.maxCaptureMB > 0 ? this.maxCaptureMB * 1024 * 1024 : -1,
        captureFrameCount: overrides.frameCount ?? this.captureFrameCount,
        maxBufferSize,
        maxTextureSize,
        frame,
        captureStacktraces: this.captureStacktraces,
        lazySampledTextures: this.lazySampledTextures,
        captureTimestamps: this.captureTimestamps,
        inspectWorkers: getInspectWorkers(),
        objectStacktraces: getObjectStacktraces(),
      });
    } catch (e) {
      console.error(e.message);
    }
  }

  /**
   * Ask the page to pause, resume or step its requestAnimationFrame loop.
   * @param {string} mode - "pause" | "resume" | "step"
   * @param {number} [frames]
   */
  _setFramePause(mode, frames = 1) {
    this.port.postMessage({ action: PanelActions.FramePause, mode, frames });
    // Reflect the request right away; the page's FramePauseState confirms it.
    this._applyPauseUI(mode !== "resume");
    if (mode === "pause") {
      this._pauseStatus.text = "Pausing…";
    } else if (mode === "step") {
      this._pauseStatus.text = "Stepping…";
    } else {
      this._pauseStatus.text = "";
    }
  }

  _applyPauseUI(paused) {
    this._framePaused = paused;
    this._pauseIcon.element.src = paused ? "img/debug-continue-small.svg" : "img/debug-pause.svg";
    this._pauseButton.element.title = paused
      ? "Resume the page's requestAnimationFrame loop"
      : "Pause the page's requestAnimationFrame loop; the canvas keeps its last frame";
    this._pauseButton.element.classList.toggle("btn-warning", paused);
    this._stepButton.disabled = !paused;
  }

  _onFramePauseState(message) {
    this._applyPauseUI(!!message.paused);
    this._pauseStatus.text = message.paused ? `Paused at frame ${message.frame}` : "";
  }

  /** Start or stop a Timing Capture. Stopping opens its Timing tab. */
  _toggleTimingCapture() {
    if (this._timing) {
      const { recorder, handles } = this._timing;
      this.database.onDeltaFrameTime.disconnect(handles.frame);
      this.database.onAddObject.disconnect(handles.object);
      this.database.onValidationError.disconnect(handles.error);
      this._timing = null;
      this._timingButton.text = "Timing Capture";
      this._timingButton.element.classList.remove("btn-danger");
      const panel = buildTimingView({ recorder });
      const hitches = recorder.hitches.length;
      this._addReportTab(`Timing (${recorder.frames.length} frames${hitches ? `, ${hitches} hitch${hitches === 1 ? "" : "es"}` : ""})`, panel);
      this._captureTab.setActivePanel(panel);
      return;
    }

    const recorder = new TimingRecorder();
    let hitchCaptured = false;
    const update = () => {
      const hitches = recorder.hitches.length;
      this._timingButton.text = `Stop Timing (${recorder.frames.length} frames${hitches ? `, ${hitches} hitch${hitches === 1 ? "" : "es"}` : ""})`;
    };
    const handles = {
      frame: this.database.onDeltaFrameTime.addListener(() => {
        const db = this.database;
        const frame = recorder.addFrame({
          time: performance.now(),
          deltaTime: db.deltaFrameTime,
          cpuTime: db.cpuFrameTime,
          refresh: db.refreshPeriod,
          skipped: db.skippedFrames,
        });
        if (frame.hitch && this.captureOnHitch && !hitchCaptured) {
          // The hitch has already happened; the frame after it is the
          // closest a capture can get, and usually shows the same work.
          hitchCaptured = true;
          frame.captured = true;
          this._startCapture({ frame: -1, frameCount: 1 });
        }
        update();
      }),
      object: this.database.onAddObject.addListener((object, pending) => {
        const type = object?.constructor?.className;
        let bytes = 0;
        if (type === "Buffer") {
          bytes = object.descriptor?.size ?? 0;
        } else if (type === "Texture" && object.getGpuSize) {
          bytes = Math.max(0, object.getGpuSize());
        }
        recorder.noteObject(type, { pending, bytes });
      }),
      error: this.database.onValidationError.addListener(() => recorder.noteValidationError()),
    };
    this._timing = { recorder, handles };
    this._timingButton.element.classList.add("btn-danger");
    update();
  }

  /**
   * The capture tab whose frame uses a shader module: the active tab when it
   * does, else the most recent one that does.
   * @param {number} moduleId
   * @returns {Object|null} the tab's state
   */
  _captureTabUsingModule(moduleId) {
    const uses = (state) => state.commands.some((command) => {
      if (command?.method !== "setPipeline") {
        return false;
      }
      const desc = this._getObject(command.args?.[0]?.__id)?.descriptor;
      return [desc?.vertex, desc?.fragment, desc?.compute].some((stage) => stage?.module?.__id === moduleId);
    });
    if (this._activeTabState && uses(this._activeTabState)) {
      return this._activeTabState;
    }
    for (let i = this._captureTabs.length - 1; i >= 0; --i) {
      if (uses(this._captureTabs[i])) {
        return this._captureTabs[i];
      }
    }
    return null;
  }

  /**
   * Compile & Replay: replay a capture that uses `module` with `code` in
   * place of the module's source, and open a Shader Edit tab showing which
   * render targets the edit changes. Called from the shader editor.
   * @param {Object} module - the ShaderModule
   * @param {string} code - the edited WGSL
   * @returns {Promise<string|null>} an error message, or null on success
   */
  async compileAndReplayShader(module, code) {
    const state = this._captureTabUsingModule(module.id);
    if (!state) {
      return "No capture uses this shader module. Capture a frame that draws with it first.";
    }
    const device = this.window?.device;
    if (!device) {
      return "The DevTools GPU device is not available.";
    }
    this.window.showCapturePanel?.();
    if (state.tabHandle) {
      this._captureTab.setHandleActive(state.tabHandle);
    }
    this._showLoadingOverlay("Compile & Replay…");
    let result;
    try {
      await this._loadDeferredTextures(state);
      result = await compileAndReplay({
        device,
        database: this.database,
        commands: state.commands,
        getTextureFromAttachment: (attachment) => this._getTextureFromAttachment(attachment),
        moduleId: module.id,
        code,
        onProgress: (text) => this._showLoadingOverlay(`Compile & Replay: ${text}`),
      });
    } catch (e) {
      console.error("Compile & Replay failed:", e);
      return e.message ?? String(e);
    } finally {
      this._hideLoadingOverlay();
    }
    const moduleLabel = module.label ? `"${module.label}"` : `ShaderModule ${module.idName}`;
    const panel = buildShaderReplayView({
      result,
      moduleLabel,
      device,
      textureUtils: this.textureUtils,
      onInspect: (object) => this.window.inspectObject(object),
    });
    this._addReportTab(`Shader Edit: ${moduleLabel}`, panel);
    this._captureTab.setActivePanel(panel);
    return null;
  }

  /**
   * The capture tab's Reports menu: every frame-wide report, in one dropdown
   * so the filter bar doesn't overflow. The Frame Issues count shows as a
   * badge on the menu button.
   * @param {Widget} parent - The filter bar.
   * @param {Object} state - The capture tab's state.
   * @param {Array<Object>} commands - The frame's command records.
   * @param {Widget} commandInfoContents - Where Frame Stats renders.
   */
  _buildReportsMenu(parent, state, commands, commandInfoContents) {
    const container = new Div(parent, { class: "menu-container capture_reports_menu" });
    const button = new Widget("button", container, {
      class: "menu-button capture_reports_button",
      title: "Frame reports",
    });
    button.element.innerHTML = "&#9776; Reports";
    state.issuesBadge = new Span(button, { class: "capture_reports_badge" });
    state.issuesBadge.element.style.display = "none";
    const dropdown = new Div(container, { class: "menu-dropdown capture_reports_dropdown" });

    const addItem = (label, title, callback) => {
      const item = new Div(dropdown, { class: "menu-item", text: label });
      item.element.title = title;
      item.element.addEventListener("click", (e) => {
        e.stopPropagation();
        dropdown.element.classList.remove("open");
        callback();
      });
      return item;
    };
    addItem("Frame Stats", "Command counts, the frame's CPU/GPU bound verdict and per-pass GPU timings",
      () => this._inspectStats(commandInfoContents));
    state.issuesMenuItem = addItem("Frame Issues", "Performance and correctness issues found in the frame's commands",
      () => this._showFrameIssues(state));
    addItem("GPU Bottlenecks", "Per pass: GPU time, overdraw, fragments per primitive and depth rejection, measured by replay, with a verdict",
      () => this._showBottlenecks(state));
    addItem("Render Graph", "The frame's passes and the resources that connect them, with dependency-based suggestions",
      () => this._showRenderGraph(state));
    addItem("Shader Flame Graph", "The frame's GPU cost broken down by pass, pipeline and shader statement",
      () => this._showFrameFlameGraph(commands));
    addItem("Analyze Shaders", "Static performance analysis of the shaders used in this frame",
      () => this._analyzeAllShaders(commands));

    button.element.addEventListener("click", (e) => {
      e.stopPropagation();
      dropdown.element.classList.toggle("open");
    });
    document.addEventListener("click", (e) => {
      if (!container.element.contains(e.target)) {
        dropdown.element.classList.remove("open");
      }
    });
  }

  /**
   * Attach a right-click context menu to a capture tab handle, offering to
   * re-open the captured frame in a new tab or in a separate browser window.
   * Both options re-import the capture through the same JSON-based path that
   * "Load Capture" uses, so the source tab is left untouched.
   * @param {TabHandle} handle
   * @param {Object} state - The per-tab state stored on captureContents._captureState.
   */
  /**
   * Add a report (Frame Issues, Render Graph, Timing, ...) as a capture tab,
   * with a right-click menu offering Export to HTML.
   * @param {string} label
   * @param {Widget} panel
   * @returns {TabHandle}
   */
  _addReportTab(label, panel) {
    const handle = this._captureTab.addTab(label, panel);
    handle?.element?.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this._showCaptureTabContextMenu(e.clientX, e.clientY, null, [
        ["Export to HTML", () => this._exportReport(panel, label)],
      ]);
    });
    if (handle?.element) {
      handle.element.title = "Right-click to export this report to HTML";
    }
    return handle;
  }

  /** Download a report view as a standalone HTML snapshot. */
  _exportReport(panel, title) {
    const source = this._activeTabState?.source;
    downloadReportHtml(panel.element ?? panel, {
      title,
      subtitle: source && source !== "live" ? `Capture: ${source}` : `Frame ${this._activeTabState?.frame ?? ""}`.trim(),
    });
  }

  _installCaptureTabContextMenu(handle, state) {
    if (!handle || !handle.element) {
      return;
    }
    const self = this;
    handle.element.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      self._showCaptureTabContextMenu(e.clientX, e.clientY, state);
    });
  }

  /**
   * Build and display the capture-tab context menu at the given screen coords.
   * The menu is anchored to document.body so it can escape its containing
   * scroll/overflow regions, and is dismissed on any click or Escape.
   */
  _showCaptureTabContextMenu(x, y, state, items) {
    this._closeCaptureTabContextMenu();

    const self = this;
    const menu = document.createElement("div");
    menu.className = "menu-dropdown capture-tab-context-menu open";
    menu.style.position = "fixed";
    menu.style.top = `${y}px`;
    menu.style.left = `${x}px`;

    const addItem = (label, onClick) => {
      const item = document.createElement("div");
      item.className = "menu-item";
      item.textContent = label;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        self._closeCaptureTabContextMenu();
        try {
          onClick();
        } catch (err) {
          console.error(err);
        }
      });
      menu.appendChild(item);
    };

    if (items) {
      for (const [label, onClick] of items) {
        addItem(label, onClick);
      }
    } else {
      addItem("Open in New Tab", () => self._reopenCaptureInNewTab(state));
      addItem("Open in New Window", () => self._reopenCaptureInNewWindow(state));
    }

    document.body.appendChild(menu);
    this._activeContextMenu = menu;

    const dismiss = (e) => {
      if (e && menu.contains(e.target)) {
        return;
      }
      self._closeCaptureTabContextMenu();
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        self._closeCaptureTabContextMenu();
      }
    };
    this._contextMenuDismiss = dismiss;
    this._contextMenuKey = onKey;
    // The contextmenu event that triggered this method has already passed its
    // capture-phase document listeners, so registering now is safe; the only
    // events that will reach `dismiss` are subsequent user actions.
    document.addEventListener("mousedown", dismiss, true);
    document.addEventListener("contextmenu", dismiss, true);
    document.addEventListener("keydown", onKey);
  }

  _closeCaptureTabContextMenu() {
    if (this._activeContextMenu) {
      this._activeContextMenu.remove();
      this._activeContextMenu = null;
    }
    if (this._contextMenuDismiss) {
      document.removeEventListener("mousedown", this._contextMenuDismiss, true);
      document.removeEventListener("contextmenu", this._contextMenuDismiss, true);
      this._contextMenuDismiss = null;
    }
    if (this._contextMenuKey) {
      document.removeEventListener("keydown", this._contextMenuKey);
      this._contextMenuKey = null;
    }
  }

  /**
   * Serialize the given tab's capture state to a JSON string, the same shape
   * "Save Capture" would write to disk.
   */
  _captureStateToJson(state) {
    return captureToText(
      state.frame,
      state.commands,
      state.captureData?.database ?? this.database,
      state.statistics,
      "__buildVersion",
      state.frames
    );
  }

  /**
   * Re-import the given capture as a fresh tab within this panel. Uses the
   * same code path as loading a saved JSON file so the new tab is fully
   * independent of the source.
   */
  async _reopenCaptureInNewTab(state) {
    await this._loadDeferredTextures(state);
    let text;
    try {
      text = this._captureStateToJson(state);
    } catch (e) {
      console.error("Failed to serialize capture:", e);
      return;
    }
    const label = state.source === "live"
      ? `Frame ${state.frame} (copy)`
      : `${state.tabLabel || state.source} (copy)`;
    this._importCaptureJson(text, label);
  }

  /**
   * Open the given capture in a separate browser window. The new window loads
   * the same panel HTML; we hand off the JSON through IndexedDB keyed by a
   * hash fragment, because capture payloads with mip data routinely exceed
   * localStorage's ~5MB-per-origin cap.
   */
  async _reopenCaptureInNewWindow(state) {
    await this._loadDeferredTextures(state);
    let text;
    try {
      text = this._captureStateToJson(state);
    } catch (e) {
      console.error("Failed to serialize capture:", e);
      return;
    }
    const labelSource = state.source === "live"
      ? `frame_${state.frame}`
      : (state.tabLabel || state.source || "capture");
    const safeLabel = labelSource.replace(/[^A-Za-z0-9_.-]+/g, "_") || "capture";
    const key = `webgpu_inspector_pending_capture_${safeLabel}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    try {
      await putCaptureHandoff(key, text);
    } catch (e) {
      console.error("Failed to stash capture for new window:", e);
      return;
    }
    let panelUrl;
    try {
      panelUrl = chrome.runtime.getURL("/webgpu_inspector_panel.html");
    } catch (e) {
      console.error("chrome.runtime.getURL is unavailable:", e);
      return;
    }
    const url = `${panelUrl}#pendingCapture=${encodeURIComponent(key)}`;
    const newWindow = window.open(url, "_blank", "noopener,width=1280,height=800");
    if (!newWindow) {
      console.error("Failed to open new window (popup blocked?).");
    }
  }

  /**
   * Listener for the capture TabWidget. Mirrors the active tab's state on
   * `this.*` so existing accessors keep working, and refreshes the control bar.
   */
  _onCaptureTabChanged(_index, panel) {
    const state = panel && panel._captureState;
    if (state) {
      this._activeTabState = state;
      this._captureData = state.captureData;
      this._updateCaptureStatus();
      this._captureCommands = state.commands;
      this._frameImageList = state.frameImageList;
      this._gpuTextureMap = state.gpuTextureMap;
      this._passEncoderCommands = state.passEncoderCommands;
      this._frameImages = state.frameImages;
      this._lastSelectedCommand = state.lastSelectedCommand;
      this.statistics = state.statistics;
      this._saveMenuItem.element.classList.remove("disabled");
    } else if (panel == null) {
      // All tabs closed.
      this._activeTabState = null;
      this._captureData = null;
      this._captureCommands = null;
      this._frameImageList = [];
      this._gpuTextureMap = new Map();
      this._passEncoderCommands = new Map();
      this._frameImages = null;
      this._lastSelectedCommand = null;
      this._saveMenuItem.element.classList.add("disabled");
    }
    // Otherwise the active tab is something like a shader editor; leave the
    // capture-related mirrors pointing at the previous capture tab so when the
    // user returns to it, state is unchanged.
  }

  /**
   * Listener for the capture TabWidget. Releases resources held by the tab.
   */
  _onCaptureTabClosed(panel) {
    try {
      panel?.onDestroy?.();
    } catch (e) {
      console.error(e);
    }
    const state = panel && panel._captureState;
    if (!state) {
      return;
    }
    const idx = this._captureTabs.indexOf(state);
    if (idx >= 0) {
      this._captureTabs.splice(idx, 1);
    }
    if (state.captureData) {
      this._streams.delete(state.captureData.captureId);
      if (this._captureData === state.captureData) this._captureData = null;
      state.captureData.tab = null;
      state.captureData.dispose();
      this._updateCaptureStatus();
    }
    // Release preview GPU textures.
    if (state.gpuTextureMap) {
      state.gpuTextureMap.forEach((t) => {
        if (t && typeof t.removeReference === "function") {
          t.removeReference();
        }
      });
      state.gpuTextureMap.clear();
    }
    // Release the exact objects retained by the tab, even after a page reload
    // reuses the same ids. Keep entries that another capture still references.
    const database = this.window.database;
    for (const [id, obj] of state.retainedObjects) {
      obj.decrementReferenceCount();
      if (database.capturedObjects.get(id) === obj &&
          !this._captureTabs.some(tab => tab.retainedObjects.get(id) === obj)) {
        database.capturedObjects.delete(id);
      }
    }
    state.retainedObjects.clear();
    // Imported tabs own their objects outright; drop them from the database.
    for (const id of state.importedObjectIds) {
      this.database.capturedObjects.delete(id);
    }

    this.database.onCapturedObjectsChanged.emit();
  }

  /**
   * Show (or update) the full-panel loading overlay. The spinner's animation
   * is transform-only, so it keeps spinning on the compositor thread even
   * while the main thread is blocked in a long parse/build phase; the label
   * text updates between phases.
   * @param {string} text - Status line shown under the spinner.
   */
  _showLoadingOverlay(text) {
    if (!this._loadingOverlay) {
      const overlay = document.createElement("div");
      overlay.className = "capture_loading_overlay";
      const spinner = document.createElement("div");
      spinner.className = "capture_loading_spinner";
      overlay.appendChild(spinner);
      const label = document.createElement("div");
      label.className = "capture_loading_label";
      overlay.appendChild(label);
      this._loadingOverlay = overlay;
      this._loadingOverlayLabel = label;
    }
    this._loadingOverlayLabel.textContent = text;
    if (!this._loadingOverlay.parentNode) {
      document.body.appendChild(this._loadingOverlay);
    }
  }

  _hideLoadingOverlay() {
    if (this._loadingOverlay?.parentNode) {
      this._loadingOverlay.parentNode.removeChild(this._loadingOverlay);
    }
  }

  /**
   * Load a previously-exported capture file as a new tab. Accepts the binary
   * WGPUCAP container (as a Uint8Array), legacy JSON/NDJSON text, or a
   * Uint8Array of legacy text (sniffed by magic).
   *
   * Async so a loading overlay can paint between the blocking phases (parse,
   * object/command import, UI build) of a large capture.
   * @param {string|Uint8Array} contents - The file contents.
   * @param {string} filename - The originating filename (used as the tab label).
   */
  async _importCaptureJson(contents, filename) {
    this._showLoadingOverlay("Parsing capture...");
    try {
      await _nextPaint();
      let data;
      let payloads;
      try {
        if (contents instanceof Uint8Array) {
          if (isCaptureBinary(contents)) {
            ({ metadata: data, payloads } = decodeCaptureBinary(contents));
          } else {
            ({ data, payloads } = parseCaptureText(new TextDecoder().decode(contents)));
          }
        } else {
          ({ data, payloads } = parseCaptureText(contents));
        }
      } catch (e) {
        console.error("Capture parse error:", e);
        return;
      }
      let imported;
      try {
        const offset = this._nextImportIdOffset;
        this._nextImportIdOffset += 1_000_000_000;
        // Update the progress line as objects/commands import, but only pay
        // for an actual paint every ~100ms.
        let lastPaint = performance.now();
        imported = await importCaptureJson(data, this.database, offset, payloads,
          async (phase, done, total) => {
            this._showLoadingOverlay(`${phase}... ${done.toLocaleString()} / ${total.toLocaleString()}`);
            const now = performance.now();
            if (now - lastPaint >= 100) {
              lastPaint = now;
              await _nextPaint();
            }
          });
      } catch (e) {
        console.error("Failed to load capture:", e);
        return;
      }
      this._showLoadingOverlay(`Building capture view... (${imported.commands.length.toLocaleString()} commands)`);
      await _nextPaint();
      this._buildCaptureTab({
        frame: imported.frame,
        commands: imported.commands,
        statistics: imported.statistics,
        frames: imported.frames,
        importedObjectIds: imported.importedObjectIds,
        source: filename || "imported"
      });
    } finally {
      this._hideLoadingOverlay();
    }
  }

  /**
   * Extracts the texture view from a render pass attachment.
   * @param {Object} attachment - The attachment object.
   * @returns {Object|null} The texture view or null.
   */
  _getTextureViewFromAttachment(attachment) {
    if (!attachment) {
      return null;
    }
    if (attachment.resolveTarget) {
      return this._getObject(attachment.resolveTarget.__id);
    }
    return this._getObject(attachment.view?.__id);
  }

  /**
   * Gets the texture from a render pass attachment: the image there is to
   * look at, so the resolve target of a multisampled attachment (which can't
   * be read back itself). For the texture the pass rasterizes into — its
   * sample count, format and size — pass rasterAttachment(attachment).
   * @param {Object} attachment - The attachment object.
   * @returns {Object|null} The texture or null.
   */
  _getTextureFromAttachment(attachment) {
    if (!attachment) {
      return null;
    }
    if (attachment.resolveTarget) {
      if (attachment.resolveTarget?.__texture?.__id) {
        return this._getObject(attachment.resolveTarget.__texture.__id);
      }
    } else {
      if (attachment.view?.__texture?.__id) {
        return this._getObject(attachment.view.__texture.__id);
      }
    }
    const view = this._getTextureViewFromAttachment(attachment);
    if (!view) {
      return null;
    }

    return this.database.getTextureFromView(view);
  }

  /**
   * Creates a widget for displaying a texture preview.
   * @param {HTMLElement} parent - Parent element.
   * @param {Object} texture - The texture to display.
   * @param {number} passId - Render pass identifier.
   * @param {number} size - Display size for the preview.
   * @param {string} style - CSS style string.
   * @returns {HTMLElement} The created container element.
   */
  _createTextureWidget(parent, texture, passId, size, style) {
    const gpuTexture = this._getPassGpuTexture(texture, passId);

    // Only supportting 2d previews for now
    if (texture.dimension !== "2d") {
      return;
    }

    let viewWidth = 0;
    let viewHeight = 0;
    if (size) {
      if (texture.width > texture.height) {
        viewWidth = size;
        viewHeight = Math.round(viewWidth * (texture.height / texture.width));
      } else {
        viewHeight = size;
        viewWidth = Math.round(viewHeight * (texture.width / texture.height));
      }
    }

    const container = new Div(parent);

    const layerRanges = texture.layerRanges;

    const numLayers = texture.depthOrArrayLayers;
    for (let layer = 0; layer < numLayers; ++layer) {
      const canvas = new Widget("canvas", new Div(container), { style });
      canvas.element.width = texture.width;
      canvas.element.height = texture.height;

      if (viewWidth) {
        canvas.element.style.width = `${viewWidth}px`;
        canvas.element.style.height = `${viewHeight}px`;
      }

      const layerView = gpuTexture.object.createView({
        dimension: "2d",
        baseArrayLayer: layer,
        arrayLayerCount: 1
      });

      let display = null;
      if (layerRanges && layer in layerRanges) {
        display = {
          exposure: 1.0,
          channels: 0,
          minRange: layerRanges[layer]?.min ?? 0,
          maxRange: layerRanges[layer]?.max ?? 1
        };
      }

      const context = canvas.element.getContext("webgpu");
      const dstFormat = navigator.gpu.getPreferredCanvasFormat();
      context.configure({ "device": this.window.device, "format": navigator.gpu.getPreferredCanvasFormat() });
      const canvasTexture = context.getCurrentTexture();
      this.textureUtils.blitTexture(layerView, texture.format, 1, canvasTexture.createView(), dstFormat, display);
    }

    return container;
  }

  /**
   * Displays detailed info for beginRenderPass command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_beginRenderPass(command, commandInfo) {
    const renderPassIndex = command._passIndex;
    const args = command.args;
    const self = this;

    const colorAttachments = args[0]?.colorAttachments;
    for (let i = 0, l = colorAttachments.length; i < l; ++i) {
      const attachment = colorAttachments[i];
      const texture = this._getTextureFromAttachment(attachment);
      if (texture) {
        const format = texture.descriptor.format;
        if (texture.gpuTexture) {
          const colorAttachmentGrp = new collapsible(commandInfo, { label: `Color Attachment ${i}: Texture:${texture.idName} ${format} ${texture.resolutionString}` });
          new Button(colorAttachmentGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(texture);
          } });
          new Button(colorAttachmentGrp.body, { label: "Pixel History", class: _inspectButtonStyle,
            title: "Open the attachment in the capture texture viewer: pick a pixel to trace every draw that touched it, or step through the draws with per-draw overlays", callback: () => {
            self._showTextureViewer(texture, renderPassIndex, i, false);
          } });
          const passId = this._getPassId(renderPassIndex, i);
          this._createTextureWidget(colorAttachmentGrp.body, texture, passId, this._clampedTextureWidth(texture), "margin-left: 20px; margin-top: 10px;");
        } else {
          const colorAttachmentGrp = new collapsible(commandInfo, { label: `Color Attachment ${i}: ${format} ${texture.resolutionString}` });
          new Button(colorAttachmentGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(texture);
          } });
          new Widget("pre", colorAttachmentGrp.body, { text: JSON.stringify(attachment.view.descriptor, undefined, 4) });
          const texDesc = this._processCommandArgs(texture.descriptor);
          if (texDesc.usage) {
            texDesc.usage = getFlagString(texDesc.usage, GPUTextureUsage);
          }
          new Widget("pre", colorAttachmentGrp.body, { text: JSON.stringify(texDesc, undefined, 4) });
        }
      }
    }

    const depthStencilAttachment = args[0]?.depthStencilAttachment;
    if (depthStencilAttachment) {
      const texture = this._getTextureFromAttachment(depthStencilAttachment);
      if (texture) {
        if (texture.gpuTexture) {
          const format = texture.descriptor.format;
          const depthStencilAttachmentGrp = new collapsible(commandInfo, { label: `Depth-Stencil Attachment ${format} ${texture.resolutionString}` });
          new Button(depthStencilAttachmentGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(texture);
          } });
          new Button(depthStencilAttachmentGrp.body, { label: "Pixel History", class: _inspectButtonStyle,
            title: "Open the attachment in the capture texture viewer: pick a pixel to trace every draw that touched it, or step through the draws with per-draw overlays", callback: () => {
            self._showTextureViewer(texture, renderPassIndex, 0, true);
          } });
          this._createTextureWidget(depthStencilAttachmentGrp.body, texture, this._getPassId(renderPassIndex, DEPTH_ATTACHMENT_SLOT), this._clampedTextureWidth(texture), "margin-left: 20px; margin-top: 10px;");
        } else {
          const depthStencilAttachmentGrp = new collapsible(commandInfo, { label: `Depth-Stencil Attachment: ${texture?.format ?? "<unknown format>"} ${texture.resolutionString}` });
          new Button(depthStencilAttachmentGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(texture);
          } });
          new Widget("pre", depthStencilAttachmentGrp.body, { text: JSON.stringify(depthStencilAttachment.view.descriptor, undefined, 4) });
          const texDesc = this._processCommandArgs(texture.descriptor);
          if (texDesc.usage) {
            texDesc.usage = getFlagString(texDesc.usage, GPUTextureUsage);
          }
          new Widget("pre", depthStencilAttachmentGrp.body, { text: JSON.stringify(texDesc, undefined, 4) });
        }
      }
    }
  }

  /**
   * Displays buffer data with type information.
   * @param {HTMLElement} ui - Parent UI element.
   * @param {Object} type - The type information.
   * @param {ArrayBuffer} bufferData - The buffer data.
   * @param {number} offset - Offset into the buffer.
   * @param {number} radix - Radix for number display (10, 16, 8, 2).
   */
  _showBufferDataType(ui, type, bufferData, offset, radix) {
    if (!type) {
      return;
    }

    // `offset` is relative to the start of the buffer payload, but bufferData
    // is often a view into a larger ArrayBuffer (imported captures hand out
    // zero-copy subarrays of the whole .wgpuc file), so every typed-array view
    // below has to start from the payload's own byteOffset.
    const baseOffset = bufferData.byteOffset;

    radix = type.radix || radix;

    function toString(value, radix) {
      if (radix === 16) {
        return `0x${value.toString(16)}`;
      }
      if (radix === 2) {
        return `0b${value.toString(2)}`;
      }
      if (radix === 8) {
        return `0o${value.toString(8)}`;
      }
      return `${value}`;
    }

    const typeName = this._getTypeName(type);

    if (typeName === "uint8x2") {
      const data = new Uint8Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}`});
    } else if (typeName === "uint8x4") {
      const data = new Uint8Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`});
    } else if (typeName === "sint8x2") {
      const data = new Int8Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}`});
    } else if (typeName === "sint8x4") {
      const data = new Int8Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`});
    } else if (typeName === "unorm8x2") {
      const data = new Uint8Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${data[0] / 255.0}, ${data[1] / 255.0}`});
    } else if (typeName === "unorm8x4") {
      const data = new Uint8Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${data[0] / 255.0}, ${data[1] / 255.0}, ${data[2] / 255.0}, ${data[3] / 255.0}`});
    } else if (typeName === "snorm8x2") {
      const data = new Int8Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${data[0] / 128}, ${data[1] / 128}`});
    } else if (typeName === "snorm8x4") {
      const data = new Int8Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${data[0] / 128}, ${data[1] / 128}, ${data[2] / 128}, ${data[3] / 128}`});
    } else if (typeName === "uint16x2") {
      const data = new Uint16Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}`});
    } else if (typeName === "uint16x4") {
      const data = new Uint16Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`});
    } else if (typeName === "sint16x2") {
      const data = new Int16Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}`});
    } else if (typeName === "sint16x4") {
      const data = new Int16Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`});
    } else if (typeName === "unorm16x2") {
      const data = new Uint16Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${data[0] / 65535.0}, ${data[1] / 65535.0}`});
    } else if (typeName === "unorm16x4") {
      const data = new Uint16Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${data[0] / 65535.0}, ${data[1] / 65535.0}, ${data[2] / 65535.0}, ${data[3] / 65535.0}`});
    } else if (typeName === "snorm16x2") {
      const data = new Int16Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${data[0] / 32767.0}, ${data[1] / 32767.0}`});
    } else if (typeName === "snorm16x4") {
      const data = new Int16Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${data[0] / 32767.0}, ${data[1] / 32767.0}, ${data[2] / 32767.0}, ${data[3] / 32767.0}`});
    } else if (typeName === "float16x2") {
      // TODO
    } else if (typeName === "float16x4") {
      // TODO
    } else if (typeName === "unorm10-10-10-2") {
      // TODO
    } else if (typeName === "f32" || typeName === "float32") {
      const data = new Float32Array(bufferData.buffer, baseOffset + offset, 1);
      new Widget("li", ui, { text: `${toString(data[0], radix)}`});
    } else if (typeName === "i32" || typeName === "sint32") {
      const data = new Int32Array(bufferData.buffer, baseOffset + offset, 1);
      new Widget("li", ui, { text: `${toString(data[0], radix)}`});
    } else if (typeName === "u32" || typeName === "uint32") {
      const data = new Uint32Array(bufferData.buffer, baseOffset + offset, 1);
      new Widget("li", ui, { text: `${toString(data[0], radix)}`});
    } else if (typeName === "bool") {
      const data = new Uint32Array(bufferData.buffer, baseOffset + offset, 1);
      new Widget("li", ui, { text: `${data[0] ? "true" : "false"}`});
    } else if (typeName === "vec2i" || typeName === "vec2<i32>" || typeName === "sint32x2") {
      const data = new Int32Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}`});
    } else if (typeName === "vec2u" || typeName === "vec2<u32>" || typeName === "uint32x2") {
      const data = new Uint32Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}`});
    } else if (typeName === "vec2f" || typeName === "vec2<f32>" || typeName === "float32x2") {
      const data = new Float32Array(bufferData.buffer, baseOffset + offset, 2);
      new Widget("li", ui, { text: `${toString(data[0], radix)},${toString(data[1], radix)}`});
    } else if (typeName === "vec3i" || typeName === "vec3<i32>" || typeName === "sint32x3") {
      const data = new Int32Array(bufferData.buffer, baseOffset + offset, 3);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`});
    } else if (typeName === "vec3u" || typeName === "vec3<u32>" || typeName === "uint32x3") {
      const data = new Uint32Array(bufferData.buffer, baseOffset + offset, 3);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`});
    } else if (typeName === "vec3f" || typeName === "vec3<f32>" || typeName === "float32x3") {
      const data = new Float32Array(bufferData.buffer, baseOffset + offset, 3);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`});
    } else if (typeName === "vec4i" || typeName === "vec4<i32>" || typeName === "sint32x4") {
      const data = new Int32Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`});
    } else if (typeName === "vec4u" || typeName === "vec4<u32>" || typeName === "uint32x4") {
      const data = new Uint32Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`});
    } else if (typeName === "vec4f" || typeName === "vec4<f32>" || typeName === "float32x4") {
      const data = new Float32Array(bufferData.buffer, baseOffset + offset, 4);
      new Widget("li", ui, { text: `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`});
    } else if (CapturePanel.matrixTypes[type.name]) {
      const t = CapturePanel.matrixTypes[type.name];
      const rows = t.rows;
      const columns = t.columns;
      const data = new Float32Array(bufferData.buffer, baseOffset + offset, rows * columns);
      for (let r = 0, mi = 0; r < rows; ++r) {
        let text = "";
        for (let c = 0; c < columns; ++c, ++mi) {
          text += `${c == 0 ? "" : " "}${data[mi]}`;
        }
        new Widget("li", ui, { text });
      }
    } else if (type.members) {
      const l2 = new Widget("ul", ui);
      for (const m of type.members) {
        const typeName = this._getTypeName(m.type);
        new Widget("li", l2, { text: `${m.name}: ${typeName}` });
        const l3 = new Widget("ul", l2);
        this._showBufferDataType(l3, m.type, bufferData, offset + m.offset, radix);
      }
    } else if (type.name === "array") {
      let count = type.count ?? 0;
      if (count === 0) {
        // Runtime length array
        count = Math.floor((bufferData.length - offset) / (type.stride || type.format.size));
      }

      const arrayUi = new Div(ui, { class: "capture_array_view" });
      let filter = null;
      if (count > 100) {
        filter = new Div(arrayUi, { class: "capture_array_view_filter" });
      }
      const ul = new Widget("ul", arrayUi);

      if (count) {
        let subOffset = 0;
        let maxCount = 100;

        const self = this;

        function showArrayData(ul, subOffset, maxCount) {
          let stride = type.stride;
          let elementOffset = offset + (subOffset * stride);
          let subCount = Math.min(count - subOffset, maxCount);
          let format = type.format;
          const formatName = self._getTypeName(format);
          for (let i = 0; i < subCount; ++i) {
            let value = null;
            if (formatName === "f32" || formatName === "atomic<f32>") {
              const data = new Float32Array(bufferData.buffer, baseOffset + elementOffset, 1);
              value = toString(data[0], radix);
            } else if (formatName === "i32" || formatName === "atomic<i32>") {
              const data = new Int32Array(bufferData.buffer, baseOffset + elementOffset, 1);
              value = toString(data[0], radix);
            } else if (formatName === "u32" || formatName === "atomic<u32>") {
              const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 1);
              value = toString(data[0], radix);
            } else if (formatName === "bool" || formatName === "atomic<bool>") {
              const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 1);
              value = data[0] ? "true" : "false";
            } else if (formatName === "vec2i" || formatName === "vec2<i32>") {
              const data = new Int32Array(bufferData.buffer, baseOffset + elementOffset, 2);
              value = `${toString(data[0], radix)}, ${data[1]}`;
            } else if (formatName === "vec2u" || formatName === "vec2<u32>") {
              const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 2);
              value = `${toString(data[0], radix)}, ${toString(data[1], radix)}`;
            } else if (formatName === "vec2f" || formatName === "vec2<f32>") {
              const data = new Float32Array(bufferData.buffer, baseOffset + elementOffset, 2);
              value = `${toString(data[0], radix)}, ${toString(data[1], radix)}`;
            } else if (formatName === "vec3i" || formatName === "vec3<i32>") {
              const data = new Int32Array(bufferData.buffer, baseOffset + elementOffset, 3);
              value = `${data[0]}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`;
            } else if (formatName === "vec3u" || formatName === "vec3<u32>") {
              const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 3);
              value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`;
            } else if (formatName === "vec3f" || formatName === "vec3<f32>") {
              const data = new Float32Array(bufferData.buffer, baseOffset + elementOffset, 3);
              value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`;
            } else if (formatName === "vec4i" || formatName === "vec4<i32>") {
              const data = new Int32Array(bufferData.buffer, baseOffset + elementOffset, 4);
              value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`;
            } else if (formatName === "vec4u" || formatName === "vec4<u32>") {
              const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 4);
              value = `${data[0]}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`;
            } else if (formatName === "vec4f" || formatName === "vec4<f32>") {
              const data = new Float32Array(bufferData.buffer, baseOffset + elementOffset, 4);
              value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`;
            }

            if (format.isStruct && format.members?.length === 1) {
              const member = format.members[0];
              if (member.isArray) {
                const arrayFormat = member.format;
                const arrayFormatName = self._getTypeName(arrayFormat);
                if (arrayFormatName === "u32" || arrayFormatName === "atomic<u32>") {
                  if (member.count === 1) {
                    const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 1);
                    value = `${toString(data[0], radix)}`;
                  } else if (member.count === 2) {
                    const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 2);
                    value = `${toString(data[0], radix)}, ${toString(data[1], radix)}`;
                  } else if (member.count === 3) {
                    const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 3);
                    value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`;
                  } else if (member.count === 4) {
                    const data = new Uint32Array(bufferData.buffer, baseOffset + elementOffset, 4);
                    value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`;
                  }
                } else if (arrayFormatName === "i32" || arrayFormatName === "atomic<i32>") {
                  if (member.count === 1) {
                    const data = new Int32Array(bufferData.buffer, baseOffset + elementOffset, 1);
                    value = `${toString(data[0], radix)}`;
                  } else if (member.count === 2) {
                    const data = new Int32Array(bufferData.buffer, baseOffset + elementOffset, 2);
                    value = `${toString(data[0], radix)}, ${toString(data[1], radix)}`;
                  } else if (member.count === 3) {
                    const data = new Int32Array(bufferData.buffer, baseOffset + elementOffset, 3);
                    value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`;
                  } else if (member.count === 4) {
                    const data = new Int32Array(bufferData.buffer, baseOffset + elementOffset, 4);
                    value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`;
                  }
                } else if (arrayFormatName === "f32" || arrayFormatName === "atomic<f32>") {
                  if (member.count === 1) {
                    const data = new Float32Array(bufferData.buffer, baseOffset + elementOffset, 1);
                    value = `${toString(data[0], radix)}`;
                  } else if (member.count === 2) {
                    const data = new Float32Array(bufferData.buffer, baseOffset + elementOffset, 2);
                    value = `${toString(data[0], radix)}, ${toString(data[1], radix)}`;
                  } else if (member.count === 3) {
                    const data = new Float32Array(bufferData.buffer, baseOffset + elementOffset, 3);
                    value = `${data[0]}, ${toString(data[1], radix)}, ${toString(data[2], radix)}`;
                  } else if (member.count === 4) {
                    const data = new Float32Array(bufferData.buffer, baseOffset + elementOffset, 4);
                    value = `${toString(data[0], radix)}, ${toString(data[1], radix)}, ${toString(data[2], radix)}, ${toString(data[3], radix)}`;
                  }
                }
              }
            }

            if (value !== null) {
              new Widget("li", ul, { text: `[${i + subOffset}]: ${value}` });
            } else {
              new Widget("li", ul, { text: `[${i + subOffset}]: ${formatName}` });
              const ul2 = new Widget("ul", ul);
              self._showBufferDataType(ul2, format, bufferData, elementOffset);
            }

            elementOffset += stride;
          }
        }

        if (count > 100) {
          new Span(filter, { text: "Offset:" });
          new NumberInput(filter, { value: 0, min: 0, max: count, precision: 0, step: 1, tooltip: "Starting element of the array to display",
            onChange: (value) => {
              try {
                subOffset = Math.max(parseInt(value), 0);
              } catch (e) {
                console.log(e.message);
                subOffset = 0;
              }
              ul.removeAllChildren();
              showArrayData(ul, subOffset, maxCount);
           }, style: "display: inline-block; width: 75px; margin-right: 10px; vertical-align: middle;" });

          new Span(filter, { text: "Count:" });
          new NumberInput(filter, { value: 100, min: 1, max: 1000, precision: 0, step: 1, tooltip: "Number of elements to display",
            onChange: (value) => {
              try {
                maxCount = Math.max(parseInt(value), 1);
              } catch (e) {
                console.log(e.message);
                maxCount = 100;
              }
              ul.removeAllChildren();
              showArrayData(ul, subOffset, maxCount);
            }, style: "display: inline-block; width: 75px; margin-right: 10px; vertical-align: middle;" });
          new Span(filter, { text: `/ ${count}` });
        }

        showArrayData(ul, subOffset, maxCount);
      }
    }
  }

  /**
   * Sets the buffer format using WGSL reflection.
   * @param {Object} type - Type object to set format on.
   * @param {string} typeName - Name of the type.
   * @param {string} format - WGSL format string.
   * @param {boolean} skipStructEncapsulation - Whether to skip struct wrapping.
   * @param {number} radix - Radix for number display.
   */
  _setBufferFormat(type, typeName, format, skipStructEncapsulation = false, radix = 10) {
    try {
      let reflect = new WgslReflect(format);
      if (reflect) {
        for (const struct of reflect.structs) {
          if (struct.name === typeName) {
            type.replacement = struct;
            type.replacement.radix = radix;
            //console.log("REPLACEMENT RADIX", type.replacement.radix);
            return;
          }
        }
        // If structs are defined but none of the names match, use the last one.
        if (reflect.structs.length > 0) {
          type.replacement = reflect.structs[reflect.structs.length - 1];
          type.replacement.radix = radix;
          //console.log("REPLACEMENT RADIX", type.replacement.radix);
          return;

        }
      }
      if (!skipStructEncapsulation) {
        // basic and array types need to be wrapped in a struct for the reflection to work.
        const newTypeName = `_${type.name}`;
        const structFormat = `struct _${type.name} { _: ${format} }`;
        this._setBufferFormat(type, newTypeName, structFormat, true, radix);
      }
    } catch (e) {
    }
  }

  /**
   * Creates a button for editing buffer format.
   * @param {HTMLElement} parentWidget - Parent element.
   * @param {Object} resource - The resource with type information.
   * @param {HTMLElement} bufferDataUI - Element for buffer data display.
   * @param {ArrayBuffer} bufferData - The buffer data.
   */
  _createFormatButton(parentWidget, resource, bufferDataUI, bufferData) {
    function resourceType(resource) {
      return resource.type.replacement || resource.type;
    }

    const self = this;

    new Button(parentWidget, { label: "Format", callback: () => {
      const dialog = new Dialog({
        title: 'Buffer Format',
        width: 300,
        draggable: true,
      });

      const format = getFormatFromReflection(resourceType(resource));

      const nameEdit = new TextArea(dialog.body, {
        value: format,
        style: 'width: 100%; height: 200px;',
      });

      const optionssRow = new Div(dialog.body, { style: "padding-left: 10px; margin-top: 4px;" });
      new Span(optionssRow, { text: "Radix:", style: "margin-right: 5px;" });
      const radixSelect = [ 10, 16, 8, 2 ];
      let radix = resourceType(resource)?.radix || 10;
      new Select(optionssRow, {
        options: [ "Decimal", "Hexadecimal", "Octal", "Binary" ],
        value: radix === 16 ? "Hexadecimal" : radix === 8 ? "Octal" : radix === 2 ? "Binary" : "Decimal",
        onChange: (_, index) => {
          radix = radixSelect[index];
        }
      });

      const buttonRow = new Div(dialog.body, {
        style: 'width: 100%; margin-top: 20px;',
      });

      const self = this;

      new Button(buttonRow, {
        label: 'Apply',
        style: 'margin-left: 15px; auto;',
        callback: function () {
          dialog.close();
          const type = resourceType(resource);
          self._setBufferFormat(resource.type, type.name, nameEdit.value, false, radix);
          bufferDataUI.html = "";
          const newType = resourceType(resource);
          self._showBufferDataType(bufferDataUI, newType, bufferData);
        }
      });

      new Button(buttonRow, {
        label: 'Revert',
        style: 'margin-left: 15px; auto;',
        callback: function () {
          resource.type.replacement = null;
          dialog.close();
          bufferDataUI.html = "";
          self._showBufferDataType(bufferDataUI, resource.type, bufferData);
        }
      });

      new Button(buttonRow, {
        label: 'Cancel',
        style: 'margin-left: 15px; auto;',
        callback: function () {
          dialog.close();
        }
      });
    } });
  }

  /**
   * Shows buffer data information for uniform or storage resources.
   * @param {HTMLElement} parentWidget - Parent element.
   * @param {Object} resource - The resource with type info.
   * @param {ArrayBuffer} bufferData - The buffer data.
   */
  _showBufferDataInfo(parentWidget, resource, bufferData) {
    function resourceType(resource) {
      return resource.type.replacement || resource.type;
    }

    if (resource.resourceType === ResourceType.Uniform) {
      const typeName = this._getTypeName(resource.type);
      new Div(parentWidget, { text: `UNIFORM: ${resource.name}: ${typeName}` });

      const bufferDataUI = new Div(null);
      this._createFormatButton(parentWidget, resource, bufferDataUI, bufferData)
      bufferDataUI.parent = parentWidget;

      this._showBufferDataType(bufferDataUI, resourceType(resource), bufferData);
    } else if (resource.resourceType === ResourceType.Storage) {
      const typeName = this._getTypeName(resource.type);
      new Div(parentWidget, { text: `STORAGE ${resource.access}: ${resource.name}: ${typeName}` });

      const bufferDataUI = new Div(null);
      this._createFormatButton(parentWidget, resource, bufferDataUI, bufferData)
      bufferDataUI.parent = parentWidget;

      this._showBufferDataType(bufferDataUI, resourceType(resource), bufferData);
    }
  }

  /**
   * Finds binding resource information from pipeline state.
   * @param {Object} state - The pipeline state.
   * @param {number} group - Bind group index.
   * @param {number} binding - Binding index.
   * @returns {Object|null} The resource information or null.
   */
  _findBindingResourceFromState(state, group, binding) {
    if (!state) {
      return null;
    }

    const id = state.pipeline?.args[0]?.__id;
    const pipeline = this._getObject(id);

    if (pipeline) {
      const desc = pipeline.descriptor;
      const vertexId = desc.vertex?.module?.__id;
      const fragmentId = desc.fragment?.module?.__id;
      const computeId = desc.compute?.module?.__id;
      if (computeId) {
        const module = this._getObject(computeId);
        if (module?.reflection) {
          let entry = desc.compute.entryPoint ?? "";
          if (!entry) {
            entry = module.reflection.entry.compute[0].name;
          }
          const resource = module.reflection.findResource(group, binding, entry);
          if (resource) {
            return resource;
          }
        }
      } else if (vertexId !== undefined && vertexId === fragmentId) {
        const module = this._getObject(vertexId);
        if (module?.reflection) {
          let entry = desc.vertex?.entryPoint ?? "";
          if (!entry) {
            entry = module.reflection.entry.vertex[0].name;
          }
          let resource = module.reflection.findResource(group, binding, entry);
          if (resource) {
            return resource;
          }

          entry = desc.fragment?.entryPoint ?? "";
          if (!entry) {
            entry = module.reflection.entry.fragment[0].name;
          }
          resource = module.reflection.findResource(group, binding, entry)
        }
      } else {
        const vertexModule = this._getObject(vertexId);
        if (vertexModule?.reflection) {
          let entry = desc.vertex?.entryPoint ?? "";
          if (!entry) {
            entry = vertexModule.reflection.entry.vertex[0].name;
          }
          const resource = vertexModule.reflection.findResource(group, binding, entry);
          if (resource) {
            return resource;
          }
        }

        const fragmentModule = this._getObject(fragmentId);
        if (fragmentModule?.reflection) {
          let entry = desc.fragment?.entryPoint ?? "";
          if (!entry) {
            entry = fragmentModule.reflection.entry.fragment[0].name;
          }
          const resource = fragmentModule.reflection.findResource(group, binding, entry);
          if (resource) {
            return resource;
          }
        }
      }
    }

    return null;
  }

  /**
   * Shows buffer data for a specific binding.
   * @param {HTMLElement} parentWidget - Parent element.
   * @param {number} groupIndex - Bind group index.
   * @param {number} entryIndex - Binding entry index.
   * @param {Object} bindGroup - The bind group.
   * @param {Object} state - Pipeline state.
   * @param {ArrayBuffer} bufferData - The buffer data.
   */
  _showBufferData(parentWidget, groupIndex, entryIndex, bindGroup, state, bufferData) {
    new Div(parentWidget, { text: `Group ${groupIndex} Binding ${entryIndex} Size: ${bufferData.length}` });

    const resource = this._findBindingResourceFromState(state, groupIndex, entryIndex);
    if (resource) {
      this._showBufferDataInfo(parentWidget, resource, bufferData);
    }
  }

  /**
   * Displays info for setBindGroup command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   * @param {number} groupIndex - Bind group index.
   * @param {boolean} skipInputs - Whether to skip input textures.
   * @param {Object} state - Pipeline state.
   * @param {Array} commands - Array of commands.
   */
  _showCaptureCommandInfo_setBindGroup(command, commandInfo, groupIndex, skipInputs, state, commands) {
    const args = command.args;
    const id = args[1]?.__id;
    const bindGroup = this._getObject(id);
    if (!bindGroup) {
      return;
    }

    const self = this;

    const group = args[0];
    const bindGroupGrp = new collapsible(commandInfo, { collapsed: true, label: `BindGroup ${groupIndex ?? ""} ID:${id}` });
    new Button(bindGroupGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
      self.window.inspectObject(bindGroup);
    } });

    const bindGroupDesc = bindGroup.descriptor;
    const newDesc = this._processCommandArgs(bindGroupDesc);
    const descStr = JSON.stringify(newDesc, undefined, 4);
    new Widget("pre", bindGroupGrp.body, { text: descStr });

    function getResourceType(resource) {
      if (resource.__id !== undefined) {
        const obj = self._getObject(resource.__id);
        if (obj) {
          return obj.constructor.className;
        }
      }
      if (resource.buffer) {
        return "Buffer";
      }
      if (resource.__class) {
        return resource.__class;
      }
      return "<unknown resource type>";
    }

    function getResourceId(resource) {
      if (resource.__id !== undefined) {
        const object = self._getObject(resource.__id);
        if (object instanceof TextureView) {
          const texture = self.database.getTextureFromView(object);
          if (texture) {
            return `${texture.label} (ID: ${resource.__id})`;
          }
        }
        return `${object.name} (ID: ${resource.__id})`;
      }
      if (resource.buffer?.__id !== undefined) {
        const buffer = self._getObject(resource.buffer.__id);
        return `${buffer?.name} (ID: ${resource.buffer.__id})`;
      }
      return `<unknown>`;
    }

    function getResourceUsage(resource) {
      if (resource.buffer) {
        const buffer = self._getObject(resource.buffer.__id);
        if (buffer) {
          const usage = buffer.descriptor.usage & GPUBufferUsage.UNIFORM ? "Uniform" :
                buffer.descriptor.usage & GPUBufferUsage.STORAGE ? "Storage" :
                "";
          return usage;
        }
      }
      return "";
    }

    function getBindingAccess(state, group, binding) {
      if (state) {
        const pipelineId = state.pipeline?.args[0]?.__id;
        const pipeline = self._getObject(pipelineId);
        if (pipeline) {
          const desc = pipeline.descriptor;
          const vertexId = desc.vertex?.module?.__id;
          const fragmentId = desc.fragment?.module?.__id;
          const computeId = desc.compute?.module?.__id;
          if (computeId) {
            const module = self._getObject(computeId);
            if (module) {
              const reflection = module.reflection;
              if (reflection) {
                for (const storage of reflection.storage) {
                  if (storage.group == group && storage.binding == binding) {
                    return `Access: ${storage.access}`;
                  }
                }
              }
            }
          } else if (vertexId !== undefined && vertexId === fragmentId) {
            const module = self._getObject(vertexId);
            if (module) {
              const reflection = module.reflection;
              if (reflection) {
                for (const storage of reflection.storage) {
                  if (storage.group == group && storage.binding == binding) {
                    return `Access: ${storage.access}`;
                  }
                }
              }
            }
          } else {
            const vertexModule = self._getObject(vertexId);
            if (vertexModule) {
              const reflection = vertexModule.reflection;
              if (reflection) {
                for (const storage of reflection.storage) {
                  if (storage.group == group && storage.binding == binding) {
                    return `Access: ${storage.access}`;
                  }
                }
              }
            }

            const fragmentModule = self._getObject(fragmentId);
            if (fragmentModule) {
              const reflection = fragmentModule.reflection;
              if (reflection) {
                for (const storage of reflection.storage) {
                  if (storage.group == group && storage.binding == binding) {
                    return `Access: ${storage.access}`;
                  }
                }
              }
            }
          }
        }
      }
      return "";
    }

    if (!skipInputs) {
      const inputs = [];
      if (bindGroup?.entries) {
        for (const entry of bindGroup.entries) {
          if (entry.resource?.__id) {
            const resource = this._getObject(entry.resource.__id);
            if (resource instanceof TextureView) {
              const binding = entry.binding;
              inputs.push({textureView: resource, group, binding });
            }
          }
        }
      }

      if (inputs.length) {
        const inputGrp = new collapsible(commandInfo, { collapsed: true, label: "Input Textures" });
        for (const resource of inputs) {
          const texture = this.database.getTextureFromView(resource.textureView);
          if (texture) {
            new Button(inputGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
              self.window.inspectObject(texture);
            } });
            if (texture.gpuTexture) {
              const canvasDiv = new Div(inputGrp.body);
              new Div(canvasDiv, { text: `Group: ${resource.group} Binding: ${resource.binding} Texture: ${texture.idName} ${texture.format} ${texture.resolutionString}` });
              this._createTextureWidget(canvasDiv, texture, -1, this._clampedTextureWidth(texture), "margin-left: 20px; margin-top: 10px;");
            } else {
              this.database.requestTextureData(texture);
            }
          }
        }
      }
    }

    const bindGroupCmd = state?.bindGroups[groupIndex];

    for (const entryIndex in bindGroupDesc.entries) {
      const entry = bindGroupDesc.entries[entryIndex];

      const binding = entry.binding;
      const resource = entry.resource;
      const groupLabel = groupIndex !== undefined ? `Group ${groupIndex} ` : "";

      let access = getBindingAccess(state, groupIndex, binding);
      /*if (state) {
        const pipelineId = state.pipeline?.args[0]?.__id;
        const pipeline = this._getObject(pipelineId);
        if (pipeline) {
          const desc = pipeline.descriptor;
          const vertexId = desc.vertex?.module?.__id;
          const fragmentId = desc.fragment?.module?.__id;
          const computeId = desc.compute?.module?.__id;
          if (computeId) {
            const module = this._getObject(computeId);
            if (module) {
              const reflection = module.reflection;
              if (reflection) {
                for (const storage of reflection.storage) {
                  if (storage.group == groupIndex && storage.binding == binding) {
                    access = storage.access;
                    break;
                  }
                }
              }
            }
          } else if (vertexId !== undefined && vertexId === fragmentId) {
            const module = this._getObject(vertexId);
            if (module) {
              const reflection = module.reflection;
              if (reflection) {
                for (const storage of reflection.storage) {
                  if (storage.group == groupIndex && storage.binding == binding) {
                    access = storage.access;
                    break;
                  }
                }
              }
            }
          } else {
            const vertexModule = this._getObject(vertexId);
            if (vertexModule) {
              const reflection = vertexModule.reflection;
              if (reflection) {
                for (const storage of reflection.storage) {
                  if (storage.group == groupIndex && storage.binding == binding) {
                    access = storage.access;
                    break;
                  }
                }
              }
            }

            const fragmentModule = this._getObject(fragmentId);
            if (fragmentModule) {
              const reflection = fragmentModule.reflection;
              if (reflection) {
                for (const storage of reflection.storage) {
                  if (storage.group == groupIndex && storage.binding == binding) {
                    access = storage.access;
                    break;
                  }
                }
              }
            }
          }
        }
      }*/

      let size = null;
      if (resource.buffer) {
        size = resource.size;
        /*if (bindGroupCmd?.isBufferDataLoaded) {
          if (bindGroupCmd.isBufferDataLoaded[entryIndex]) {
            const bufferData = bindGroupCmd.bufferData[entryIndex];
            if (bufferData) {
              size = bufferData.length;
            }
          }
        }*/
      }

      let label = `${groupLabel}Binding ${binding}: ${getResourceType(resource)} ${getResourceId(resource)} ${getResourceUsage(resource)}`;

      if (access) {
        label += ` ${access}`;
      }

      if (size) {
        label += ` Size: ${size}`;
      }

      if (resource.buffer) {
        const binding = this._findBindingResourceFromState(state, groupIndex, entryIndex);
        if (binding) {
          const typeName = this._getTypeName(binding.type);
          if (typeName) {
            label += ` Type: ${typeName}`;
          }
        }
      }

      const resourceGrp = new collapsible(commandInfo, { collapsed: true, label });
      if (resource.__id !== undefined) {
        const obj = this._getObject(resource.__id);
        if (obj) {
          new Button(resourceGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(obj);
          } });

          if (obj instanceof Sampler) {
            new Div(resourceGrp.body, { text: `${resource.__class} ID:${resource.__id}` });
            new Widget("pre", resourceGrp.body, { text: JSON.stringify(obj.descriptor, undefined, 4) });
          } else if (obj instanceof TextureView) {
            const texture = this._getObject(obj.texture);

            new Div(resourceGrp.body, { text: `${resource.__class} ID:${resource.__id}` });
            new Widget("pre", resourceGrp.body, { text: JSON.stringify(obj.descriptor, undefined, 4) });
            if (texture) {
              new Div(resourceGrp.body, { text: `GPUTexture ID:${texture.idName}` });
              const newDesc = this._processCommandArgs(texture.descriptor);
              if (newDesc.usage) {
                newDesc.usage = getFlagString(newDesc.usage, GPUTextureUsage);
              }
              new Widget("pre", resourceGrp.body, { text: JSON.stringify(newDesc, undefined, 4) });

              if (texture.gpuTexture) {
                const w = Math.max(Math.min(texture.width, texture.height, 256), 64);
                this._createTextureWidget(resourceGrp.body, texture, -1, w, "margin-left: 20px; margin-top: 10px; margin-bottom: 10px;");
              } else {
                // Not read back during the capture (e.g. a lazily loaded sampled
                // texture); the pane refreshes when it arrives.
                this.database.requestTextureData(texture, 0);
              }
            }
          } else {
            new Div(resourceGrp.body, { text: `${resource.__class} ID:${resource.__id}` });
            new Widget("pre", resourceGrp.body, { text: JSON.stringify(obj.descriptor, undefined, 4) });
          }
        } else {
          new Div(resourceGrp.body, { text: `${resource.__class} ID:${resource.__id}` });
        }
      } else {
        if (resource.buffer) {
          const bufferId = resource.buffer.__id;
          const buffer = this._getObject(bufferId);
          if (buffer) {
            new Button(resourceGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
              self.window.inspectObject(buffer);
            } });
            const bufferDesc = buffer.descriptor;
            const newDesc = this._processCommandArgs(bufferDesc);
            if (newDesc.usage) {
              newDesc.usage = getFlagString(newDesc.usage, GPUBufferUsage);
            }
            new Widget("pre", resourceGrp.body, { text: JSON.stringify(newDesc, undefined, 4) });
          } else {
            new Div(resourceGrp.body, { text: `Buffer ID:${bufferId}` });
          }

          const affectedByCommands = [];
          let commandIndex = this._captureCommands.indexOf(command);
          if (commandIndex !== -1) {
            commandIndex--;
            for (; commandIndex >= 0; --commandIndex) {
              const cmd = this._captureCommands[commandIndex];
              if (cmd.method === "writeBuffer") {
                if (cmd.args[0]?.__id === bufferId) {
                  affectedByCommands.push(cmd);
                }
              } else if (cmd.method === "createBuffer") {
                if (cmd.result.__id === bufferId) {
                  affectedByCommands.push(cmd);
                }
              } else if (cmd.method === "dispatchWorkgroups" || cmd.method === "dispatchWorkgroupsIndirect") {
                const cmdState = this._getPipelineState(cmd, commands);
                if (cmdState) {
                  for (const bindGroupCmd of cmdState.bindGroups) {
                    const groupIndex = bindGroupCmd.args[0];
                    const bindGroup = this.database.getObject(bindGroupCmd.args[1]?.__id);
                    if (bindGroup) {
                      const bindGroupDesc = bindGroup.descriptor;
                      for (const entry of bindGroupDesc.entries) {
                        if (entry.resource?.buffer?.__id === bufferId) {
                          const access = getBindingAccess(cmdState, groupIndex, entry.binding);
                          if (access === "write" || access === "read_write") {
                            affectedByCommands.push(cmd);
                          }
                          break;
                        }
                      }
                    }
                  }
                }
              }
            }

            if (affectedByCommands.length) {
              new Div(resourceGrp.body, { text: "Affected by:" });
              const ul = new Widget("ul", resourceGrp.body, { style: "max-height:150px; overflow:auto; scrollbar-width:thin;" });
              for (const cmd of affectedByCommands) {
                const li = new Widget("li", ul, { text: `${cmd.id}: ${cmd.method}` });
                li.element.onclick = () => {
                  ensureCommandWidget(cmd)?.element.click();
                };
              }
            }
          }

          if (bindGroupCmd?.isBufferDataLoaded) {
            if (bindGroupCmd.isBufferDataLoaded[entryIndex]) {
              const bufferData = bindGroupCmd.bufferData[entryIndex];
              if (bufferData) {
                this._showBufferData(resourceGrp.body, groupIndex, binding, bindGroup, state, bufferData);
              }
            }
          }
        } else {
          new Widget("pre", resourceGrp.body, { text: JSON.stringify(resource, undefined, 4) });
        }
      }
    }
  }

  /**
   * Displays info for setPipeline command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   * @param {Object} parentCommand - Parent command for debugging.
   */
  _showCaptureCommandInfo_setPipeline(command, commandInfo, parentCommand) {
    const args = command.args;
    const self = this;
    const id = args[0]?.__id;
    const pipeline = this._getObject(id);

    if (pipeline) {
      const pipelineGrp = new collapsible(commandInfo, { collapsed: true, label: `Pipeline ID:${id}` });
      new Button(pipelineGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
        self.window.inspectObject(pipeline);
      } });
      const desc = pipeline.descriptor;
      const newDesc = this._processCommandArgs(desc);
      const descStr = JSON.stringify(newDesc, undefined, 4);
      new Widget("pre", pipelineGrp.body, { text: descStr });

      const vertexId = desc.vertex?.module?.__id;
      const fragmentId = desc.fragment?.module?.__id;

      if (vertexId !== undefined && vertexId === fragmentId) {
        const module = this._getObject(vertexId);
        if (module) {
          const vertexEntry = desc.vertex?.entryPoint ?? "@vertex";
          const fragmentEntry = desc.fragment?.entryPoint ?? "@fragment";
          const grp = new collapsible(commandInfo, { collapsed: true, label: `Module ID:${vertexId} Vertex: ${vertexEntry} Fragment: ${fragmentEntry}` });
          new Button(grp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(module);
          } });
          if (parentCommand) {
            new Button(grp.body, {
              text: "Debug Vertex",
              title: "Debug Vertex Shader", style: "background-color: rgb(90, 40, 40);", callback: () => {
                self._debugShader(command, vertexEntry, parentCommand, "vertex");
            } });
            new Button(grp.body, {
              text: "Debug Fragment",
              title: "Debug Fragment Shader (pick a pixel)", style: "background-color: rgb(90, 40, 40);", callback: () => {
                self._debugShader(command, fragmentEntry, parentCommand, "fragment");
            } });
          }
          const code = module.descriptor.code;
          new Widget("pre", grp.body, { text: code });

          this._shaderInfo("Vertex+Fragment", module, commandInfo);
        }
      } else {
        if (vertexId !== undefined) {
          const vertexModule = this._getObject(vertexId);
          if (vertexModule) {
            const vertexEntry = desc.vertex?.entryPoint ?? "@vertex";
            const vertexGrp = new collapsible(commandInfo, { collapsed: true, label: `Vertex Module ID:${vertexId} Entry: ${vertexEntry}` });
            new Button(vertexGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
              self.window.inspectObject(vertexModule);
            } });
            if (parentCommand) {
              new Button(vertexGrp.body, {
                text: "Debug",
                title: "Debug Vertex Shader", style: "background-color: rgb(90, 40, 40);", callback: () => {
                  self._debugShader(command, vertexEntry, parentCommand, "vertex");
              } });
            }
            const code = vertexModule.descriptor.code;
            new Widget("pre", vertexGrp.body, { text: code });

            this._shaderInfo("Vertex", vertexModule, commandInfo);
          }
        }

        if (fragmentId !== undefined) {
          const fragmentModule = this._getObject(fragmentId);
          if (fragmentModule) {
            const fragmentEntry = desc.fragment?.entryPoint ?? "@fragment";
            const fragmentGrp = new collapsible(commandInfo, { collapsed: true, label: `Fragment Module ID:${fragmentId} Entry: ${fragmentEntry}` });
            new Button(fragmentGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
              self.window.inspectObject(fragmentModule);
            } });
            if (parentCommand) {
              new Button(fragmentGrp.body, {
                text: "Debug",
                title: "Debug Fragment Shader (pick a pixel)", style: "background-color: rgb(90, 40, 40);", callback: () => {
                  self._debugShader(command, fragmentEntry, parentCommand, "fragment");
              } });
            }
            const code = fragmentModule.descriptor.code;
            new Widget("pre", fragmentGrp.body, { text: code });

            this._shaderInfo("Fragment", fragmentModule, commandInfo);
          }
        }
      }

      const computeId = desc.compute?.module?.__id;
      if (computeId !== undefined) {
        const computeModule = this._getObject(computeId);
        if (computeModule) {
          const computeEntry = desc.compute?.entryPoint ?? "@compute";
          const computeGrp = new collapsible(commandInfo, { collapsed: true, label: `Compute Module ID:${computeId} Entry: ${computeEntry}` });
          new Button(computeGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(computeModule);
          } });
          if (parentCommand) {
            new Button(computeGrp.body, { 
              //children: [ new Img(null, { title: "Debug Shader", src: "img/debug.svg", style: "width: 15px; height: 15px; filter: invert(1);" }) ],
              text: "Debug",
              title: "Debug Shader", style: "background-color: rgb(90, 40, 40);", callback: () => {
                self._debugShader(command, computeEntry, parentCommand);
            } });
          }
          const code = computeModule.descriptor.code;
          new Widget("pre", computeGrp.body, { text: code });

          this._shaderInfo("Compute", computeModule, commandInfo);
        }
      }
    }
  }

  /**
   * Opens the frame's shader flame graph as a capture tab: the frame's GPU cost
   * broken down by pass, pipeline, shader entry point and statement.
   *
   * Pass durations come from timestamp queries when the capture was taken with
   * "Profile Passes" enabled, in which case the graph is in real milliseconds
   * and only the split within a pass is modeled. Otherwise it falls back to
   * modeled op units.
   * @param {Array<Object>} commands - The frame's command records.
   */
  _showFrameFlameGraph(commands) {
    const self = this;
    // The report replays the frame, sampling its textures.
    this._prefetchDeferredTextures(this._activeTabState);
    const panel = buildFrameFlameGraph({
      commands,
      getObject: (id) => self._getObject(id),
      database: this.database,
      getDevice: () => self.window?.device ?? null,
      getTextureFromAttachment: (attachment) => self._getTextureFromAttachment(attachment),
      onSelectCommand: (command) => self._jumpToCommand(command),
      onSelectShaderLine: (module, line) => {
        // ShaderEditor honors __line and scrolls to it on construction.
        module.__line = line;
        self.window.inspectObject(module);
      },
    });
    this._addReportTab("Shader Flame Graph", panel);
    this._captureTab.setActivePanel(panel);
  }

  /**
   * Opens the frame's render graph as a capture tab: its passes in execution
   * order and the textures and buffers that connect them.
   * @param {Object} state - The capture tab's state.
   */
  _showRenderGraph(state) {
    const self = this;
    const graph = this._getRenderGraph(state);
    const panel = buildRenderGraphView(graph, {
      onSelectCommand: (command) => self._selectCommand(state, command),
      onInspect: (object) => self.window.inspectObject(object),
      gpu: this._captureGpu(),
      canvas: this._captureCanvas(),
    });
    this._addReportTab("Render Graph", panel);
    this._captureTab.setActivePanel(panel);
  }

  /** Opens the GPU Bottlenecks report as a capture tab. */
  _showBottlenecks(state) {
    // The report replays the frame, sampling its textures.
    this._prefetchDeferredTextures(state);
    const panel = buildBottleneckView({
      commands: state.commands,
      database: this.database,
      gpu: this._captureGpu(),
      device: this.window?.device ?? null,
      getTextureFromAttachment: (attachment) => this._getTextureFromAttachment(attachment),
      onSelectCommand: (command) => this._selectCommand(state, command),
    });
    this._addReportTab("GPU Bottlenecks", panel);
    this._captureTab.setActivePanel(panel);
  }

  /**
   * The capture tab's render graph, built on first use and shared by the
   * Render Graph view and the Frame Issues rules.
   * @param {Object} state - The capture tab's state.
   */
  _getRenderGraph(state) {
    if (!state.renderGraph) {
      state.renderGraph = buildFrameRenderGraph(state.commands, this._captureResolver());
    }
    return state.renderGraph;
  }

  _captureResolver() {
    return {
      getObject: (id) => this._getObject(id),
      getTextureFromView: (view) => this.database.getTextureFromView(view),
      getBundleCommands: (id) => this._getObject(id)?.commands ?? null,
    };
  }

  /**
   * The GPU the page runs on, classified ({ vendor, architecture, tileBased }),
   * from its adapter: the live one, or the one an imported capture carries.
   * @returns {Object|null}
   */
  _captureGpu() {
    const adapters = [...this.database.adapters.values()];
    for (const object of this.database.capturedObjects.values()) {
      if (object?.constructor?.className === "Adapter") {
        adapters.push(object);
      }
    }
    for (const adapter of adapters) {
      const gpu = classifyGpu(adapter.descriptor);
      if (gpu && (gpu.vendor || gpu.architecture || gpu.description)) {
        return gpu;
      }
    }
    return null;
  }

  /**
   * The page's largest canvas, as the bandwidth model's reference target. Its
   * size is the canvas texture's when one was acquired (the size recorded at
   * configure() goes stale when the page resizes its canvas).
   * @returns {Object|null}
   */
  _captureCanvas() {
    let best = null;
    for (const [id, context] of this.database.canvasContexts) {
      const desc = context.descriptor ?? {};
      const texture = this._getObject(-id);
      const canvas = {
        width: texture?.width || desc.width || 0,
        height: texture?.height || desc.height || 0,
        format: texture?.descriptor?.format ?? desc.format,
      };
      if (canvas.width > 0 && canvas.height > 0 && (!best || canvas.width * canvas.height > best.width * best.height)) {
        best = canvas;
      }
    }
    return best;
  }

  /**
   * Run the frame-level rules over a capture tab's commands, mark the commands
   * they flag, and show the issue count on the Frame Issues button.
   * @param {Object} state - The capture tab's state.
   */
  _analyzeFrameIssues(state) {
    try {
      state.frameIssues = analyzeFrameIssues(state.commands, this._captureResolver(),
        { graph: this._getRenderGraph(state), tileBased: this._captureGpu()?.tileBased === true });
    } catch (e) {
      console.error("Frame issue analysis failed:", e);
      state.frameIssues = { findings: [], byCommand: new Map(), error: e };
      return;
    }
    const count = state.frameIssues.findings.length;
    if (state.issuesMenuItem) {
      state.issuesMenuItem.text = count ? `Frame Issues (${count})` : "Frame Issues";
    }
    if (state.issuesBadge) {
      const findings = state.frameIssues.findings;
      const worst = findings.some((f) => f.severity === "high") ? "high"
        : findings.some((f) => f.severity === "medium") ? "medium" : "low";
      state.issuesBadge.text = String(count);
      state.issuesBadge.element.className = `capture_reports_badge frame-issue-${worst}`;
      state.issuesBadge.element.title = `${count} frame issue${count === 1 ? "" : "s"}`;
      state.issuesBadge.element.style.display = count ? "" : "none";
    }
    markCommandIssues(state.frameIssues.byCommand, () => this._showFrameIssues(state));
  }

  /**
   * Opens the Frame Issues report as a capture tab.
   * @param {Object} state - The capture tab's state.
   */
  _showFrameIssues(state) {
    if (!state.frameIssues) {
      this._analyzeFrameIssues(state);
    }
    const panel = buildFrameIssuesView(state.frameIssues, {
      onSelectCommand: (command) => this._selectCommand(state, command),
    });
    this._addReportTab("Frame Issues", panel);
    this._captureTab.setActivePanel(panel);
  }

  /**
   * Switch to a capture tab's command list and select a command in it:
   * expand every collapsed pass or debug group around it, show its details,
   * and scroll it into view. Used by reports that open in their own tab.
   * @param {Object} state - The capture tab's state.
   * @param {Object} command - The command record.
   */
  _selectCommand(state, command) {
    const row = ensureCommandWidget(command)?.element;
    if (!row) {
      return;
    }
    if (state.tabHandle) {
      this._captureTab.setHandleActive(state.tabHandle);
    }
    for (let element = row.parentElement; element && element !== state.captureContents?.element; element = element.parentElement) {
      if (!element.classList.contains("collapsed")) {
        continue;
      }
      // A collapsible block follows the header that toggles it; clicking the
      // header keeps its +/- icon in sync.
      const header = element.previousElementSibling;
      if (header && /header/.test(header.className)) {
        header.click();
      } else {
        element.classList.remove("collapsed");
      }
    }
    row.click();
    row.scrollIntoView({ block: "center" });
  }

  /**
   * Expand and scroll a command's row in the command tree into view. Mirrors
   * TimelineWidget's jump behavior, which navigates from the same kind of
   * pass/draw record.
   * @param {Object} command
   */
  _jumpToCommand(command) {
    // Build (and expand) the pass/group around the command; rows are built lazily.
    ensureCommandWidget(command);
    const headerSpan = command?.header;
    const element = headerSpan?.element ?? command?.widget?.element;
    if (!element) {
      return;
    }
    const row = headerSpan?.element ? element.parentElement : element;
    if (!row) {
      return;
    }
    const block = row.nextElementSibling;
    if (block && block.classList.contains("collapsed")) {
      row.click();
    }
    row.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  /**
   * Runs static performance analysis on the shader modules used in this frame
   * and opens a frame-wide report as a capture tab.
   * @param {Array<Object>} commands - The frame's command records.
   */
  _analyzeAllShaders(commands) {
    const self = this;
    const usage = this._computeShaderUsage(commands);

    // Only report on modules actually referenced this frame; fall back to all
    // known modules if usage tracking found nothing (e.g. an odd capture).
    let modules;
    if (usage.size) {
      modules = [];
      for (const id of usage.keys()) {
        const module = this._getObject(id);
        if (module) {
          modules.push(module);
        }
      }
    } else {
      modules = [...this.database.shaderModules.values()];
    }

    const panel = buildFrameShaderAnalysis(modules, {
      usage,
      onInspect: (module) => {
        self.window.inspectObject(module);
      },
      onLineClick: (module, line) => {
        module.__line = line;
        self.window.inspectObject(module);
      },
    });
    this._addReportTab("Shader Analysis", panel);
    this._captureTab.setActivePanel(panel);
  }

  /**
   * Walk a frame's commands and count how many draw calls / dispatches use each
   * shader module, by resolving the pipeline bound on each pass encoder.
   * @param {Array<Object>} commands
   * @returns {Map<number,{draws:number,dispatches:number}>}
   */
  _computeShaderUsage(commands) {
    const usage = new Map();
    const bump = (moduleId, kind) => {
      if (moduleId === undefined || moduleId === null) {
        return;
      }
      let u = usage.get(moduleId);
      if (!u) {
        u = { draws: 0, dispatches: 0 };
        usage.set(moduleId, u);
      }
      u[kind]++;
    };

    // The pipeline currently set on each pass encoder (encoder id -> pipeline id).
    const boundPipeline = new Map();

    for (const command of commands) {
      if (!command) {
        continue;
      }
      const method = command.method;
      const encoder = command.object;

      if (method === "setPipeline") {
        boundPipeline.set(encoder, command.args?.[0]?.__id);
        continue;
      }

      const isDraw = method === "draw" || method === "drawIndexed" ||
        method === "drawIndirect" || method === "drawIndexedIndirect";
      const isDispatch = method === "dispatchWorkgroups" || method === "dispatchWorkgroupsIndirect";
      if (!isDraw && !isDispatch) {
        continue;
      }

      const pipeline = this._getObject(boundPipeline.get(encoder));
      const desc = pipeline?.descriptor;
      if (!desc) {
        continue;
      }

      if (isDraw) {
        // Vertex and fragment may be the same module; count the draw once per
        // distinct module so a combined module isn't double-counted.
        const vId = desc.vertex?.module?.__id;
        const fId = desc.fragment?.module?.__id;
        bump(vId, "draws");
        if (fId !== undefined && fId !== vId) {
          bump(fId, "draws");
        }
      } else {
        bump(desc.compute?.module?.__id, "dispatches");
      }
    }

    return usage;
  }

  /**
   * Opens shader debugger for a compute shader.
   * @param {Object} command - The command object.
   * @param {string} entry - Entry point name.
   * @param {Object} parentCommand - Parent command.
   * @param {string} [stage] - "compute" (default), "vertex" or "fragment".
   * @param {Object} [seed] - Initial invocation selection (pixelX, pixelY,
   *   instanceIndex, vertexIndex, primitiveIndex).
   */
  _debugShader(command, entry, parentCommand, stage, seed) {
    stage = stage ?? "compute";
    const args = command.args;
    const id = args[0]?.__id;
    const pipeline = this._getObject(id);
    const desc = pipeline.descriptor;
    let moduleId;
    let label;
    if (stage === "vertex") {
      moduleId = desc.vertex?.module?.__id;
      label = "Vertex";
    } else if (stage === "fragment") {
      moduleId = desc.fragment?.module?.__id;
      label = "Fragment";
    } else {
      moduleId = desc.compute?.module?.__id;
      label = "Compute";
    }
    // Setting up the debugger can take a moment (the fragment stage runs the
    // vertex shader on the CPU interpreter to rasterize the picked pixel), so
    // show a busy overlay and defer the construction to let it paint.
    const hideBusy = this._showBusyOverlay(`Starting the ${label.toLowerCase()} shader debugger…`);
    // The debugger samples the draw's textures on the CPU from their captured data.
    this._loadDeferredTextures(this._activeTabState).then(() => {
      try {
        const editor = new ShaderDebugger(parentCommand, entry, this._captureData, this.database, this, { style: "overflow: clip;", stage, ...(seed ?? {}) });
        this._captureTab.addTab(`${label} Module ID:${moduleId}: ${entry}`, editor);
        this._captureTab.setActivePanel(editor);
      } catch (e) {
        console.error(e);
      } finally {
        hideBusy();
      }
    });
  }

  /**
   * Shows a modal busy overlay with a spinner and message. Returns a function
   * that removes it.
   * @param {string} message
   * @returns {Function}
   */
  _showBusyOverlay(message) {
    const overlay = document.createElement("div");
    overlay.style.cssText = "position: fixed; inset: 0; z-index: 2000; display: flex; align-items: center; justify-content: center; background-color: rgba(25, 25, 25, 0.65);";

    const box = document.createElement("div");
    box.style.cssText = "display: flex; align-items: center; gap: 10px; background-color: #333; color: #ddd; padding: 14px 20px; border-radius: 5px; box-shadow: 0 5px 15px rgba(0, 0, 0, 0.5);";
    overlay.appendChild(box);

    const spinner = document.createElement("div");
    spinner.style.cssText = "width: 18px; height: 18px; flex: 0 0 auto; border: 3px solid #666; border-top-color: #eee; border-radius: 50%;";
    spinner.animate(
      [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
      { duration: 800, iterations: Infinity });
    box.appendChild(spinner);

    const label = document.createElement("span");
    label.textContent = message;
    box.appendChild(label);

    document.body.appendChild(overlay);
    return () => overlay.remove();
  }

  /**
   * Opens the fragment shader debugger for a draw, seeded with a pixel /
   * instance / primitive from a pixel-history entry.
   * @param {Object} drawCommand - The draw command.
   * @param {Object} seed - { pixelX, pixelY, instanceIndex, primitiveIndex }
   */
  _debugFragmentFromHistory(drawCommand, seed) {
    const state = this._getPipelineState(drawCommand);
    if (!state?.pipeline) {
      return;
    }
    const pipeline = this._getObject(state.pipeline.args[0]?.__id);
    const entry = pipeline?.descriptor?.fragment?.entryPoint;
    this._debugShader(state.pipeline, entry, drawCommand, "fragment", seed);
  }

  /**
   * Opens a render-pass attachment in the capture texture viewer (pixel
   * picking + pixel history), as a new capture tab.
   * @param {Object} texture - The attachment's Texture object.
   * @param {number} passIndex - The render pass index within the frame.
   * @param {number} slot - Color attachment slot (ignored for depth).
   * @param {boolean} isDepth - The depth-stencil attachment.
   */
  _showTextureViewer(texture, passIndex, slot, isDepth) {
    // Pixel history and the draw overlays replay draws that sample textures.
    this._prefetchDeferredTextures(this._activeTabState);
    const attachmentLabel = isDepth ? "Depth-Stencil" : `Color Attachment ${slot}`;

    // The GPU copy to display: this pass's own contents when they were captured,
    // else the texture's own GPU copy (its latest captured state).
    const passId = this._getPassId(passIndex, isDepth ? DEPTH_ATTACHMENT_SLOT : slot);
    const gpuTexture = this._getPassGpuTexture(texture, passId);
    const passImageData = texture.passImageData?.get(passId)?.bytes ?? null;

    // Pixel values (hover readout, history cross-check) can only be read from
    // texture.imageData, which holds the texture's most recently captured
    // state — only valid for this pass if no later pass writes the texture.
    let lastWritingPass = -1;
    for (const cmd of this._captureCommands ?? []) {
      if (cmd?.method !== "beginRenderPass") {
        continue;
      }
      const desc = cmd.args[0];
      const attachments = [...(desc?.colorAttachments ?? [])];
      if (desc?.depthStencilAttachment) {
        attachments.push(desc.depthStencilAttachment);
      }
      for (const attachment of attachments) {
        if (attachment && this._getTextureFromAttachment(attachment) === texture) {
          lastWritingPass = Math.max(lastWritingPass, cmd._passIndex ?? -1);
        }
      }
    }

    const tabState = this._activeTabState;
    const viewer = new CaptureTextureViewer({
      texture,
      passIndex,
      attachmentLabel,
      isDepth,
      gpuTexture,
      // Pixel values come from this pass's own readback when there is one.
      passImageData,
      valuesAreCurrent: !!passImageData || lastWritingPass === passIndex,
      capturePanel: this,
      database: this.database,
      commands: this._captureCommands,
      onShowCommand: (command) => {
        if (tabState?.captureContents) {
          this._captureTab.setActivePanel(tabState.captureContents);
        }
        const widget = ensureCommandWidget(command);
        if (widget?.element) {
          widget.element.click();
          widget.element.scrollIntoView({ block: "center" });
        }
      },
      onDebugFragment: (drawCommand, seed) => {
        this._debugFragmentFromHistory(drawCommand, seed);
      },
    });
    this._captureTab.addTab(`Pass ${passIndex} ${attachmentLabel}`, viewer);
    this._captureTab.setActivePanel(viewer);
  }

  /**
   * Displays info for writeBuffer command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_writeBuffer(command, commandInfo) {
    const args = command.args;
    const id = args[0]?.__id;
    const buffer = this._getObject(id);

    if (buffer) {
      const bufferGrp = new collapsible(commandInfo, { label: `Buffer ID:${id}` });
      const desc = buffer.descriptor;
      const newDesc = this._processCommandArgs(desc);
      if (newDesc.usage) {
        newDesc.usage = getFlagString(newDesc.usage, GPUBufferUsage);
      }
      new Widget("pre", bufferGrp.body, { text: JSON.stringify(newDesc, undefined, 4) });
    }
  }

  /**
   * Displays info for setIndexBuffer command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   * @param {boolean} collapsed - Initial collapsed state.
   * @param {number} firstIndex - First index value.
   * @param {number} indexCount - Number of indices.
   */
  _showCaptureCommandInfo_setIndexBuffer(command, commandInfo, collapsed, firstIndex, indexCount) {
    const args = command.args;
    const self = this;
    const id = args[0]?.__id;
    const buffer = this._getObject(id);
    if (buffer) {
      const bufferGrp = new collapsible(commandInfo, { collapsed, label: `Index Buffer ID:${id}` });
      new Button(bufferGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
        self.window.inspectObject(buffer);
      } });
      const desc = buffer.descriptor;
      const newDesc = this._processCommandArgs(desc);
      if (newDesc.usage) {
        newDesc.usage = getFlagString(newDesc.usage, GPUBufferUsage);
      }
      new Widget("pre", bufferGrp.body, { text: JSON.stringify(newDesc, undefined, 4) });

      if (command.isBufferDataLoaded && command.bufferData) {
        const bufferData = command.bufferData[0];
        if (bufferData) {
          const indexArray = args[1] === "uint32" ? new Uint32Array(bufferData.buffer, bufferData.byteOffset, bufferData.byteLength / 4)
              : new Uint16Array(bufferData.buffer, bufferData.byteOffset, bufferData.byteLength / 2);
          const effectiveFirstIndex = firstIndex ?? 0;
          const effectiveIndexCount = indexCount ?? indexArray.length;
          new Div(bufferGrp.body, { text: `Index Buffer: ${buffer.name}[id:${buffer.id}] Format:${indexArray instanceof Uint32Array ? "uint32" : "uint16"} Count:${indexArray.length}` });
          const button = new Button(bufferGrp.body, { label: "Show Data", callback: () => {
            if (button.element.innerText === "Hide Data") {
              button.element.innerText = "Show Data";
              bufferGrp.body.removeChild(bufferGrp.body.lastChild);
              return;
            }
            button.element.innerText = "Hide Data";
            const displayCount = Math.min(effectiveIndexCount, indexArray.length - effectiveFirstIndex);

            let subOffset = 0;
            let maxCount = 100;

            let ol = null;

            function showIndexData(ol, subOffset, maxCount) {
              const startIndex = effectiveFirstIndex + subOffset;
              const count = Math.min(maxCount, displayCount - subOffset);
              for (let i = 0; i < count; ++i) {
                new Widget("div", ol, { text: `[${startIndex + i}]: ${indexArray[startIndex + i]}` });
              }
            }

            if (displayCount > 100) {
              const filter = new Div(bufferGrp.body);
              new Span(filter, { text: "Offset:" });
              new NumberInput(filter, { value: 0, min: 0, max: displayCount, precision: 0, step: 1, tooltip: "Starting element of the array to display",
                onChange: (value) => {
                  try {
                    subOffset = Math.max(parseInt(value), 0);
                  } catch (e) {
                    console.log(e.message);
                    subOffset = 0;
                  }
                  ol.removeAllChildren();
                  showIndexData(ol, subOffset, maxCount);
                }, style: "display: inline-block; width: 75px; margin-right: 10px; vertical-align: middle;" });

              new Span(filter, { text: "Count:" });
              new NumberInput(filter, { value: 100, min: 1, max: 1000, precision: 0, step: 1, tooltip: "Number of elements to display",
                onChange: (value) => {
                  try {
                    maxCount = Math.max(parseInt(value), 1);
                  } catch (e) {
                    console.log(e.message);
                    maxCount = 100;
                  }
                  ol.removeAllChildren();
                  showIndexData(ol, subOffset, maxCount);
                }, style: "display: inline-block; width: 75px; margin-right: 10px; vertical-align: middle;" });
              new Span(filter, { text: `/ ${displayCount}` });
            }

            ol = new Widget("div", bufferGrp.body, { style: "font-size: 10pt; background-color: #112;"});

            showIndexData(ol, subOffset, maxCount);
          } });
        }
      }
    }
  }

  /**
   * Displays info for setVertexBuffer command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   * @param {boolean} collapsed - Initial collapsed state.
   * @param {Object} state - Pipeline state.
   */
  _showCaptureCommandInfo_setVertexBuffer(command, commandInfo, collapsed, state) {
    const args = command.args;
    const self = this;
    const index = args[0];
    const id = args[1]?.__id;
    const buffer = this._getObject(id);

    let inputs = null;
    const pipeline = this._getObject(state?.pipeline?.args[0]?.__id);
    if (pipeline) {
      const desc = pipeline.descriptor;
      const vertexId = desc?.vertex?.module?.__id;
      const vertexShader = this._getObject(vertexId);
      const reflection = vertexShader?.reflection;
      inputs = reflection?.entry.vertex[0]?.inputs;
    }

    if (buffer) {
      const bufferGrp = new collapsible(commandInfo, { collapsed, label: `Vertex Buffer ${index} ID:${id}` });
      new Button(bufferGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
        self.window.inspectObject(buffer);
      } });
      const desc = buffer.descriptor;
      const newDesc = this._processCommandArgs(desc);
      if (newDesc.usage) {
        newDesc.usage = getFlagString(newDesc.usage, GPUBufferUsage);
      }
      new Widget("pre", bufferGrp.body, { text: JSON.stringify(newDesc, undefined, 4) });

      if (command.isBufferDataLoaded && command.bufferData) {
        const bufferData = command.bufferData[index];
        if (bufferData) {
          const button = new Button(bufferGrp.body, { label: "Show Data", callback: () => {
            if (button.element.innerText === "Hide Data") {
              button.element.innerText = "Show Data";
              bufferGrp.body.removeChild(bufferGrp.body.lastChild);
              return;
            }
            button.element.innerText = "Hide Data";

            let arrayStride = 0;

            const members = [];

            const pipelineBuffers = pipeline?.descriptor?.vertex?.buffers;
            if (pipelineBuffers) {
              const bufferDesc = pipelineBuffers[index];
              if (!bufferDesc) {
                return;
              }
              arrayStride = bufferDesc.arrayStride;
              const attributes = bufferDesc.attributes;
              if (attributes) {
                for (const attr of attributes) {
                  const location = attr.shaderLocation;
                  const offset = attr.offset;
                  const format = attr.format;
                  const type = { name: format };
                  let name = location;

                  if (inputs) {
                    for (const i of inputs) {
                      if (i?.location === location && i.name) {
                        name = i.name;
                        break;
                      }
                    }
                  }

                  members.push({ name, type, offset });
                }
              }
            }

            const type = { name: "array", count: 0, stride: arrayStride, format: {
              isStruct: true,
              name: "",
              members,
              stride: arrayStride
            } };
            self._showBufferDataType(bufferGrp.body, type, bufferData);
          } });
        }
      }
    }
  }

  /**
   * Gets the pipeline state at a given command by looking backwards through the command list.
   * @param {Object} command - The command to get state for.
   * @returns {Object} Pipeline state including pipeline, buffers, bind groups, etc.
   */
  _getPipelineState(command) {
    const commands = command.object?.commands || (this._passEncoderCommands.get(command.object) ?? null);
    if (commands === null) {
      return null;
    }
    const commandIndex = commands.indexOf(command);
    if (commandIndex === -1) {
      return null;
    }

    let pipeline = null;
    let vertexBuffers = [];
    let indexBuffer = null;
    let bindGroups = [];
    let renderPass = null;
    let computePass = null;
    for (let ci = commandIndex - 1; ci >= 0; --ci) {
      const cmd = commands[ci];
      if (cmd.method === "beginRenderPass") {
        renderPass = cmd;
        break;
      }
      if (cmd.method === "beginComputePass") {
        computePass = cmd;
        break;
      }
      if (cmd.method === "setIndexBuffer" && !indexBuffer) {
        indexBuffer = cmd;
      }
      if (cmd.method === "setVertexBuffer") {
        const index = cmd.args[0];
        if (!vertexBuffers[index]) {
          vertexBuffers[index] = cmd;
        }
      }
      if (cmd.method === "setPipeline" && !pipeline) {
        pipeline = cmd;
      }
      if (cmd.method === "setBindGroup") {
        const bindGroupIndex = cmd.args[0];
        if (!bindGroups[bindGroupIndex]) {
          bindGroups[bindGroupIndex] = cmd;
        }
      }
    }

    const pipelineObj = this._getObject(pipeline?.args[0]?.__id);
    const pipelineBuffers = pipelineObj?.descriptor?.vertex?.buffers;
    if (pipelineBuffers) {
      for (let index = 0; index < vertexBuffers.length; ++index) {
        const bufferDesc = pipelineBuffers[index];
        if (!bufferDesc) {
          vertexBuffers.length = index;
          break;
        }
      }
    } else {
      vertexBuffers.length = 0;
    }

    return { renderPass, computePass, pipeline, vertexBuffers, indexBuffer, bindGroups };
  }

  /**
   * Gets the type name from a type object.
   * @param {Object} t - Type object.
   * @returns {string} The type name as a string.
   */
  _getTypeName(t) {
    if (!t) {
      return "";
    }
    if (t.format) {
      if (t.name === "array" && t.count) {
        return `${t.name}<${t.format.name}, ${t.count}>`
      }
      return `${t.name}<${t.format.name}>`
    }
    return t.name;
  }

  /**
   * Adds shader type information to the UI.
   * @param {HTMLElement} ui - Parent UI element.
   * @param {Object} type - Type information.
   */
  _addShaderTypeInfo(ui, type) {
    if (!type) {
      return;
    }
    if (type.members) {
      new Widget("li", ui, { text: `Members:` });
      const l2 = new Widget("ul", ui);
      for (const m of type.members) {
        new Widget("li", l2, { text: `${m.name}: ${this._getTypeName(m.type)}` });
        const l3 = new Widget("ul", l2);
        new Widget("li", l3, { text: `Offset: ${m.offset}` });
        new Widget("li", l3, { text: `Size: ${m.size || "<runtime>"}` });

        this._addShaderTypeInfo(l3, m.type.format);
      }
    } else if (type.name === "array") {
      this._addShaderTypeInfo(type.format);
    }
  }

  /**
   * Displays shader entry function information.
   * @param {HTMLElement} ui - Parent UI element.
   * @param {Object} entry - Entry function info.
   */
  _shaderInfoEntryFunction(ui, entry) {
    new Widget("li", ui, { text: `Entry: ${entry.name}` });
    if (entry.inputs.length) {
      new Widget("li", ui, { text: `Inputs: ${entry.inputs.length}` });
      const l2 = new Widget("ul", ui);
      for (const s of entry.inputs) {
        new Widget("li", l2, { text: `@${s.locationType}(${s.location}) ${s.name}: ${this._getTypeName(s.type)} ${s.interpolation || ""}` });
      }
    }
    if (entry.outputs.length) {
      new Widget("li", ui, { text: `Outputs: ${entry.outputs.length}` });
      const l2 = new Widget("ul", ui);
      for (const s of entry.outputs) {
        new Widget("li", l2, { text: `@${s.locationType}(${s.location}) ${s.name}: ${this._getTypeName(s.type)}` });
      }
    }
  }

  /**
   * Displays shader reflection information including uniforms, storage, textures, and samplers.
   * @param {string} type - Shader type (Vertex, Fragment, Compute).
   * @param {Object} shader - The shader module object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _shaderInfo(type, shader, commandInfo) {
    const reflect = shader.reflection;
    if (reflect) {
      const grp = new collapsible(commandInfo, { collapsed: true, label: `${type} Shader Info` });

      const grpDiv = new Div(grp.body, { style: "font-size: 10pt;"});

      if (reflect.entry.vertex.length) {
        new Div(grpDiv, { text: `Vertex Entry Functions: ${reflect.entry.vertex.length}` });
        const list = new Widget("ul", grpDiv);
        for (const s of reflect.entry.vertex) {
          this._shaderInfoEntryFunction(list, s);
        }
      }

      if (reflect.entry.fragment.length) {
        new Div(grpDiv, { text: `Fragment Entry Functions: ${reflect.entry.fragment.length}` });
        const list = new Widget("ul", grpDiv);
        for (const s of reflect.entry.fragment) {
          this._shaderInfoEntryFunction(list, s);
        }
      }

      if (reflect.entry.compute.length) {
        new Div(grpDiv, { text: `Compute Entry Functions: ${reflect.entry.compute.length}` });
        const list = new Widget("ul", grpDiv);
        for (const s of reflect.entry.compute) {
          this._shaderInfoEntryFunction(list, s);
        }
      }

      if (reflect.uniforms.length) {
        new Div(grpDiv, { text: `Uniform Buffers: ${reflect.uniforms.length}` });
        const list = new Widget("ul", grpDiv);
        for (const s of reflect.uniforms) {
          new Widget("li", list, { text: `${s.name}: ${this._getTypeName(s.type)}` });
          const l2 = new Widget("ul", list);
          new Widget("li", l2, { text: `Bind Group: ${s.group}` });
          new Widget("li", l2, { text: `Bind Index: ${s.binding}` });
          new Widget("li", l2, { text: `Size: ${s.type.size || "<runtime>"}` });

          this._addShaderTypeInfo(l2, s.type);
        }
      }

      if (reflect.storage.length) {
        new Div(grpDiv, { text: `Storage Buffers: ${reflect.storage.length}` });
        const list = new Widget("ul", grpDiv);
        for (const s of reflect.storage) {
          new Widget("li", list, { text: `${s.name}: ${this._getTypeName(s.type)}` });
          const l2 = new Widget("ul", list);
          new Widget("li", l2, { text: `Bind Group: ${s.group}` });
          new Widget("li", l2, { text: `Bind Index: ${s.binding}` });
          new Widget("li", l2, { text: `Access: ${s.access}` });
          new Widget("li", l2, { text: `Size: ${s.type.size || "<runtime>"}` });

          this._addShaderTypeInfo(l2, s.type);
        }
      }

      if (reflect.textures.length) {
        new Div(grpDiv, { text: `Textures: ${reflect.textures.length}` });
        const list = new Widget("ul", grpDiv);
        for (const s of reflect.textures) {
          new Widget("li", list, { text: `${s.name}: ${this._getTypeName(s.type)}` });
          const l2 = new Widget("ul", list);
          new Widget("li", l2, { text: `Bind Group: ${s.group}` });
          new Widget("li", l2, { text: `Bind Index: ${s.binding}` });
        }
      }

      if (reflect.samplers.length) {
        new Div(grpDiv, { text: `Samplers: ${reflect.samplers.length}` });
        const list = new Widget("ul", grpDiv);
        for (const s of reflect.samplers) {
          new Widget("li", list, { text: `${s.name}: ${this._getTypeName(s.type)}` });
          const l2 = new Widget("ul", list);
          new Widget("li", l2, { text: `Bind Group: ${s.group}` });
          new Widget("li", l2, { text: `Bind Index: ${s.binding}` });
        }
      }
    }

    const self = this;
    addShaderAnalysisView(commandInfo, shader, {
      label: `${type} Performance Analysis`,
      collapsed: true,
      onLineClick: (line) => {
        shader.__line = line;
        self.window.inspectObject(shader);
      },
    });
  }

  /**
   * Displays texture outputs for a render pass.
   * @param {Object} state - Pipeline state.
   * @param {HTMLElement} parent - Parent element.
   * @param {boolean} collapsed - Initial collapsed state.
   */
  _showTextureOutputs(state, parent, collapsed) {
    let renderPassIndex = 0;
    const outputs = { color: [], depthStencil: null };
    if (state.renderPass) {
      renderPassIndex = state.renderPass._passIndex;
      const renderPass = state.renderPass.args[0];
      if (renderPass?.colorAttachments) {
        for (const attachment of renderPass.colorAttachments) {
          const texture = this._getTextureFromAttachment(attachment);
          outputs.color.push(texture);
        }
      }
      if (renderPass?.depthStencilAttachment) {
        const texture = this._getTextureFromAttachment(renderPass.depthStencilAttachment);
        outputs.depthStencil = texture;
      }
    }

    if (outputs.color.length || outputs.depthStencil) {
      const self = this;
      const outputGrp = new collapsible(parent, { collapsed, label: "Output Textures" });
      for (let index = 0, l = outputs.color.length; index < l; ++index) {
        const texture = outputs.color[index];
        const passId = this._getPassId(renderPassIndex, index);
        if (texture) {
          new Button(outputGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(texture);
          } });
          const colorIndex = index;
          new Button(outputGrp.body, { label: "Pixel History", class: _inspectButtonStyle,
            title: "Open the attachment in the capture texture viewer: pick a pixel to trace every draw that touched it, or step through the draws with per-draw overlays", callback: () => {
            self._showTextureViewer(texture, renderPassIndex, colorIndex, false);
          } });
          if (texture.gpuTexture) {
            const canvasDiv = new Div(outputGrp.body);
            new Div(canvasDiv, { text: `Color: ${index} Texture: ${texture.idName} ${texture.format} ${texture.resolutionString}` });
            this._createTextureWidget(canvasDiv, texture, passId, this._clampedTextureWidth(texture), "margin-left: 20px; margin-top: 10px;");
          } else {
            new Div(outputGrp.body, { text: `Color: ${index} Texture: ${texture.idName} ${texture.format} ${texture.resolutionString}` });
            this.database.requestTextureData(texture);
          }
        }
      }

      if (outputs.depthStencil) {
        const texture = outputs.depthStencil;
        if (texture) {
          new Button(outputGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(texture);
          } });
          new Button(outputGrp.body, { label: "Pixel History", class: _inspectButtonStyle,
            title: "Open the attachment in the capture texture viewer: pick a pixel to trace every draw that touched it, or step through the draws with per-draw overlays", callback: () => {
            self._showTextureViewer(texture, renderPassIndex, 0, true);
          } });
          if (texture.gpuTexture) {
            const canvasDiv = new Div(outputGrp.body);
            new Div(canvasDiv, { text: `DepthStencil Texture: ${texture.idName} ${texture.format} ${texture.resolutionString}` });
            this._createTextureWidget(canvasDiv, texture, this._getPassId(renderPassIndex, DEPTH_ATTACHMENT_SLOT), this._clampedTextureWidth(texture), "margin-left: 20px; margin-top: 10px;");
          } else {
            new Div(outputGrp.body, { text: `DepthStencil Texture: ${texture.idName} ${texture.format} ${texture.resolutionString}` });
            this.database.requestTextureData(texture);
          }
        }
      }
    }
  }

  /**
   * Displays texture inputs from bind groups.
   * @param {Object} state - Pipeline state.
   * @param {HTMLElement} parent - Parent element.
   */
  _showTextureInputs(state, parent) {
    const inputs = [];
    for (const bindGroupCmd of state.bindGroups) {
      if (!bindGroupCmd?.args) {
        continue;
      }
      const group = bindGroupCmd.args[0];
      const bindGroup = this._getObject(bindGroupCmd.args[1]?.__id);
      if (bindGroup?.entries) {
        for (const entry of bindGroup.entries) {
          if (entry.resource?.__id) {
            const resource = this._getObject(entry.resource.__id);
            if (resource instanceof TextureView) {
              const binding = entry.binding;
              inputs.push({textureView: resource, group, binding });
            }
          }
        }
      }
    }

    if (inputs.length) {
      const self = this;
      const inputGrp = new collapsible(parent, { collapsed: true, label: "Input Textures" });
      for (const resource of inputs) {
        const texture = this.database.getTextureFromView(resource.textureView);
        if (texture) {
          new Button(inputGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
            self.window.inspectObject(texture);
          } });
          if (texture.gpuTexture) {
            const canvasDiv = new Div(inputGrp.body);
            new Div(canvasDiv, { text: `Group: ${resource.group} Binding: ${resource.binding} Texture: ${texture.idName} ${texture.format} ${texture.resolutionString}` });
            this._createTextureWidget(canvasDiv, texture, -1, this._clampedTextureWidth(texture), "margin-left: 20px; margin-top: 10px;");
          } else {
            this.database.requestTextureData(texture);
          }
        }
      }
    }
  }

  /**
   * Displays info for end command (end of render/compute pass).
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_end(command, commandInfo) {
    const state = this._getPipelineState(command);
    this._showTextureOutputs(state, commandInfo, false);
  }

  /**
   * A "Mesh View" button for a draw: opens the draw's vertex inputs as a
   * table and 3D preview in a capture tab.
   * @param {Object} command - The draw command.
   * @param {Widget} commandInfo - Where the command's info is shown.
   * @param {Object} state - From _getPipelineState.
   */
  _addMeshViewButton(command, commandInfo, state) {
    const pipeline = this._getObject(state.pipeline?.args?.[0]?.__id);
    if (!pipeline?.descriptor?.vertex) {
      return;
    }
    new Button(commandInfo, {
      label: "Mesh View",
      class: "btn",
      title: "Show the draw's vertex shader inputs and outputs as a table and a 3D preview",
      style: "margin: 4px 0 6px 0;",
      callback: () => this._showMeshView(command, state, pipeline),
    });
  }

  _showMeshView(command, state, pipeline) {
    const desc = pipeline.descriptor;
    const vertexModule = this._getObject(desc.vertex.module?.__id);
    let shaderInputs = null;
    try {
      const entries = vertexModule?.reflection?.entry?.vertex ?? [];
      const entry = (desc.vertex.entryPoint ? entries.find((e) => e.name === desc.vertex.entryPoint) : null) ?? entries[0];
      shaderInputs = entry?.inputs ?? null;
    } catch (e) {
      shaderInputs = null;
    }
    const passLabel = state.renderPass?.args?.[0]?.label;
    const passIndex = state.renderPass?._passIndex;
    const index = this._captureCommands?.indexOf(command) ?? -1;
    const label = `${passLabel ? `"${passLabel}"` : `Pass ${passIndex ?? "?"}`} ${command.method}${index >= 0 ? ` (command ${index})` : ""}`;
    const tabState = this._activeTabState;
    const panel = buildMeshView({
      device: this.window?.device ?? null,
      database: this.database,
      passCommands: this._passEncoderCommands.get(command.object) ?? null,
      command,
      label,
      pipelineDesc: desc,
      shaderInputs,
      vertexBufferCommands: state.vertexBuffers,
      indexBufferCommand: state.indexBuffer,
      onShowCommand: (cmd) => tabState ? this._selectCommand(tabState, cmd) : this._jumpToCommand(cmd),
    });
    this._addReportTab(`Mesh: ${label}`, panel);
    this._captureTab.setActivePanel(panel);
  }

  /**
   * Displays info for draw command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_draw(command, commandInfo) {
    const state = this._getPipelineState(command);
    if (!state) {
      return;
    }
    this._addMeshViewButton(command, commandInfo, state);

    this._showTextureOutputs(state, commandInfo, true);
    this._showTextureInputs(state, commandInfo);

    if (state.pipeline) {
      this._showCaptureCommandInfo_setPipeline(state.pipeline, commandInfo, command);
    }

    for (const vertexBuffer of state.vertexBuffers) {
      this._showCaptureCommandInfo_setVertexBuffer(vertexBuffer, commandInfo, true, state);
    }
    for (const index in state.bindGroups) {
      this._showCaptureCommandInfo_setBindGroup(state.bindGroups[index], commandInfo, index, true, state);
    }
  }

  /**
   * Displays info for drawIndexed command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_drawIndexed(command, commandInfo) {
    const state = this._getPipelineState(command);
    if (!state) {
      return;
    }
    this._addMeshViewButton(command, commandInfo, state);

    this._showTextureOutputs(state, commandInfo, true);
    this._showTextureInputs(state, commandInfo);

    if (state.pipeline) {
      this._showCaptureCommandInfo_setPipeline(state.pipeline, commandInfo, command);
    }
    if (state.indexBuffer) {
      this._showCaptureCommandInfo_setIndexBuffer(state.indexBuffer, commandInfo, true, command.args[2] ?? 0, command.args[0]);
    }
    for (const vertexBuffer of state.vertexBuffers) {
      this._showCaptureCommandInfo_setVertexBuffer(vertexBuffer, commandInfo, true, state);
    }
    for (const index in state.bindGroups) {
      this._showCaptureCommandInfo_setBindGroup(state.bindGroups[index], commandInfo, index, true, state);
    }
  }

  /**
   * Displays info for indirect buffer commands.
   * @param {Object} command - The command object.
   * @param {Object} indirectBuffer - The indirect buffer.
   * @param {number} indirectOffset - Offset into the indirect buffer.
   * @param {HTMLElement} commandInfo - Element to display info in.
   * @param {boolean} collapsed - Initial collapsed state.
   */
  _showCaptureCommandInfo_indirectBuffer(command, indirectBuffer, indirectOffset, commandInfo, collapsed) {
    const id = indirectBuffer.__id;
    const buffer = this._getObject(id);
    if (buffer) {
      const self = this;
      const bufferGrp = new collapsible(commandInfo, { collapsed, label: `Indirect Buffer ID:${id} ${buffer.label}` });
      new Button(bufferGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
        self.window.inspectObject(buffer);
      } });
      const desc = buffer.descriptor;
      const newDesc = this._processCommandArgs(desc);
      if (newDesc.usage) {
        newDesc.usage = getFlagString(newDesc.usage, GPUBufferUsage);
      }
      new Widget("pre", bufferGrp.body, { text: JSON.stringify(newDesc, undefined, 4) });

      if (command.isBufferDataLoaded && command.bufferData) {
        const bufferData = command.bufferData[0];
        if (bufferData) {
          const u32Array = new Uint32Array(bufferData.buffer, bufferData.byteOffset + indirectOffset,
              Math.floor((bufferData.byteLength - indirectOffset) / 4));
          if (command.method === "dispatchWorkgroupsIndirect") {
            new Div(bufferGrp.body, { text: `Workgroup Count X: ${u32Array[0]}` });
            new Div(bufferGrp.body, { text: `Workgroup Count Y: ${u32Array[1]}` });
            new Div(bufferGrp.body, { text: `Workgroup Count Z: ${u32Array[2]}` });
          } else if (command.method === "drawIndexedIndirect") {
            new Div(bufferGrp.body, { text: `Index Count: ${u32Array[0]}` });
            new Div(bufferGrp.body, { text: `Instance Count: ${u32Array[1]}` });
            new Div(bufferGrp.body, { text: `First Index: ${u32Array[2]}` });
            new Div(bufferGrp.body, { text: `Base Vertex: ${u32Array[3]}` });
            new Div(bufferGrp.body, { text: `First Instance: ${u32Array[4]}` });
          } else if (command.method === "drawIndirect") {
            new Div(bufferGrp.body, { text: `Vertex Count: ${u32Array[0]}` });
            new Div(bufferGrp.body, { text: `Instance Count: ${u32Array[1]}` });
            new Div(bufferGrp.body, { text: `First Index: ${u32Array[2]}` });
            new Div(bufferGrp.body, { text: `First Instance: ${u32Array[3]}` });
          }
        }
      }
    }
  }

  /**
   * Displays info for drawIndirect command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_drawIndirect(command, commandInfo) {
    const state = this._getPipelineState(command);
    if (!state) {
      return;
    }
    this._addMeshViewButton(command, commandInfo, state);

    this._showTextureOutputs(state, commandInfo, true);
    this._showTextureInputs(state, commandInfo);

    this._showCaptureCommandInfo_indirectBuffer(command, command.args[0], command.args[1], commandInfo, true);

    if (state.pipeline) {
      this._showCaptureCommandInfo_setPipeline(state.pipeline, commandInfo);
    }
    for (const vertexBuffer of state.vertexBuffers) {
      this._showCaptureCommandInfo_setVertexBuffer(vertexBuffer, commandInfo, true, state);
    }
    for (const index in state.bindGroups) {
      this._showCaptureCommandInfo_setBindGroup(state.bindGroups[index], commandInfo, index, true, state);
    }
  }

  /**
   * Displays info for drawIndexedIndirect command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_drawIndexedIndirect(command, commandInfo) {
    const state = this._getPipelineState(command);
    if (!state) {
      return;
    }
    this._addMeshViewButton(command, commandInfo, state);

    this._showTextureOutputs(state, commandInfo, true);
    this._showTextureInputs(state, commandInfo);

    this._showCaptureCommandInfo_indirectBuffer(command, command.args[0], command.args[1], commandInfo, true);

    if (state.pipeline) {
      this._showCaptureCommandInfo_setPipeline(state.pipeline, commandInfo);
    }
    if (state.indexBuffer) {
      this._showCaptureCommandInfo_setIndexBuffer(state.indexBuffer, commandInfo, true);
    }
    for (const vertexBuffer of state.vertexBuffers) {
      this._showCaptureCommandInfo_setVertexBuffer(vertexBuffer, commandInfo, true, state);
    }
    for (const index in state.bindGroups) {
      this._showCaptureCommandInfo_setBindGroup(state.bindGroups[index], commandInfo, index, true, state);
    }
  }

  /**
   * Displays info for dispatchWorkgroups command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_dispatchWorkgroups(command, commandInfo) {
    const state = this._getPipelineState(command);
    if (state.pipeline) {
      this._showCaptureCommandInfo_setPipeline(state.pipeline, commandInfo, command);
    }
    for (const index in state.bindGroups) {
      this._showCaptureCommandInfo_setBindGroup(state.bindGroups[index], commandInfo, index, true, state);
    }
  }

  /**
   * Displays info for dispatchWorkgroupsIndirect command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_dispatchWorkgroupsIndirect(command, commandInfo) {
    this._showCaptureCommandInfo_indirectBuffer(command, command.args[0], command.args[1], commandInfo, true, true);

    const state = this._getPipelineState(command);
    if (state.pipeline) {
      this._showCaptureCommandInfo_setPipeline(state.pipeline, commandInfo, command);
    }
    for (const index in state.bindGroups) {
      this._showCaptureCommandInfo_setBindGroup(state.bindGroups[index], commandInfo, index, true, state);
    }
  }

  /**
   * Displays info for createView command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_createView(command, commandInfo) {
    const texture = this._getObject(command.object);
    if (!texture) {
      return;
    }

    const self = this;
    const inputGrp = new collapsible(commandInfo, { collapsed: false, label: `Texture ${texture.idName} ${texture.format} ${texture.resolutionString}` });
    new Button(inputGrp.body, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
      self.window.inspectObject(texture);
    } });
    if (texture.gpuTexture) {
      const canvasDiv = new Div(inputGrp.body);
      this._createTextureWidget(canvasDiv, texture, -1, this._clampedTextureWidth(texture), "margin-left: 20px; margin-top: 10px;");
    } else {
      this.database.requestTextureData(texture);
    }
  }

  /**
   * Displays info for executeBundles command.
   * @param {Object} command - The command object.
   * @param {HTMLElement} commandInfo - Element to display info in.
   */
  _showCaptureCommandInfo_executeBundles(command, commandInfo) {
    const bundles = command.args[0];
    for (const bundleId of bundles) {
      const bundle = this._getObject(bundleId.__id);
      if (!bundle) {
        continue;
      }
    }
  }

  /**
   * Displays frame statistics in the panel.
   * @param {HTMLElement} commandInfo - Element to display stats in.
   */
  _inspectStats(commandInfo) {
    commandInfo.html = "";

    const root = new Div(commandInfo, { style:
      "padding: 16px; overflow-y: auto; height: 100%; box-sizing: border-box; " +
      "color: var(--fg-primary); font-family: var(--font-family);" });

    const titleRow = new Div(root, { style: "display: flex; align-items: center; gap: 12px; margin-bottom: 12px;" });
    new Div(titleRow, { text: "Frame Statistics", style:
      "font-size: 14pt; font-weight: bold; color: var(--fg-primary);" });
    const exportButton = new Button(titleRow, {
      label: "Export to HTML",
      class: "btn",
      title: "Save these statistics as a standalone HTML file",
      callback: () => this._exportReport(root, "Frame Stats"),
    });
    exportButton.element.classList.add("report-export-hide");

    // Pass Timings section: only when at least one pass has timestamp data.
    const timed = [];
    for (const cmd of this._captureCommands || []) {
      if (cmd && cmd.duration !== undefined &&
          (cmd.method === "beginRenderPass" || cmd.method === "beginComputePass")) {
        timed.push(cmd);
      }
    }
    if (timed.length) {
      this._renderFrameBound(root);
      this._renderPassTimingsSection(root, timed);
    }

    const stats = this.statistics;
    for (const [title, keys] of _statSections) {
      let hasData = false;
      for (const k of keys) {
        if (stats[k]) { hasData = true; break; }
      }
      if (!hasData) {
        continue;
      }
      this._renderStatsSection(root, title, keys, stats);
    }
  }

  /**
   * "Frame Bound" verdict card. Compares main-thread submit time (CPU) and GPU busy
   * time against the frame budget (display refresh interval) and names the bottleneck.
   * GPU time is exact for this capture; CPU/frame are the most recent live values, so
   * the verdict is a strong heuristic rather than a hardware-aligned measurement.
   */
  _renderFrameBound(parent) {
    const db = this.database;
    const frame = db.deltaFrameTime;
    const cpu = db.cpuFrameTime;
    const gpu = db.gpuFrameTime;
    const budget = db.refreshPeriod > 0 ? db.refreshPeriod : frame;
    if (!(budget > 0)) {
      return;
    }

    let verdict, color;
    if (cpu > 0 && cpu / budget > 0.8) {
      verdict = "CPU / main-thread bound"; color = "#c08040";
    } else if (gpu > 0 && gpu / budget > 0.8) {
      verdict = "GPU bound"; color = "#4a8db8";
    } else {
      verdict = "vsync / present bound — headroom on both"; color = "#4a9d5a";
    }

    const section = new Div(parent, { style: "margin-bottom: 18px;" });
    new Div(section, { text: "Frame Bound", style:
      "font-size: 11pt; font-weight: bold; margin-bottom: 4px; color: var(--fg-primary);" });
    new Div(section, { text: verdict, style:
      `font-size: 10pt; font-weight: bold; color: #fff; background: ${color}; ` +
      "display: inline-block; padding: 2px 10px; border-radius: 10px; margin-bottom: 8px;" });

    const row = (label, ms, pct, barColor) => {
      const r = new Div(section, { style:
        "display: flex; align-items: center; gap: 8px; margin: 3px 0; font-size: 9pt;" });
      new Div(r, { text: label, style: "width: 60px; color: var(--fg-secondary);" });
      const track = new Div(r, { style:
        "flex: 1; height: 12px; background: var(--bg-elevated); border-radius: 3px; overflow: hidden;" });
      new Div(track, { style:
        `height: 100%; width: ${Math.min(pct, 100)}%; background: ${barColor};` });
      new Div(r, { text: `${ms.toFixed(2)}ms (${pct.toFixed(0)}%)`, style:
        "width: 130px; text-align: right; font-variant-numeric: tabular-nums; color: var(--fg-primary);" });
    };

    new Div(section, { text: `Budget: ${budget.toFixed(2)}ms (${db.refreshPeriod > 0 ? "refresh" : "frame"})`,
      style: "font-size: 9pt; color: var(--fg-secondary); margin-bottom: 4px;" });
    if (cpu >= 0) {
      row("CPU", cpu, (cpu / budget) * 100, "#5fd08a");
    }
    if (gpu >= 0) {
      row("GPU", gpu, (gpu / budget) * 100, "#4a8db8");
    }
  }

  /**
   * Render a sorted, clickable list of GPU pass durations inside the stats view.
   * Each row's background bar shows that pass's share of total GPU time; click
   * to jump to the pass in the command tree.
   */
  _renderPassTimingsSection(parent, passes) {
    const sorted = [...passes].sort((a, b) => b.duration - a.duration);
    const total = sorted.reduce((s, p) => s + (p.duration || 0), 0);

    const section = new Div(parent, { style: "margin-bottom: 18px;" });
    new Div(section, { text: "Pass Timings", style:
      "font-size: 11pt; font-weight: bold; margin-bottom: 4px; color: var(--fg-primary);" });
    new Div(section, {
      text: `Total GPU: ${total.toFixed(3)} ms across ${sorted.length} passes`,
      style: "font-size: 9pt; color: var(--fg-secondary); margin-bottom: 8px;"
    });

    const list = new Div(section, { style:
      "background: var(--bg-elevated); border-radius: var(--radius-sm); padding: 4px;" });

    for (const cmd of sorted) {
      const isRender = cmd.method === "beginRenderPass";
      const pct = total > 0 ? (cmd.duration / total) * 100 : 0;
      const label = cmd.args?.[0]?.label ||
        (isRender ? `Render Pass ${cmd._passIndex ?? ""}` : `Compute Pass ${cmd._passIndex ?? ""}`);

      const row = document.createElement("div");
      row.style.cssText =
        "position: relative; padding: 6px 10px; margin: 2px 0; border-radius: var(--radius-sm); " +
        "cursor: pointer; display: flex; align-items: center; gap: 10px; overflow: hidden;";

      const bar = document.createElement("div");
      bar.style.cssText =
        `position: absolute; left: 0; top: 0; bottom: 0; width: ${pct}%; ` +
        `background: ${isRender ? "rgba(74, 141, 184, 0.28)" : "rgba(168, 124, 208, 0.28)"}; z-index: 0;`;
      row.appendChild(bar);

      const chip = document.createElement("span");
      chip.style.cssText =
        "display: inline-block; width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; z-index: 1; " +
        `background: ${isRender ? "#4a8db8" : "#a87cd0"};`;
      row.appendChild(chip);

      const lbl = document.createElement("span");
      lbl.style.cssText =
        "z-index: 1; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10pt;";
      lbl.textContent = label;
      row.appendChild(lbl);

      const pctEl = document.createElement("span");
      pctEl.style.cssText =
        "z-index: 1; color: var(--fg-secondary); font-size: 9pt; min-width: 44px; text-align: right;";
      pctEl.textContent = `${pct.toFixed(1)}%`;
      row.appendChild(pctEl);

      const dur = document.createElement("span");
      dur.style.cssText =
        "z-index: 1; font-variant-numeric: tabular-nums; min-width: 80px; text-align: right; font-size: 10pt;";
      dur.textContent = `${cmd.duration.toFixed(3)} ms`;
      row.appendChild(dur);

      row.addEventListener("mouseenter", () => { row.style.background = "var(--bg-hover)"; });
      row.addEventListener("mouseleave", () => { row.style.background = ""; });
      row.addEventListener("click", () => { this._jumpToPass(cmd); });

      list.element.appendChild(row);
    }
  }

  /**
   * Render one grouped section of the stats panel (title + a list of "label: value" rows).
   */
  _renderStatsSection(parent, title, keys, stats) {
    const section = new Div(parent, { style: "margin-bottom: 16px;" });
    new Div(section, { text: title, style:
      "font-size: 11pt; font-weight: bold; margin-bottom: 6px; color: var(--fg-primary);" });

    const list = new Div(section, { style:
      "background: var(--bg-elevated); border-radius: var(--radius-sm); padding: 6px 10px;" });

    for (const k of keys) {
      const v = stats[k];
      if (v == null) { continue; }
      const row = document.createElement("div");
      row.style.cssText =
        "display: flex; justify-content: space-between; align-items: center; " +
        "padding: 4px 0; font-size: 10pt; line-height: 1.4;";
      const lbl = document.createElement("span");
      lbl.style.cssText = "color: var(--fg-primary);";
      lbl.textContent = _prettifyStatKey(k);
      const val = document.createElement("span");
      val.style.cssText = "color: var(--fg-muted); font-variant-numeric: tabular-nums;";
      val.textContent = _formatStatValue(k, v);
      row.appendChild(lbl);
      row.appendChild(val);
      list.element.appendChild(row);
    }
  }

  /**
   * Scroll the command tree to the given pass command, expanding it if collapsed.
   * Shared by the Frame Stats Pass Timings list and the TimelineWidget.
   */
  _jumpToPass(command) {
    // Build (and expand) the pass and any debug groups around it; rows are built lazily.
    ensureCommandWidget(command);
    const headerSpan = command.header;
    if (!headerSpan?.element) { return; }
    const headerDiv = headerSpan.element.parentElement;
    if (!headerDiv) { return; }
    const block = headerDiv.nextElementSibling;
    if (block && block.classList.contains("collapsed")) {
      headerDiv.click();
    }
    headerDiv.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  /**
   * Displays comprehensive information for a capture command.
   * Routes to specific handlers based on command method.
   * @param {Object} command - The command object.
   * @param {string} name - Command name to display.
   * @param {HTMLElement} commandInfo - Element to display info in.
   * @param {boolean} showHeader - Whether to show the command header.
   */
  _showCaptureCommandInfo(command, name, commandInfo, showHeader = true) {
    commandInfo.html = "";

    const method = command.method;
    const args = command.args;

    if (showHeader) {
      new Div(commandInfo, { text: `${name} ${method}`, class: "info-box-success pl-xl", style: "line-height: 40px;" });
    }

    renderCommandSummary(commandInfo, command, {
      getAttachmentFormat: (attachment) => {
        // What the pass renders into: the attachment's own texture, not its
        // resolve target, so a multisampled attachment reads as one.
        const texture = this._getTextureFromAttachment(rasterAttachment(attachment));
        const samples = texture?.descriptor?.sampleCount ?? 1;
        return texture ? `${texture.descriptor.format} ${texture.resolutionString}${samples > 1 ? ` ${samples}x MSAA` : ""}` : null;
      },
      getDrawTopology: (cmd) => {
        const state = this._getPipelineState(cmd);
        if (!state || !state.pipeline) {
          return null;
        }
        return this._getObject(state.pipeline.args[0]?.__id)?.topology ?? "triangle-list";
      }
    });

    if (command.stacktrace) {
      new StacktraceViewer(this, commandInfo, command, command.stacktrace);
    }

    renderArgumentsSection(commandInfo, args, method, (id) => this._getObject(id));

    if (method === "createRenderPipeline" || method === "createBindGroup" ||
        method === "createBindGroupLayout" || method === "createShaderModule" ||
        method === "createPipelineLayout") {
      const obj = this._getObject(command.result);
      const self = this;
      new Button(commandInfo, { label: "Inspect", class: _inspectButtonStyle, callback: () => {
        self.window.inspectObject(obj);
      } });
    } else if (method == "beginRenderPass") {
      this._showCaptureCommandInfo_beginRenderPass(command, commandInfo);
    } else if (method === "setBindGroup") {
      this._showCaptureCommandInfo_setBindGroup(command, commandInfo, 0, false);
    } else if (method === "setPipeline") {
      this._showCaptureCommandInfo_setPipeline(command, commandInfo);
    } else if (method === "writeBuffer") {
      this._showCaptureCommandInfo_writeBuffer(command, commandInfo);
    } else if (method === "setIndexBuffer") {
      this._showCaptureCommandInfo_setIndexBuffer(command, commandInfo);
    } else if (method === "setVertexBuffer") {
      this._showCaptureCommandInfo_setVertexBuffer(command, commandInfo);
    } else if (method === "drawIndexed") {
      this._showCaptureCommandInfo_drawIndexed(command, commandInfo);
    } else if (method === "draw") {
      this._showCaptureCommandInfo_draw(command, commandInfo);
    } else if (method === "drawIndirect") {
      this._showCaptureCommandInfo_drawIndirect(command, commandInfo);
    } else if (method === "drawIndexedIndirect") {
      this._showCaptureCommandInfo_drawIndexedIndirect(command, commandInfo);
    } else if (method === "dispatchWorkgroups") {
      this._showCaptureCommandInfo_dispatchWorkgroups(command, commandInfo);
    } else if (method === "dispatchWorkgroupsIndirect") {
        this._showCaptureCommandInfo_dispatchWorkgroupsIndirect(command, commandInfo);
    } else if (method === "end") {
      this._showCaptureCommandInfo_end(command, commandInfo);
    } else if (method === "createView") {
      this._showCaptureCommandInfo_createView(command, commandInfo);
    } else if (method === "executeBundles") {
      this._showCaptureCommandInfo_executeBundles(command, commandInfo);
    }
  }

  /**
   * Handles texture data chunk loaded event.
   */
  _textureDataChunkLoaded(id, passId, mipLevel, offset, size, index, count, chunk, data) {
    if (data) {
      data.captureTextureDataChunk();
      this._updateCaptureStatus();
    }
  }

  /**
   * Recursively finds a canvas element within a widget tree.
   * @param {Object} widget - The widget to search.
   * @returns {Object|null} The canvas widget or null.
   */
  _findCanvas(widget) {
    if (widget.element.tagName === "CANVAS") {
      return widget;
    }
    for (const child of widget.children) {
      const canvas = this._findCanvas(child);
      if (canvas) {
        return canvas;
      }
    }
    return null;
  }

  /**
   * Generates a unique ID for a render pass and attachment combination.
   * @param {number} renderPass - Render pass index.
   * @param {number} attachment - Attachment index.
   * @returns {number} Combined pass ID.
   */
  _getPassId(renderPass, attachment) {
    return renderPass * 10 + attachment;
  }

  /**
   * The GPU copy of `texture` to display for render pass attachment `passId`:
   * the copy the active capture tab registered for that pass, else the pass's
   * own contents (texture.passGpuTextures), else the texture's latest contents.
   * @returns {GPUObjectRef|null}
   */
  /**
   * Textures of a live capture whose readback the page deferred (static sampled
   * textures, see the "Lazy Load Sampled Textures" setting) and that haven't been
   * loaded yet.
   * @param {Object} state - Capture tab state.
   * @returns {Texture[]}
   */
  _pendingDeferredTextures(state) {
    const ids = state?.captureData?.deferredTextures;
    if (!ids || ids.size === 0) {
      return [];
    }
    const textures = [];
    for (const id of ids) {
      const texture = state.captureData.database.getObject(id);
      if (!(texture instanceof Texture)) {
        ids.delete(id);
        continue;
      }
      if (texture.isImageDataLoaded[0] && texture.imageData[0]) {
        ids.delete(id);
        continue;
      }
      textures.push(texture);
    }
    return textures;
  }

  /**
   * Request every deferred texture of a capture that hasn't been loaded yet,
   * without waiting for them.
   * @param {Object} state - Capture tab state.
   */
  _prefetchDeferredTextures(state) {
    for (const texture of this._pendingDeferredTextures(state)) {
      state.captureData.database.requestTextureData(texture, 0);
    }
  }

  /**
   * Load every deferred texture of a capture (see _pendingDeferredTextures) before
   * something that needs all of the frame's texture data runs: Save Capture, the
   * shader debugger, frame replays. Resolves when they've arrived, or after a
   * timeout (a texture the page has since destroyed never arrives).
   * @param {Object} state - Capture tab state.
   * @returns {Promise<void>}
   */
  _loadDeferredTextures(state) {
    const textures = this._pendingDeferredTextures(state);
    if (textures.length === 0) {
      return Promise.resolve();
    }
    const waiting = new Set(textures);
    return new Promise((resolve) => {
      let timer = 0;
      const done = () => {
        clearTimeout(timer);
        this.window.onTextureLoaded.disconnect(onLoaded);
        resolve();
      };
      const onLoaded = (texture) => {
        if (waiting.delete(texture) && waiting.size === 0) {
          done();
        }
      };
      this.window.onTextureLoaded.addListener(onLoaded);
      timer = setTimeout(() => {
        console.warn(`[webgpu-inspector] ${waiting.size} deferred texture(s) did not load.`);
        done();
      }, 15000);
      for (const texture of textures) {
        state.captureData.database.requestTextureData(texture, 0);
      }
    });
  }

  _getPassGpuTexture(texture, passId) {
    return this._gpuTextureMap.get(passId) ?? texture.passGpuTextures?.get(passId) ?? texture.gpuTexture;
  }

  /**
   * Gets the canvas for a given pass ID.
   * @param {number} passId - The pass ID.
   * @returns {Object|null} The canvas widget or null.
   */
  _getPassIdCanvas(passId) {
    const passFrame = this._frameImageList[passId];
    if (!passFrame) {
      return null;
    }
    return this._findCanvas(passFrame);
  }

  /**
   * Handles texture loaded event, updating the frame image display.
   * @param {Object} texture - The texture that was loaded.
   * @param {number} passId - Render pass identifier.
   */
  _textureLoaded(texture, passId, data) {
    if (!data) return;
    const state = data.tab;
    data.captureTextureLoaded();
    if (state && state === this._activeTabState && this._lastSelectedCommand) {
      this._scheduleSelectedCommandRefresh();
    }
    this._updateCaptureStatus();
    if (passId >= 0) {
      data.addRenderPassTexture(passId, texture);
      if (state) this._addRenderPassThumbnail(state, texture, passId);
    }
  }

  /**
   * Build (or rebuild) the thumbnail tile for one render-pass attachment in the
   * given tab's state. Returns true if the tile was added.
   * Used by both the live texture-loaded path and the import-time rebuild path.
   * @param {Object} state - Tab state from `_buildCaptureTab`.
   * @param {Object} texture - The Texture with a populated `gpuTexture`.
   * @param {number} passId - encoded as renderPassIndex * 10 + attachmentSlot.
   * @returns {boolean}
   */
  _addRenderPassThumbnail(state, texture, passId) {
    const frameImages = state?.frameImages;
    const frameImageList = state?.frameImageList;
    const gpuTextureMap = state?.gpuTextureMap;
    if (!frameImages || !frameImageList) {
      return false;
    }

    const passIdValue = passId / 10;
    const passIndex = Math.floor(passIdValue);
    const attachment = passId - (passIndex * 10);

    frameImages.style.display = "block";
    let passFrame = null;

    if (passId >= frameImageList.length) {
      passFrame = new Div(frameImages, { class: "capture_pass_texture" });
      frameImageList[passId] = passFrame;
    } else {
      passFrame = new Div(null, { class: "capture_pass_texture" });
      let found = false;
      for (let i = passId - 1; i >= 0; --i) {
        if (frameImageList[i]) {
          frameImages.insertAfter(passFrame, frameImageList[i]);
          found = true;
          break;
        }
      }
      if (!found) {
        frameImages.insertBefore(passFrame, frameImages.children[0]);
      }
      frameImageList[passId] = passFrame;
    }

    const attachmentLabel = attachment === DEPTH_ATTACHMENT_SLOT ? "Depth-Stencil" : `Attachment ${attachment}`;
    new Div(passFrame, { text: `Render Pass ${passIndex} ${attachmentLabel}`, class: "text-secondary mb-sm" });
    const textureId = texture.id < 0 ? "CANVAS" : texture.id;
    new Div(passFrame, { text: `${texture.name} ID:${textureId}`, class: "text-secondary mb-md" });
    new Div(passFrame, { text: `${texture.format} ${texture.resolutionString}`, class: "text-secondary mb-md font-sm" });

    // _createTextureWidget needs a live GPUTexture handle to blit from.
    // Imported textures may not have one (no loaded mip data) — show the tile
    // header without the preview rather than blowing up.
    const prevGpuMap = this._gpuTextureMap;
    this._gpuTextureMap = gpuTextureMap;
    try {
      // This pass's own contents when they were captured; otherwise (older saved
      // captures) the texture's latest contents.
      const passGpuTexture = texture.passGpuTextures?.get(passId) ?? texture.gpuTexture;
      if (passGpuTexture) {
        gpuTextureMap.get(passId)?.removeReference();
        gpuTextureMap.set(passId, passGpuTexture);
        passGpuTexture.addReference();
        this._createTextureWidget(passFrame, texture, passId, 256);
      }
    } finally {
      this._gpuTextureMap = prevGpuMap;
    }

    passFrame.element.onclick = () => {
      // The pass's rows (and, inside a collapsed debug group, its header) are built lazily: build
      // them through the pass's beginRenderPass command.
      const begin = state.commands?.find((c) => c?.method === "beginRenderPass" && c._passIndex === passIndex);
      if (begin) {
        const row = ensureCommandWidget(begin);
        (begin.header?.element.parentElement ?? row?.element)?.scrollIntoView();
        row?.element.click();
        return;
      }
      const element = document.getElementById(`RenderPass_${passIndex}`);
      if (element) {
        element.scrollIntoView();
        const beginElement = document.getElementById(`RenderPass_${passIndex}_begin`);
        if (beginElement) {
          beginElement.click();
        }
      }
    };

    return true;
  }

  /**
   * Upload every imported texture's restored mip data to a GPUTexture on the
   * inspector's device. After this runs, `texture.gpuTexture` is populated for
   * any imported Texture that had serialized mip data, so the existing preview
   * widgets (render-pass thumbnails, BindGroup texture previews) can blit from
   * it the same way they do for live captures.
   * @param {Object} state - Tab state from `_buildCaptureTab`.
   */
  _uploadImportedTextureData(state) {
    const inspectorWindow = this.window;
    if (!state || !inspectorWindow?.device) {
      return;
    }
    const ids = state.importedObjectIds;
    if (!ids || ids.size === 0) {
      return;
    }
    for (const id of ids) {
      const obj = this.database.capturedObjects.get(id);
      if (!(obj instanceof Texture)) {
        continue;
      }
      if (obj.gpuTexture || !Array.isArray(obj.imageData)) {
        continue;
      }
      for (let mip = 0; mip < obj.imageData.length; ++mip) {
        if (!(obj.imageData[mip] instanceof Uint8Array)) {
          continue;
        }
        if (Array.isArray(obj.isImageDataLoaded) && obj.isImageDataLoaded[mip] === false) {
          continue;
        }
        try {
          // passId -1: don't try to build a live-style thumbnail; we will
          // walk render-pass attachments separately in _buildImportedRenderPassThumbnails.
          inspectorWindow._createTexture(obj, -1, mip);
        } catch (e) {
          console.error("Failed to upload imported texture data:", e);
        }
      }
      // Each render pass's own contents, for its thumbnail and attachment views.
      if (obj.passImageData) {
        for (const passId of obj.passImageData.keys()) {
          try {
            inspectorWindow.createPassTexture(obj, passId);
          } catch (e) {
            console.error("Failed to upload imported render pass texture data:", e);
          }
        }
      }
    }
  }

  /**
   * Walk an imported tab's commands and build the left-pane render-pass
   * thumbnail tiles. Mirrors the work `_textureLoaded` does as data streams
   * in during a live capture. Assumes `_uploadImportedTextureData` has already
   * populated `texture.gpuTexture` on the imported textures.
   * @param {Object} state - Tab state from `_buildCaptureTab`.
   */
  _buildImportedRenderPassThumbnails(state) {
    if (!state || !Array.isArray(state.commands)) {
      return;
    }

    let renderPassIndex = 0;
    for (const command of state.commands) {
      if (!command || command.method !== "beginRenderPass") {
        continue;
      }
      const desc = command.args?.[0];
      if (!desc) {
        renderPassIndex++;
        continue;
      }

      // Match the live passId layout used by webgpu_inspector.js: a color
      // attachment's slot is its index, the depth-stencil attachment's is
      // DEPTH_ATTACHMENT_SLOT, in the range starting at renderPassIndex * 10.
      const attachments = [];
      if (Array.isArray(desc.colorAttachments)) {
        desc.colorAttachments.forEach((a, index) => {
          if (a) {
            attachments.push([a, index]);
          }
        });
      }
      if (desc.depthStencilAttachment) {
        attachments.push([desc.depthStencilAttachment, DEPTH_ATTACHMENT_SLOT]);
      }

      for (const [attachment, slot] of attachments) {
        const texture = this._getTextureFromAttachment(attachment);
        const passId = this._getPassId(renderPassIndex, slot);
        if (texture) {
          this._addRenderPassThumbnail(state, texture, passId);
        }
      }

      renderPassIndex++;
    }
  }
}

/**
 * Matrix type definitions with column and row counts for WGSL matrix types.
 * @type {Object}
 */
CapturePanel.matrixTypes = {
  "mat2x2": { columns: 2, rows: 2 },
  "mat2x2f": { columns: 2, rows: 2 },
  "mat2x3": { columns: 2, rows: 3 },
  "mat2x3f": { columns: 2, rows: 3 },
  "mat2x4": { columns: 2, rows: 4 },
  "mat2x4f": { columns: 2, rows: 4 },

  "mat3x2": { columns: 3, rows: 2 },
  "mat3x2f": { columns: 3, rows: 2 },
  "mat3x3": { columns: 3, rows: 3 },
  "mat3x3f": { columns: 3, rows: 3 },
  "mat3x4": { columns: 3, rows: 4 },
  "mat3x4f": { columns: 3, rows: 4 },

  "mat4x2": { columns: 4, rows: 2 },
  "mat4x2f": { columns: 4, rows: 2 },
  "mat4x3": { columns: 4, rows: 3 },
  "mat4x3f": { columns: 4, rows: 3 },
  "mat4x4": { columns: 4, rows: 4 },
  "mat4x4f": { columns: 4, rows: 4 }
};

/**
 * Mapping of WebGPU command methods to their argument names, used to display command arguments
 * with meaningful names. Now defined in command_args_view.js and shared with the Recorder panel;
 * kept here as an alias for backward compatibility.
 * @type {Object}
 */
CapturePanel._commandArgs = commandArgs;
