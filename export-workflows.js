#!/usr/bin/env node
/**
 * export-workflows.js
 *
 * Run this script on Z270 (or from any machine that can reach ComfyUI)
 * to verify the server is reachable and list available models.
 *
 * Workflow JSON files must be exported manually from ComfyUI's web UI:
 *   1. Open http://100.113.112.17:8188 in a browser
 *   2. Load each workflow
 *   3. Click the menu (top-right) → "Save (API Format)"
 *   4. Save as:
 *      - z_image_turbo.json
 *      - flux2_txt2img.json
 *      - ace_step_audio.json
 *      - wan22_i2v.json
 *   5. Place files in: ~/.hermes/mcps/comfyui-control-mcp/workflows/
 *
 * This script verifies the server is reachable and shows what models are installed.
 */

const COMFYUI_URL = process.env.COMFYUI_URL || 'http://100.113.112.17:8188';

async function main() {
  console.log(`\nChecking ComfyUI at ${COMFYUI_URL}...\n`);

  // Check server status
  try {
    const res = await fetch(`${COMFYUI_URL}/system_stats`);
    if (!res.ok) {
      console.error(`ERROR: Server returned ${res.status}`);
      process.exit(1);
    }
    const stats = await res.json();
    console.log('✅ Server reachable');
    if (stats.system) {
      console.log(`   OS: ${stats.system.os}`);
      console.log(`   Python: ${stats.system.python_version}`);
    }
    if (stats.devices) {
      for (const dev of stats.devices) {
        const vramFree = (dev.vram_free / 1024 / 1024 / 1024).toFixed(1);
        const vramTotal = (dev.vram_total / 1024 / 1024 / 1024).toFixed(1);
        console.log(`   GPU: ${dev.name} — VRAM ${vramFree}GB free / ${vramTotal}GB total`);
      }
    }
  } catch (e) {
    console.error(`ERROR: Cannot reach ${COMFYUI_URL}: ${e.message}`);
    process.exit(1);
  }

  // List models
  console.log('\nAvailable models:\n');
  try {
    const res = await fetch(`${COMFYUI_URL}/object_info`);
    const data = await res.json();

    const sections = {
      'Checkpoints': data.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || [],
      'UNETs':       data.UNETLoader?.input?.required?.unet_name?.[0] || [],
      'VAEs':        data.VAELoader?.input?.required?.vae_name?.[0] || [],
      'LoRAs':       data.LoraLoader?.input?.required?.lora_name?.[0] || [],
      'CLIP':        data.CLIPLoader?.input?.required?.clip_name?.[0] || [],
    };

    for (const [section, models] of Object.entries(sections)) {
      if (models.length > 0) {
        console.log(`${section}:`);
        for (const m of models) console.log(`  - ${m}`);
      }
    }
  } catch (e) {
    console.error(`Could not fetch model list: ${e.message}`);
  }

  console.log('\n─────────────────────────────────────────────────');
  console.log('NEXT STEPS:');
  console.log('1. Open http://100.113.112.17:8188 in a browser');
  console.log('2. Load each of your 4 workflows');
  console.log('3. For each: menu → Save (API Format)');
  console.log('4. Name them: z_image_turbo.json, flux2_txt2img.json,');
  console.log('              ace_step_audio.json, wan22_i2v.json');
  console.log('5. Copy to: ~/.hermes/mcps/comfyui-control-mcp/workflows/');
  console.log('─────────────────────────────────────────────────\n');
}

main();
