import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCommandTree, hasCommandRow } from "../../src/devtools/command_list_view.js";

const ENC = 10;
const PASS_A = 11;
const PASS_B = 12;

function cmd(method, object, args = [], result) {
  return { method, object, args, result };
}

// Strip a tree to {kind, ...identifying fields, rows/children} for structural comparison.
function shape(node) {
  if (node.kind === "block") {
    return { block: node.cls, rows: node.rows.map((r) => r.command.method) };
  }
  const out = { kind: node.kind };
  if (node.kind === "pass") {
    out.passKind = node.passKind;
    out.passIndex = node.passIndex;
  } else if (node.kind === "group") {
    out.label = node.label;
  }
  out.children = node.children.filter((c) => !c.removed).map(shape);
  return out;
}

test("builds pass and debug-group nesting without DOM", () => {
  const commands = [
    cmd("createCommandEncoder", 1, [], ENC),
    cmd("beginComputePass", ENC, [{}], PASS_B),
    cmd("dispatchWorkgroups", PASS_B, [1]),
    cmd("end", PASS_B),
    cmd("pushDebugGroup", ENC, ["Frame"]),
    cmd("beginRenderPass", ENC, [{}], PASS_A),
    cmd("setPipeline", PASS_A, [{ __id: 5 }]),
    cmd("pushDebugGroup", PASS_A, ["Mesh"]),
    cmd("draw", PASS_A, [3]),
    cmd("popDebugGroup", PASS_A),
    cmd("draw", PASS_A, [6]),
    cmd("end", PASS_A),
    cmd("popDebugGroup", ENC),
    cmd("finish", ENC, [], 20),
  ];
  const { root, passEncoderCommands, firstCommand, totalRows } = buildCommandTree(commands);

  assert.deepEqual(shape(root), {
    kind: "root",
    children: [
      { block: "capture_commandBlock", rows: ["createCommandEncoder"] },
      { kind: "pass", passKind: "compute", passIndex: 0, children: [{ block: null, rows: ["beginComputePass", "dispatchWorkgroups", "end"] }] },
      {
        kind: "group", label: "Frame", children: [
          { kind: "pass", passKind: "render", passIndex: 0, children: [{ block: "capture_renderpass_block", rows: ["beginRenderPass", "setPipeline"] }] },
          { kind: "group", label: "Mesh", children: [
            { kind: "pass", passKind: "continuation", passIndex: 0, children: [{ block: "capture_renderpass_block", rows: ["draw"] }] },
          ] },
          { kind: "pass", passKind: "continuation", passIndex: 0, children: [{ block: "capture_renderpass_block", rows: ["draw", "end"] }] },
        ],
      },
      { block: "capture_commandBlock", rows: ["finish"] },
    ],
  });

  assert.equal(totalRows, 10);
  assert.equal(root.rowCount, 10);
  assert.equal(root.children.find((c) => c.kind === "group").rowCount, 5);
  assert.equal(firstCommand, commands[0]);
  assert.deepEqual(passEncoderCommands.get(PASS_A).map((c) => c.method), ["beginRenderPass", "setPipeline", "draw", "draw", "end"]);
  assert.equal(commands[5]._passIndex, 0);
  assert.equal(commands[8].id, 8);

  // Every non push/pop command has a row location; push/pop have none.
  for (const c of commands) {
    const isGroupMarker = c.method === "pushDebugGroup" || c.method === "popDebugGroup";
    assert.equal(hasCommandRow(c), !isGroupMarker, c.method);
    if (!isGroupMarker) {
      assert.equal(c._cmdListBlock.rows[c._cmdListRow].command, c);
    }
  }
});

test("skips empty debug groups but still reports every walked command", () => {
  const commands = [
    cmd("createCommandEncoder", 1, [], ENC),
    cmd("pushDebugGroup", ENC, ["Empty"]),
    cmd("pushDebugGroup", ENC, ["Inner"]),
    cmd("popDebugGroup", ENC),
    cmd("popDebugGroup", ENC),
    cmd("finish", ENC, [], 20),
  ];
  const seen = [];
  const { root } = buildCommandTree(commands, { onCommand: (c, i) => seen.push(i) });
  // As before: the empty group's push is reported, then the walk resumes after its pop.
  assert.deepEqual(seen, [0, 1, 5]);
  assert.deepEqual(shape(root), {
    kind: "root",
    children: [{ block: "capture_commandBlock", rows: ["createCommandEncoder", "finish"] }],
  });
});

test("clears widgets and headers from an earlier render", () => {
  const commands = [cmd("beginRenderPass", ENC, [{}], PASS_A), cmd("end", PASS_A)];
  commands[0].widget = { stale: true };
  commands[0].header = { stale: true };
  buildCommandTree(commands);
  assert.equal(commands[0].widget, null);
  assert.equal(commands[0].header, null);
  assert.ok(hasCommandRow(commands[0]));
});

test("render bundles become their own pass when supported", () => {
  const BUNDLE_ENC = 30;
  const commands = [
    cmd("createRenderBundleEncoder", 1, [{}], BUNDLE_ENC),
    cmd("draw", BUNDLE_ENC, [3]),
    cmd("finish", BUNDLE_ENC, [], 31),
    cmd("submit", 2, [[]]),
  ];
  const { root } = buildCommandTree(commands, { supportsRenderBundles: true });
  assert.deepEqual(shape(root), {
    kind: "root",
    children: [
      { kind: "pass", passKind: "bundle", passIndex: 0, children: [{ block: null, rows: ["createRenderBundleEncoder", "draw", "finish"] }] },
      { block: "capture_commandBlock", rows: ["submit"] },
    ],
  });
});
