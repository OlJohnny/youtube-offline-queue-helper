const labels = {
  deletion: 'Keep downloads deleted',
  playback: 'Play the downloaded copy',
  resume: 'Keep your place',
  cpu: 'Reduce CPU usage',
  pending: 'Fix stuck “Pending” labels',
  order: 'Sort by download date',
};

async function showStatus() {
  const main = document.querySelector('main');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const fixes = JSON.parse(await chrome.tabs.sendMessage(tab.id, 'status'));
    main.replaceChildren();
    for (const [key, label] of Object.entries(labels)) {
      const row = document.createElement('div');
      const state = document.createElement('span');
      const active = fixes[key] === true;
      state.textContent = active ? 'Active' : 'Blocked';
      if (!active) state.className = 'blocked';
      row.append(label, state);
      main.append(row);
    }
  } catch {
    main.textContent = 'Open YouTube or reload the YouTube tab.';
  }
}

showStatus();
