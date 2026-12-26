const labels = {
  deletion: 'Keep downloads deleted',
  playback: 'Play the downloaded copy',
  resume: 'Keep your place',
  cpu: 'Reduce CPU usage',
  pending: 'Fix stuck “Pending” labels',
  order: 'Sort by download date',
};

const main = document.querySelector('main');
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
  for (const [key, state] of rows) {
    const value = fixes ? fixes[key] : 'Loading';
    if (!['Loading', 'Active', 'Blocked'].includes(value)) throw Error('Unknown status');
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
      main.textContent = 'Open YouTube or reload the YouTube tab.';
      return;
    }
    render();
  }
  setTimeout(refresh, 500);
}

render();
refresh();
