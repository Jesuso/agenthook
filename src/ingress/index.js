// Ingress registry — the second blind axis (see docs/agenthook-v2.md). A tracker
// answers "where does work come from"; an ingress answers "how is the receiver
// reachable from the internet". The engine calls up()/down() and reads the
// ephemeral flag to decide whether to scrub stale webhooks on boot.
import { createNgrokIngress } from "./ngrok.js";
import { createManualIngress } from "./manual.js";
import { createCloudflaredIngress } from "./cloudflared.js";
import { createTailscaleIngress } from "./tailscale.js";

/** @type {Record<string, import('../types/ingress.js').IngressFactory>} */
export const INGRESS = {
  ngrok: createNgrokIngress,
  cloudflared: createCloudflaredIngress,
  tailscale: createTailscaleIngress,
  manual: createManualIngress,
  hosted: createManualIngress, // alias: a static, externally-managed URL
};

/**
 * @param {import('../types/config.js').Config} cfg
 * @param {Parameters<import('../types/ingress.js').IngressFactory>[1]} [opts]
 * @returns {import('../types/ingress.js').Ingress}
 */
export function createIngress(cfg, opts) {
  const type = cfg.ingress?.type || "manual";
  const factory = INGRESS[type];
  if (!factory) throw new Error(`unknown ingress "${type}". Known: ${Object.keys(INGRESS).join(", ")}`);
  return factory(cfg, opts);
}
