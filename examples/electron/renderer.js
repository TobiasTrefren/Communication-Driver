// Renderer code (loaded by index.html). `window.comm` comes from preload.js.

async function main() {
  const products = await window.comm.get('products', { category: 'hardware' });
  document.querySelector('#products').textContent = JSON.stringify(products, null, 2);

  // Live data pushed from the main process's heartbeat.
  const unsubscribe = window.comm.on('commands', (commands) => {
    document.querySelector('#commands').textContent = JSON.stringify(commands, null, 2);
  });
  window.addEventListener('beforeunload', unsubscribe);

  document.querySelector('#login').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    try {
      await window.comm.signIn(form.get('email'), form.get('password'));
      const settings = await window.comm.get('userSettings');
      document.querySelector('#settings').textContent = JSON.stringify(settings, null, 2);
    } catch (err) {
      // err.code is e.g. "AUTH_FAILED" or "NOT_FOUND"
      document.querySelector('#settings').textContent = `${err.code}: ${err.message}`;
    }
  });
}

main();
