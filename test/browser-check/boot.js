// Loaded before check.js as a classic script: reports that the page started, and errors that stop check.js loading.
'use strict';
const post = body => fetch('report', { method: 'POST', body: JSON.stringify(body) }).catch(() => {});
post({ phase: 'progress', step: 'page loaded', ua: navigator.userAgent });
addEventListener('error', e => post({ phase: 'progress', step: `error: ${e.message} ${e.filename}:${e.lineno}` }));
addEventListener('unhandledrejection', e => post({ phase: 'progress', step: `rejection: ${e.reason?.message ?? e.reason}` }));
