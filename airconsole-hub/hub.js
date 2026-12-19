/* ==========================================================================
   ARCADE HUB — Persistent Unlimited-Player Host Controller (hub.js)
   Uses Map<peerId, player> for unlimited phones, golden-angle HSL colors,
   compact high-frequency PeerJS packet relay, and iframe postMessage bridge.
   ========================================================================== */

(() => {
  'use strict';

  const PEER_PREFIX = 'arcade-hub-2026-';
  const CATEGORIES = ['All', 'Playable', 'Action', 'Racing', 'Sports', 'Party', 'Trivia'];
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];

  const GAMES = Array.isArray(window.GAMES_REGISTRY) ? window.GAMES_REGISTRY : [];

  const el = {
    headerRoomChip: document.getElementById('headerRoomChip'),
    statusDot: document.getElementById('statusDot'),
    statusText: document.getElementById('statusText'),
    qrBox: document.getElementById('qrBox'),
    roomCodeText: document.getElementById('roomCodeText'),
    copyLinkBtn: document.getElementById('copyLinkBtn'),
    playerCountLabel: document.getElementById('playerCountLabel'),
    playerList: document.getElementById('playerList'),
    filterTabs: document.getElementById('filterTabs'),
    catalogCount: document.getElementById('catalogCount'),
    gamesGrid: document.getElementById('gamesGrid'),
    stageOverlay: document.getElementById('stageOverlay'),
    stageTitle: document.getElementById('stageTitle'),
    stageDot: document.getElementById('stageDot'),
    stageStatusText: document.getElementById('stageStatusText'),
    exitGameBtn: document.getElementById('exitGameBtn'),
    gameFrame: document.getElementById('gameFrame'),
  };

  // ---- Unlimited Players Registry (Keyed by peerId) ----
  const players = new Map(); // Map<peerId, { id, peerId, slot, name, color, initials, conn }>
  let nextSeq = 1;

  let peer = null;
  let roomCode = '';
  let controllerUrl = '';
  let peerRetries = 0;

  let activeCategory = 'All';
  let selectedIdx = 0;
  let activeGame = null;

  // Golden-angle color generator guarantees unique vibrant colors for 100+ players
  function generatePlayerColor(index) {
    const hue = Math.round((index * 137.508 + 185) % 360);
    return `hsl(${hue}, 92%, 58%)`;
  }

  function getInitials(name) {
    const parts = String(name || 'P').trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return String(name || 'P').slice(0, 2).toUpperCase();
  }

  function getPlayerArray() {
    return Array.from(players.values());
  }

  function getHostPlayer() {
    const iter = players.values().next();
    return iter.done ? null : iter.value;
  }

  function getPublicPlayers() {
    const host = getHostPlayer();
    return getPlayerArray().map((p) => ({
      id: p.id,
      peerId: p.peerId,
      slot: p.slot,
      name: p.name,
      color: p.color,
      initials: p.initials,
      isHost: p === host,
    }));
  }

  function getFilteredGames() {
    if (activeCategory === 'All') return GAMES;
    if (activeCategory === 'Playable') return GAMES.filter((g) => g.status === 'playable');
    return GAMES.filter((g) => g.category === activeCategory);
  }

  function getPlayableGames() {
    return GAMES.filter((g) => g.status === 'playable').map((g) => ({
      id: g.id,
      title: g.title,
      category: g.category,
      icon: g.icon,
      color: g.color,
      minPlayers: g.minPlayers,
      maxPlayers: g.maxPlayers,
      controllerLayout: g.controllerLayout,
    }));
  }

  function sendSafe(conn, payload) {
    try {
      if (conn && conn.open) conn.send(payload);
    } catch (_) {}
  }

  function postToGame(payload) {
    try {
      if (activeGame && el.gameFrame.contentWindow) {
        el.gameFrame.contentWindow.postMessage({ source: 'hub', ...payload }, '*');
      }
    } catch (_) {}
  }

  function buildControllerUrl(code) {
    const base = window.location.href.split('?')[0].split('#')[0].replace(/index\.html$/i, '');
    const normalized = base.endsWith('/') ? base : `${base}/`;
    return `${normalized}controller.html?room=${code}`;
  }

  function updateStatusUI() {
    const n = players.size;
    const online = n > 0;
    const text = n === 0 ? 'Waiting for Phone' : (n === 1 ? 'Phone Connected' : `${n} Phones Connected`);
    el.statusDot.classList.toggle('online', online);
    el.statusText.textContent = text;
    el.stageDot.classList.toggle('online', online);
    el.stageStatusText.textContent = n === 0 ? 'Keyboard Mode' : (n === 1 ? '1 Phone Connected' : `${n} Phones Connected`);
    el.playerCountLabel.textContent = `Players Joined: ${n}`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // ---- QR Code Rendering ----
  function renderQR(url) {
    el.qrBox.innerHTML = '';
    if (typeof window.QRCode === 'function') {
      try {
        new window.QRCode(el.qrBox, {
          text: url,
          width: 156,
          height: 156,
          colorDark: '#060813',
          colorLight: '#ffffff',
          correctLevel: window.QRCode.CorrectLevel.M,
        });
        return;
      } catch (_) {}
    }
    const img = document.createElement('img');
    img.alt = 'Controller QR Code';
    img.src = `https://api.qrserver.com/v1/create-qr-code/?size=156x156&margin=4&data=${encodeURIComponent(url)}`;
    el.qrBox.appendChild(img);
  }

  // ---- Store UI Rendering ----
  function renderTabs() {
    el.filterTabs.innerHTML = '';
    CATEGORIES.forEach((cat) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `tab-btn${cat === activeCategory ? ' active' : ''}`;
      btn.textContent = cat;
      btn.addEventListener('click', () => {
        activeCategory = cat;
        selectedIdx = 0;
        renderTabs();
        renderGamesGrid();
      });
      el.filterTabs.appendChild(btn);
    });
  }

  function renderGamesGrid() {
    const list = getFilteredGames();
    el.catalogCount.textContent = `${list.length} ${list.length === 1 ? 'Game' : 'Games'}`;
    el.gamesGrid.innerHTML = '';

    list.forEach((game, idx) => {
      const playable = game.status === 'playable';
      const card = document.createElement('article');
      card.className = `game-card${playable ? '' : ' coming-soon'}${idx === selectedIdx && playable ? ' selected' : ''}`;
      card.style.setProperty('--g-color', game.color || '#00f0ff');
      const pRange = game.maxPlayers === '∞' ? `${game.minPlayers}+ ∞` : `${game.minPlayers}-${game.maxPlayers}P`;
      card.innerHTML = `
        <div class="game-thumb">
          <span class="card-badge">${game.category}</span>
          <span>${game.icon || '🎮'}</span>
        </div>
        <div class="game-info">
          <div class="game-title-row">
            <h3 class="game-card-title">${game.title}</h3>
            <span class="player-tag">${pRange}</span>
          </div>
          <p class="game-desc">${game.description || ''}</p>
          <div class="card-cta">${playable ? '▶ Play Now' : 'Coming Soon'}</div>
        </div>
      `;
      if (playable) card.addEventListener('click', () => launchGame(game));
      el.gamesGrid.appendChild(card);
    });
  }

  function renderPlayers() {
    el.playerList.innerHTML = '';
    const host = getHostPlayer();
    const list = getPlayerArray();

    if (list.length === 0) {
      el.playerList.innerHTML = `
        <div class="player-row">
          <div class="p-avatar">?</div>
          <div class="p-meta">
            <div class="p-name">No phones yet</div>
            <div class="p-sub">Scan QR to join (Unlimited!)</div>
          </div>
        </div>
      `;
    } else {
      list.forEach((p, idx) => {
        const row = document.createElement('div');
        row.className = 'player-row active';
        row.style.setProperty('--p-color', p.color);
        row.innerHTML = `
          <div class="p-avatar">${escapeHtml(p.initials)}</div>
          <div class="p-meta">
            <div class="p-name">${escapeHtml(p.name)}</div>
            <div class="p-sub">Player #${idx + 1}</div>
          </div>
          ${p === host ? '<span class="host-pill">HOST</span>' : ''}
        `;
        el.playerList.appendChild(row);
      });
    }
    updateStatusUI();
  }

  // ---- Dynamic Controller Layout Broadcast ----
  function syncControllerLayouts() {
    const playableList = getPlayableGames();
    const host = getHostPlayer();
    players.forEach((p) => {
      const isHost = p === host;
      if (activeGame) {
        sendSafe(p.conn, {
          type: 'layout',
          layout: activeGame.controllerLayout || 'arcade',
          game: { id: activeGame.id, title: activeGame.title, icon: activeGame.icon, color: activeGame.color },
          isHost,
        });
      } else {
        sendSafe(p.conn, {
          type: 'layout',
          layout: 'hub',
          games: playableList,
          isHost,
        });
      }
    });
  }

  function launchGame(gameOrId) {
    const game = typeof gameOrId === 'string' ? GAMES.find((g) => g.id === gameOrId) : gameOrId;
    if (!game || game.status !== 'playable') return;

    activeGame = game;
    console.log(`[ARCADE HUB] Launching "${game.title}" with ${players.size} phone(s) (${game.controllerLayout} layout)`);
    el.stageTitle.textContent = `${game.icon || ''} ${game.title}`;
    el.stageOverlay.classList.remove('hidden');
    el.gameFrame.src = game.filePath;
    updateStatusUI();
    syncControllerLayouts();
  }

  function exitGameToHub() {
    if (!activeGame) return;
    console.log(`[ARCADE HUB] Returned to Hub from "${activeGame.title}" (${players.size} phones kept connected)`);
    activeGame = null;
    el.gameFrame.src = 'about:blank';
    el.stageOverlay.classList.add('hidden');
    syncControllerLayouts();
    renderGamesGrid();
  }

  // ---- postMessage Bridge from Active Game Iframe ----
  window.addEventListener('message', (e) => {
    const data = e.data;
    if (!data || data.source !== 'game') return;

    if (data.type === 'ready') {
      postToGame({
        type: 'init',
        players: getPublicPlayers(),
        game: activeGame,
      });
    } else if (data.type === 'exit') {
      exitGameToHub();
    } else if (data.type === 'telemetry') {
      const target = players.get(data.peerId) || getPlayerArray().find((p) => p.id === data.playerId);
      if (target) sendSafe(target.conn, { t: 'tel', d: data.data });
    } else if (data.type === 'haptic') {
      const target = players.get(data.peerId) || getPlayerArray().find((p) => p.id === data.playerId);
      if (target) sendSafe(target.conn, { t: 'hap', p: data.pattern });
    }
  });

  function handleRemoteNav(dir) {
    const list = getFilteredGames().filter((g) => g.status === 'playable');
    if (list.length === 0) return;
    if (dir === 'right' || dir === 'down') {
      selectedIdx = (selectedIdx + 1) % list.length;
      renderGamesGrid();
    } else if (dir === 'left' || dir === 'up') {
      selectedIdx = (selectedIdx - 1 + list.length) % list.length;
      renderGamesGrid();
    } else if (dir === 'ok') {
      launchGame(list[selectedIdx] || list[0]);
    }
  }

  // ---- Persistent PeerJS Host (NO player limit!) ----
  function initPeer() {
    if (typeof window.Peer !== 'function') {
      el.statusText.textContent = 'PeerJS Offline';
      console.error('[ARCADE HUB] PeerJS CDN failed to load.');
      return;
    }

    if (peer) {
      try { peer.destroy(); } catch (_) {}
      peer = null;
    }

    roomCode = String(Math.floor(1000 + Math.random() * 9000));
    peer = new window.Peer(`${PEER_PREFIX}${roomCode}`, {
      config: { iceServers: ICE_SERVERS },
    });

    peer.on('open', () => {
      peerRetries = 0;
      controllerUrl = buildControllerUrl(roomCode);
      el.roomCodeText.textContent = roomCode;
      el.headerRoomChip.textContent = `ROOM ${roomCode}`;
      renderQR(controllerUrl);
      console.log(`[ARCADE HUB] Unlimited Room Ready: ${roomCode} | Controller: ${controllerUrl}`);
    });

    peer.on('connection', (conn) => {
      const peerId = conn.peer;

      conn.on('data', (data) => {
        if (!data || typeof data !== 'object') return;

        // Fast-path compact packet relay for shooter/racing (20–30 Hz!)
        if (data.t === 'm' || data.t === 'r' || data.t === 'a') {
          const p = players.get(peerId);
          if (p && activeGame) {
            postToGame({
              type: 'input',
              playerId: p.id,
              peerId: p.peerId,
              slot: p.slot,
              pkt: data,
            });
          }
          return;
        }

        if (data.type === 'join') {
          if (players.has(peerId)) return;
          const idx = nextSeq++;
          const name = String(data.name || `Player ${idx}`).trim().slice(0, 14) || `Player ${idx}`;
          const player = {
            id: idx,
            peerId,
            slot: players.size,
            name,
            color: generatePlayerColor(idx - 1),
            initials: getInitials(name),
            conn,
          };
          players.set(peerId, player);

          const isHost = player === getHostPlayer();
          console.log(`[ARCADE HUB] Phone Connected (${players.size} total): "${player.name}" [${player.color}]`);
          sendSafe(conn, {
            type: 'welcome',
            playerId: player.id,
            peerId,
            slot: player.slot,
            name: player.name,
            color: player.color,
            isHost,
            roomCode,
          });

          renderPlayers();
          syncControllerLayouts();
          if (activeGame) postToGame({ type: 'players', players: getPublicPlayers() });
          return;
        }

        const player = players.get(peerId);
        if (!player) return;

        if (data.type === 'hub_nav' && player === getHostPlayer() && !activeGame) {
          handleRemoteNav(data.dir);
        } else if (data.type === 'launch_game' && player === getHostPlayer()) {
          launchGame(data.gameId);
        } else if (data.type === 'exit_game' && player === getHostPlayer()) {
          exitGameToHub();
        } else if (data.type === 'input' && activeGame) {
          postToGame({
            type: 'input',
            playerId: player.id,
            peerId: player.peerId,
            slot: player.slot,
            input: data.input,
          });
        }
      });

      const onClose = () => {
        const player = players.get(peerId);
        if (!player) return;
        players.delete(peerId);
        console.log(`[ARCADE HUB] Phone disconnected: "${player.name}" (${players.size} left)`);
        renderPlayers();
        syncControllerLayouts();
        if (activeGame) postToGame({ type: 'players', players: getPublicPlayers() });
      };
      conn.on('close', onClose);
      conn.on('error', onClose);
    });

    peer.on('error', (err) => {
      console.error('[ARCADE HUB] PeerJS error:', err);
      if (err.type === 'unavailable-id' && peerRetries < 5) {
        peerRetries++;
        initPeer();
      }
    });
  }

  el.copyLinkBtn.addEventListener('click', async () => {
    if (!controllerUrl) return;
    try {
      await navigator.clipboard.writeText(controllerUrl);
      el.copyLinkBtn.textContent = 'Copied!';
      setTimeout(() => { el.copyLinkBtn.textContent = 'Copy Controller Link'; }, 1400);
    } catch (_) {}
  });

  el.exitGameBtn.addEventListener('click', exitGameToHub);

  renderTabs();
  renderGamesGrid();
  renderPlayers();
  initPeer();
})();
