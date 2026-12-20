/* 第二皮肤动效控制（经典 ES5 脚本，零 type="module" / 零 import() / 兼容 Chrome 55+ Android TV 浏览器） */
(function () {
  'use strict';

  var VARIANTS = [
    { key: 'tide', name: '蓝色水光' },
    { key: 'aurora', name: '青紫极光' },
    { key: 'gold', name: '暖金流光' },
    { key: 'violet', name: '紫蓝光幕' }
  ];

  var stage = document.getElementById('stage');
  var popup = document.getElementById('pop');
  if (!stage || !popup) return;

  var canvas = document.createElement('canvas');
  canvas.className = 'reference-shader';
  canvas.setAttribute('aria-hidden', 'true');
  stage.insertBefore(canvas, stage.firstChild);

  var celebrationLayer = document.createElement('div');
  celebrationLayer.className = 'reference-celebration';
  celebrationLayer.setAttribute('aria-hidden', 'true');
  popup.insertBefore(celebrationLayer, popup.firstChild);

  var active = false;
  var index = -1;
  var state = 'idle';
  var previousCelebration = -1;
  var celebrationModes = ['rings', 'ribbons', 'halo'];
  var reduceMotion = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  function getQueryParam(name) {
    var search = String(window.location.search || '');
    if (search.charAt(0) === '?') search = search.slice(1);
    if (!search) return '';
    var pairs = search.split('&');
    for (var i = 0; i < pairs.length; i++) {
      var eq = pairs[i].indexOf('=');
      var k = eq >= 0 ? pairs[i].slice(0, eq) : pairs[i];
      if (decodeURIComponent(k) === name) {
        return eq >= 0 ? decodeURIComponent(pairs[i].slice(eq + 1).replace(/\+/g, ' ')) : '';
      }
    }
    return '';
  }

  var shaderEnabled = getQueryParam('shader') !== '0';

  function syncShaderUi() {
    document.body.setAttribute('data-shader-enabled', shaderEnabled ? '1' : '0');
    var btn = document.getElementById('shaderToggle');
    if (btn) {
      btn.textContent = shaderEnabled ? '✨ 动效：开' : '✨ 动效：关';
      btn.setAttribute('aria-pressed', shaderEnabled ? 'true' : 'false');
    }
  }

  function stop() {
    canvas.classList.remove('ready');
    state = 'idle';
  }

  function start(indexToPlay) {
    stop();
    var variant = VARIANTS[indexToPlay] || VARIANTS[0];
    document.body.setAttribute('data-motion-variant', variant.key);
    canvas.setAttribute('data-variant', variant.key);
    state = (!active || !shaderEnabled || document.hidden || reduceMotion.matches) ? 'idle' : 'css';
    return Promise.resolve();
  }

  function chooseNext() {
    if (!active || popup.classList.contains('show')) return Promise.resolve();
    var next = Math.floor(Math.random() * (VARIANTS.length - 1));
    if (index >= 0 && next >= index) next++;
    index = next;
    return start(index);
  }

  function onSkin(next) {
    active = next === 'modern';
    if (!active) {
      stop();
      return Promise.resolve();
    }
    return chooseNext();
  }

  var popupObserver = null;
  if (typeof window.MutationObserver === 'function') {
    popupObserver = new window.MutationObserver(function () {
      if (!popup.classList.contains('show') &&
          (popup.classList.contains('motion-rings') || popup.classList.contains('motion-ribbons') || popup.classList.contains('motion-halo'))) {
        popup.classList.remove('motion-rings', 'motion-ribbons', 'motion-halo');
      }
    });
    popupObserver.observe(popup, { attributes: true, attributeFilter: ['class'] });

    var popAmt = document.getElementById('popAmt');
    if (popAmt) {
      new window.MutationObserver(function () {
        if (!active || !popup.classList.contains('show')) return;
        var next = Math.floor(Math.random() * (celebrationModes.length - 1));
        if (previousCelebration >= 0 && next >= previousCelebration) next++;
        previousCelebration = next;
        popup.classList.remove('motion-rings', 'motion-ribbons', 'motion-halo');
        popup.classList.add('motion-' + celebrationModes[next]);
      }).observe(popAmt, { childList: true, subtree: true });
    }
  }

  document.addEventListener('visibilitychange', function () {
    if (!active) return;
    if (!document.hidden && index >= 0 && shaderEnabled) start(index);
  });

  function onReduceMotionChange() {
    if (!active || index < 0) return;
    if (reduceMotion.matches) {
      stop();
      state = 'idle';
    } else {
      start(index);
    }
  }
  if (reduceMotion) {
    if (typeof reduceMotion.addEventListener === 'function') {
      reduceMotion.addEventListener('change', onReduceMotionChange);
    } else if (typeof reduceMotion.addListener === 'function') {
      reduceMotion.addListener(onReduceMotionChange);
    }
  }

  var rotationTimer = setInterval(function () {
    if (active && !document.hidden && !popup.classList.contains('show')) chooseNext();
  }, 4 * 60 * 1000);

  window.addEventListener('pagehide', function () {
    clearInterval(rotationTimer);
    if (popupObserver) popupObserver.disconnect();
    stop();
  });

  function setEnabled(next) {
    shaderEnabled = Boolean(next);
    syncShaderUi();
    if (!shaderEnabled) {
      stop();
      return Promise.resolve();
    }
    if (active) {
      return index >= 0 ? start(index) : chooseNext();
    }
    return Promise.resolve();
  }

  var shaderBtn = document.getElementById('shaderToggle');
  if (shaderBtn) {
    shaderBtn.addEventListener('click', function () {
      setEnabled(!shaderEnabled);
    });
  }
  syncShaderUi();

  window.DASHBOARD_SHADERS = {
    onSkin: onSkin,
    next: chooseNext,
    setEnabled: setEnabled,
    isEnabled: function () { return shaderEnabled; },
    toggle: function () { return setEnabled(!shaderEnabled); },
    setVariant: function (key) {
      var next = -1;
      for (var i = 0; i < VARIANTS.length; i++) {
        if (VARIANTS[i].key === key) { next = i; break; }
      }
      if (!active || next < 0) return Promise.resolve();
      index = next;
      return start(index);
    },
    getStatus: function () {
      var cur = index >= 0 && VARIANTS[index] ? VARIANTS[index] : null;
      return {
        skin: active ? 'modern' : 'legacy',
        enabled: shaderEnabled,
        variant: cur ? cur.key : null,
        name: cur ? cur.name : null,
        state: state,
        ready: canvas.classList.contains('ready'),
        canvas: [canvas.width, canvas.height],
        celebration: previousCelebration >= 0 ? celebrationModes[previousCelebration] : null,
        source: 'css'
      };
    }
  };

  if (window.DASHBOARD_SKINS && typeof window.DASHBOARD_SKINS.getSkin === 'function') {
    onSkin(window.DASHBOARD_SKINS.getSkin());
  }
})();
