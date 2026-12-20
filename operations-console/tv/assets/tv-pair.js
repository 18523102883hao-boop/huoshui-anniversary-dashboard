/* 办公室电视大屏一次性配对页逻辑（严格 ES5，兼容 Chrome 55+ Android TV 浏览器，零内联脚本） */
(function () {
  'use strict';

  var pathname = String(window.location.pathname || '');
  var MOUNT_BASE = pathname.indexOf('/assessment/') === 0 ? '/assessment' : '';
  var API_PAIR = MOUNT_BASE + '/api/tv/pair';
  var TV_HOME = MOUNT_BASE + '/tv/';

  var form = document.getElementById('pairForm');
  var input = document.getElementById('pairCode');
  var submit = document.getElementById('pairSubmit');
  var msg = document.getElementById('pairMessage');

  if (!form || !input || !submit || !msg) return;

  function setMsg(text, ok) {
    msg.textContent = text || '';
    msg.className = ok ? 'pair-msg ok' : 'pair-msg';
  }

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

  function postJsonWithTimeout(url, payload, timeoutMs, cb) {
    var settled = false;
    var timer = null;

    function done(err, status, body) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cb(err, status, body);
    }

    if (typeof window.fetch === 'function') {
      var controller = typeof window.AbortController === 'function' ? new window.AbortController() : null;
      timer = setTimeout(function () {
        if (controller) {
          try { controller.abort(); } catch (e) {}
        }
        done(new Error('请求超时'), 0, null);
      }, timeoutMs);

      var opts = {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      };
      if (controller) opts.signal = controller.signal;

      window.fetch(url, opts).then(function (response) {
        return response.text().then(function (text) {
          var parsed = {};
          if (text) {
            try { parsed = JSON.parse(text); } catch (e) { parsed = {}; }
          }
          done(null, response.status, parsed);
        });
      }, function (err) {
        done(err || new Error('网络异常'), 0, null);
      });
      return;
    }

    var xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.timeout = timeoutMs;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      var parsed = {};
      if (xhr.responseText) {
        try { parsed = JSON.parse(xhr.responseText); } catch (e) { parsed = {}; }
      }
      done(null, xhr.status, parsed);
    };
    xhr.onerror = function () { done(new Error('网络异常'), 0, null); };
    xhr.ontimeout = function () { done(new Error('请求超时'), 0, null); };
    xhr.send(JSON.stringify(payload));
  }

  // 支持从 ?code=123456 自动填入 6 位配对码
  var preset = String(getQueryParam('code') || '').replace(/\D/g, '').slice(0, 6);
  if (preset) input.value = preset;

  input.addEventListener('input', function () {
    var clean = input.value.replace(/\D/g, '').slice(0, 6);
    if (input.value !== clean) input.value = clean;
    if (msg.textContent) setMsg('', false);
  });

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var code = input.value.replace(/\D/g, '');
    if (code.length !== 6) {
      setMsg('请输入完整的 6 位数字配对码', false);
      input.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = '正在验证配对…';
    setMsg('', false);

    postJsonWithTimeout(API_PAIR, { code: code }, 12000, function (err, status, body) {
      if (err) {
        setMsg(err.message === '请求超时' ? '配对请求超时，请重试' : '网络异常，请检查网络连接后重试', false);
        submit.disabled = false;
        submit.textContent = '验证并进入大屏';
        return;
      }
      if (status < 200 || status >= 300 || !body || body.success !== true) {
        setMsg((body && body.message) || '配对码无效或已过期，请重试', false);
        submit.disabled = false;
        submit.textContent = '验证并进入大屏';
        input.focus();
        if (typeof input.select === 'function') input.select();
        return;
      }
      setMsg('配对成功，正在进入实时电视大屏…', true);
      window.location.replace(TV_HOME);
    });
  });
})();
