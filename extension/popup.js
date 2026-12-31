const labels = {
  deletion: 'Keep downloads deleted',
  playback: 'Play downloaded copies',
  buffer: 'Target a 45-second buffer',
  resume: 'Keep your place',
  cpu: 'Avoid repeated queue scans',
  cleanup: 'Speed up download cleanup',
  pending: 'Fix stuck “Pending” labels',
  order: 'Sort by download date',
};

const main = document.querySelector('main');
const idleNote = document.querySelector('p');
const rows = new Map();
main.replaceChildren();
for (const [key, label] of Object.entries(labels)) {
  const row = document.createElement('div');
  const state = document.createElement('span');
  row.append(label, state);
  main.append(row);
  rows.set(key, state);
}

function render(fixes) {
  idleNote.hidden = !fixes || !Object.values(fixes).includes('Idle');
  for (const [key, state] of rows) {
    const value = fixes ? fixes[key] : 'Loading';
    if (!['Loading', 'Idle', 'Active', 'Blocked'].includes(value)) throw Error('Unknown status');
    if (state.textContent === value) continue;
    state.textContent = value;
    state.className = value.toLowerCase();
  }
}

// The timer lives in the popup. Closing it stops all status requests.
async function refresh() {
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const result = await chrome.tabs.sendMessage(tab.id, 'status');
    if (!result) throw Error('No status');
    render(JSON.parse(result));
  } catch {
    if (tab?.status !== 'loading') {
      idleNote.hidden = true;
      main.textContent = 'Open YouTube or reload the YouTube tab.';
      return;
    }
    render();
  }
  setTimeout(refresh, 500);
}

render();
refresh();
