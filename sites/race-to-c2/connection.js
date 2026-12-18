// REQ-SITES-01, REQ-SESSION-01, REQ-HOST-01
// Preserve the game's message order even when a click arrives during a poll.
class SiteConnection {
  readyState = 1;
  tab = crypto.randomUUID();
  queue = [];
  version = -1;
  endpoint = document.documentElement.dataset.room && document.documentElement.dataset.room !== 'legacy'
    ? '/game/' + document.documentElement.dataset.room + '/race' : '/race';

  constructor() {
    this.onPageHide = () => { this.leave(); };
    addEventListener('pagehide', this.onPageHide);
    queueMicrotask(() => this.onopen());
  }

  // REQ-SITES-ROOMS-01, REQ-EXPIRY-01
  leave() {
    if (!this.key || this.readyState !== 1) return Promise.resolve();
    clearTimeout(this.timer);
    this.readyState = 3;
    return fetch(this.endpoint, {
      ...this.request({ type: 'leave' }), keepalive: true
    }).catch(() => {});
  }

  send(data) {
    const action = JSON.parse(data);
    if (action.type === 'join') this.key = action.resumeKey;
    this.queue.push(action);
    if (!this.pending) this.exchange();
  }

  request(action) {
    return {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: this.key, tab: this.tab, action, version: this.version, view: this.view })
    };
  }

  async exchange() {
    clearTimeout(this.timer);
    this.pending = true;
    const action = this.queue[0];
    try {
      const response = await fetch(this.endpoint, { ...this.request(action), signal: AbortSignal.timeout(9000) });
      if (this.readyState !== 1) return;
      // An expired connection can rejoin. A replaced tab must yield to the new one.
      if (response.status === 412) return this.close(4003);
      if (response.status === 410) return this.close(4010);
      if (response.status === 409) return this.close(4001);
      if (!response.ok) return this.close();
      const { messages, version, view, pollAfter } = await response.json();
      this.version = version;
      this.view = view;
      if (action) this.queue.shift();
      for (const message of messages) this.onmessage({ data: JSON.stringify(message) });
      this.pending = false;
      if (this.readyState === 1) this.timer = setTimeout(() => this.exchange(), this.queue.length ? 0 : pollAfter);
    } catch {
      this.close();
    }
  }

  close(code = 1006) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    clearTimeout(this.timer);
    removeEventListener('pagehide', this.onPageHide);
    this.onclose({ code });
  }
}
