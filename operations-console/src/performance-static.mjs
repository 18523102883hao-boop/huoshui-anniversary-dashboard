const PREFIX = '/performance/';
const COMMON_ASSETS = [
  'logo.jpg', 'assets/boss-m.css', 'assets/boss-style-0.css', 'assets/boss-inline-1.js',
  'assets/countdown.css', 'assets/countdown.js',
  'assets/performance-adapter.js', 'assets/vendor/echarts.min.js'
];
const ACCESS = new Map([
  ...['boss.html', 'boss-m.html', 'assets/boss-m.js', ...COMMON_ASSETS].map((file) => [file, 'admin']),
  ...['boss.html', 'index.html', 'assets/boss-mgr.js', ...COMMON_ASSETS].map((file) => ['boss-mgr/' + file, 'manager'])
]);

export function isPerformanceStaticPath(path) {
  return path.startsWith(PREFIX) && path.length > PREFIX.length;
}

export function parsePerformanceRelative(path) {
  const file = path.slice(PREFIX.length);
  return isPerformanceStaticPath(path) && ACCESS.has(file) ? file : null;
}

export function canRoleAccessPerformanceAsset(file, role) {
  return ACCESS.has(file) && ACCESS.get(file) === role;
}
