// Live pass ablation: what a render pass costs on this device, measured without
// timestamp queries.
//
// Per-pass GPU timestamps are not usable everywhere. On a tile-based GPU
// (Apple, Mali, Adreno, PowerVR) the work of consecutive passes interleaves, so
// their begin/end timestamps overlap and "pass X took N ms" is not a number to
// rank by. What can always be measured is the frame: turn part of a pass off
// on the live page and see how much faster the frame gets.
//
// Two things are measured per frame, neither with a timestamp query:
//
//   frame interval   the time between requestAnimationFrame ticks of rendered
//                    frames. This is the real frame time, but the display's
//                    vsync caps it from below: a page that already makes its
//                    refresh rate shows no change however much work is removed.
//   GPU latency      (when queue.onSubmittedWorkDone() resolves) - (when the
//                    frame's last queue.submit() was made). It is how long the
//                    GPU took to get through the frame's work, plus the
//                    process hop, and it keeps moving under the vsync cap.
//                    That is why it is reported next to the interval.
//
// And two ablations per pass, each compared against the unmodified page:
//
//   "scissor"     the pass gets a 1x1 scissor rect: its vertices are still
//                 processed, and its attachments still loaded and stored, but
//                 nothing is rasterized. What it saves is the pass's fragment
//                 (rasterization and shading) cost.
//   "skip-draws"  the pass's draws are dropped. What it saves is all of the
//                 pass's geometry and fragment cost; what is left is the load
//                 and store of its attachments and the pass's fixed overhead.
//
// So a pass that scissoring speeds up nearly as much as dropping its draws is
// fragment-bound; one that only dropping the draws speeds up is
// geometry-bound; and one that neither changes costs what it costs in loads
// and stores (the bandwidth model sizes those), or less than the noise.
//
// Baseline and ablated frames are measured interleaved, in alternating blocks
// (and alternating which goes first), so that drift (thermal throttling, a
// camera moving through the scene) lands on both sides alike.
//
// Ablated frames render wrong images; everything is restored when the run
// ends, fails or is cancelled. Note that removing a pass's output can change
// what later passes cost (a lighting pass over an empty G-buffer), so a
// measured saving is "this pass and what its output causes downstream".

const MODES = ["scissor", "skip-draws"];

// Frames at the start of each block that are not measured: the frames already
// queued when the block's mode was switched.
const SETTLE_FRAMES = 3;
// A saving smaller than this, or than this share of the baseline, is not called
// one, whatever the statistics say: frame timestamps are quantized (to 0.1 ms
// in Chrome), so a run of identical samples has no measurable spread at all.
const MIN_SAVING_MS = 0.2;
const MIN_SAVING_SHARE = 0.015;
// Above this share of the skip-draws saving, the scissor saving makes a pass
// fragment-bound; below the lower share, geometry-bound.
const FRAGMENT_SHARE = 0.6;
const GEOMETRY_SHARE = 0.3;
// How long to wait for the page's next frame before giving up.
const FRAME_TIMEOUT_MS = 5000;

function clampInt(value, fallback, min, max) {
  const n = Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function median(sorted) {
  const n = sorted.length;
  if (!n) {
    return null;
  }
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/**
 * Summary of one set of samples: median, mean, 90th percentile, and the
 * standard error of the median from the median absolute deviation (robust to
 * the odd dropped frame).
 * @param {number[]} values
 * @returns {{n:number, median:number, mean:number, p90:number, standardError:number}|null}
 */
export function summarizeSamples(values) {
  const sorted = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) {
    return null;
  }
  const med = median(sorted);
  const deviations = sorted.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const sigma = 1.4826 * median(deviations);
  return {
    n,
    median: med,
    mean: sorted.reduce((s, v) => s + v, 0) / n,
    p90: sorted[Math.min(n - 1, Math.floor(n * 0.9))],
    standardError: 1.2533 * sigma / Math.sqrt(n),
  };
}

/**
 * What an ablation saved: baseline minus ablated medians, and whether that is
 * more than the samples' noise.
 * @returns {{savedMs:number, noiseMs:number, significant:boolean}|null} noiseMs
 *   is what a saving has to exceed: twice the standard error of the
 *   difference, and never less than 0.2 ms or 1.5% of the baseline
 */
export function compareSamples(baseline, ablated) {
  if (!baseline || !ablated) {
    return null;
  }
  const savedMs = baseline.median - ablated.median;
  const noiseMs = Math.max(
    2 * Math.sqrt(baseline.standardError ** 2 + ablated.standardError ** 2),
    MIN_SAVING_MS,
    MIN_SAVING_SHARE * baseline.median);
  return { savedMs, noiseMs, significant: Math.abs(savedMs) > noiseMs };
}

/**
 * Classify a pass from what its two ablations saved.
 * @param {Object|null} scissor - compareSamples for "scissor"
 * @param {Object|null} skipDraws - compareSamples for "skip-draws"
 * @returns {{classification:string, explanation:string}}
 */
export function classifyAblation(scissor, skipDraws) {
  if (!skipDraws) {
    if (scissor?.significant && scissor.savedMs > 0) {
      return { classification: "fragment cost measured", explanation: "Scissoring the pass to one pixel saves time, so it has fragment cost; run mode \"skip-draws\" as well to tell fragment-bound from geometry-bound." };
    }
    return { classification: "unclassified", explanation: "Both modes (\"scissor\" and \"skip-draws\") are needed to classify a pass." };
  }
  if (!skipDraws.significant || skipDraws.savedMs <= 0) {
    return {
      classification: "bandwidth/fixed",
      explanation: `Dropping every draw of the pass changes the frame by less than the noise (${skipDraws.noiseMs.toFixed(2)} ms), so its draws are not what it costs. What remains is the load and store of its attachments and its fixed overhead (see its loadBytes/storeBytes in get_render_graph) — or the pass is simply cheap.`,
    };
  }
  if (!scissor) {
    return { classification: "draw cost measured", explanation: "Dropping the pass's draws saves time; run mode \"scissor\" as well to tell fragment-bound from geometry-bound." };
  }
  const share = Math.max(0, scissor.savedMs) / skipDraws.savedMs;
  const percent = `${Math.round(Math.min(share, 9.99) * 100)}%`;
  if (scissor.significant && share >= FRAGMENT_SHARE) {
    return {
      classification: "fragment-bound",
      explanation: `Scissoring the pass to one pixel saves ${percent} of what dropping its draws saves: its cost is rasterization and fragment shading (fill rate, overdraw, shader cost, resolution).`,
    };
  }
  if (!scissor.significant || share <= GEOMETRY_SHARE) {
    return {
      classification: "geometry-bound",
      explanation: `Dropping the pass's draws saves time but scissoring it to one pixel saves only ${percent} of that: its cost is in vertex processing, primitive count and draw-call overhead, not in shading.`,
    };
  }
  return {
    classification: "mixed",
    explanation: `Scissoring the pass to one pixel saves ${percent} of what dropping its draws saves: both its fragment and its geometry cost matter.`,
  };
}

function round3(v) {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
}

function statsJson(stats) {
  return stats ? { median: round3(stats.median), mean: round3(stats.mean), p90: round3(stats.p90), frames: stats.n } : null;
}

function savingJson(c) {
  return c ? { savedMs: round3(c.savedMs), noiseMs: round3(c.noiseMs), significant: c.significant } : null;
}

// A label matcher for a pass selector: an exact label if a pass has it, else a
// regular expression.
function makeMatcher(selector, labels) {
  if (labels.has(selector)) {
    return { match: (label) => label === selector, how: "exact" };
  }
  let regex;
  try {
    regex = new RegExp(selector);
  } catch (e) {
    throw new Error(`No render pass is labeled "${selector}", and it is not a valid regular expression (${e.message}).`);
  }
  return { match: (label) => label !== "" && regex.test(label), how: "regex" };
}

/**
 * Run a live pass ablation on the page.
 *
 * @param {Object} host - what the measurement needs of the inspector:
 *   wrapper            the GPUObjectWrapper (its `ablation` field is driven)
 *   startSampling()    begin per-frame sampling; returns a sampler
 *                      { frames, intervals[], latencies[], pending, listeners:Set }
 *   stopSampling()     end it
 *   refreshMs()        the estimated display refresh period (0 if unknown)
 * @param {Object} [options]
 * @param {string} [options.pass] - label of the pass to ablate (exact, else a
 *   regular expression; every pass it matches is ablated together). Without
 *   it, every labeled render pass is ablated in turn.
 * @param {string[]} [options.modes] - default ["scissor", "skip-draws"]
 * @param {number} [options.frames] - frames measured per mode (and as many of
 *   baseline), default 60
 * @param {number} [options.warmupFrames] - frames rendered first, unmeasured, default 20
 * @param {number} [options.blockFrames] - frames per interleaved block, default 10
 * @param {number} [options.maxPasses] - cap when ablating every pass, default 12
 * @param {()=>boolean} [options.isCancelled]
 * @returns {Promise<Object>} see claude-plugin's ablate_passes tool
 */
export async function runPassAblation(host, options = {}) {
  const wrapper = host.wrapper;
  if (wrapper.ablation !== null) {
    throw new Error("A pass ablation is already running on this page.");
  }
  const frames = clampInt(options.frames, 60, 4, 600);
  const warmupFrames = clampInt(options.warmupFrames, 20, 0, 600);
  const blockFrames = clampInt(options.blockFrames, 10, 2, frames);
  const maxPasses = clampInt(options.maxPasses, 12, 1, 64);
  const modes = (Array.isArray(options.modes) && options.modes.length ? options.modes : MODES);
  for (const mode of modes) {
    if (!MODES.includes(mode)) {
      throw new Error(`Unknown ablation mode "${mode}". Modes: ${MODES.join(", ")}.`);
    }
  }
  const isCancelled = options.isCancelled ?? (() => false);

  const ablation = { active: false, mode: null, match: () => false, labels: new Map(), hits: 0 };
  const sampler = host.startSampling();
  wrapper.ablation = ablation;

  // Resolve after `count` more rendered frames, with the slot of the first.
  const waitFrames = (count) => new Promise((resolve, reject) => {
    const first = sampler.frames;
    if (count <= 0) {
      resolve(first);
      return;
    }
    let timer = null;
    const done = (error) => {
      clearTimeout(timer);
      sampler.listeners.delete(onFrame);
      if (error) {
        reject(error);
      } else {
        resolve(first);
      }
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => done(new Error(`The page rendered no frame for ${FRAME_TIMEOUT_MS / 1000} s (is its tab hidden, or its render loop stopped?).`)), FRAME_TIMEOUT_MS);
    };
    const onFrame = () => {
      if (isCancelled()) {
        done(new Error("The pass ablation was cancelled."));
      } else if (sampler.frames - first >= count) {
        done(null);
      } else {
        arm();
      }
    };
    sampler.listeners.add(onFrame);
    arm();
  });

  // Run one block: `settle` frames unmeasured, then blockFrames measured.
  const runBlock = async (active, into) => {
    ablation.active = active;
    await waitFrames(SETTLE_FRAMES);
    const hitsBefore = ablation.hits;
    const first = await waitFrames(blockFrames);
    into.ranges.push([first, first + blockFrames]);
    into.hits += ablation.hits - hitsBefore;
  };

  // Latencies arrive a little after their frames; give the last ones time.
  const settleLatencies = async () => {
    const deadline = performance.now() + 1000;
    while (sampler.pending > 0 && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const collect = (ranges) => {
    const intervals = [];
    const latencies = [];
    for (const [start, end] of ranges) {
      for (let slot = start; slot < end; ++slot) {
        intervals.push(sampler.intervals[slot]);
        latencies.push(sampler.latencies[slot]);
      }
    }
    return { frameIntervalMs: summarizeSamples(intervals), gpuLatencyMs: summarizeSamples(latencies) };
  };

  try {
    // Warm up, and see which passes the page renders. At least a few frames
    // are needed for that even when no warm-up was asked for.
    await waitFrames(Math.max(warmupFrames, 2));
    const seen = [...ablation.labels.entries()];
    const labeled = seen.filter(([label]) => label !== "").map(([label]) => label);
    const unlabeled = ablation.labels.get("") ?? 0;

    let targets;
    if (typeof options.pass === "string" && options.pass !== "") {
      const { match, how } = makeMatcher(options.pass, ablation.labels);
      const matched = labeled.filter((label) => match(label));
      if (!matched.length) {
        throw new Error(`No render pass label matches "${options.pass}". Labels seen: ${labeled.slice(0, 40).map((l) => `"${l}"`).join(", ") || "none"}.`);
      }
      targets = [{ pass: options.pass, match, matchedLabels: matched, matchedBy: how }];
    } else {
      if (!labeled.length) {
        throw new Error(`None of the page's render passes has a label (${unlabeled} unlabeled ${unlabeled === 1 ? "pass" : "passes"} seen), and passes are selected by label. Give its passes labels (GPURenderPassDescriptor.label).`);
      }
      targets = labeled.slice(0, maxPasses).map((label) => ({
        pass: label,
        match: (l) => l === label,
        matchedLabels: [label],
        matchedBy: "exact",
      }));
    }

    const blocks = Math.ceil(frames / blockFrames);
    const results = [];
    const allBaseline = [];
    for (const target of targets) {
      const entry = { pass: target.pass, matchedLabels: target.matchedLabels, matchedBy: target.matchedBy, modes: {} };
      const savings = {};
      for (const mode of modes) {
        ablation.mode = mode;
        ablation.match = target.match;
        const baseline = { ranges: [], hits: 0 };
        const ablated = { ranges: [], hits: 0 };
        for (let block = 0; block < blocks; ++block) {
          // Alternate which goes first, so drift within a pair cancels too.
          if (block % 2 === 0) {
            await runBlock(false, baseline);
            await runBlock(true, ablated);
          } else {
            await runBlock(true, ablated);
            await runBlock(false, baseline);
          }
        }
        ablation.active = false;
        await settleLatencies();
        const base = collect(baseline.ranges);
        const abl = collect(ablated.ranges);
        allBaseline.push(...baseline.ranges);
        const interval = compareSamples(base.frameIntervalMs, abl.frameIntervalMs);
        const latency = compareSamples(base.gpuLatencyMs, abl.gpuLatencyMs);
        savings[mode] = { interval, latency };
        const ablatedFrames = blocks * blockFrames;
        entry.modes[mode] = {
          baseline: { frameIntervalMs: statsJson(base.frameIntervalMs), gpuLatencyMs: statsJson(base.gpuLatencyMs) },
          ablated: { frameIntervalMs: statsJson(abl.frameIntervalMs), gpuLatencyMs: statsJson(abl.gpuLatencyMs) },
          saved: { frameIntervalMs: savingJson(interval), gpuLatencyMs: savingJson(latency) },
          passesAblatedPerFrame: Math.round(ablated.hits / ablatedFrames * 100) / 100,
        };
        if (ablated.hits === 0) {
          entry.modes[mode].warning = "No pass with this label was begun while the ablation was on, so nothing was ablated (does the page render it every frame?).";
        }
      }
      // Classify on the frame interval when ablating moved it (the page is
      // GPU-bound past vsync), else on GPU latency, which vsync doesn't cap.
      const moved = modes.some((mode) => savings[mode].interval?.significant);
      const basis = moved ? "interval" : "latency";
      const verdict = classifyAblation(savings.scissor?.[basis] ?? null, savings["skip-draws"]?.[basis] ?? null);
      entry.classification = verdict.classification;
      entry.basis = moved ? "frameIntervalMs" : "gpuLatencyMs";
      entry.explanation = verdict.explanation;
      results.push(entry);
    }

    const baseline = collect(allBaseline);
    const refreshMs = host.refreshMs();
    const medianInterval = baseline.frameIntervalMs?.median ?? 0;
    const vsyncCapped = refreshMs > 0 && medianInterval > 0 && medianInterval < refreshMs * 1.15;
    const notes = [
      "Modes: \"scissor\" gives the pass a 1x1 scissor rect (removes its fragment cost; vertices, loads and stores stay); \"skip-draws\" drops its draws (leaves only its loads, stores and fixed overhead). saved = baseline median - ablated median; noiseMs is what it has to exceed to count (twice the standard error of the difference, at least 0.2 ms or 1.5% of the baseline).",
      "gpuLatencyMs is the time from the frame's last queue.submit() to queue.onSubmittedWorkDone() resolving: measured without timestamp queries, and not capped by vsync. It includes the browser's GPU-process round trip, so read differences, not absolute values.",
    ];
    if (vsyncCapped) {
      notes.push(`The frame interval (${round3(medianInterval)} ms) sits at the display's refresh period (${round3(refreshMs)} ms): vsync caps it, so removing work can't shorten it and the savings show in gpuLatencyMs only.`);
    }
    if (unlabeled) {
      notes.push(`${unlabeled} render pass begin(s) seen during warm-up had no label and can't be selected.`);
    }
    if (!options.pass && labeled.length > targets.length) {
      notes.push(`${labeled.length} labeled passes were seen; the first ${targets.length} were ablated (maxPasses). Ablate the others by label: ${labeled.slice(targets.length, targets.length + 20).map((l) => `"${l}"`).join(", ")}.`);
    }
    notes.push("Removing a pass's output can change what later passes cost, so a saving is the pass plus what its output causes downstream. The page rendered wrong images while this ran; it is back to normal now.");
    return {
      framesPerMode: blocks * blockFrames,
      warmupFrames,
      blockFrames,
      settleFramesPerBlock: SETTLE_FRAMES,
      refreshMs: round3(refreshMs),
      vsyncCapped,
      baseline: { frameIntervalMs: statsJson(baseline.frameIntervalMs), gpuLatencyMs: statsJson(baseline.gpuLatencyMs) },
      passes: results,
      labelsSeen: labeled.slice(0, 100),
      notes,
    };
  } finally {
    // Whatever happened, the page goes back to rendering what it asked for.
    ablation.active = false;
    wrapper.ablation = null;
    host.stopSampling();
  }
}
