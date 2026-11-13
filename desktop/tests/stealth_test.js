'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'stealth.js'), 'utf8');

function makeCtx(opts) {
  const o = Object.assign({
    secure: true,
    webdriver: true,
    gl2: true,
    perms: true,
    notification: true,
  }, opts || {});

  const ctx = vm.createContext({});
  ctx.window = ctx;
  ctx.isSecureContext = o.secure;

  class Navigator {}
  Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => o.webdriver, configurable: true });
  Object.defineProperty(Navigator.prototype, 'languages', { get: () => [], configurable: true });
  Object.defineProperty(Navigator.prototype, 'language', { get: () => 'de', configurable: true });
  Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => 64, configurable: true });
  Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => 1, configurable: true });
  ctx.Navigator = Navigator;
  ctx.navigator = Object.create(Navigator.prototype);

  const gl = { vendor: 'Google Inc. (Google)', renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))' };
  class WebGLRenderingContext {}
  WebGLRenderingContext.prototype.getParameter = function (p) {
    if (p === 37445) return gl.vendor;
    if (p === 37446) return gl.renderer;
    return 'x';
  };
  ctx.WebGLRenderingContext = WebGLRenderingContext;
  ctx.__gl = gl;

  if (o.gl2) {
    class WebGL2RenderingContext {}
    WebGL2RenderingContext.prototype.getParameter = WebGLRenderingContext.prototype.getParameter;
    ctx.WebGL2RenderingContext = WebGL2RenderingContext;
  }

  if (o.perms) {
    class PermissionStatus {}
    class Permissions {}
    Permissions.prototype.query = function () { return Promise.resolve({ state: 'denied' }); };
    ctx.PermissionStatus = PermissionStatus;
    ctx.Permissions = Permissions;
    ctx.navigator.permissions = Object.create(Permissions.prototype);
  }

  if (o.notification) {
    ctx.Notification = { permission: 'default' };
  }

  return ctx;
}

test('webdriver false when originally true', () => {
  const ctx = makeCtx();
  vm.runInContext(SRC, ctx);
  assert.equal(ctx.navigator.webdriver, false);
});

test('webdriver untouched when already false', () => {
  const ctx = makeCtx({ webdriver: false });
  const before = Object.getOwnPropertyDescriptor(ctx.Navigator.prototype, 'webdriver').get;
  vm.runInContext(SRC, ctx);
  const after = Object.getOwnPropertyDescriptor(ctx.Navigator.prototype, 'webdriver').get;
  assert.equal(before, after);
});

test('languages, language, hardwareConcurrency, deviceMemory', () => {
  const ctx = makeCtx();
  vm.runInContext(SRC, ctx);
  assert.deepEqual(Array.from(ctx.navigator.languages), ['en-US', 'en']);
  assert.equal(ctx.navigator.languages, ctx.navigator.languages);
  assert.equal(ctx.navigator.language, 'en-US');
  assert.equal(ctx.navigator.hardwareConcurrency, 8);
  assert.equal(ctx.navigator.deviceMemory, 8);
});

test('deviceMemory untouched in insecure context', () => {
  const ctx = makeCtx({ secure: false });
  vm.runInContext(SRC, ctx);
  assert.equal('deviceMemory' in ctx.navigator, true);
  assert.equal(ctx.navigator.deviceMemory, 1);
});

test('webgl renderer strings patched', () => {
  const ctx = makeCtx();
  vm.runInContext(SRC, ctx);
  const gl = new ctx.WebGLRenderingContext();
  assert.equal(gl.getParameter(37445), 'Google Inc. (NVIDIA Corporation)');
  assert.equal(gl.getParameter(37446), 'ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1650/PCIe/SSE2, OpenGL 4.5.0)');
  assert.equal(gl.getParameter(1), 'x');
});

test('webgl non-software renderer passes through', () => {
  const ctx = makeCtx();
  vm.runInContext(SRC, ctx);
  ctx.__gl.renderer = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)';
  const gl = new ctx.WebGLRenderingContext();
  assert.equal(gl.getParameter(37446), 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)');
});

test('permissions notifications patched', async () => {
  const ctx = makeCtx();
  vm.runInContext(SRC, ctx);
  const notif = await ctx.navigator.permissions.query({ name: 'notifications' });
  assert.equal(notif.state, 'prompt');
  const other = await ctx.navigator.permissions.query({ name: 'geolocation' });
  assert.equal(other.state, 'denied');
});

test('patched functions report native toString', () => {
  const ctx = makeCtx();
  vm.runInContext(SRC, ctx);
  const a = vm.runInContext("Function.prototype.toString.call(WebGLRenderingContext.prototype.getParameter)", ctx);
  assert.equal(a, 'function getParameter() { [native code] }');
  const b = vm.runInContext("Function.prototype.toString.call(Function.prototype.toString)", ctx);
  assert.equal(b, 'function toString() { [native code] }');
  const noProto = vm.runInContext(
    "Object.getOwnPropertyDescriptor(Navigator.prototype,'webdriver').get.hasOwnProperty('prototype')",
    ctx
  );
  assert.equal(noProto, false);
});

test('second run is a no-op', () => {
  const ctx = makeCtx();
  vm.runInContext(SRC, ctx);
  const first = ctx.WebGLRenderingContext.prototype.getParameter;
  vm.runInContext(SRC, ctx);
  assert.equal(ctx.WebGLRenderingContext.prototype.getParameter, first);
});

test('missing WebGL2, Permissions, Notification does not throw', () => {
  const ctx = makeCtx({ gl2: false, perms: false, notification: false });
  vm.runInContext(SRC, ctx);
  assert.equal(ctx.navigator.webdriver, false);
});
