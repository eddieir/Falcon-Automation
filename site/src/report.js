// The visitor submits on GitHub (it needs their sign-in); this only fills in the link.
import {issueUrl} from './issue';

const dialog = document.getElementById('report');
const link = document.getElementById('report-url');
const go = document.getElementById('report-go');
const long = document.getElementById('report-long');
const value = (selector) => dialog.querySelector(selector).value;
const update = () => {
  const url = issueUrl(value('[name="kind"]:checked'), value('[name="title"]'), value('[name="details"]'));
  // GitHub rejects very long links, and non-Latin text grows ninefold when encoded.
  const tooLong = url.length > 8000;
  long.hidden = !tooLong;
  go.disabled = tooLong;
  link.textContent = url;
  if (tooLong) link.removeAttribute('href'); else link.href = url;
};

document.addEventListener('click', (e) => {
  if (!e.target.closest('[data-report]')) return;
  e.preventDefault();
  update();
  dialog.showModal();
});
dialog.addEventListener('input', update);
document.getElementById('report-close').addEventListener('click', () => dialog.close());
go.addEventListener('click', () => {
  const w = window.open(link.href, 'falcon-issue', 'popup,width=760,height=820');
  if (w) w.opener = null;
});
