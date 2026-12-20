(() => {
  'use strict';

  function escHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]);
  }
  async function getSnapshot(view, range) {
    const mount = location.pathname.startsWith('/assessment/') ? '/assessment' : '';
    const endpoint = new URL(mount + '/api/performance/snapshot', location.origin);
    endpoint.search = new URLSearchParams({ view, range });
    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        credentials: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (result?.success !== true || !result.data || typeof result.data !== 'object') throw new Error();
      return result.data;
    } catch {
      throw new Error('无法读取业绩数据');
    }
  }

  Object.defineProperty(window, 'performanceAdapter', {
    value: Object.freeze({ getSnapshot, escHtml }),
  });
})();
