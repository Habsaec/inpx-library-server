// The indexer has a separate event loop. Never wait for an IPC reply inside a transaction.
let pressureUntil = 0;
export function receiveIndexPressure(message) {
  if (message?.type === 'index-pressure') pressureUntil = message.busy ? Date.now() + 1500 : 0;
}
export function indexUnderPressure() { return Date.now() < pressureUntil; }

export function reportIndexPressure(child, isBusy) {
  let previous = false;
  function tick() {
    const busy = Boolean(isBusy());
    if (child.connected && (busy || previous)) {
      // The short-lived child may disconnect after the connected check.
      child.send({ type: 'index-pressure', busy }, () => {});
    }
    previous = busy;
  }
  tick();
  const timer = setInterval(tick, 250);
  timer.unref();
  child.once('close', () => clearInterval(timer));
}
