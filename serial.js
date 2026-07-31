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
  // When lastStatus was last refreshed - lets a caller that needs the machine's
  // position *right now* (getCurrentWPos) tell a genuinely fresh report apart
  // from a cached one the background poller happened to leave behind.
  let lastStatusAt = 0;
  // Grbl/grblHAL only include WCO in a status report occasionally (not every
  // line), so it's cached separately from lastStatus rather than read off
  // the latest report, which may simply not have one this time.
  let lastWCO = null;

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
      if (key === 'MPos' || key === 'WPos' || key === 'WCO') {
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
      lastStatusAt = Date.now();
      if (lastStatus.WCO) lastWCO = lastStatus.WCO;
      emit('status', lastStatus);
      return;
    }
    if (line.startsWith('[PRB:')) {
      // Grbl/grblHAL always report PRB in machine coordinates (MPos),
      // regardless of the $10 status report setting - see parseProbe below.
      // Callers that need work coordinates (matching what reference points/
      // the affine transform/exported G-code use) must convert via lastWCO.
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
    port = null; writer = null; reader = null; readLoopPromise = null; pending = null; lastStatus = null; lastStatusAt = 0; lastWCO = null; lineBuf = '';
  }

  async function disconnect() {
    if (!port) return;
    closing = true;
    if (pending) { pending.reject(new Error('Порт отключён')); pending = null; }
    const outputDone = port._outputDone;

    // Releasing the writer's lock (the old code's approach) does NOT close
    // the TextEncoderStream -> port.writable pipe - only writer.close() does,
    // by ending the encoder's input so the pipe can finish and unlock
    // port.writable. Skipping this left the pipe running forever, which kept
    // port.writable locked so port.close() below silently failed (swallowed
    // by its catch) - the OS COM port stayed held open until the whole page
    // was torn down, which is exactly why only closing the tab freed it up
    // for another app (e.g. ioSender) to reconnect.
    try { if (writer) await writer.close(); } catch (e) {}
    try { if (outputDone) await outputDone; } catch (e) {}

    // Symmetric on the input side: cancel the reader, then wait for readLoop
    // itself to finish (it releases the reader's lock and awaits its own
    // pipeTo promise in its `finally`) so port.readable is unlocked too
    // before we attempt port.close().
    try { if (reader) await reader.cancel(); } catch (e) {}
    try { if (readLoopPromise) await readLoopPromise; } catch (e) {}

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
  function getWCO() { return lastWCO; }

  // Grbl/grblHAL only emit the WCO: field on an occasional status report
  // (not every one), so if the cache is still empty (e.g. right after
  // connecting), poll a few times to give one a chance to show up rather
  // than silently proceeding with no way to convert PRB's machine
  // coordinates into work coordinates.
  async function waitForWCO(timeoutMs) {
    if (lastWCO) return lastWCO;
    const start = Date.now();
    const to = timeoutMs || 3000;
    while (true) {
      requestStatus();
      await new Promise(r => setTimeout(r, 150));
      if (lastWCO) return lastWCO;
      if (Date.now() - start > to) throw new Error('Не удалось получить смещение рабочей системы координат (WCO) от станка');
    }
  }

  // Current position in WORK coordinates - the same frame reference points/
  // the affine transform/exported G-code all use. Prefers a status report
  // that already carries WPos directly; falls back to MPos - WCO only if
  // the firmware's $10 setting means status reports carry MPos instead.
  //
  // Always waits for a report that arrives *after* this call, never trusting
  // whatever the background poller last left in the cache: the only caller
  // that matters (the height-map probe's XY self-calibration - see runScan)
  // needs where the machine is right now, and the UI's poll interval is 400ms
  // - easily a whole rapid's worth of travel out of date. Returning that stale
  // position silently baked a constant XY error into every probed sample,
  // shifting the entire height map relative to the toolpath it compensates.
  async function getCurrentWPos(timeoutMs) {
    const start = Date.now();
    const to = timeoutMs || 3000;
    const since = lastStatusAt;
    while (true) {
      requestStatus();
      await new Promise(r => setTimeout(r, 150));
      if (lastStatusAt > since && lastStatus) {
        if (lastStatus.WPos) return lastStatus.WPos;
        if (lastStatus.MPos) {
          const wco = await waitForWCO(Math.max(500, to - (Date.now() - start)));
          return { x: lastStatus.MPos.x - wco.x, y: lastStatus.MPos.y - wco.y, z: lastStatus.MPos.z - wco.z };
        }
      }
      if (Date.now() - start > to) throw new Error('Не удалось получить текущую позицию станка');
    }
  }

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
    waitIdle, jog, getLastStatus, getWCO, waitForWCO, getCurrentWPos,
    on, off,
    get connected() { return !!port; },
    get portInfo() { return port ? (port.getInfo ? port.getInfo() : {}) : null; },
  };
})();
