// Sends page problems to the bench server's console, so a phone or tablet can be diagnosed from the PC.
export function makeReport(page) {
  const report = msg => fetch('/api/log', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page, msg: String(msg).slice(0, 480) }) }).catch(() => {});
  hookErrors(report);
  return report;
}

// Page errors nobody caught go to the given report function too.
export function hookErrors(report) {
  addEventListener('error', e => report(`error: ${e.message} (${String(e.filename || '').split('/').pop()}:${e.lineno})`));
  addEventListener('unhandledrejection', e => report(`rejection: ${e.reason && (e.reason.message || e.reason)}`));
}

// A short device name from the user agent, used as the default run label.
export function deviceGuess() {
  const ua = navigator.userAgent;
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;          // iPadOS reports itself as a Mac
  const dev = /iPhone/.test(ua) ? 'iPhone' : (/iPad/.test(ua) || touchMac) ? 'iPad'
    : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Android-phone' : 'Android-tablet')
    : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'device';
  const br = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'SamsungInternet' : /Firefox|FxiOS/.test(ua) ? 'Firefox'
    : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'browser';
  return `${dev}-${br}`;
}
