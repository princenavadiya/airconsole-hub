/* ==========================================================================
   ARCADE HUB — Universal Dynamic Mobile Controller (controller.js)
   Auto-switches layout based on Hub command:
     - 'hub'     : Game Picker + D-Pad/OK Remote
     - 'racing'  : Left, Right, Gas, Brake, Nitro
     - 'bowling' : Aim Slider + Spin + Swipe-Up / Throw Power Pad
     - 'arcade'  : D-Pad + A / B Buttons
   ========================================================================== */

(() => {
  'use strict';

  const PEER_PREFIX = 'arcade-hub-2026-';
  const STORAGE_NAME = 'arcade_hub_player_name';
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];

  const el = {
    joinView: document.getElementById('joinView'),
    ctrlView: document.getElementById('ctrlView'),
    joinForm: document.getElementById('joinForm'),
    roomInput: document.getElementById('roomInput'),
    nameInput: document.getElementById('nameInput'),
    errBox: document.getElementById('errBox'),
    joinBtn: document.getElementById('joinBtn'),
    ctrlName: document.getElementById('ctrlName'),
    ctrlHostTag: document.getElementById('ctrlHostTag'),
    ctrlTeleText: document.getElementById('ctrlTeleText'),
    homeBtn: document.getElementById('homeBtn'),
    layoutSlot: document.getElementById('layoutSlot'),
  };

  let peer = null;
  let conn = null;
  let connectTimer = null;
  let isHost = false;
  let currentLayout = 'hub';
  let mySlot = 0;

  // Shared button state & throttled sender (25 Hz = 40ms)
  let activeInput = {};
  let shooterState = { x: 0, y: 0, ax: 1, ay: 0, f: 0, r: 0, l: 0, h: 0 };
  let lastSendTs = 0;
  let sendTimer = null;
  let shooterDead = false;
  let shooterWon = false;

  function vibrate(pattern) {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try { navigator.vibrate(pattern); } catch (_) {}
    }
  }

  function send(payload) {
    try {
      if (conn && conn.open) conn.send(payload);
    } catch (_) {}
  }

  function showErr(msg) {
    el.errBox.textContent = msg;
    el.errBox.classList.remove('hidden');
  }

  // Prevent zoom, selection & callouts inside controller
  document.addEventListener('contextmenu', (e) => {
    if (!el.ctrlView.classList.contains('hidden')) e.preventDefault();
  });
  document.addEventListener('gesturestart', (e) => e.preventDefault());
  document.addEventListener('dblclick', (e) => {
    if (!el.ctrlView.classList.contains('hidden')) e.preventDefault();
  });

  // Pre-fill room code & name
  const params = new URLSearchParams(window.location.search);
  const urlRoom = (params.get('room') || '').replace(/\D/g, '').slice(0, 4);
  if (urlRoom) el.roomInput.value = urlRoom;
  try {
    const saved = localStorage.getItem(STORAGE_NAME);
    if (saved) el.nameInput.value = saved;
  } catch (_) {}

  el.roomInput.addEventListener('input', () => {
    el.roomInput.value = el.roomInput.value.replace(/\D/g, '').slice(0, 4);
    el.errBox.classList.add('hidden');
  });

  // ---- Dynamic Layout Renderers ----
  function renderLayout(layout, data = {}) {
    currentLayout = layout;
    activeInput = {};
    el.layoutSlot.innerHTML = '';

    // Always show Home/Exit button on P1's phone while inside any game
    el.homeBtn.classList.toggle('hidden', !(isHost && layout !== 'hub'));

    if (layout === 'hub') {
      el.ctrlTeleText.textContent = 'HUB';
      renderHubLayout(data.games || []);
    } else if (layout === 'racing') {
      el.ctrlTeleText.textContent = data.game ? data.game.title : 'RACING';
      renderRacingLayout();
    } else if (layout === 'bowling') {
      el.ctrlTeleText.textContent = data.game ? data.game.title : 'BOWLING';
      renderBowlingLayout();
    } else if (layout === 'shooter') {
      el.ctrlTeleText.textContent = data.game ? data.game.title : 'ZONE ROYALE';
      renderShooterLayout();
    } else {
      el.ctrlTeleText.textContent = data.game ? data.game.title : 'ARCADE';
      renderArcadeLayout();
    }
  }

  function renderHubLayout(games) {
    if (!isHost) {
      el.layoutSlot.innerHTML = `
        <div class="waiting-card">
          <div style="font-size:3rem;">🎮</div>
          <h2 style="font-family:var(--font-display);">You're Connected!</h2>
          <p style="color:var(--muted);max-width:260px;">
            Waiting for Player 1 to pick a game on the TV screen...
          </p>
        </div>
      `;
      return;
    }

    const list = document.createElement('div');
    list.className = 'hub-picker-list';
    games.forEach((g) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'picker-card';
      card.style.setProperty('--g-color', g.color || '#00f0ff');
      card.innerHTML = `
        <div class="picker-icon">${g.icon || '🎮'}</div>
        <div>
          <div class="picker-title">${g.title}</div>
          <div class="picker-meta">${g.category} • ${g.minPlayers}-${g.maxPlayers} Players • Tap to Launch</div>
        </div>
      `;
      card.addEventListener('click', () => {
        vibrate([25, 25, 35]);
        send({ type: 'launch_game', gameId: g.id });
      });
      list.appendChild(card);
    });
    el.layoutSlot.appendChild(list);

    // Quick remote D-Pad + OK strip for browsing the TV grid
    const bar = document.createElement('div');
    bar.className = 'remote-dpad-bar';
    [
      ['left', '◀'], ['up', '▲'], ['ok', 'OK'], ['down', '▼'], ['right', '▶'],
    ].forEach(([dir, label]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `remote-btn${dir === 'ok' ? ' ok' : ''}`;
      b.textContent = label;
      b.addEventListener('click', () => {
        vibrate(18);
        send({ type: 'hub_nav', dir });
      });
      bar.appendChild(b);
    });
    el.layoutSlot.appendChild(bar);
  }

  function bindHoldButton(btn, key, vibMs = 15) {
    const pushCompact = () => {
      if (currentLayout === 'racing') {
        send({
          t: 'r',
          l: activeInput.left ? 1 : 0,
          r: activeInput.right ? 1 : 0,
          g: activeInput.gas ? 1 : 0,
          b: activeInput.brake ? 1 : 0,
          n: activeInput.nitro ? 1 : 0,
        });
      } else {
        send({ type: 'input', input: { ...activeInput } });
      }
    };
    const press = (e) => {
      if (e.cancelable) e.preventDefault();
      if (!activeInput[key]) {
        activeInput[key] = true;
        btn.classList.add('active');
        vibrate(vibMs);
        pushCompact();
      }
    };
    const release = (e) => {
      if (e && e.cancelable) e.preventDefault();
      if (activeInput[key]) {
        activeInput[key] = false;
        btn.classList.remove('active');
        pushCompact();
      }
    };
    btn.addEventListener('touchstart', press, { passive: false });
    btn.addEventListener('touchend', release, { passive: false });
    btn.addEventListener('touchcancel', release, { passive: false });
    btn.addEventListener('mousedown', press);
    btn.addEventListener('mouseup', release);
    btn.addEventListener('mouseleave', release);
  }

  function renderRacingLayout() {
    el.layoutSlot.innerHTML = `
      <div class="racing-pad">
        <div class="pad-cluster">
          <button type="button" class="ctrl-btn" data-k="left"><span class="g">◀</span><span class="l">LEFT</span></button>
          <button type="button" class="ctrl-btn" data-k="right"><span class="g">▶</span><span class="l">RIGHT</span></button>
        </div>
        <div class="pad-cluster">
          <button type="button" class="ctrl-btn nitro" data-k="nitro"><span class="g">⚡</span><span class="l">NITRO</span></button>
          <button type="button" class="ctrl-btn brake" data-k="brake"><span class="g">▼</span><span class="l">BRAKE</span></button>
          <button type="button" class="ctrl-btn gas" data-k="gas"><span class="g">▲</span><span class="l">GAS</span></button>
        </div>
      </div>
      <div style="display:flex;justify-content:center;padding-top:8px;flex-shrink:0;">
        <button id="raceActionBtn" type="button" class="btn btn-secondary" style="padding:7px 18px;font-size:0.7rem;">START / RESTART</button>
      </div>
    `;
    activeInput = { left: false, right: false, gas: false, brake: false, nitro: false };
    el.layoutSlot.querySelectorAll('[data-k]').forEach((btn) => {
      bindHoldButton(btn, btn.dataset.k, btn.dataset.k === 'nitro' ? 30 : 12);
    });
    const actionBtn = document.getElementById('raceActionBtn');
    actionBtn.addEventListener('click', () => {
      vibrate(25);
      send({ type: 'input', input: { action: 'start' } });
    });
  }

  function renderBowlingLayout() {
    el.layoutSlot.innerHTML = `
      <div class="bowling-pad">
        <div class="bowl-controls-row">
          <div style="display:flex;justify-content:space-between;font-family:var(--font-display);font-size:0.65rem;color:var(--muted);">
            <span>AIM POSITION</span>
            <span id="bowlTurnLabel" style="color:var(--amber);">YOUR LANE</span>
          </div>
          <div class="aim-row">
            <button type="button" id="aimLeft" class="btn btn-secondary" style="padding:8px 14px;">◀</button>
            <input id="aimSlider" class="aim-slider" type="range" min="-100" max="100" value="0" />
            <button type="button" id="aimRight" class="btn btn-secondary" style="padding:8px 14px;">▶</button>
          </div>
          <div class="spin-row">
            <button type="button" class="spin-btn" data-spin="-1">↺ HOOK L</button>
            <button type="button" class="spin-btn active" data-spin="0">↑ STRAIGHT</button>
            <button type="button" class="spin-btn" data-spin="1">↻ HOOK R</button>
          </div>
        </div>

        <div id="swipePad" class="swipe-lane">
          <div id="ballGlyph" class="ball-icon">🎳</div>
          <div class="swipe-hint">SWIPE UP TO THROW!</div>
          <span style="font-size:0.82rem;color:var(--muted);">Faster swipe = More power</span>
        </div>

        <button type="button" id="throwBtn" class="btn bowl-throw-btn">BOWL! (FULL POWER)</button>
      </div>
    `;

    let aim = 0; // -1..1
    let spin = 0; // -1, 0, 1
    const slider = document.getElementById('aimSlider');
    const swipePad = document.getElementById('swipePad');
    const ballGlyph = document.getElementById('ballGlyph');

    const emitAim = () => {
      send({ type: 'input', input: { type: 'aim', aim, spin } });
    };

    slider.addEventListener('input', () => {
      aim = Number(slider.value) / 100;
      emitAim();
    });
    document.getElementById('aimLeft').addEventListener('click', () => {
      aim = Math.max(-1, aim - 0.12);
      slider.value = String(Math.round(aim * 100));
      vibrate(10);
      emitAim();
    });
    document.getElementById('aimRight').addEventListener('click', () => {
      aim = Math.min(1, aim + 0.12);
      slider.value = String(Math.round(aim * 100));
      vibrate(10);
      emitAim();
    });

    el.layoutSlot.querySelectorAll('.spin-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        el.layoutSlot.querySelectorAll('.spin-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        spin = Number(btn.dataset.spin);
        vibrate(12);
        emitAim();
      });
    });

    const fireThrow = (power = 0.85, angleBias = 0) => {
      vibrate([30, 20, 45]);
      send({ type: 'input', input: { type: 'throw', aim, spin, power, angleBias } });
    };

    // Swipe-up velocity detection
    let startY = 0;
    let startX = 0;
    let startT = 0;
    swipePad.addEventListener('touchstart', (e) => {
      e.preventDefault();
      const t = e.touches[0];
      startY = t.clientY;
      startX = t.clientX;
      startT = performance.now();
    }, { passive: false });

    swipePad.addEventListener('touchmove', (e) => {
      e.preventDefault();
      const dy = e.touches[0].clientY - startY;
      if (dy < 0) {
        ballGlyph.style.transform = `translateY(${Math.max(-95, dy * 0.7)}px) scale(1.08)`;
      }
    }, { passive: false });

    swipePad.addEventListener('touchend', (e) => {
      e.preventDefault();
      const t = e.changedTouches[0];
      const dy = startY - t.clientY;
      const dx = t.clientX - startX;
      const dt = Math.max(40, performance.now() - startT);
      ballGlyph.style.transform = '';

      if (dy > 35) {
        const velocity = dy / dt; // px/ms
        const power = Math.max(0.42, Math.min(1, velocity / 1.5));
        const angleBias = Math.max(-0.28, Math.min(0.28, dx / 280));
        fireThrow(power, angleBias);
      }
    }, { passive: false });

    document.getElementById('throwBtn').addEventListener('click', () => {
      fireThrow(0.88, 0);
    });
  }

  function flushShooterPacket(force = false) {
    const now = performance.now();
    const minInterval = 40; // 25 updates/sec max
    if (!force && now - lastSendTs < minInterval) {
      if (!sendTimer) {
        sendTimer = setTimeout(() => {
          sendTimer = null;
          flushShooterPacket(true);
        }, minInterval - (now - lastSendTs));
      }
      return;
    }
    lastSendTs = now;
    send({
      t: 'm',
      x: Number(shooterState.x.toFixed(2)),
      y: Number(shooterState.y.toFixed(2)),
      ax: Number(shooterState.ax.toFixed(2)),
      ay: Number(shooterState.ay.toFixed(2)),
      f: shooterState.f,
      r: shooterState.r,
      l: shooterState.l,
      h: shooterState.h,
    });
  }

  function renderShooterLayout() {
    shooterState = { x: 0, y: 0, ax: 1, ay: 0, f: 0, r: 0, l: 0, h: 0 };
    shooterDead = false;
    shooterWon = false;

    el.layoutSlot.innerHTML = `
      <div id="shHudStrip" class="shooter-hud-strip">
        <div class="hp-block">
          <div style="display:flex;justify-content:space-between;">
            <span id="shHpText">HP 100</span>
            <span id="shArmorText" style="color:var(--cyan);">ARM 0</span>
          </div>
          <div class="hp-track"><div id="shHpFill" class="hp-fill"></div></div>
        </div>
        <div style="text-align:center;min-width:86px;">
          <div id="shWeaponText" style="color:var(--amber);font-size:0.68rem;">PISTOL</div>
          <div id="shAmmoText" style="font-size:0.78rem;font-weight:800;">12 / 60</div>
        </div>
        <div style="text-align:right;min-width:64px;">
          <div style="font-size:0.56rem;color:var(--muted);">ALIVE</div>
          <div id="shAliveText" style="color:var(--lime);font-size:0.8rem;font-weight:800;">-- / --</div>
        </div>
      </div>

      <div id="shActivePad" class="shooter-pad">
        <div id="moveJoy" class="joy-base">
          <div id="moveKnob" class="joy-knob"></div>
          <div class="joy-label">MOVE</div>
        </div>

        <div class="shooter-right">
          <div class="shooter-top-actions">
            <button id="shReloadBtn" type="button" class="sh-small-btn">↻ RELOAD</button>
            <button id="shLootBtn" type="button" class="sh-small-btn">📦 LOOT</button>
            <button id="shMedBtn" type="button" class="sh-small-btn med">➕ MED <span id="shMedCount">1</span></button>
          </div>
          <div class="shooter-fire-row">
            <div id="aimJoy" class="joy-base aim-base">
              <div id="aimKnob" class="joy-knob"></div>
              <div class="joy-label">AIM</div>
            </div>
            <button id="shFireBtn" type="button" class="fire-btn">FIRE</button>
          </div>
        </div>
      </div>

      <div id="shElimCard" class="elim-card hidden">
        <div id="shElimTitle" style="font-family:var(--font-display);font-size:1.6rem;font-weight:900;color:var(--red);">ELIMINATED</div>
        <div id="shElimRank" style="font-family:var(--font-display);font-size:2.3rem;font-weight:900;">#--</div>
        <div id="shElimStats" style="color:var(--muted);font-size:1rem;">0 Kills</div>
        <div style="display:flex;gap:10px;width:100%;max-width:280px;">
          <button id="shSpecPrev" type="button" class="btn btn-secondary" style="flex:1;">◂ PREV</button>
          <button id="shSpecNext" type="button" class="btn btn-secondary" style="flex:1;">NEXT ▸</button>
        </div>
        <button id="shPlayAgainBtn" type="button" class="btn btn-primary hidden" style="margin-top:6px;">PLAY AGAIN</button>
      </div>
    `;

    function wireJoystick(baseEl, knobEl, onChange, snapBack) {
      let activeTouchId = null;
      const maxR = () => baseEl.getBoundingClientRect().width * 0.34;

      const handlePt = (clientX, clientY) => {
        const rect = baseEl.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        let dx = clientX - cx;
        let dy = clientY - cy;
        const lim = maxR();
        const dist = Math.hypot(dx, dy);
        if (dist > lim) {
          dx = (dx / dist) * lim;
          dy = (dy / dist) * lim;
        }
        knobEl.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
        onChange(dx / lim, dy / lim, dist / lim);
      };

      const reset = () => {
        activeTouchId = null;
        if (snapBack) {
          knobEl.style.transform = 'translate(-50%, -50%)';
          onChange(0, 0, 0);
        }
      };

      baseEl.addEventListener('touchstart', (e) => {
        e.preventDefault();
        if (activeTouchId !== null) return;
        const t = e.changedTouches[0];
        activeTouchId = t.identifier;
        handlePt(t.clientX, t.clientY);
      }, { passive: false });

      baseEl.addEventListener('touchmove', (e) => {
        e.preventDefault();
        for (let i = 0; i < e.changedTouches.length; i++) {
          const t = e.changedTouches[i];
          if (t.identifier === activeTouchId) {
            handlePt(t.clientX, t.clientY);
            break;
          }
        }
      }, { passive: false });

      const endTouch = (e) => {
        for (let i = 0; i < e.changedTouches.length; i++) {
          if (e.changedTouches[i].identifier === activeTouchId) {
            reset();
            break;
          }
        }
      };
      baseEl.addEventListener('touchend', endTouch, { passive: false });
      baseEl.addEventListener('touchcancel', endTouch, { passive: false });

      // Mouse fallback for desktop testing
      let mouseDown = false;
      baseEl.addEventListener('mousedown', (e) => { mouseDown = true; handlePt(e.clientX, e.clientY); });
      window.addEventListener('mousemove', (e) => { if (mouseDown) handlePt(e.clientX, e.clientY); });
      window.addEventListener('mouseup', () => { if (mouseDown) { mouseDown = false; reset(); } });
    }

    wireJoystick(
      document.getElementById('moveJoy'),
      document.getElementById('moveKnob'),
      (nx, ny) => {
        shooterState.x = nx;
        shooterState.y = ny;
        flushShooterPacket();
      },
      true
    );

    wireJoystick(
      document.getElementById('aimJoy'),
      document.getElementById('aimKnob'),
      (nx, ny, mag) => {
        if (mag > 0.16) {
          const l = Math.hypot(nx, ny) || 1;
          shooterState.ax = nx / l;
          shooterState.ay = ny / l;
          flushShooterPacket();
        }
      },
      false
    );

    const bindFlag = (btn, prop, vib = 18) => {
      const on = (e) => {
        if (e.cancelable) e.preventDefault();
        shooterState[prop] = 1;
        btn.classList.add('active');
        vibrate(vib);
        flushShooterPacket(true);
      };
      const off = (e) => {
        if (e && e.cancelable) e.preventDefault();
        if (shooterState[prop]) {
          shooterState[prop] = 0;
          btn.classList.remove('active');
          flushShooterPacket(true);
        }
      };
      btn.addEventListener('touchstart', on, { passive: false });
      btn.addEventListener('touchend', off, { passive: false });
      btn.addEventListener('touchcancel', off, { passive: false });
      btn.addEventListener('mousedown', on);
      btn.addEventListener('mouseup', off);
      btn.addEventListener('mouseleave', off);
    };

    bindFlag(document.getElementById('shFireBtn'), 'f', 22);
    bindFlag(document.getElementById('shReloadBtn'), 'r', 15);
    bindFlag(document.getElementById('shLootBtn'), 'l', 15);
    bindFlag(document.getElementById('shMedBtn'), 'h', 25);

    document.getElementById('shSpecPrev').addEventListener('click', () => {
      vibrate(14);
      send({ type: 'input', input: { action: 'spec', dir: -1 } });
    });
    document.getElementById('shSpecNext').addEventListener('click', () => {
      vibrate(14);
      send({ type: 'input', input: { action: 'spec', dir: 1 } });
    });
    document.getElementById('shPlayAgainBtn').addEventListener('click', () => {
      vibrate(25);
      send({ type: 'input', input: { action: 'start' } });
    });
  }

  function updateShooterTelemetry(d) {
    if (!d) return;
    const hp = Math.max(0, Math.round(d.hp ?? 100));
    const mhp = Math.max(1, d.mhp ?? 100);
    const pct = Math.min(100, Math.round((hp / mhp) * 100));
    const hpFill = document.getElementById('shHpFill');
    const hpTxt = document.getElementById('shHpText');
    const armTxt = document.getElementById('shArmorText');
    const wTxt = document.getElementById('shWeaponText');
    const aTxt = document.getElementById('shAmmoText');
    const alTxt = document.getElementById('shAliveText');
    const mCnt = document.getElementById('shMedCount');
    const activePad = document.getElementById('shActivePad');
    const elimCard = document.getElementById('shElimCard');
    const elimTitle = document.getElementById('shElimTitle');
    const elimRank = document.getElementById('shElimRank');
    const elimStats = document.getElementById('shElimStats');
    const playAgain = document.getElementById('shPlayAgainBtn');

    if (hpTxt) hpTxt.textContent = `HP ${hp}`;
    if (hpFill) {
      hpFill.style.width = `${pct}%`;
      hpFill.className = `hp-fill${pct <= 30 ? ' low' : (pct <= 60 ? ' mid' : '')}`;
    }
    if (armTxt) armTxt.textContent = d.sh > 0 ? `LV${d.sh}` : 'NO ARM';
    if (wTxt) wTxt.textContent = d.w || 'PISTOL';
    if (aTxt) aTxt.textContent = `${d.mag ?? 0} / ${d.am ?? 0}`;
    if (alTxt) alTxt.textContent = `${d.al ?? 0} / ${d.tot ?? 0}`;
    if (mCnt) mCnt.textContent = String(d.mk ?? 0);
    el.ctrlTeleText.textContent = `${d.al ?? 0} ALIVE`;

    if ((d.st === 'dead' || d.st === 'win') && activePad && elimCard) {
      activePad.classList.add('hidden');
      elimCard.classList.remove('hidden');
      elimCard.classList.toggle('win', d.st === 'win');
      elimTitle.textContent = d.st === 'win' ? 'BOOYAH! WINNER!' : 'ELIMINATED';
      elimTitle.style.color = d.st === 'win' ? '#ffd447' : '#ff3b5c';
      elimRank.textContent = `#${d.rk ?? 1}`;
      elimStats.textContent = `${d.kl ?? 0} Kills • ${d.st === 'win' ? 'Champion!' : 'Spectating survivors'}`;
      if (playAgain) playAgain.classList.toggle('hidden', !(isHost && d.over));
      if (!shooterDead && d.st === 'dead') { shooterDead = true; vibrate([80, 40, 120]); }
      if (!shooterWon && d.st === 'win') { shooterWon = true; vibrate([40, 30, 40, 30, 140]); }
    } else if (d.st === 'alive' && activePad && elimCard) {
      shooterDead = false;
      shooterWon = false;
      activePad.classList.remove('hidden');
      elimCard.classList.add('hidden');
    }
  }

  function renderArcadeLayout() {
    el.layoutSlot.innerHTML = `
      <div class="arcade-pad">
        <div class="dpad-grid">
          <button type="button" class="ctrl-btn dpad-up" data-k="up">▲</button>
          <button type="button" class="ctrl-btn dpad-left" data-k="left">◀</button>
          <button type="button" class="ctrl-btn dpad-right" data-k="right">▶</button>
          <button type="button" class="ctrl-btn dpad-down" data-k="down">▼</button>
        </div>
        <div class="ab-cluster">
          <button type="button" class="ctrl-btn ab-btn b" data-k="b">B</button>
          <button type="button" class="ctrl-btn ab-btn a" data-k="a">A</button>
        </div>
      </div>
    `;
    activeInput = { up: false, down: false, left: false, right: false, a: false, b: false };
    el.layoutSlot.querySelectorAll('[data-k]').forEach((btn) => {
      bindHoldButton(btn, btn.dataset.k, 16);
    });
  }

  // ---- PeerJS Connection ----
  function connect(code, name) {
    if (typeof window.Peer !== 'function') {
      showErr('PeerJS failed to load. Check internet connection.');
      return;
    }
    el.errBox.classList.add('hidden');
    el.joinBtn.disabled = true;
    el.joinBtn.textContent = 'Connecting...';
    if (peer) { try { peer.destroy(); } catch (_) {} }

    peer = new window.Peer({ config: { iceServers: ICE_SERVERS } });

    connectTimer = setTimeout(() => {
      el.joinBtn.disabled = false;
      el.joinBtn.textContent = 'Join Hub';
      showErr(`Connection to Room ${code} timed out.`);
      try { peer.destroy(); } catch (_) {}
    }, 9000);

    peer.on('open', () => {
      conn = peer.connect(`${PEER_PREFIX}${code}`, { reliable: true });

      conn.on('open', () => {
        clearTimeout(connectTimer);
        console.log(`[ARCADE Controller] Connected to Hub Room ${code}`);
        send({ type: 'join', name });
      });

      conn.on('data', (data) => {
        if (!data || typeof data !== 'object') return;
        if (data.type === 'error') {
          showErr(data.message || 'Unable to join.');
          el.joinBtn.disabled = false;
          el.joinBtn.textContent = 'Join Hub';
        } else if (data.type === 'welcome') {
          isHost = Boolean(data.isHost);
          mySlot = data.slot;
          document.documentElement.style.setProperty('--player-accent', data.color);
          el.ctrlName.textContent = data.name;
          el.ctrlHostTag.classList.toggle('hidden', !isHost);
          el.joinView.classList.add('hidden');
          el.ctrlView.classList.remove('hidden');
          el.joinBtn.disabled = false;
          el.joinBtn.textContent = 'Join Hub';
          vibrate([25, 25, 40]);
        } else if (data.type === 'layout') {
          isHost = Boolean(data.isHost);
          el.ctrlHostTag.classList.toggle('hidden', !isHost);
          renderLayout(data.layout, data);
        } else if (data.t === 'tel' || (data.type === 'telemetry' && data.data)) {
          const payload = data.t === 'tel' ? data.d : data.data;
          if (currentLayout === 'shooter') {
            updateShooterTelemetry(payload);
          } else if (currentLayout === 'racing' && payload.speed !== undefined) {
            el.ctrlTeleText.textContent = `${payload.speed} KM/H • L${payload.lap}`;
          } else if (currentLayout === 'bowling' && payload.turnText) {
            el.ctrlTeleText.textContent = payload.turnText;
            const lbl = document.getElementById('bowlTurnLabel');
            if (lbl) lbl.textContent = payload.isMyTurn ? 'YOUR TURN!' : 'WAITING...';
          }
        } else if (data.t === 'hap' || data.type === 'haptic') {
          vibrate(data.p || data.pattern || 25);
        }
      });

      conn.on('close', () => {
        console.log('[ARCADE Controller] Disconnected from Hub.');
        el.ctrlView.classList.add('hidden');
        el.joinView.classList.remove('hidden');
        showErr('Disconnected from TV Hub.');
      });
    });

    peer.on('error', (err) => {
      clearTimeout(connectTimer);
      el.joinBtn.disabled = false;
      el.joinBtn.textContent = 'Join Hub';
      showErr(err.type === 'peer-unavailable'
        ? `Room ${code} not found. Check the TV screen.`
        : `Connection error: ${err.type}`);
    });
  }

  // ---- Events ----
  el.joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = el.roomInput.value.replace(/\D/g, '').trim();
    const name = el.nameInput.value.trim();
    if (code.length !== 4) { showErr('Enter a 4-digit room code.'); return; }
    if (!name) { showErr('Enter your name.'); return; }
    try { localStorage.setItem(STORAGE_NAME, name); } catch (_) {}
    connect(code, name);
  });

  el.homeBtn.addEventListener('click', () => {
    vibrate(25);
    send({ type: 'exit_game' });
  });
})();
