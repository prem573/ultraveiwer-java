import { partnerLabel } from './src/crypto.js';

const params = new URLSearchParams(location.search);
const reqId = params.get('req');
let secondsLeft = Math.round(Number(params.get('timeout') || 30000) / 1000);
document.getElementById('partner').textContent = partnerLabel(params.get('partner'), params.get('verified') === '1');

function answer(allowed) {
  chrome.runtime.sendMessage({ type: 'consentResult', reqId, allowed });
  window.close();
}

function tick() {
  document.getElementById('timer').textContent = `Auto-reject in: ${secondsLeft}s`;
  if (secondsLeft-- <= 0) answer(false);
}

document.getElementById('allow').addEventListener('click', () => answer(true));
document.getElementById('deny').addEventListener('click', () => answer(false));
tick();
setInterval(tick, 1000);
