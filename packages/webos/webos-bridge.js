/* eslint-disable */
/**
 * Lightweight, zero-dependency, MIT-licensed LG webOS (4-24) bridge.
 * Exposes standard `window.webOS` helpers backed by native LG `PalmSystem` and
 * `PalmServiceBridge` when running on an LG Smart TV, while staying 100% inert
 * and non-fatal on desktop/mobile browsers or simulators.
 *
 * Strictly ES5 / Chrome 53+ safe (webOS 4 through webOS 24).
 */
(function (root) {
  'use strict';
  if (!root || typeof root !== 'object') return;
  var ua = '';
  try { ua = (root.navigator && root.navigator.userAgent) || ''; } catch (e) {}
  var sys = root.webOSSystem || root.PalmSystem;
  var isWebOsRuntime = Boolean(sys || root.WebOSServiceBridge || root.PalmServiceBridge || root.webOSServiceBridge || /Web0S|webOS/i.test(ua));
  if (!isWebOsRuntime) return;

  var webOS = root.webOS && typeof root.webOS === 'object' ? root.webOS : {};
  root.webOS = webOS;

  if (!webOS.platform || typeof webOS.platform !== 'object') {
    webOS.platform = { tv: true };
  }

  if (typeof webOS.platformBack !== 'function') {
    webOS.platformBack = function () {
      try {
        if (sys && typeof sys.platformBack === 'function') {
          sys.platformBack();
          return;
        }
      } catch (e) {}
      try {
        if (typeof root.close === 'function') root.close();
      } catch (e2) {}
    };
  }

  if (typeof webOS.fetchAppId !== 'function') {
    webOS.fetchAppId = function () {
      try {
        if (sys && typeof sys.identifier === 'string' && sys.identifier) {
          return sys.identifier.split(' ')[0];
        }
      } catch (e) {}
      return 'app.easyplay.tv';
    };
  }

  if (!webOS.service || typeof webOS.service.request !== 'function') {
    webOS.service = {
      request: function (uri, options) {
        var opts = options && typeof options === 'object' ? options : {};
        var base = String(uri || '').replace(/\/+$/, '');
        var method = opts.method ? String(opts.method).replace(/^\/+/, '') : '';
        var fullUri = method ? base + '/' + method : base;
        var params = {};
        if (opts.parameters && typeof opts.parameters === 'object') {
          for (var k in opts.parameters) {
            if (Object.prototype.hasOwnProperty.call(opts.parameters, k)) {
              params[k] = opts.parameters[k];
            }
          }
        }
        var subscribe = Boolean(opts.subscribe || params.subscribe);
        if (subscribe) params.subscribe = true;

        var cancelled = false;
        var bridge = null;
        var handle = {
          uri: fullUri,
          cancel: function () {
            cancelled = true;
            if (bridge && typeof bridge.cancel === 'function') {
              try { bridge.cancel(); } catch (e) {}
            }
            bridge = null;
          }
        };

        var BridgeCtor = root.WebOSServiceBridge || root.PalmServiceBridge || root.webOSServiceBridge;
        if (typeof BridgeCtor !== 'function') {
          setTimeout(function () {
            if (cancelled) return;
            var err = { returnValue: false, errorCode: -1, errorText: 'PalmServiceBridge unavailable' };
            try { if (typeof opts.onFailure === 'function') opts.onFailure(err); } catch (e) {}
            try { if (typeof opts.onComplete === 'function') opts.onComplete(err); } catch (e2) {}
          }, 0);
          return handle;
        }

        try {
          bridge = new BridgeCtor();
          bridge.onservicecallback = function (msg) {
            if (cancelled) return;
            var res;
            try {
              res = typeof msg === 'string' ? JSON.parse(msg) : msg;
            } catch (e) {
              res = { returnValue: false, errorCode: -2, errorText: 'Invalid JSON response' };
            }
            if (!res || typeof res !== 'object') {
              res = { returnValue: false, errorCode: -2, errorText: 'Empty response' };
            }
            var ok = res.returnValue !== false && !res.errorCode;
            try {
              if (ok && typeof opts.onSuccess === 'function') opts.onSuccess(res);
              else if (!ok && typeof opts.onFailure === 'function') opts.onFailure(res);
            } catch (cbErr) {}
            try {
              if (typeof opts.onComplete === 'function') opts.onComplete(res);
            } catch (cbErr2) {}
            if (!subscribe) handle.cancel();
          };
          bridge.call(fullUri, JSON.stringify(params));
        } catch (callErr) {
          setTimeout(function () {
            if (cancelled) return;
            var err = { returnValue: false, errorCode: -3, errorText: String(callErr && callErr.message ? callErr.message : callErr) };
            try { if (typeof opts.onFailure === 'function') opts.onFailure(err); } catch (e) {}
            try { if (typeof opts.onComplete === 'function') opts.onComplete(err); } catch (e2) {}
          }, 0);
        }
        return handle;
      }
    };
  }

  if (typeof webOS.deviceInfo !== 'function') {
    var cachedDeviceInfo = null;
    webOS.deviceInfo = function (callback) {
      if (typeof callback !== 'function') return;
      if (cachedDeviceInfo) {
        callback(cachedDeviceInfo);
        return;
      }
      var info = {};
      try {
        if (sys && typeof sys.deviceInfo === 'string' && sys.deviceInfo) {
          var parsed = JSON.parse(sys.deviceInfo);
          if (parsed && typeof parsed === 'object') info = parsed;
        }
      } catch (e) {}

      if (!info.screenWidth && root.screen) info.screenWidth = root.screen.width || 1920;
      if (!info.screenHeight && root.screen) info.screenHeight = root.screen.height || 1080;

      if (typeof info.uhd === 'boolean' && (typeof info.hdr10 === 'boolean' || typeof info.dolbyVision === 'boolean')) {
        cachedDeviceInfo = info;
        callback(info);
        return;
      }

      if (typeof root.WebOSServiceBridge !== 'function' && typeof root.PalmServiceBridge !== 'function' && typeof root.webOSServiceBridge !== 'function') {
        if (typeof info.uhd !== 'boolean') info.uhd = Number(info.screenWidth) >= 3840 || Number(info.screenHeight) >= 2160;
        cachedDeviceInfo = info;
        callback(info);
        return;
      }

      webOS.service.request('luna://com.webos.service.config', {
        method: 'getConfigs',
        parameters: {
          configNames: [
            'tv.model.modelname',
            'tv.nyx.firmwareVersion',
            'tv.hw.panelResolution',
            'tv.config.supportHDR',
            'tv.config.supportDolbyHDRContents'
          ]
        },
        onSuccess: function (res) {
          var cfg = (res && res.configs) || {};
          if (cfg['tv.model.modelname'] && !info.modelName) info.modelName = cfg['tv.model.modelname'];
          if (cfg['tv.nyx.firmwareVersion'] && !info.version) info.version = cfg['tv.nyx.firmwareVersion'];
          var panel = String(cfg['tv.hw.panelResolution'] || '').toUpperCase();
          if (panel === 'UD' || panel === 'UHD' || panel === '8K') info.uhd = true;
          else if (typeof info.uhd !== 'boolean') info.uhd = Number(info.screenWidth) >= 3840 || Number(info.screenHeight) >= 2160;
          if (cfg['tv.config.supportHDR'] === true || cfg['tv.config.supportHDR'] === 'true') info.hdr10 = true;
          if (cfg['tv.config.supportDolbyHDRContents'] === true || cfg['tv.config.supportDolbyHDRContents'] === 'true') info.dolbyVision = true;
          cachedDeviceInfo = info;
          callback(info);
        },
        onFailure: function () {
          if (typeof info.uhd !== 'boolean') info.uhd = Number(info.screenWidth) >= 3840 || Number(info.screenHeight) >= 2160;
          cachedDeviceInfo = info;
          callback(info);
        }
      });
    };
  }
})(typeof window !== 'undefined' ? window : this);
