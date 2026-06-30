#!/usr/bin/env node
/**
 * comfyui-control-mcp v3.0.0
 *
 * MCP stdio server bridging Hermes/OpenClaw agents to ComfyUI.
 *
 * ROOT CAUSE FIX (v2.x bug):
 *   v2.x was calling JSON.stringify() on the workflow object before placing
 *   it inside the request body, which itself was also JSON.stringify()'d.
 *   ComfyUI received:  { "prompt": "{\"1\":{...}}" }  ← string, not object
 *   ComfyUI expected:  { "prompt": {"1":{...}} }      ← object
 *   This caused: AttributeError: 'str' object has no attribute 'items'
 *
 *   v3.0.0 fix: submitWorkflow() accepts an object and serializes the
 *   entire payload exactly once. A safety net parses strings if they
 *   somehow arrive as such.
 *
 * WORKFLOW FILES:
 *   Workflows are loaded from ./workflows/<name>.json at runtime.
 *   To update a workflow, edit the JSON file — no code changes needed.
 *   Export workflows from ComfyUI web UI → "Save (API Format)".
 *
 * TOOLS (16):
 *   generate_image, img_to_video, generate_audio,
 *   get_server_status, get_queue_status, get_history,
 *   get_job_status, cancel_job, interrupt, clear_queue,
 *   list_models, list_workflows, get_workflow,
 *   submit_raw_workflow, get_output, get_system_stats
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ErrorCode,
  McpError
} from '@modelcontextprotocol/sdk/types.js';
import fetch from 'node-fetch';
import { v4 as uuidv4 } from 'uuid';
import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Configuration ────────────────────────────────────────────────────────────

const COMFYUI_URL = (process.env.COMFYUI_URL || 'http://100.113.112.17:8188').replace(/\/$/, '');
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS || '2000');
const POLL_TIMEOUT_MS  = parseInt(process.env.POLL_TIMEOUT_MS  || '300000'); // 5 min
const CLIENT_ID = uuidv4();

// ─── Workflow Loading ─────────────────────────────────────────────────────────

/**
 * Load a workflow JSON file from ./workflows/<name>.json
 * Always returns a plain JS object — never a string.
 */
function loadWorkflow(name) {
  const filePath = join(__dirname, 'workflows', `${name}.json`);
  if (!existsSync(filePath)) {
    throw new Error(
      `Workflow file not found: workflows/${name}.json\n` +
      `Export the workflow from ComfyUI web UI (Save → API Format) and place it there.`
    );
  }
  let raw;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (e) {
    throw new Error(`Could not read workflow file ${name}.json: ${e.message}`);
  }
  try {
    return JSON.parse(raw); // Returns object — this is the only parse step
  } catch (e) {
    throw new Error(`Invalid JSON in workflow file ${name}.json: ${e.message}`);
  }
}

// Workflow metadata for list_workflows and help text
const WORKFLOW_REGISTRY = {
  z_image_turbo: {
    description: 'AuraFlow fast image generation (res_multistep sampler, lumina2 CLIP)',
    type: 'image',
    key_nodes: { prompt: '27', model: '28', size: '13', sampler: '3' }
  },
  flux2_txt2img: {
    description: 'FLUX2 high-quality text-to-image',
    type: 'image',
    key_nodes: { prompt: 'CLIPTextEncode', size: 'EmptyLatentImage or scheduler nodes', sampler: 'KSampler/SamplerCustomAdvanced' }
  },
  ace_step_audio: {
    description: 'ACE-Step audio/music generation',
    type: 'audio',
    key_nodes: { prompt: 'ACEStepSampler', timesignature: 'note: no underscore in field name' }
  },
  wan22_i2v: {
    description: 'Wan 2.2 Image-to-Video (dual UNets, ComfyMathExpression frame count)',
    type: 'video',
    key_nodes: { image_input: 'LoadImage', frame_count: 'ComfyMathExpression', turbo: 'boolean toggle' }
  }
};

// ─── ComfyUI HTTP Helpers ─────────────────────────────────────────────────────

/**
 * Submit a workflow to ComfyUI /prompt endpoint.
 *
 * CRITICAL: `workflow` must be a plain JS object.
 * The body is serialized exactly ONCE by JSON.stringify().
 * This is the fix for the v2.x double-serialization bug.
 */
async function submitWorkflow(workflow) {
  // Safety net: if a string arrived somehow, parse it back to object first
  if (typeof workflow === 'string') {
    try {
      workflow = JSON.parse(workflow);
    } catch (e) {
      throw new Error('submitWorkflow received a non-parseable string. Workflow must be a JSON object.');
    }
  }

  if (typeof workflow !== 'object' || Array.isArray(workflow)) {
    throw new Error('submitWorkflow requires a plain object (ComfyUI API format workflow).');
  }

  // Build payload — workflow is already an object, only one JSON.stringify call total
  const payload = {
    prompt: workflow,
    client_id: CLIENT_ID
  };

  // DEBUG: log exactly what's about to be sent, so we can confirm the prompt
  // text actually changed per-call and isn't being matched against a cached
  // ComfyUI history entry (the "cached output" symptom).
  try {
    const debugPreview = {};
    for (const [nodeId, node] of Object.entries(workflow)) {
      if (node && node.inputs) {
        for (const [k, v] of Object.entries(node.inputs)) {
          if ((k === 'text' || k === 'prompt' || k === 'seed' || k === 'noise_seed') && !Array.isArray(v)) {
            debugPreview[`${nodeId}.${k}`] = v;
          }
        }
      }
    }
    console.error('[DEBUG submitWorkflow] client_id=', CLIENT_ID);
    console.error('[DEBUG submitWorkflow] key fields about to be submitted:', JSON.stringify(debugPreview));
  } catch (logErr) {
    console.error('[DEBUG submitWorkflow] failed to build debug preview:', logErr.message);
  }

  const res = await fetch(`${COMFYUI_URL}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)  // Single serialization — this is the fix
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`ComfyUI rejected workflow (${res.status}): ${text}`);
  }

  const data = await res.json();
  if (!data.prompt_id) {
    throw new Error(`ComfyUI response missing prompt_id: ${JSON.stringify(data)}`);
  }
  console.error('[DEBUG submitWorkflow] ComfyUI assigned prompt_id:', data.prompt_id);
  if (data.node_errors && Object.keys(data.node_errors).length > 0) {
    console.error('[DEBUG submitWorkflow] node_errors returned by ComfyUI:', JSON.stringify(data.node_errors));
  }
  return data.prompt_id;
}

/**
 * Poll /history/{promptId} until the job appears (completed) or times out.
 */
async function pollForCompletion(promptId, timeoutMs = POLL_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    try {
      const res = await fetch(`${COMFYUI_URL}/history/${promptId}`);
      if (!res.ok) continue;
      const data = await res.json();
      if (data[promptId]) {
        return data[promptId];
      }
    } catch (_) {
      // transient fetch error — keep polling
    }
  }
  throw new Error(`Job ${promptId} timed out after ${timeoutMs / 1000}s. Check ComfyUI queue.`);
}

/**
 * Extract output file references from a completed history entry.
 * Returns lightweight objects with filename + view URL only.
 * Never returns raw image bytes (prevents context overflow).
 */
function extractOutputs(historyEntry) {
  const outputs = [];
  for (const nodeId of Object.keys(historyEntry.outputs || {})) {
    const nodeOut = historyEntry.outputs[nodeId];

    for (const img of nodeOut.images || []) {
      outputs.push({
        type: 'image',
        filename: img.filename,
        subfolder: img.subfolder || '',
        view_url: `${COMFYUI_URL}/view?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder || '')}&type=output`
      });
    }
    for (const aud of nodeOut.audio || []) {
      outputs.push({
        type: 'audio',
        filename: aud.filename,
        subfolder: aud.subfolder || '',
        view_url: `${COMFYUI_URL}/view?filename=${encodeURIComponent(aud.filename)}&subfolder=${encodeURIComponent(aud.subfolder || '')}&type=output`
      });
    }
    for (const vid of nodeOut.videos || []) {
      outputs.push({
        type: 'video',
        filename: vid.filename,
        subfolder: vid.subfolder || '',
        view_url: `${COMFYUI_URL}/view?filename=${encodeURIComponent(vid.filename)}&subfolder=${encodeURIComponent(vid.subfolder || '')}&type=output`
      });
    }
  }
  return outputs;
}

// ─── Parameter Injection Helpers ─────────────────────────────────────────────

/**
 * Deep-clone a workflow and inject parameters.
 * Preserves original value types (numbers stay numbers).
 * Does NOT re-serialize — always returns a plain object.
 */
function cloneAndInject(workflow, injections) {
  // Deep clone via JSON round-trip (workflow is already an object from loadWorkflow)
  const w = JSON.parse(JSON.stringify(workflow));
  for (const [nodeId, inputs] of Object.entries(injections)) {
    if (!w[nodeId]) continue;
    if (!w[nodeId].inputs) w[nodeId].inputs = {};
    for (const [key, val] of Object.entries(inputs)) {
      if (val === null || val === undefined) continue;
      // Preserve numeric types
      const existing = w[nodeId].inputs[key];
      w[nodeId].inputs[key] = (typeof existing === 'number' && typeof val !== 'number')
        ? Number(val)
        : val;
    }
  }
  return w;
}

/** Scan all nodes for input fields matching a predicate and set value */
function injectByField(workflow, fieldName, value) {
  for (const node of Object.values(workflow)) {
    if (!node.inputs) continue;
    if (fieldName in node.inputs && !Array.isArray(node.inputs[fieldName])) {
      node.inputs[fieldName] = value;
    }
  }
}

/** Generate a random uint32 seed */
function randomSeed() {
  return Math.floor(Math.random() * 2 ** 32);
}

// ─── Tool Handlers ────────────────────────────────────────────────────────────

async function handleGenerateImage(args) {
  const workflowName = args.workflow || 'z_image_turbo';
  if (!WORKFLOW_REGISTRY[workflowName]) {
    throw new Error(`Unknown workflow "${workflowName}". Available: ${Object.keys(WORKFLOW_REGISTRY).join(', ')}`);
  }

  const base = loadWorkflow(workflowName);
  const seed = (args.seed === undefined || args.seed === -1) ? randomSeed() : args.seed;

  let modified;

  if (workflowName === 'z_image_turbo') {
    // Key nodes from memory: text→27, unet_name→28, width/height→13, steps/seed→3
    modified = cloneAndInject(base, {
      '27': { text: args.prompt || '' },
      '13': { width: args.width || 1024, height: args.height || 1024 },
      '3':  { steps: args.steps || 8, seed, cfg: args.cfg || 4.0 }
    });
    // Negative prompt — find KSampler negative CLIP encode if present
    if (args.negative_prompt) {
      injectByField(modified, 'negative', args.negative_prompt);
    }
  } else if (workflowName === 'flux2_txt2img') {
    modified = JSON.parse(JSON.stringify(base));
    // Inject by scanning node types — FLUX2 workflow has variable node IDs
    for (const node of Object.values(modified)) {
      if (!node.inputs) continue;
      if (node.class_type === 'CLIPTextEncode' && 'text' in node.inputs && !Array.isArray(node.inputs.text)) {
        node.inputs.text = args.prompt || '';
      }
      if (node.inputs.width !== undefined && !Array.isArray(node.inputs.width)) {
        node.inputs.width = args.width || 1024;
      }
      if (node.inputs.height !== undefined && !Array.isArray(node.inputs.height)) {
        node.inputs.height = args.height || 1024;
      }
      if (node.inputs.seed !== undefined && !Array.isArray(node.inputs.seed)) {
        node.inputs.seed = seed;
      }
      if (node.inputs.steps !== undefined && !Array.isArray(node.inputs.steps)) {
        node.inputs.steps = args.steps || 20;
      }
      if (node.inputs.guidance !== undefined && !Array.isArray(node.inputs.guidance)) {
        node.inputs.guidance = args.cfg || 3.5;
      }
    }
  } else {
    // Generic fallback: inject by scanning
    modified = JSON.parse(JSON.stringify(base));
    injectByField(modified, 'text', args.prompt || '');
    injectByField(modified, 'seed', seed);
    injectByField(modified, 'steps', args.steps || 20);
    injectByField(modified, 'width', args.width || 1024);
    injectByField(modified, 'height', args.height || 1024);
  }

  const promptId = await submitWorkflow(modified);
  const history = await pollForCompletion(promptId);
  const outputs = extractOutputs(history);
  console.error('[DEBUG handleGenerateImage] prompt_id=', promptId, 'outputs=', JSON.stringify(outputs));

  return {
    prompt_id: promptId,
    status: 'completed',
    workflow: workflowName,
    outputs,
    primary: outputs[0] || null
  };
}

async function handleImgToVideo(args) {
  const base = loadWorkflow('wan22_i2v');
  const seed = (args.seed === undefined || args.seed === -1) ? randomSeed() : args.seed;
  const modified = JSON.parse(JSON.stringify(base));
  const frames = args.frames || 81;

  for (const node of Object.values(modified)) {
    if (!node.inputs) continue;
    // Prompt text
    if (node.inputs.text !== undefined && !Array.isArray(node.inputs.text)) {
      node.inputs.text = args.prompt || '';
    }
    if (node.inputs.negative !== undefined && !Array.isArray(node.inputs.negative)) {
      node.inputs.negative = args.negative_prompt || '';
    }
    // Seed
    if (node.inputs.seed !== undefined && !Array.isArray(node.inputs.seed)) {
      node.inputs.seed = seed;
    }
    // Turbo toggle
    if ('turbo' in node.inputs && !Array.isArray(node.inputs.turbo)) {
      node.inputs.turbo = args.turbo !== false;
    }
    // Frame count — direct or via ComfyMathExpression
    if (node.class_type === 'ComfyMathExpression') {
      if ('a' in node.inputs) node.inputs.a = frames;
    }
    if (node.inputs.frames !== undefined && !Array.isArray(node.inputs.frames)) {
      node.inputs.frames = frames;
    }
    if (node.inputs.frame_count !== undefined && !Array.isArray(node.inputs.frame_count)) {
      node.inputs.frame_count = frames;
    }
    // Image input
    if (node.class_type === 'LoadImage' && args.image_url) {
      node.inputs.image = args.image_url;
    }
    if (node.class_type === 'LoadImageFromURL' && args.image_url) {
      node.inputs.url = args.image_url;
    }
  }

  const promptId = await submitWorkflow(modified);
  const history = await pollForCompletion(promptId);
  const outputs = extractOutputs(history);

  return {
    prompt_id: promptId,
    status: 'completed',
    workflow: 'wan22_i2v',
    outputs,
    primary: outputs[0] || null
  };
}

async function handleGenerateAudio(args) {
  const base = loadWorkflow('ace_step_audio');
  const seed = (args.seed === undefined || args.seed === -1) ? randomSeed() : args.seed;
  const modified = JSON.parse(JSON.stringify(base));

  for (const node of Object.values(modified)) {
    if (!node.inputs) continue;
    // ACE-Step field names — note: timesignature has no underscore
    if (node.inputs.prompt !== undefined && !Array.isArray(node.inputs.prompt)) {
      node.inputs.prompt = args.prompt || '';
    }
    if (node.inputs.tags !== undefined && !Array.isArray(node.inputs.tags)) {
      node.inputs.tags = args.tags || '';
    }
    if (node.inputs.duration !== undefined && !Array.isArray(node.inputs.duration)) {
      node.inputs.duration = typeof node.inputs.duration === 'number'
        ? (args.duration || 30.0)
        : String(args.duration || 30.0);
    }
    if (node.inputs.timesignature !== undefined && !Array.isArray(node.inputs.timesignature)) {
      node.inputs.timesignature = args.timesignature || '4/4';
    }
    if (node.inputs.steps !== undefined && !Array.isArray(node.inputs.steps)) {
      node.inputs.steps = args.steps || 8;
    }
    if (node.inputs.cfg !== undefined && !Array.isArray(node.inputs.cfg)) {
      node.inputs.cfg = args.cfg || 4.0;
    }
    if (node.inputs.cfg_scale !== undefined && !Array.isArray(node.inputs.cfg_scale)) {
      node.inputs.cfg_scale = args.cfg || 4.0;
    }
    if (node.inputs.temperature !== undefined && !Array.isArray(node.inputs.temperature)) {
      node.inputs.temperature = args.temperature || 0.9;
    }
    // Seed — may be in a PrimitiveInt node or directly in sampler
    if (node.inputs.seed !== undefined && !Array.isArray(node.inputs.seed)) {
      node.inputs.seed = seed;
    }
    if (node.inputs.value !== undefined && node.class_type === 'PrimitiveInt' && !Array.isArray(node.inputs.value)) {
      node.inputs.value = seed;
    }
    // generate_audio_codes stays hardcoded true — do not override
  }

  const promptId = await submitWorkflow(modified);
  const history = await pollForCompletion(promptId);
  const outputs = extractOutputs(history);

  return {
    prompt_id: promptId,
    status: 'completed',
    workflow: 'ace_step_audio',
    outputs,
    primary: outputs[0] || null
  };
}

// ─── Tool Definitions ─────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'generate_image',
    description:
      'Generate an image using ComfyUI. ' +
      'Workflow "z_image_turbo" = AuraFlow fast (recommended default). ' +
      'Workflow "flux2_txt2img" = FLUX2 high quality. ' +
      'Returns filename and view_url — does NOT return image bytes.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt:          { type: 'string',  description: 'Text prompt describing the image' },
        negative_prompt: { type: 'string',  description: 'What to exclude', default: '' },
        workflow:        { type: 'string',  enum: ['z_image_turbo', 'flux2_txt2img'], default: 'z_image_turbo' },
        width:           { type: 'integer', default: 1024 },
        height:          { type: 'integer', default: 1024 },
        steps:           { type: 'integer', default: 8, description: '8 for turbo, 20 for flux2' },
        seed:            { type: 'integer', default: -1, description: '-1 = random' },
        cfg:             { type: 'number',  default: 4.0 }
      },
      required: ['prompt']
    }
  },
  {
    name: 'img_to_video',
    description:
      'Animate a still image into a video using Wan 2.2 I2V. ' +
      'Provide image as a ComfyUI view_url from a previous generate_image call. ' +
      'Returns filename and view_url.',
    inputSchema: {
      type: 'object',
      properties: {
        image_url:       { type: 'string',  description: 'ComfyUI view URL of the input image' },
        prompt:          { type: 'string',  description: 'Motion/scene description' },
        negative_prompt: { type: 'string',  default: '' },
        frames:          { type: 'integer', default: 81,   description: '81 ≈ 3s at 24fps' },
        turbo:           { type: 'boolean', default: true },
        seed:            { type: 'integer', default: -1 }
      },
      required: ['image_url', 'prompt']
    }
  },
  {
    name: 'generate_audio',
    description:
      'Generate music or audio using ACE-Step. ' +
      'Use dense caption style prompt under 512 chars. ' +
      'Add [inst] tag for instrumental. ' +
      'Returns filename and view_url.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt:        { type: 'string', description: 'Dense audio caption, under 512 chars. Use [inst] for instrumental.' },
        tags:          { type: 'string', description: '3-7 comma-separated genre/style tags' },
        duration:      { type: 'number', default: 30.0, description: 'Seconds' },
        steps:         { type: 'integer', default: 8 },
        cfg:           { type: 'number',  default: 4.0 },
        temperature:   { type: 'number',  default: 0.9 },
        timesignature: { type: 'string',  default: '4/4' },
        seed:          { type: 'integer', default: -1 }
      },
      required: ['prompt']
    }
  },
  {
    name: 'get_server_status',
    description: 'Check if ComfyUI at 100.113.112.17:8188 is reachable. Use before any generation to verify server is up.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_queue_status',
    description: 'Get current ComfyUI queue depth — how many jobs are running and pending.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_history',
    description: 'Get recent job history from ComfyUI.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', default: 10 }
      }
    }
  },
  {
    name: 'get_job_status',
    description: 'Check whether a specific job has completed and retrieve its output if so.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt_id: { type: 'string', description: 'prompt_id returned when job was submitted' }
      },
      required: ['prompt_id']
    }
  },
  {
    name: 'cancel_job',
    description: 'Cancel a queued job by prompt_id.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt_id: { type: 'string' }
      },
      required: ['prompt_id']
    }
  },
  {
    name: 'interrupt',
    description: 'Interrupt the currently running generation on ComfyUI immediately.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'clear_queue',
    description: 'Remove all pending jobs from the ComfyUI queue.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'list_models',
    description: 'List available models on ComfyUI — checkpoints, UNETs, VAEs, LoRAs, CLIP. Use to verify model names before updating workflow files.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['checkpoints', 'unet', 'vae', 'loras', 'clip', 'all'],
          default: 'all'
        }
      }
    }
  },
  {
    name: 'list_workflows',
    description: 'List all workflow templates available in this MCP, with file existence status.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_workflow',
    description: 'Retrieve a workflow template JSON by name.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Workflow name from list_workflows' }
      },
      required: ['name']
    }
  },
  {
    name: 'submit_raw_workflow',
    description:
      'Submit a custom ComfyUI API-format workflow object directly. ' +
      'The workflow parameter must be a JSON object, not a string.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow:              { type: 'object', description: 'ComfyUI API-format workflow as a JSON object' },
        wait_for_completion:   { type: 'boolean', default: true }
      },
      required: ['workflow']
    }
  },
  {
    name: 'get_output',
    description: 'Get output files from a completed job by prompt_id.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt_id: { type: 'string' }
      },
      required: ['prompt_id']
    }
  },
  {
    name: 'get_system_stats',
    description: 'Get GPU VRAM usage and system stats from ComfyUI (RTX 3090 on Z270).',
    inputSchema: { type: 'object', properties: {} }
  }
];

// ─── MCP Server ───────────────────────────────────────────────────────────────

const server = new Server(
  { name: 'comfyui-control-mcp', version: '3.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    let result;

    switch (name) {

      case 'generate_image': {
        result = await handleGenerateImage(args);
        break;
      }

      case 'img_to_video': {
        result = await handleImgToVideo(args);
        break;
      }

      case 'generate_audio': {
        result = await handleGenerateAudio(args);
        break;
      }

      case 'get_server_status': {
        try {
          const res = await fetch(`${COMFYUI_URL}/system_stats`, { signal: AbortSignal.timeout(5000) });
          if (!res.ok) {
            result = { reachable: false, url: COMFYUI_URL, error: `HTTP ${res.status}` };
          } else {
            const data = await res.json();
            result = { reachable: true, url: COMFYUI_URL, stats: data };
          }
        } catch (e) {
          result = { reachable: false, url: COMFYUI_URL, error: e.message };
        }
        break;
      }

      case 'get_queue_status': {
        const res = await fetch(`${COMFYUI_URL}/queue`);
        if (!res.ok) throw new Error(`Queue fetch failed: ${res.status}`);
        const data = await res.json();
        result = {
          running_count: (data.queue_running || []).length,
          pending_count: (data.queue_pending || []).length,
          running: data.queue_running || [],
          pending: data.queue_pending || []
        };
        break;
      }

      case 'get_history': {
        const limit = args.limit || 10;
        const res = await fetch(`${COMFYUI_URL}/history?max_items=${limit}`);
        if (!res.ok) throw new Error(`History fetch failed: ${res.status}`);
        const data = await res.json();
        result = {
          count: Object.keys(data).length,
          jobs: Object.entries(data).slice(0, limit).map(([id, entry]) => ({
            prompt_id: id,
            outputs: extractOutputs(entry)
          }))
        };
        break;
      }

      case 'get_job_status': {
        const res = await fetch(`${COMFYUI_URL}/history/${args.prompt_id}`);
        if (!res.ok) throw new Error(`History fetch failed: ${res.status}`);
        const data = await res.json();
        if (!data[args.prompt_id]) {
          result = { prompt_id: args.prompt_id, status: 'pending_or_not_found' };
        } else {
          const outputs = extractOutputs(data[args.prompt_id]);
          result = { prompt_id: args.prompt_id, status: 'completed', outputs };
        }
        break;
      }

      case 'cancel_job': {
        const res = await fetch(`${COMFYUI_URL}/queue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ delete: [args.prompt_id] })
        });
        result = { cancelled: res.ok, prompt_id: args.prompt_id };
        break;
      }

      case 'interrupt': {
        const res = await fetch(`${COMFYUI_URL}/interrupt`, { method: 'POST' });
        result = { interrupted: res.ok };
        break;
      }

      case 'clear_queue': {
        const qRes = await fetch(`${COMFYUI_URL}/queue`);
        const qData = await qRes.json();
        const pendingIds = (qData.queue_pending || []).map(item => item[1]).filter(Boolean);
        if (pendingIds.length === 0) {
          result = { cleared: 0, message: 'Queue was already empty' };
        } else {
          await fetch(`${COMFYUI_URL}/queue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ delete: pendingIds })
          });
          result = { cleared: pendingIds.length };
        }
        break;
      }

      case 'list_models': {
        const res = await fetch(`${COMFYUI_URL}/object_info`);
        if (!res.ok) throw new Error(`object_info fetch failed: ${res.status}`);
        const data = await res.json();
        const type = args.type || 'all';
        const models = {};
        if (type === 'all' || type === 'checkpoints') {
          models.checkpoints = data.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || [];
        }
        if (type === 'all' || type === 'unet') {
          models.unet = data.UNETLoader?.input?.required?.unet_name?.[0] || [];
        }
        if (type === 'all' || type === 'vae') {
          models.vae = data.VAELoader?.input?.required?.vae_name?.[0] || [];
        }
        if (type === 'all' || type === 'loras') {
          models.loras = data.LoraLoader?.input?.required?.lora_name?.[0] || [];
        }
        if (type === 'all' || type === 'clip') {
          models.clip = data.CLIPLoader?.input?.required?.clip_name?.[0] || [];
        }
        result = { models };
        break;
      }

      case 'list_workflows': {
        result = {
          workflows: Object.entries(WORKFLOW_REGISTRY).map(([wfName, info]) => ({
            name: wfName,
            description: info.description,
            type: info.type,
            file_exists: existsSync(join(__dirname, 'workflows', `${wfName}.json`))
          }))
        };
        break;
      }

      case 'get_workflow': {
        if (!WORKFLOW_REGISTRY[args.name]) {
          throw new Error(`Unknown workflow "${args.name}". Available: ${Object.keys(WORKFLOW_REGISTRY).join(', ')}`);
        }
        const wf = loadWorkflow(args.name);
        result = { name: args.name, info: WORKFLOW_REGISTRY[args.name], workflow: wf };
        break;
      }

      case 'submit_raw_workflow': {
        let wf = args.workflow;
        if (typeof wf === 'string') wf = JSON.parse(wf); // safety net
        const waitForCompletion = args.wait_for_completion !== false;
        const promptId = await submitWorkflow(wf);
        if (waitForCompletion) {
          const history = await pollForCompletion(promptId);
          const outputs = extractOutputs(history);
          result = { prompt_id: promptId, status: 'completed', outputs };
        } else {
          result = { prompt_id: promptId, status: 'queued' };
        }
        break;
      }

      case 'get_output': {
        const res = await fetch(`${COMFYUI_URL}/history/${args.prompt_id}`);
        if (!res.ok) throw new Error(`History fetch failed: ${res.status}`);
        const data = await res.json();
        if (!data[args.prompt_id]) {
          result = { prompt_id: args.prompt_id, status: 'not_found_in_history' };
        } else {
          result = { prompt_id: args.prompt_id, outputs: extractOutputs(data[args.prompt_id]) };
        }
        break;
      }

      case 'get_system_stats': {
        const res = await fetch(`${COMFYUI_URL}/system_stats`);
        if (!res.ok) throw new Error(`system_stats fetch failed: ${res.status}`);
        result = await res.json();
        break;
      }

      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
    };

  } catch (error) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ error: error.message, tool: name }, null, 2)
      }],
      isError: true
    };
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
