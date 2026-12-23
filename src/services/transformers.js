import os from 'os';
import path from 'path';

/**
 * Lazy loader for @huggingface/transformers.
 *
 * Importing transformers (and onnxruntime) costs ~1.5 s and hundreds of MB, so it is only loaded
 * the first time a model is actually needed. `vidilearn --help`, list/stats commands and MCP
 * handshakes no longer pay for it.
 *
 * Models are cached in ~/.cache/vidilearn/models (override: VIDILEARN_MODEL_CACHE) instead of
 * inside node_modules, which is read-only for global installs and wiped on reinstall.
 */
let transformersPromise = null;

export function getModelCacheDir() {
  return process.env.VIDILEARN_MODEL_CACHE || path.join(os.homedir(), '.cache', 'vidilearn', 'models');
}

export async function loadTransformers() {
  if (!transformersPromise) {
    transformersPromise = import('@huggingface/transformers').then((mod) => {
      mod.env.cacheDir = getModelCacheDir();
      if (process.env.HF_HUB_OFFLINE === '1' || process.env.VIDILEARN_OFFLINE === '1') {
        mod.env.allowRemoteModels = false;
      }
      return mod;
    }).catch((err) => {
      transformersPromise = null;
      throw err;
    });
  }
  return transformersPromise;
}

export async function loadPipeline(task, model, options = {}) {
  const { pipeline } = await loadTransformers();
  return pipeline(task, model, { dtype: 'fp32', ...options });
}

/** Debug logging that never touches stdout (stdout is the MCP JSON-RPC channel). */
export function debugLog(obj) {
  if (process.env.VIDILEARN_DEBUG && process.env.VIDILEARN_DEBUG !== '0' && process.env.VIDILEARN_DEBUG !== 'false') {
    process.stderr.write(JSON.stringify(obj) + '\n');
  }
}
