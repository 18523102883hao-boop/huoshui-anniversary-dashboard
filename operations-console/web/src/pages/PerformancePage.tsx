import { useEffect, useState } from 'react';

const PHONE_VIEW = '(max-width: 767px)';

export function PerformancePage({ role }: { role: 'admin' | 'manager' }) {
  const [mobile, setMobile] = useState(() => window.matchMedia(PHONE_VIEW).matches);
  useEffect(() => {
    const breakpoint = window.matchMedia(PHONE_VIEW);
    function update() { setMobile(breakpoint.matches); }
    breakpoint.addEventListener('change', update);
    update();
    return () => breakpoint.removeEventListener('change', update);
  }, []);

  const file = role === 'admin' ? (mobile ? 'boss-m.html' : 'boss.html') : (mobile ? 'boss-mgr/index.html' : 'boss-mgr/boss.html');
  return <iframe className="performance-frame" title="业绩看板" src={'/assessment/performance/' + file} />;
}
