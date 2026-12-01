// Minimal fake LinkShade: connects with the "arduino" subprotocol like the real firmware,
// sends status frames, records every text frame the server sends back.
export class FakeShade {
  constructor(url, chipID = 3398828) {
    this.chipID = chipID;
    this.frames = [];       // parsed JSON text frames from the server
    this.closed = false;
    this.ws = new WebSocket(url, 'arduino');
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(this), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('ws error')), { once: true });
    });
    this.ws.addEventListener('message', (e) => this.frames.push(JSON.parse(e.data)));
    this.ws.addEventListener('close', () => { this.closed = true; });
  }
  status(position, extra = {}) {
    this.ws.send(JSON.stringify({
      chipID: this.chipID, position, firstLoad: false, version: 22, model: 'wired', ...extra,
    }));
  }
  close() { this.ws.close(); }
}

export async function connectShade(url, chipID) {
  return new FakeShade(url, chipID).opened;
}
