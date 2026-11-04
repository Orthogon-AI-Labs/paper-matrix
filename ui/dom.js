// Small DOM helpers shared by the review page and its backends.
export const $ = id => document.getElementById(id);

export function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'text') e.textContent = v;
    else if (v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k);
  return e;
}

export function toast(msg, bad = false, ms) {
  const t = $('toast');
  if (!t) return; // the page was replaced by a notice
  t.textContent = msg; t.className = bad ? 'bad' : ''; t.style.display = 'block';
  clearTimeout(toast.timer);
  if (ms !== 0) toast.timer = setTimeout(() => (t.style.display = 'none'), ms ?? (bad ? 6000 : 2500));
}
