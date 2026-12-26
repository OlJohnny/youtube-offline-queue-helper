// Only the isolated content script can receive messages from the popup.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message !== 'status') return;
  let result;
  const receive = event => {
    result = event.detail;
  };
  document.addEventListener('oqh-status', receive);
  document.dispatchEvent(new Event('oqh-query'));
  document.removeEventListener('oqh-status', receive);
  reply(result);
});
