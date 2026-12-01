import { readFileSync } from 'node:fs';
import * as path from "node:path";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";
import replace from '@rollup/plugin-replace';
import copy from "rollup-plugin-copy";
import fg from 'fast-glob';
import { SourceMapConsumer, SourceNode } from 'source-map'

const version = JSON.parse(readFileSync('package.json', 'utf-8')).version;

function build(name, input, dst, file, copyFiles, watchInclude) {
  const format = "iife";
  const info = {
    input,
    output: {
      format,
      file: path.join(dst, file),
      sourcemap: true,
      name
    },
    plugins: [
      replace({
        __buildVersion: version,
        preventAssignment: true
      }),
      {
        name: "stringer",
        resolveId(id, importer) {
          if (id === "webgpu_inspector_core_func") {
            return id;
          } else if (id === "webgpu_recorder_core_func") {
            return id;
          } else if (id === "webgpu_player_source") {
            return id;
          }
        },
        async load(id) {
          if (id === "webgpu_player_source") {
            // Inline the generic binary-recording interpreter as a string so the Record panel can
            // emit a self-contained HTML playback page (binary bytes + this player) without
            // duplicating the player logic. Strip the ES `export` keywords so the source can run in
            // a classic <script>, defining WebGPUPlayer/parseWebGPURecording as page globals.
            const playerPath = "node_modules/webgpu_recorder/webgpu_player.js";
            this.addWatchFile(playerPath);
            const code = readFileSync(playerPath, "utf-8").replace(/^export\s+/gm, "");
            return `export default ${JSON.stringify(code)};`;
          }
          if (id === "webgpu_inspector_core_func") {
            const corePath = path.join(dst, 'webgpu_inspector.js');

            this.addWatchFile(corePath);
            this.addWatchFile(corePath + ".map");

            let code = readFileSync(corePath, 'utf-8');
            let codeMap = JSON.parse(readFileSync(corePath + ".map", 'utf-8'));

            const consumer = await new SourceMapConsumer(codeMap);
            const originalSrc = SourceNode.fromStringWithSourceMap(code, consumer);

            const srcPath = "src/webgpu_inspector_core_func";

            const newSrc = new SourceNode(1, 1, srcPath, [
              new SourceNode(1, 1, srcPath,  "export default function() { "),
              originalSrc,
              new SourceNode(1, 36, srcPath, " };")
            ]);

            newSrc.setSourceContent(srcPath, "export default function() { ${code} };");

            const generated = newSrc.toStringWithSourceMap({ file: srcPath });

            return {
              code: generated.code,
              map: JSON.parse(generated.map.toString()),
            };
          } else if (id === "webgpu_recorder_core_func") {
            const corePath = path.join(dst, 'webgpu_recorder.js');
            this.addWatchFile(corePath);
            this.addWatchFile(corePath + ".map");

            const code = readFileSync(corePath, 'utf-8');
            let codeMap = JSON.parse(readFileSync(corePath + ".map", 'utf-8'));

            const consumer = await new SourceMapConsumer(codeMap);
            const originalSrc = SourceNode.fromStringWithSourceMap(code, consumer);

            const srcPath = "src/webgpu_recorder_core_func";

            const newSrc = new SourceNode(1, 1, srcPath, [
              new SourceNode(1, 1, srcPath,  "export default function() { "),
              originalSrc,
              new SourceNode(1, 36, srcPath, " };")
            ]);

            newSrc.setSourceContent(srcPath, "export default function() { ${code} };");

            const generated = newSrc.toStringWithSourceMap({ file: srcPath });

            return {
              code: generated.code,
              map: JSON.parse(generated.map.toString()),
            };
          }
        }
      },
      nodeResolve(),
      terser({
        ecma: 2020,
        compress: {
          module: true,
          toplevel: true,
          keep_classnames: true,
          unsafe_arrows: true,
          drop_console: false,
          drop_debugger: false
        },
        output: { quote_style: 1 }
      })
    ]
  };

  if (copyFiles) {
    info.plugins.push(copy(copyFiles));
  }

  if (watchInclude) {
    info.plugins.push({
      name: 'watch-external',
      async buildStart() {
        const files = await fg(watchInclude);
        for (const file of files) {
          this.addWatchFile(file);
        }
      }
    });
  }

  return info;
}

const builds = [];
const variants = ["chrome", "firefox"];
for (const variant of variants) {
  const copyFiles = {
    targets: [
      { src: `src/extension/${variant}/manifest.json`, dest: `extensions/${variant}`, transform: (contents) => contents.toString().replace(/__buildVersion/g, version) },
      { src: `src/extension/webgpu_inspector_devtools.html`, dest: `extensions/${variant}` },
      { src: `src/extension/webgpu_inspector_devtools.js`, dest: `extensions/${variant}` },
      { src: `src/extension/webgpu_inspector_panel.css`, dest: `extensions/${variant}` },
      { src: `src/extension/webgpu_inspector_panel.html`, dest: `extensions/${variant}` },
      { src: `src/extension/res`, dest: `extensions/${variant}` },
      { src: `src/extension/img`, dest: `extensions/${variant}` },
    ]
  };

  builds.push(
    build("__webgpu_recorder", 'webgpu_recorder/webgpu_recorder.js', `extensions/${variant}`, '/webgpu_recorder.js'),
    build("__webgpu_inspector", 'src/webgpu_inspector.js', `extensions/${variant}`, '/webgpu_inspector.js'),
    build("__webgpu_inspector_loader", 'src/webgpu_inspector_loader.js', `extensions/${variant}`, '/webgpu_inspector_loader.js'),   
    build("__webgpu_recorder_loader", 'src/webgpu_recorder_loader.js', `extensions/${variant}`, '/webgpu_recorder_loader.js'),
    build("__webgpu_inspector_worker", 'src/webgpu_inspector_worker.js', `extensions/${variant}`, '/webgpu_inspector_worker.js'),   
    build("__webgpu_inspector_window", 'src/devtools/inspector_window.js', `extensions/${variant}`, '/webgpu_inspector_window.js'),
    build("__background", 'src/extension/background.js', `extensions/${variant}`, '/background.js'),
    build("__content_script", 'src/extension/content_script.js', `extensions/${variant}`, 'content_script.js', copyFiles, "src/extension/**/*"),
  );
}

// The capture analyses for the Claude Code plugin: one ES module that the
// MCP server imports in Node and serves to its replay tab in the browser.
builds.push({
  input: "src/devtools/headless_analysis.js",
  output: {
    format: "es",
    file: "claude-plugin/server/lib/inspector_analysis.js",
    sourcemap: false,
    banner: "// Built from src/devtools/headless_analysis.js by `npm run build`. Do not edit.",
  },
  plugins: [
    nodeResolve(),
    terser({ ecma: 2020, module: true, compress: { keep_classnames: true }, mangle: { keep_classnames: true } }),
  ],
});

// The capture models the plugin server's own (JSON-level) analyses share with
// the bundle above: small, so the server imports it eagerly.
builds.push({
  input: "src/devtools/capture_model.js",
  output: {
    format: "es",
    file: "claude-plugin/server/lib/capture_model.js",
    sourcemap: false,
    banner: "// Built from src/devtools/capture_model.js by `npm run build`. Do not edit.",
  },
  plugins: [
    nodeResolve(),
    terser({ ecma: 2020, module: true, compress: { keep_classnames: true }, mangle: { keep_classnames: true } }),
  ],
});

export default builds;
