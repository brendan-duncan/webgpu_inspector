export const Actions = {
  CaptureReadFailed: "webgpu_inspect_capture_read_failed",
  CaptureBuffers: "webgpu_inspect_capture_buffers",
  DeleteObjects: "webgpu_inspect_delete_objects",
  ValidationError: "webgpu_inspect_validation_error",
  MemoryLeakWarning: "webgpu_inspect_memory_leak_warning",
  DeltaTime: "webgpu_inspect_delta_time",
  CaptureStarted: "webgpu_inspect_capture_started",
  CaptureFrameResults: "webgpu_inspect_capture_frame_results",
  CaptureFrameCommands: "webgpu_inspect_capture_frame_commands",
  ObjectSetLabel: "webgpu_inspect_object_set_label",
  AddObject: "webgpu_inspect_add_object",
  ResolveAsyncObject: "webgpu_inspect_resolve_async_object",
  DeleteObject: "webgpu_inspect_delete_object",
  CaptureTextureFrames: "webgpu_inspect_capture_texture_frames",
  CaptureTextureData: "webgpu_inspect_capture_texture_data",
  CaptureBufferData: "webgpu_inspect_capture_buffer_data",
  // Page -> panel: one buffer-capture pool (the deduplicated buffer ranges of a pass) as a
  // single payload, chunked at maxDataChunkSize, plus a range table mapping
  // (commandId, entryIndex) to a byte range of the pool. See _sendBufferPool.
  CaptureBufferPool: "webgpu_inspect_capture_buffer_pool",
  WriteBuffer: "wrebgpu_inspect_write_buffer",
  // Page -> panel: a buffer, texture or device was garbage collected without destroy(). { id }
  GarbageCollectedLeak: "webgpu_inspect_gc_leak",
  // Page -> panel: the frame pause state (paused, frame, held callbacks) after a FramePause.
  FramePauseState: "webgpu_inspect_frame_pause_state",
  // Page/worker -> panel: an inspected Web Worker was created. Its objects' ids carry its
  // context index (see utils/worker_context.js). { context, parent, name, url }
  WorkerCreated: "webgpu_inspect_worker_created",
  // Page/worker -> panel: an inspected worker was terminated or closed itself; drop its
  // objects and those of the workers it created. { context }
  WorkerTerminated: "webgpu_inspect_worker_terminated",

  // Wrapper action for a coalesced group of high-frequency notification messages
  // (AddObject, DeleteObject, etc.). The page batches them into one message to cut
  // per-message serialization/IPC overhead; MessagePort unwraps it transparently on
  // receive (via the __webgpuInspectorBatch marker) so panel listeners never see it.
  MessageBatch: "webgpu_inspect_message_batch",

  Recording: "webgpu_record_recording",
  RecordingBinary: "webgpu_record_binary",
  RecordingCommand: "webgpu_record_command",
  RecordingDataCount: "webgpu_record_data_count",
  RecordingData: "webgpu_record_data",

  // Connection handshake actions. Sent automatically by MessagePort on every
  // (re)connect via its readyAction option so the background can re-register
  // each port after a service-worker restart.
  PageReady: "webgpu_inspect_page_ready",
  PanelReady: "webgpu_inspect_panel_ready",
};

Actions.values = new Set(Object.values(Actions));

export const PanelActions = {
  RequestTexture: "webgpu_inspect_request_texture",
  CompileShader: "webgpu_inspect_compile_shader",
  RevertShader: "webgpu_inspect_revert_shader",
  // Panel -> page: pause, resume, or step the page's requestAnimationFrame loop.
  // { mode: "pause" | "resume" | "step", frames }
  FramePause: "webgpu_inspect_frame_pause",
  // Background -> page: whether a DevTools panel is connected for the tab. { connected }
  // While none is, the page skips building messages nobody would receive.
  PanelConnection: "webgpu_inspect_panel_connection",
  Capture: "webgpu_inspector_capture",
  InitializeInspector: "webgpu_initialize_inspector",
  InitializeRecorder: "webgpu_initialize_recorder",
  // Runtime trigger for on-demand (stateful, recordMode 2) recording. Forwarded by the
  // content script to the page as a "webgpu_recorder_record_frame" __WebGPURecorder event.
  RecordFrame: "webgpu_record_frame"
};
