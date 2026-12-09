export const SEMANTIC_BACKEND_MODES = Object.freeze(['auto', 'wasm', 'webgpu', 'webgpu-fp16']);

export function normalizeBackendMode(value) {
  const mode = String(value || 'auto').toLowerCase();
  return mode === 'webgpu-fp16' || SEMANTIC_BACKEND_MODES.includes(mode) ? mode : 'auto';
}

export function adapterDetails(adapter) {
  const info = adapter?.info || {};
  const description = String(info.description || '').trim();
  const vendor = String(info.vendor || '').trim();
  const architecture = String(info.architecture || '').trim();
  const device = String(info.device || '').trim();
  const isFallback = adapter?.isFallbackAdapter === true
    || /swiftshader|software|fallback/u.test(`${description} ${vendor} ${architecture} ${device}`);
  return {
    available: Boolean(adapter),
    isFallback,
    hardwareClaim: isFallback ? 'fallback/software adapter; hardware speed not claimed' : 'hardware identity not verified; speed not claimed',
    description,
    vendor,
    architecture,
    device,
    features: adapter ? [...(adapter.features || [])].sort() : [],
  };
}

export async function probeWebGPU(scope = globalThis) {
  const gpu = scope?.navigator?.gpu;
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return { available: false, reason: 'WebGPU is not available in this worker' };
  }
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return { available: false, reason: 'WebGPU did not provide an adapter' };
    return { available: true, adapter, details: adapterDetails(adapter) };
  } catch (error) {
    return { available: false, reason: `WebGPU adapter probe failed: ${error?.message || error}` };
  }
}

export function backendLabel(backend) {
  if (backend === 'webgpu') return 'WebGPU';
  return 'WASM CPU';
}
