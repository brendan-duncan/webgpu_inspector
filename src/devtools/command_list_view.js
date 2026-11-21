// Shared rendering of a WebGPU command list: pass grouping (render/compute/bundle), debug-group
// nesting, and per-command rows. Used by both the Capture panel and the Recorder panel so the two
// don't duplicate the (large) command-rendering logic. Panel-specific behavior is injected via an
// adapter object; see CommandListAdapter below.

import { Div } from "./widget/div.js";
import { Span } from "./widget/span.js";

const _debugGroupColors = [
  ["capture_debugGroup_header1", "capture_debugGroup1"],
  ["capture_debugGroup_header2", "capture_debugGroup2"],
  ["capture_debugGroup_header3", "capture_debugGroup3"],
  ["capture_debugGroup_header4", "capture_debugGroup4"],
  ["capture_debugGroup_header5", "capture_debugGroup5"],
];

/**
 * @typedef {Object} CommandListAdapter
 * @property {function(id, className):string} getDisplayName - Object reference -> display string.
 * @property {function(command, commandIndex, widget):void} onSelectCommand - Row click handler.
 * @property {function(command, commandIndex):void} [onCommandRendered] - Per-command side effects
 *           (capture: object capture + stats). Called once for each command, in order, before the
 *           empty-debug-group skip, when the list is rendered — independent of whether (or when)
 *           the command's row is built.
 * @property {function(command, commandIndex):void} [onCommandWidgetCreated] - Called after a
 *           command's row (command.widget) or pass header (command.header) is built. Rows are built
 *           lazily, so apply per-row state (filter visibility, markers, selection) here too.
 * @property {boolean} [supportsRenderBundles] - Enables render-bundle passes + executeBundles expansion.
 * @property {function(bundleId):Array|null} [getBundleCommands] - Subcommands for a render bundle.
 * @property {function(kind, passIndex, command, baseText):string} [decoratePassHeaderText] - Append
 *           label/duration to a pass header. kind is "render" | "compute" | "bundle".
 * @property {boolean} [autoSelectFirst] - Click the first command's row after building (building it
 *           if needed).
 * @property {boolean} [multiSelect] - When true, onSelectCommand receives the click event and the
 *           adapter owns selection highlighting (the built-in single-highlight is skipped).
 * @property {function(command):boolean} [getDisabledState] - When provided, each row renders an
 *           enable/disable checkbox reflecting !disabled, and disabled rows get a dimmed style.
 * @property {function(command, commandIndex, enabled):void} [onToggleDisabled] - Checkbox handler.
 * @property {function(command):boolean} [isToggleLocked] - When true, the row's checkbox is shown
 *           disabled (the command can't be enabled/disabled).
 * @property {function(command, commandIndex, widget, event):void} [onCommandContextMenu] - Row
 *           right-click handler.
 */

/**
 * Create an enable/disable checkbox for a command and register it on the command so the panel can
 * keep all of a command's checkboxes (its row and, for a pass, its group header) in sync.
 * @param {CommandListAdapter} adapter
 * @param {Object} command
 * @param {number} commandIndex
 * @param {Widget} parentWidget - Widget to append the checkbox into.
 * @returns {HTMLInputElement}
 */
function _createToggleCheckbox(adapter, command, commandIndex, parentWidget) {
  const toggle = new Span(parentWidget, { class: "capture_command_toggle" });
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = !adapter.getDisabledState(command);
  // Protected commands (device/queue setup) can't be disabled — lock the checkbox.
  const locked = adapter.isToggleLocked && adapter.isToggleLocked(command);
  checkbox.disabled = !!locked;
  checkbox.title = locked ? "This command can't be disabled" : "Enable/disable this command";
  // Don't let the checkbox's own click bubble to the row-select / header-collapse handlers.
  checkbox.addEventListener("click", (e) => { e.stopPropagation(); });
  checkbox.addEventListener("change", (e) => {
    e.stopPropagation();
    adapter.onToggleDisabled(command, commandIndex, checkbox.checked);
  });
  toggle.element.appendChild(checkbox);
  if (!command._toggleCheckboxes) {
    command._toggleCheckboxes = [];
  }
  command._toggleCheckboxes.push(checkbox);
  return checkbox;
}

// The list is built lazily so that frames with tens of thousands of commands open quickly:
//   1. buildCommandTree walks every command once (eagerly) and produces a lightweight tree of
//      plain objects describing the pass / debug-group nesting. No DOM is created here.
//   2. The DOM for that tree is materialized on demand. A collapsible container (a pass with a
//      visible header, or a debug group) only builds its contents when it is expanded, and a block
//      of rows builds at most ROW_CHUNK rows at a time, followed by a "show more" row.
// Small frames (<= BUILD_BUDGET rows) are built fully expanded, exactly as before. In larger frames,
// containers holding more than COLLAPSE_THRESHOLD rows start collapsed, and each build action
// (initial render, expanding a header) stops auto-expanding nested containers once BUILD_BUDGET rows
// have been built.
//
// Because rows may not exist yet, code that needs a command's row must call
// ensureCommandWidget(command), which builds and expands everything around the command first.

/** Collapsible containers with more rows than this start collapsed in large frames. */
export const COLLAPSE_THRESHOLD = 200;
/** Rows built per action before nested containers stop auto-expanding; also the "small frame" size. */
export const BUILD_BUDGET = 1000;
/** Rows built per block at a time; the rest are behind a "show more" row. */
export const ROW_CHUNK = 1000;
// A block shows at least this many rows when the budget is exhausted, and doesn't leave fewer than
// MIN_HIDDEN_ROWS behind a "show more" row.
const MIN_VISIBLE_ROWS = 50;
const MIN_HIDDEN_ROWS = 20;

function _newNode(kind, parent, props) {
  const node = { kind, parent, children: [], rowCount: 0, removed: false, ...props };
  if (parent) {
    parent.children.push(node);
  }
  return node;
}

function _newBlock(parent, cls, props) {
  return _newNode("block", parent, { cls, rows: [], ...props });
}

function _countRows(node) {
  if (node.kind === "block") {
    node.rowCount = node.rows.length;
    return node.rowCount;
  }
  let count = 0;
  for (const child of node.children) {
    if (!child.removed) {
      count += _countRows(child);
    }
  }
  node.rowCount = count;
  return count;
}

/**
 * Build the pass / debug-group structure of a command list without creating any DOM.
 *
 * Node kinds:
 *  - "root":  { children }
 *  - "group": a debug group. { label, colorIndex, groupIndex, children }
 *  - "pass":  a render/compute pass or render bundle. { passKind: "render"|"compute"|"bundle"|
 *             "continuation", command, commandIndex, passIndex, children: [block] }. A
 *             "continuation" pass resumes a pass after a debug group boundary; its header is hidden.
 *  - "block": a run of command rows. { cls, passIndex, object, rows: [{command, commandIndex, cmdType}] }
 * Every node has { parent, rowCount, removed }. Removed (empty) blocks are skipped when rendering.
 *
 * Side effects on each command record: sets command.id and, for pass-begin commands, _passIndex;
 * clears widget/header from any earlier render; records the row location used by
 * ensureCommandWidget.
 *
 * @param {Array<Object>} commands
 * @param {{supportsRenderBundles?: boolean, onCommand?: function(command, commandIndex):void}} [options]
 *        onCommand is called for every walked command, in order, before the empty-debug-group skip.
 * @returns {{root: Object, passEncoderCommands: Map, firstCommand: ?Object, totalRows: number}}
 */
export function buildCommandTree(commands, options) {
  const supportsRenderBundles = !!options?.supportsRenderBundles;
  const onCommand = options?.onCommand;

  // Pass index is based on end, not begin, so prepare the pass index map first.
  const passEncoderMap = new Map();
  let renderPassIndex = 0;
  let computePassIndex = 0;
  let renderBundleIndex = 0;
  for (let commandIndex = 0, numCommands = commands.length; commandIndex < numCommands; ++commandIndex) {
    const command = commands[commandIndex];
    if (!command) {
      continue;
    }
    command.id = commandIndex;
    // Rows/headers from an earlier render of the same records (Recorder re-renders) are stale.
    command.widget = null;
    command.header = null;
    command._cmdListBlock = null;
    command._cmdListPass = null;
    const method = command.method;
    if (method === "beginRenderPass") {
      passEncoderMap.set(command.result, -1);
    } else if (method === "beginComputePass") {
      passEncoderMap.set(command.result, -2);
    } else if (method === "end") {
      const type = passEncoderMap.get(command.object);
      if (type === -1) {
        passEncoderMap.set(command.object, renderPassIndex++);
      } else if (type === -2) {
        passEncoderMap.set(command.object, computePassIndex++);
      }
    } else if (supportsRenderBundles && method === "createRenderBundleEncoder") {
      passEncoderMap.set(command.result, -3);
    } else if (supportsRenderBundles && method === "finish") {
      const type = passEncoderMap.get(command.object);
      if (type === -3) {
        passEncoderMap.set(command.object, renderBundleIndex++);
      }
    }
  }

  const root = _newNode("root", null, {});
  const debugGroupStack = [root];
  let debugGroupIndex = 0;
  let nestedDebugGroup = 0;
  let currentBlock = _newBlock(root, "capture_commandBlock");
  const passEncoderCommands = new Map();
  let firstCommand = null;

  const dropIfEmpty = (block) => {
    if (!block.rows.length) {
      block.removed = true;
    }
  };

  for (let commandIndex = 0, numCommands = commands.length; commandIndex < numCommands; ++commandIndex) {
    const command = commands[commandIndex];
    if (!command) {
      break;
    }
    const method = command.method;
    const args = command.args;

    if (onCommand) {
      onCommand(command, commandIndex);
    }

    // skip empty debug groups
    if (method === "pushDebugGroup") {
      let index = commandIndex + 1;
      let nextCommand = commands[index];
      let found = false;
      let nestedGroup = 1;
      while (nextCommand) {
        const nextMethod = nextCommand.method;
        if (nextMethod === "pushDebugGroup") {
          nestedGroup++;
        } else if (nextMethod === "popDebugGroup") {
          nestedGroup--;
          if (nestedGroup === 0) {
            break;
          }
        } else {
          found = true;
          break;
        }
        index++;
        nextCommand = commands[index];
      }

      if (!found) {
        commandIndex = index;
        continue;
      }
    }

    let debugGroup = debugGroupStack[debugGroupStack.length - 1];

    if (method === "beginRenderPass" || method === "beginComputePass" ||
        (supportsRenderBundles && method === "createRenderBundleEncoder")) {
      const isBundle = method === "createRenderBundleEncoder";
      const passIndex = isBundle ? (command.result.__id ?? passEncoderMap.get(command.result)) : passEncoderMap.get(command.result);
      passEncoderCommands.set(command.result, [command]);
      command._passIndex = passIndex;
      dropIfEmpty(currentBlock);
      const passKind = method === "beginRenderPass" ? "render" : isBundle ? "bundle" : "compute";
      const pass = _newNode("pass", debugGroup, { passKind, command, commandIndex, passIndex });
      command._cmdListPass = pass;
      currentBlock = _newBlock(pass, passKind === "render" ? "capture_renderpass_block" : null,
        { passIndex, object: isBundle ? command.result : undefined });
    } else if (method === "popDebugGroup") {
      if (debugGroupStack.length > 1) {
        debugGroupStack.pop();
      }
      debugGroup = debugGroupStack[debugGroupStack.length - 1];
      dropIfEmpty(currentBlock);
      currentBlock = _newBlock(debugGroup, "capture_commandBlock");
    } else if (method !== "pushDebugGroup") {
      const object = command.object;
      const commandArray = passEncoderCommands.get(object);
      if (commandArray) {
        commandArray.push(command);
      }

      if (passEncoderMap.has(object)) {
        const passIndex = passEncoderMap.get(object);
        if (currentBlock.passIndex !== passIndex) {
          dropIfEmpty(currentBlock);
          const pass = _newNode("pass", debugGroup, { passKind: "continuation", command: null, commandIndex: -1, passIndex });
          currentBlock = _newBlock(pass, "capture_renderpass_block", { passIndex });
        }
      }
    }

    if (method !== "pushDebugGroup" && method !== "popDebugGroup") {
      const cmdType = ["capture_command"];
      if (method === "draw" || method === "drawIndexed" || method === "drawIndirect" || method === "drawIndexedIndirect" ||
          method === "dispatchWorkgroups" || method == "dispatchWorkgroupsIndirect") {
        cmdType.push("capture_drawcall");
      }
      command._cmdListBlock = currentBlock;
      command._cmdListRow = currentBlock.rows.length;
      currentBlock.rows.push({ command, commandIndex, cmdType });
      if (!firstCommand) {
        firstCommand = command;
      }
    }

    if (method === "pushDebugGroup") {
      const grp = _newNode("group", debugGroup, {
        label: args[0],
        colorIndex: nestedDebugGroup % _debugGroupColors.length,
        groupIndex: debugGroupIndex,
      });
      nestedDebugGroup++;
      debugGroupStack.push(grp);
      debugGroupIndex++;
      debugGroup = grp;
      dropIfEmpty(currentBlock);
      currentBlock = _newBlock(debugGroup, "capture_commandBlock");
    }

    if (method == "popDebugGroup") {
      nestedDebugGroup = Math.max(0, nestedDebugGroup - 1);
    }

    if (method === "end") {
      dropIfEmpty(currentBlock);
      currentBlock = _newBlock(debugGroup, "capture_commandBlock");
    }

    if (supportsRenderBundles && method === "finish" && command.object === currentBlock.object) {
      dropIfEmpty(currentBlock);
      currentBlock = _newBlock(debugGroup, "capture_commandBlock");
    }
  }

  const totalRows = _countRows(root);
  return { root, passEncoderCommands, firstCommand, totalRows };
}

/**
 * Whether a command has a row in a rendered command list (built yet or not). Debug-group push/pop
 * commands and commands inside skipped empty debug groups have none.
 * @param {Object} command
 * @returns {boolean}
 */
export function hasCommandRow(command) {
  return !!command?._cmdListBlock;
}

/**
 * Return the row widget of a command, first building (and expanding) every pass and debug group
 * that contains it. Use this instead of reading command.widget directly whenever the row is about
 * to be clicked, scrolled to, or decorated: rows of collapsed containers are not built until needed.
 * For a pass-begin command this also builds its pass header (command.header).
 * @param {Object} command
 * @returns {?Widget} The row widget, or null when the command has no row.
 */
export function ensureCommandWidget(command) {
  const block = command?._cmdListBlock;
  if (!block) {
    return command?.widget ?? null;
  }
  const chain = [];
  let root = block;
  while (root.parent) {
    root = root.parent;
    chain.push(root);
  }
  const ctx = root.ctx;
  if (!ctx) {
    return command.widget ?? null;
  }
  ctx.budget = BUILD_BUDGET;
  // Expand from the outermost container inward: expanding a container builds its children's
  // headers, which the next level down needs.
  for (let i = chain.length - 1; i >= 0; --i) {
    const node = chain[i];
    if ((node.kind === "group" || node.kind === "pass") && !node.expanded) {
      _setExpanded(ctx, node, true);
    }
  }
  if (block.built <= command._cmdListRow) {
    // Build a few rows past the target so it isn't the last thing before the "show more" row.
    _buildRows(ctx, block, Math.min(block.rows.length, command._cmdListRow + 1 + MIN_HIDDEN_ROWS));
  }
  return command.widget ?? null;
}

function _wireToggle(ctx, node, header) {
  header.element.onclick = () => {
    ctx.budget = BUILD_BUDGET;
    _setExpanded(ctx, node, !node.expanded);
  };
}

// Expand or collapse a pass or debug group, building its contents the first time it is expanded.
function _setExpanded(ctx, node, expanded) {
  if (!node.contentWidget) {
    return; // Not materialized (its parent isn't built); ensureCommandWidget expands parents first.
  }
  node.expanded = expanded;
  node.contentWidget.element.classList.toggle("collapsed", !expanded);
  if (node.headerIcon) {
    node.headerIcon.text = expanded ? "-" : "+";
    node.headerExtra.text = expanded ? "" : "...";
  }
  if (expanded && !node.contentBuilt) {
    node.contentBuilt = true;
    if (node.kind === "pass") {
      const block = node.children[0];
      if (block && !block.removed) {
        _buildRows(ctx, block, _initialRowCount(ctx, block));
      }
    } else {
      _buildChildren(ctx, node, node.contentWidget);
    }
  }
}

function _shouldExpand(ctx, node) {
  return ctx.small || (node.rowCount <= COLLAPSE_THRESHOLD && node.rowCount <= ctx.budget);
}

function _initialRowCount(ctx, block) {
  const n = block.rows.length;
  let count = Math.min(n, Math.max(Math.min(ROW_CHUNK, ctx.budget), MIN_VISIBLE_ROWS));
  if (n - count < MIN_HIDDEN_ROWS) {
    count = n;
  }
  return count;
}

function _buildChildren(ctx, node, parentWidget) {
  for (const child of node.children) {
    if (!child.removed) {
      _buildNode(ctx, child, parentWidget);
    }
  }
}

function _createBlockWidget(block, parentWidget) {
  block.built = 0;
  block.widget = block.cls ? new Div(parentWidget, { class: block.cls }) : new Div(parentWidget);
  return block.widget;
}

// Build rows [block.built, upTo) and keep a trailing "show more" row while rows remain.
function _buildRows(ctx, block, upTo) {
  if (!block.widget) {
    return;
  }
  if (block.moreRow) {
    block.moreRow.remove();
    block.moreRow = null;
  }
  const start = block.built;
  for (let i = start; i < upTo; ++i) {
    const row = block.rows[i];
    ctx.createCommandWidget(block.widget, block.passIndex, row.commandIndex, row.command, row.cmdType, true);
  }
  if (upTo > start) {
    block.built = upTo;
    ctx.budget -= upTo - start;
  }
  const remaining = block.rows.length - block.built;
  if (remaining > 0) {
    const more = new Div(block.widget, {
      class: ["capture_command", "capture_command_more"],
      text: `... ${remaining} more command${remaining === 1 ? "" : "s"} (click to show ${Math.min(remaining, ROW_CHUNK)})`,
      style: "font-style: italic; opacity: 0.8;",
    });
    more.element.onclick = () => {
      ctx.budget = BUILD_BUDGET;
      _buildRows(ctx, block, Math.min(block.rows.length, block.built + ROW_CHUNK));
    };
    block.moreRow = more;
  }
}

function _buildNode(ctx, node, parentWidget) {
  if (node.kind === "block") {
    _createBlockWidget(node, parentWidget);
    _buildRows(ctx, node, _initialRowCount(ctx, node));
  } else if (node.kind === "pass") {
    _buildPass(ctx, node, parentWidget);
  } else if (node.kind === "group") {
    _buildGroup(ctx, node, parentWidget);
  }
}

const _passStyles = {
  render: { cls: "capture_renderpass", idPrefix: "RenderPass", headerCls: "capture_renderpass_header", title: "Render Pass" },
  compute: { cls: "capture_computepass", idPrefix: "ComputePass", headerCls: "capture_computepass_header", title: "Compute Pass" },
  bundle: { cls: "capture_renderbundle", idPrefix: "RenderBundle", headerCls: "capture_renderbundle_header", title: "Render Bundle" },
  continuation: { cls: "capture_renderpass", idPrefix: "RenderPass", headerCls: "capture_renderpass_header", title: "Render Pass" },
};

function _buildPass(ctx, node, parentWidget) {
  const { adapter } = ctx;
  const passIndex = node.passIndex;
  const isContinuation = node.passKind === "continuation";
  const style = _passStyles[node.passKind];
  const wrapper = isContinuation
    ? new Div(parentWidget, { class: style.cls, style: "margin-top: 5px;" })
    : new Div(parentWidget, { class: style.cls });

  const header = isContinuation
    ? new Div(wrapper, { id: `${style.idPrefix}_${passIndex}`, class: style.headerCls, style: "display: none;" })
    : new Div(wrapper, { id: `${style.idPrefix}_${passIndex}`, class: style.headerCls });
  const command = node.command;
  // Pass-level enable/disable checkbox reflecting the begin command (Recorder panel).
  if (adapter.getDisabledState && (node.passKind === "render" || node.passKind === "compute")) {
    _createToggleCheckbox(adapter, command, node.commandIndex, header);
  }
  const headerIcon = new Span(header, { text: `-`, style: "margin-right: 10px; font-size: 12pt;"});
  if (isContinuation) {
    new Span(header, { text: `${style.title} ${passIndex}` });
  } else {
    command.header = new Span(header, { text: ctx.decoratePassHeaderText(node.passKind, passIndex, command, `${style.title} ${passIndex}`) });
  }
  const headerExtra = new Span(header, { style: "margin-left: 10px;" });
  node.headerIcon = headerIcon;
  node.headerExtra = headerExtra;

  const block = node.children[0];
  const blockWidget = block && !block.removed ? _createBlockWidget(block, wrapper) : new Div(wrapper);
  node.contentWidget = blockWidget;
  node.contentBuilt = false;
  _wireToggle(ctx, node, header);

  // A continuation's header is hidden, so it can't be collapsed (its rows are still chunked).
  _setExpanded(ctx, node, isContinuation || _shouldExpand(ctx, node));

  if (!isContinuation && adapter.onCommandWidgetCreated) {
    adapter.onCommandWidgetCreated(command, node.commandIndex);
  }
}

function _buildGroup(ctx, node, parentWidget) {
  const grpIndex = _debugGroupColors[node.colorIndex];
  const header = new Div(parentWidget, { id: `DebugGroup_${node.groupIndex}`, class: ["capture_debugGroup_header", grpIndex[0]] });
  node.headerIcon = new Span(header, { text: `-`, style: "margin-right: 10px; font-size: 12pt;" });
  new Span(header, { text: `${node.label}` });
  node.headerExtra = new Span(header, { style: "margin-left: 10px;" });
  node.contentWidget = new Div(parentWidget, { class: ["capture_debugGroup", grpIndex[1]] });
  node.contentBuilt = false;
  _wireToggle(ctx, node, header);
  _setExpanded(ctx, node, _shouldExpand(ctx, node));
}

/**
 * Render a pass-grouped command list into `parent`. The pass / debug-group structure and
 * adapter.onCommandRendered run for every command up front; command rows are built lazily (see the
 * notes at the top of this section and ensureCommandWidget).
 * @param {Widget} parent - Container to append the command frame into.
 * @param {Array<Object>} commands - The command records.
 * @param {CommandListAdapter} adapter
 * @param {{lastSelectedCommand: ?Widget}} [selectionState] - Mutable selection holder. Capture passes
 *        its per-tab state object so highlight survives tab switches; recorder passes a fresh object.
 * @returns {{frameContents: Widget, passEncoderCommands: Map, firstCommand: ?Object,
 *           firstCommandWidget: ?Widget}} firstCommandWidget is a getter that builds the first row
 *           (via ensureCommandWidget) when read.
 */
export function renderCommandList(parent, commands, adapter, selectionState) {
  selectionState = selectionState || { lastSelectedCommand: null };
  const getName = adapter.getDisplayName;
  const supportsRenderBundles = !!adapter.supportsRenderBundles;
  const decoratePassHeaderText = adapter.decoratePassHeaderText || ((kind, passIndex, command, baseText) => baseText);

  const { root, passEncoderCommands, firstCommand, totalRows } = buildCommandTree(commands, {
    supportsRenderBundles,
    onCommand: adapter.onCommandRendered,
  });

  // Labels of open debug groups, for pushDebugGroup/popDebugGroup rows inside render bundles.
  const debugGroupLabelStack = [];

  // Builds a single command row. Recurses into render-bundle subcommands. isListRow is false for
  // those subcommands, which aren't part of `commands`.
  function createCommandWidget(parentBlock, passIndex, commandIndex, command, cmdType, isListRow) {
    const method = command.method;
    const args = command.args;
    const cmd = new Div(parentBlock, { id: `CaptureCommand_${commandIndex}`, class: cmdType });

    if (method === "end") {
      cmd.element.id = `Pass_${passIndex}_end`;
    } else if (method === "beginRenderPass") {
      cmd.element.id = `RenderPass_${passIndex}_begin`;
    }

    command.widget = cmd;

    // Optional per-command enable/disable checkbox (Recorder panel). Absent for the Capture panel,
    // which doesn't provide getDisabledState, so its rows are unchanged.
    if (adapter.getDisabledState) {
      _createToggleCheckbox(adapter, command, commandIndex, cmd);
      if (adapter.getDisabledState(command)) {
        cmd.classList.add("capture_command_disabled");
      }
    }

    let expandButton = null;
    if (supportsRenderBundles && method === "executeBundles") {
      cmd.style.paddingLeft = "0px";
      expandButton = new Span(cmd, { class: "expand_button", text: "+" });
      expandButton.element.onclick = () => {
        if (expandButton.panel) {
          expandButton.panel.element.classList.toggle("collapsed");
          if (expandButton.panel.element.classList.contains("collapsed")) {
            expandButton.text = "+";
          } else {
            expandButton.text = "-";
          }
        }
      };
    }

    new Span(cmd, { class: "capture_callnum", text: `${commandIndex}.` });

    new Span(cmd, { class: "capture_methodName", text: `${method}` });

    if (supportsRenderBundles && method === "executeBundles") {
      const bundleNames = [];
      for (const bundle of args[0]) {
        bundleNames.push(getName(bundle.__id, "GPURenderBundle"));
      }
      new Span(cmd, { class: "capture_method_args", text: `bundles:[${bundleNames.join(", ")}]` });

      expandButton.panel = new Div(parentBlock, { class: ["collapsed"] });
      let ci = 0;
      for (const bundle of args[0]) {
        const name = getName(bundle.__id, "GPURenderBundle");
        const bundleButton = new Div(expandButton.panel, { class: "capture_renderbundle_header", text: `- ${name}`, style: "margin-left: 20px; margin-bottom: 0px; border-radius: 5px 5px 0px 0px; line-height: 20px;" });
        const bundleGrp = new Div(expandButton.panel, { class: ["render_bundle_group"] });
        bundleButton.element.onclick = () => {
          bundleGrp.element.classList.toggle("collapsed");
          if (bundleGrp.element.classList.contains("collapsed")) {
            bundleButton.text = `+ ${name}`;
          } else {
            bundleButton.text = `- ${name}`;
          }
        };

        const bundleCommands = adapter.getBundleCommands ? adapter.getBundleCommands(bundle.__id) : null;
        if (bundleCommands) {
          for (const bndCommand of bundleCommands) {
            createCommandWidget(bundleGrp, undefined, ci++, bndCommand, ["capture_command"], false);
          }
        }
      }
    } else if (method === "requestAdapter") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUAdapter")}` });
    } else if (method === "requestDevice") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUAdapter")} => ${getName(command.result, "GPUDevice")}` });
    } else if (method === "createRenderPipeline") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.result, "GPURenderPipeline")}` });
    } else if (method === "getBindGroupLayout") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPipeline")} => ${getName(command.result, "GPUBindGroupLayout")}` });
    } else if (method === "createComputePipeline") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUComputePipeline")}` });
    } else if (method === "createBindGroup") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUBindGroup")}` });
    } else if (method === "createBindGroupLayout") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUBindGroupLayout")}` });
    } else if (method === "createPipelineLayout") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUPipelineLayout")}` });
    } else if (method === "createShaderModule") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUShaderModule")}` });
    } else if (method === "createTexture") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUTexture")}` });
    } else if (method === "createSampler") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUSampler")}` });
    } else if (method === "createCommandEncoder") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUCommandEncoder")}` });
    } else if (method === "finish") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, command.class)} => ${getName(command.result, "GPUCommandBuffer")}` });
    } if (method === "getMappedRange") {
      new Span(cmd, { class: "capture_method_args", text: getName(command.object, "GPUBuffer") });
    } else if (method === "unmap") {
      new Span(cmd, { class: "capture_method_args", text: getName(command.object, "GPUBuffer") });
    } else if (method === "copyBufferToBuffer") {
      new Span(cmd, { class: "capture_method_args", text: `src:${getName(args[0]?.__id, "GPUBuffer")} srcOffset:${args[1]} dest:${getName(args[2]?.__id, "GPUBuffer")} destOffset:${args[3]} size:${args[4]}` });
    } else if (method === "clearBuffer") {
      new Span(cmd, { class: "capture_method_args", text: `src:${getName(args[0]?.__id, "GPUBuffer")} offset:${args[1]} size:${args[4]}` });
    } else if (method === "copyBufferToTexture") {
      new Span(cmd, { class: "capture_method_args", text: `buffer:${getName(args[0]?.buffer?.__id, "GPUBuffer")} texture:${getName(args[1]?.texture?.__id, "GPUTexture")}` });
    } else if (method === "copyTextureToBuffer") {
      new Span(cmd, { class: "capture_method_args", text: `texture:${getName(args[0]?.texture?.__id, "GPUBuffer")} buffer:${getName(args[1]?.buffer?.__id, "GPUTexture")}` });
    } else if (method === "copyTextureToTexture") {
      new Span(cmd, { class: "capture_method_args", text: `src:${getName(args[0]?.texture.__id, "GPUTexture")} dest:${getName(args[1]?.texture.__id, "GPUTexture")}` });
    } else if (method === "setViewport") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} x:${args[0]} y:${args[1]} w:${args[2]} h:${args[3]} minZ:${args[4]} maxZ:${args[5]}` });
    } else if (method === "setScissorRect") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} x:${args[0]} y:${args[1]} w:${args[2]} h:${args[3]}` });
    } else if (method === "setStencilReference") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} reference:${args[0]}` });
    } else if (method === "setBindGroup") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} index:${args[0]} bindGroup:${getName(args[1]?.__id, "GPUBindGroup")}` });
    } else if (method === "writeBuffer") {
      const data = args[2];
      if (data.constructor === String) {
        const s = data.split(" ")[2];
        new Span(cmd, { class: "capture_method_args", text: `buffer:${getName(args[0]?.__id, "GPUBuffer")} offset:${args[1]} data:${s} Bytes` });
      } else {
        new Span(cmd, { class: "capture_method_args", text: `buffer:${getName(args[0]?.__id, "GPUBuffer")} offset:${args[1]} data:${args[2]?.length} Bytes` });
      }
    } else if (method === "setPipeline") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} renderPipeline:${getName(args[0]?.__id, "GPURenderPipeline")}` });
    } else if (method === "setVertexBuffer") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} slot:${args[0]} buffer:${getName(args[1]?.__id, "GPUBuffer")} offset:${args[2] ?? 0}` });
    } else if (method === "setIndexBuffer") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} buffer:${getName(args[0]?.__id, "GPUBuffer")} indexFormat:${args[1]} offset:${args[2] ?? 0}` });
    } else if (method === "drawIndexed") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} indexCount:${args[0]} instanceCount:${args[1] ?? 1} firstIndex:${args[2] ?? 0} baseVertex:${args[3] ?? 0} firstInstance:${args[4] ?? 0}` });
    } else if (method === "draw") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} vertexCount:${args[0]} instanceCount:${args[1] ?? 1} firstVertex:${args[2] ?? 0} firstInstance:${args[3] ?? 0}` });
    } else if (method === "drawIndirect") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} indirectBuffer:${getName(args[0]?.__id, "GPUBuffer")} offset:${args[1]}` });
    } else if (method === "drawIndexedIndirect") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} indirectBuffer:${getName(args[0]?.__id, "GPUBuffer")} offset:${args[1]}` });
    } else if (method === "dispatchWorkgroups") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} countX:${args[0]} countY:${args[1] ?? 1} countZ:${args[2] ?? 1}` });
    } else if (method === "dispatchWorkgroupsIndirect") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUPassEncoder")} indirectBuffer:${getName(args[0]?.__id, "GPUBuffer")} offset:${args[1]}` });
    } else if (method === "pushDebugGroup") {
      debugGroupLabelStack.push(args[0]);
      new Span(cmd, { class: "capture_method_args", text: args[0] });
    } else if (method === "popDebugGroup") {
      const label = debugGroupLabelStack.pop();
      new Span(cmd, { class: "capture_method_args", text: label });
    } else if (method === "createView") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, "GPUTexture")} => ${getName(command.result, "GPUTextureView")}` });
    } else if (method === "beginRenderPass") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, command.class)} => ${getName(command.result, "GPURenderPassEncoder")}` });
    } else if (method === "beginComputePass") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, command.class)} => ${getName(command.result, "GPUComputePassEncoder")}` });
    } else if (method === "end") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, command.class)}` });
    } else if (method === "createBuffer") {
      new Span(cmd, { class: "capture_method_args", text: `size:${args[0]?.size} usage:${args[0]?.usage} mappedAtCreation:${args[0]?.mappedAtCreation ?? false} => ${getName(command.result, "GPUBuffer")}` });
    } else if (method === "writeTexture") {
      new Span(cmd, { class: "capture_method_args", text: `dest:${getName(args[0]?.texture.__id, "GPUTexture")}` });
    } else if (method === "destroy") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, command.class)}` });
    } else if (method === "mapAsync") {
      new Span(cmd, { class: "capture_method_args", text: `${getName(command.object, command.class)} mode:${args[0]}` });
    } else if (method === "getCurrentTexture") {
      new Span(cmd, { class: "capture_method_args", text: `=> ${getName(command.result, "GPUTexture")}` });
    } else if (method === "submit") {
      let buffers = "[";
      for (const buffer of args[0]) {
        if (buffers !== "[") {
          buffers += ", ";
        }
        buffers += `${getName(buffer.__id, "GPUCommandBuffer")}`;
      }
      buffers += "]";
      new Span(cmd, { class: "capture_method_args", text: `=> ${buffers}` });
    } else if (method === "configure") {
      new Span(cmd, { class: "capture_method_args", text: `device:${getName(args[0]?.device?.__id, "GPUDevice")} format:${args[0]?.format} usage:${args[0]?.usage}` });
    }

    cmd.element.onclick = (e) => {
      // Multi-select adapters (Recorder) manage selection highlighting themselves, including
      // ctrl/shift modifiers, so the built-in single-highlight is bypassed.
      if (adapter.multiSelect) {
        adapter.onSelectCommand(command, commandIndex, cmd, e);
        return;
      }
      if (selectionState.lastSelectedCommand !== cmd) {
        if (selectionState.lastSelectedCommand) {
          selectionState.lastSelectedCommand.classList.remove("capture_command_selected");
        }
        cmd.classList.add("capture_command_selected");
        selectionState.lastSelectedCommand = cmd;
      }
      adapter.onSelectCommand(command, commandIndex, cmd);
    };

    if (adapter.onCommandContextMenu) {
      cmd.element.oncontextmenu = (e) => {
        e.preventDefault();
        adapter.onCommandContextMenu(command, commandIndex, cmd, e);
      };
    }

    if (isListRow && adapter.onCommandWidgetCreated) {
      adapter.onCommandWidgetCreated(command, commandIndex);
    }

    return cmd;
  }

  const frameContents = new Div(parent, { class: "capture_frame" });

  const ctx = {
    adapter,
    decoratePassHeaderText,
    createCommandWidget,
    // Small frames are built fully expanded, as before lazy building.
    small: totalRows <= BUILD_BUDGET,
    budget: BUILD_BUDGET,
  };
  root.ctx = ctx;
  root.contentWidget = frameContents;
  root.expanded = true;
  root.contentBuilt = true;
  _buildChildren(ctx, root, frameContents);

  const result = {
    frameContents,
    passEncoderCommands,
    firstCommand,
    get firstCommandWidget() {
      return firstCommand ? ensureCommandWidget(firstCommand) : null;
    },
  };

  if (adapter.autoSelectFirst) {
    result.firstCommandWidget?.element.click();
  }

  return result;
}
