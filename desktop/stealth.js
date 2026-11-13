(function () {
  'use strict';

  try {
    if (window[Symbol.for('grokbot.stealth')]) return;
    Object.defineProperty(window, Symbol.for('grokbot.stealth'), { value: true });
  } catch (e) {
    return;
  }

  var masked = new WeakMap();
  var origToString = Function.prototype.toString;

  function mask(fn, name) {
    masked.set(fn, 'function ' + name + '() { [native code] }');
    try {
      Object.defineProperty(fn, 'name', { value: name, configurable: true });
    } catch (e) {}
    return fn;
  }

  try {
    function toString() {
      var m = masked.get(this);
      if (m !== undefined) return m;
      return origToString.call(this);
    }
    Function.prototype.toString = mask(toString, 'toString');
  } catch (e) {}

  try {
    if (navigator.webdriver === true) {
      var wd = { get webdriver() { return false; } };
      Object.defineProperty(Navigator.prototype, 'webdriver', {
        get: mask(Object.getOwnPropertyDescriptor(wd, 'webdriver').get, 'get webdriver'),
        configurable: true,
      });
    }
  } catch (e) {}

  try {
    var langs = Object.freeze(['en-US', 'en']);
    var lang = {
      get languages() { return langs; },
      get language() { return 'en-US'; },
    };
    Object.defineProperty(Navigator.prototype, 'languages', {
      get: mask(Object.getOwnPropertyDescriptor(lang, 'languages').get, 'get languages'),
      configurable: true,
    });
    Object.defineProperty(Navigator.prototype, 'language', {
      get: mask(Object.getOwnPropertyDescriptor(lang, 'language').get, 'get language'),
      configurable: true,
    });
  } catch (e) {}

  try {
    var hc = { get hardwareConcurrency() { return 8; } };
    Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', {
      get: mask(Object.getOwnPropertyDescriptor(hc, 'hardwareConcurrency').get, 'get hardwareConcurrency'),
      configurable: true,
    });
  } catch (e) {}

  try {
    if (window.isSecureContext) {
      var dm = { get deviceMemory() { return 8; } };
      Object.defineProperty(Navigator.prototype, 'deviceMemory', {
        get: mask(Object.getOwnPropertyDescriptor(dm, 'deviceMemory').get, 'get deviceMemory'),
        configurable: true,
      });
    }
  } catch (e) {}

  function wrapGL(proto) {
    var orig = proto.getParameter;
    function getParameter(p) {
      var r = Reflect.apply(orig, this, [p]);
      if (p === 37445) {
        if (typeof r === 'string' && (r.indexOf('SwiftShader') !== -1 || r.indexOf('llvmpipe') !== -1 || r === 'Google Inc. (Google)')) {
          return 'Google Inc. (NVIDIA Corporation)';
        }
      } else if (p === 37446) {
        if (typeof r === 'string' && (r.indexOf('SwiftShader') !== -1 || r.indexOf('llvmpipe') !== -1)) {
          return 'ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1650/PCIe/SSE2, OpenGL 4.5.0)';
        }
      }
      return r;
    }
    proto.getParameter = mask(getParameter, 'getParameter');
  }

  try {
    if (typeof WebGLRenderingContext !== 'undefined') wrapGL(WebGLRenderingContext.prototype);
  } catch (e) {}

  try {
    if (typeof WebGL2RenderingContext !== 'undefined') wrapGL(WebGL2RenderingContext.prototype);
  } catch (e) {}

  try {
    if (typeof Permissions !== 'undefined' && typeof PermissionStatus !== 'undefined' && typeof Notification !== 'undefined') {
      var origQuery = Permissions.prototype.query;
      function query(desc) {
        if (desc && desc.name === 'notifications') {
          var p = Notification.permission;
          var state = p === 'default' ? 'prompt' : (p === 'granted' ? 'granted' : 'denied');
          var status = Object.create(PermissionStatus.prototype);
          status.state = state;
          status.onchange = null;
          return Promise.resolve(status);
        }
        return Reflect.apply(origQuery, this, [desc]);
      }
      Permissions.prototype.query = mask(query, 'query');
    }
  } catch (e) {}
})();
