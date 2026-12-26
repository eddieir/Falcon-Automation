export function focusableCode() {
  // Run again on load: WebKit can run this module before the stylesheets apply.
  if (document.readyState !== 'complete') addEventListener('load', focusableCode, {once: true});
  // A code block that scrolls sideways must be reachable by keyboard.
  for (const el of document.querySelectorAll('#install *')) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowX)) el.tabIndex = 0;
  }
}
