// One Chromium screencast per browser window. Other viewers can still use
// /frame. Only JPEGs and public tab state leave the gateway, never CDP.
export function streamWindow(rec, ws, authorized) {
  if (rec.stopStream) return ws.close();
  let stopped = false, page, cdp, pending, sending, previous, updating = false;
  let initial, outstanding = 0, last = 0, lastCheck = Date.now();
  const detach = () => {
    const old = cdp;
    cdp = null;
    pending = null;
    clearTimeout(initial);
    clearTimeout(sending);
    sending = null;
    if (old) old.detach().catch(() => {});
  };
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    detach();
    delete rec.stopStream;
    ws.close();
  }
  rec.stopStream = stop;
  ws.once("close", stop);

  // The client acknowledges decoded frames. On a slow link retain only
  // the latest pending image so old scroll positions cannot queue up.
  function flush() {
    if (stopped || sending || !pending || outstanding >= 2) return;
    const wait = 34 - (performance.now() - last);
    if (wait > 0) {
      sending = setTimeout(() => { sending = null; flush(); }, wait);
      return;
    }
    last = performance.now();
    outstanding++;
    ws.send(Buffer.from(pending, "base64"));
    pending = null;
  }

  // Chromium can dispatch a wheel event more slowly than a touchpad
  // produces them. Collapse adjacent motion without crossing clicks or keys.
  const inputs = [];
  let dispatching = false;
  async function dispatch() {
    if (dispatching) return;
    dispatching = true;
    try {
      while (inputs.length && !stopped) {
        const input = inputs.shift();
        try { await rec.input(input); } catch { /* a closing tab can refuse input */ }
      }
    } finally { dispatching = false; }
  }
  ws.on("message", bytes => {
    if (stopped) return;
    if (bytes.length > 32768) return stop();
    const text = bytes.toString();
    if (text === "ack") {
      if (outstanding) outstanding--;
      return flush();
    }
    if (text === "ping") return ws.send("{}");
    let input;
    try { input = JSON.parse(text); } catch { return stop(); }
    const lastInput = inputs.at(-1);
    if (input?.kind === "move" && lastInput?.kind === "move") {
      inputs[inputs.length - 1] = input;
      return;
    }
    if (input?.kind === "scroll" && lastInput?.kind === "scroll") {
      const dx = lastInput.deltaX + input.deltaX, dy = lastInput.deltaY + input.deltaY;
      if (Number.isFinite(dx) && Number.isFinite(dy) && Math.max(Math.abs(dx), Math.abs(dy)) <= 4096) {
        lastInput.deltaX = dx;
        lastInput.deltaY = dy;
        return;
      }
    }
    if (inputs.length >= 128) return stop();
    inputs.push(input);
    dispatch();
  });

  async function update() {
    if (stopped || updating) return;
    updating = true;
    try {
      rec.touch();
      const active = rec.page();
      if (!active) return stop();
      if (active !== page) {
        detach();
        page = active;
        const client = await rec.session._context.newCDPSession(page._raw);
        if (stopped) return client.detach().catch(() => {});
        cdp = client;
        client.on("Page.screencastFrame", ({ data, sessionId }) => {
          if (client !== cdp) return;
          client.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
          if (page !== rec.page()) return;
          clearTimeout(initial);
          initial = null;
          pending = data;
          flush();
        });
        // Some static pages do not repaint when a viewer reattaches.
        // Seed the image once if Chromium has not emitted a compositor frame.
        initial = setTimeout(async () => {
          try {
            const { data } = await client.send("Page.captureScreenshot", { format: "jpeg", quality: 65 });
            if (client === cdp && page === rec.page() && initial) { pending = data; flush(); }
          } catch { /* the viewer also has a startup timeout */ }
        }, 600);
        await client.send("Page.startScreencast", { format: "jpeg", quality: 65 });
      }
      const description = await rec.describe();
      if (page !== rec.page()) return;
      const state = JSON.stringify({ ...description, ...page._raw.viewportSize() });
      if (!stopped && previous !== state) {
        previous = state;
        ws.send(state);
      }
    } catch { stop(); }
    finally { updating = false; }
  }
  const timer = setInterval(() => {
    if (Date.now() - lastCheck >= 10000) {
      lastCheck = Date.now();
      try { if (!authorized()) return stop(); } catch { return stop(); }
    }
    update();
  }, 400);
  update();
}
