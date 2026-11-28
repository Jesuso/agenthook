import "./_setup.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createManualIngress } from "../src/ingress/manual.js";

test("checks(): fails without ingress.url, with a note naming the configured type", () => {
  const manual = createManualIngress(/** @type {any} */ ({ port: 4124, ingress: { type: "manual" } }));
  assert.deepEqual(manual.checks(), [{ ok: false, label: "ingress.url set (manual)", note: "missing", manual: "set ingress.url in the config" }]);
  const hosted = createManualIngress(/** @type {any} */ ({ port: 4124, ingress: { type: "hosted" } }));
  assert.equal(hosted.checks()[0].label, "ingress.url set (hosted)");
});

test("checks(): ok once ingress.url is set", () => {
  const manual = createManualIngress(/** @type {any} */ ({ port: 4124, ingress: { type: "manual", url: "https://hook.example.com" } }));
  assert.deepEqual(manual.checks(), [{ ok: true, label: "ingress.url set (manual)", note: "https://hook.example.com", manual: "set ingress.url in the config" }]);
});
