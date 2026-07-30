// Minimal Web Serial driver + grblHAL line protocol. Chrome/Edge only
// (navigator.serial is not available in Firefox/Safari - callers should
// check TC.serial.isSupported() before wiring up connect buttons).
//
// Protocol: strictly sequential, one outstanding command at a time - each
// queued command's promise resolves on the "ok" line and rejects on
// "error:N"/"ALARM:N". This is simpler and slower than look-ahead streaming,
// but it's exactly what a probing sequence needs: grblHAL only sends "ok"
// for a G38.2 line once the probe cycle has actually finished (triggered or
// alarmed), so awaiting one command at a time gives us a reliable result
// before deciding the next move - same assumption every G-code sender relies
// on for probing (ioSender included).
window.TC = window.TC || {};
TC.serial = (function () {
  const listeners = {};
  function on(event, cb) { (listeners[event] = listeners[event] || []).push(cb); return () => off(event, cb); }
  function off(event, cb) { const a = listeners[event]; if (a) listeners[event] = a.filter(f => f !== cb); }
  function emit(event, payload) { (listeners[event] || []).slice().forEach(cb => { try { cb(payload); } catch (e) { console.error(e); } }); }

  let port = null, reader = null, writer = null, readLoopPromise = null;
  let closing = false;
  let pending = null; // { cmd, resolve, reject, lines, probe }
  let lineBuf = '';
  let lastStatus = null;

  function isSupported() { return typeof navigator !== 'undefined' && !!navigator.serial; }

  function parseStatus(line) {
    // <Idle|MPos:1.000,2.000,3.000|FS:0,0|Pn:P>
    const body = line.slice(1, -1);
    const parts = body.split('|');
    const state = parts.shift();
    const st = { state, raw: line };
    for (const p of parts) {
      const idx = p.indexOf(':');
      if (idx < 0) continue;
      const key = p.slice(0, idx), val = p.slice(idx + 1);
      if (key === 'MPos' || key === 'WPos') {
        const [x, y, z] = val.split(',').map(Number);
        st[key] = { x, y, z };
      } else {
        st[key] = val;
      }
    }
    return st;
  }

  function parseProbe(line) {
    // [PRB:1.000,2.000,3.000:1]
    const body = line.slice(5, -1); // strip "[PRB:" and trailing "]"
    const lastColon = body.lastIndexOf(':');
    const coords = body.slice(0, lastColon).split(',').map(Number);
    const success = body.slice(lastColon + 1) === '1';
    return { x: coords[0], y: coords[1], z: coords[2], success };
  }

  function handleLine(raw) {
    const line = raw.trim();
    if (!line) return;
    emit('line', line);

    if (line[0] === '<' && line[line.length - 1] === '>') {
      lastStatus = parseStatus(line);
      emit('status', lastStatus);
      return;
    }
    if (line.startsWith('[PRB:')) {
      const probe = parseProbe(line);
      emit('probe', probe);
      if (pending) pending.probe = probe;
      return;
    }
    if (line === 'ok') {
      if (pending) {
        const p = pending;
        pending = null;
        p.resolve({ lines: p.lines, probe: p.probe || null });
      }
      return;
    }
    if (/^error:/i.test(line) || /^ALARM:/i.test(line)) {
      emit('error', line);
      if (pending) {
        const p = pending;
        pending = null;
        p.reject(new Error(line));
      }
      return;
    }
    // Anything else (welcome banner, [GC:...], [MSG:...], settings dump, ...).
    if (pending) pending.lines.push(line);
  }

  async function readLoop() {
    const decoder = new TextDecoderStream();
    const inputClosed = port.readable.pipeTo(decoder.writable);
    reader = decoder.readable.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          lineBuf += value;
          let idx;
          while ((idx = lineBuf.search(/\r\n|\n|\r/)) >= 0) {
            const line = lineBuf.slice(0, idx);
            lineBuf = lineBuf.slice(idx + (lineBuf[idx] === '\r' && lineBuf[idx + 1] === '\n' ? 2 : 1));
            handleLine(line);
          }
        }
      }
    } catch (err) {
      if (!closing) emit('error', 'Порт: ' + err.message);
    } finally {
      try { reader.releaseLock(); } catch (e) {}
      await inputClosed.catch(() => {});
    }
  }

  async function connect(baudRate) {
    if (!isSupported()) throw new Error('Web Serial недоступен в этом браузере (нужен Chrome или Edge)');
    if (port) throw new Error('Уже подключено');
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: baudRate || 115200 });
    closing = false;
    lineBuf = '';
    const textEncoder = new TextEncoderStream();
    const outputDone = textEncoder.readable.pipeTo(port.writable);
    writer = textEncoder.writable.getWriter();
    port._outputDone = outputDone;
    readLoopPromise = readLoop();
    port.addEventListener('disconnect', handleDisconnect);
    emit('connect', {});
    return true;
  }

  function handleDisconnect() {
    emit('disconnect', {});
    cleanup();
  }

  function cleanup() {
    port = null; writer = null; reader = null; pending = null; lastStatus = null; lineBuf = '';
  }

  async function disconnect() {
    if (!port) return;
    closing = true;
    if (pending) { pending.reject(new Error('Порт отключён')); pending = null; }
    try { if (reader) await reader.cancel(); } catch (e) {}
    try { if (writer) { writer.releaseLock(); } } catch (e) {}
    try { await port.close(); } catch (e) {}
    cleanup();
    emit('disconnect', {});
  }

  function rawWrite(text) {
    if (!writer) throw new Error('Порт не подключён');
    return writer.write(text);
  }

  // Real-time single-byte commands (bypass the command queue entirely - no
  // trailing newline, no "ok" expected): '?' status query, 0x18 soft reset,
  // '!' feed hold, '~' cycle start/resume.
  function sendImmediate(char) {
    return rawWrite(char);
  }

  function send(cmd) {
    if (!port) return Promise.reject(new Error('Порт не подключён'));
    const run = () => new Promise((resolve, reject) => {
      pending = { cmd, resolve, reject, lines: [], probe: null };
      rawWrite(cmd + '\n').catch(reject);
    });
    // Chain onto whatever is currently pending so callers can fire sends
    // back-to-back without manually awaiting each one.
    const prior = send._chain || Promise.resolve();
    const chained = prior.catch(() => {}).then(run);
    send._chain = chained.catch(() => {});
    return chained;
  }

  // Rejects whatever command is currently awaiting "ok" (if any) - used by an
  // abort/STOP action so an in-flight probe move's promise doesn't hang
  // forever after a soft reset (which produces a fresh banner, not ok/error).
  function cancelPending(reason) {
    if (pending) {
      const p = pending;
      pending = null;
      p.reject(new Error(reason || 'Отменено'));
    }
  }

  function softReset() { return sendImmediate('\x18'); }
  function feedHold() { return sendImmediate('!'); }
  function cycleStart() { return sendImmediate('~'); }
  function requestStatus() { return sendImmediate('?'); }

  function getLastStatus() { return lastStatus; }

  async function waitIdle(timeoutMs) {
    const start = Date.now();
    const to = timeoutMs || 15000;
    while (true) {
      requestStatus();
      await new Promise(r => setTimeout(r, 150));
      if (lastStatus && lastStatus.state === 'Idle') return lastStatus;
      if (Date.now() - start > to) throw new Error('Таймаут ожидания Idle');
    }
  }

  function jog(axisDeltas, feed) {
    // axisDeltas: {X:1.5, Y:-2}
    const words = Object.keys(axisDeltas).map(a => a + fmt(axisDeltas[a])).join(' ');
    return send(`$J=G91 G21 ${words} F${feed || 500}`);
  }

  function fmt(v) {
    let r = Math.round(v * 1e6) / 1e6;
    if (Object.is(r, -0)) r = 0;
    return String(r);
  }

  return {
    isSupported, connect, disconnect, send, sendImmediate, cancelPending,
    softReset, feedHold, cycleStart, requestStatus,
    waitIdle, jog, getLastStatus,
    on, off,
    get connected() { return !!port; },
    get portInfo() { return port ? (port.getInfo ? port.getInfo() : {}) : null; },
  };
})();
