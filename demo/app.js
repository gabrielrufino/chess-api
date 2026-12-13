import { Chess } from 'https://cdn.jsdelivr.net/npm/chess.js@1.4.0/+esm';

// =============================================================================
// CONFIGURATION — change API_BASE_URL to point to your Chess API instance,
// or append ?api=https://your-host to the demo URL without touching the code.
// =============================================================================
const isLocalhost = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(window.location.hostname);
const API_BASE_URL = (
  new URLSearchParams(window.location.search).get('api')
  || (isLocalhost ? 'http://localhost:3000' : 'https://chess-api.gabrielrufino.com')
).replace(/\/+$/, '');
// =============================================================================

const SESSION_KEY = 'chess-api-demo-session';
const NICKNAME_RE = /^[a-zA-Z0-9_-]{3,30}$/;

// ── Application State ─────────────────────────────────────────────────────────
const state = {
  token: null,       // JWT Bearer token
  playerId: null,    // MongoDB _id of the Player document
  gameId: null,      // MongoDB _id of the active Game document
  playerColor: null, // 'white' | 'black'
  nickname: null,    // our display name
  myRating: null,    // Elo after registration
  setupGuestToken: null, // guest minted for the nickname suggestion, reused on join
  guestUserId: null, // id of that guest user (matches Player.userId)
  sse: null,         // EventSource instance
  sseClosed: false,  // true when we stopped the stream on purpose
  reconnectTimer: null,
  reconnectAttempt: 0,
  chess: null,       // chess.js instance (client-side validation)
  board: null,       // chessboard.js instance
  gameData: null,    // latest game data from server
  visualClockTimer: null,
  statusRestoreTimer: null,
  waitTimer: null,
  waitStart: null,
  hydratedFor: null, // gameId whose opponent was hydrated
  selectedSquare: null,
  selectedTargets: new Map(), // destination -> isCapture
  resizeHandler: null,
  clickBound: false,
};

// ── DOM helpers ───────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

const STATUS_VARIANTS = ['waiting', 'your-turn', 'opponent', 'over', 'error'];

function setStatus(text, cls = '') {
  const bar = $('status-bar');
  const txt = $('status-text');
  STATUS_VARIANTS.forEach((v) => bar.classList.toggle(v, v === cls));
  txt.textContent = text;

  // Spinner only while connecting or waiting for an opponent
  const spinner = bar.querySelector('.spinner');
  if (cls === 'waiting' || cls === '') {
    if (!spinner) {
      const s = document.createElement('span');
      s.className = 'spinner';
      bar.prepend(s);
    }
  } else if (spinner) {
    spinner.remove();
  }
}

function renderTurnStatus() {
  if (!state.gameData || state.gameData.status !== 'IN_PROGRESS') return;
  if (myTurn()) {
    setStatus('Your turn: drag, tap, or type a move', 'your-turn');
  } else {
    setStatus('Waiting for opponent\'s move…', 'opponent');
  }
}

function showMoveError(msg) {
  setStatus(msg, 'error');
  clearTimeout(state.statusRestoreTimer);
  state.statusRestoreTimer = setTimeout(renderTurnStatus, 2500);
}

function showSetupError(msg) {
  const el = $('setup-error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

function showSetupNote(msg) {
  const el = $('setup-note');
  el.textContent = msg || '';
  el.hidden = !msg;
}

function showFieldError(id, msg) {
  const el = $(id);
  el.textContent = msg || '';
  el.hidden = !msg;
}

function setConnStatus(kind, text) {
  const pill = $('conn-pill');
  pill.hidden = false;
  pill.className = `conn-pill ${kind}`;
  $('conn-text').textContent = text;
}

async function copyText(text) {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to legacy path */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

function flashLabel(btn, label, ms = 1600) {
  const original = btn.textContent;
  btn.textContent = label;
  setTimeout(() => { btn.textContent = original; }, ms);
}

// ── API helpers ───────────────────────────────────────────────────────────────
async function apiFetch(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers['Authorization'] = `Bearer ${state.token}`;

  const res = await fetch(`${API_BASE_URL}${path}`, { ...options, headers });
  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    const msg = body?.message || `HTTP ${res.status}`;
    throw new Error(Array.isArray(msg) ? msg.join(', ') : msg);
  }
  return body;
}

// ── Step 1 — Create guest user ─────────────────────────────────────────────
async function createGuestUser() {
  return apiFetch('/guest-users', { method: 'POST', body: JSON.stringify({}) }); // { id, token }
}

// ── Step 1b — Fetch nickname suggestion ───────────────────────────────────────
async function fetchNicknameSuggestion() {
  const data = await apiFetch('/players/nickname-suggestion');
  return data.nickname; // string
}

// ── Step 2 — Register player ───────────────────────────────────────────────
async function registerPlayer(nickname) {
  return apiFetch('/players', { method: 'POST', body: JSON.stringify({ nickname }) });
}

// ── Step 3 — Create/join game ──────────────────────────────────────────────
async function joinGame(duration) {
  return apiFetch('/games', { method: 'POST', body: JSON.stringify({ duration }) });
}

// ── Step 4 — Fetch available game modes ────────────────────────────────────
async function loadGameModes() {
  const select = $('duration');
  try {
    const durations = await apiFetch('/games/durations');
    select.replaceChildren();
    durations.forEach((mode) => {
      const opt = document.createElement('option');
      opt.value = mode.value;
      opt.textContent = mode.label;
      if (mode.value === '5min') opt.selected = true;
      select.appendChild(opt);
    });
    return true;
  } catch (err) {
    console.error('Failed to load durations:', err);
    const opt = document.createElement('option');
    opt.value = '5min';
    opt.textContent = '5 minutes (default)';
    select.replaceChildren(opt);
    return false;
  }
}

// ── Fetch current game state (resync / reconnect) ────────────────────────────
async function fetchGameState() {
  try {
    const [game, boardData] = await Promise.all([
      apiFetch(`/games/${state.gameId}`),
      apiFetch(`/games/${state.gameId}/board`),
    ]);
    handleGameUpdate(game, boardData);
  } catch (err) {
    showMoveError(`Sync error: ${err.message}`);
  }
}

// ── Session persistence ───────────────────────────────────────────────────────
// The tab's identity (guest token + player) outlives a finished game so
// "Play again" can reuse it; gameId is dropped when leaving a game.
function persistSession() {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify({
    token: state.token,
    playerId: state.playerId,
    gameId: state.gameId,
    nickname: state.nickname,
    playerColor: state.playerColor,
    myRating: state.myRating,
  }));
}

function clearSession() {
  sessionStorage.removeItem(SESSION_KEY);
}

// ── Game update handling ──────────────────────────────────────────────────────
function handleGameUpdate(game, boardData) {
  state.gameData = game;
  const { status, blackPlayerId } = game;
  const { fen } = boardData;

  // Clocks only matter once a second player has started the clocks ticking
  const hasClocks = typeof game.whiteTimeRemainingMs === 'number' &&
    typeof game.blackTimeRemainingMs === 'number' &&
    status !== 'WAITING_PLAYER';
  $('clocks-container').hidden = !hasClocks;

  // Update chessboard position (selection highlights are re-applied below)
  if (state.board && fen) {
    state.board.position(fen, false);
    try { state.chess.load(fen); } catch { /* invalid fen — keep current state */ }
    clearSelectionVisuals();
    applySelectionVisuals();
  }

  renderMoveLog(game.pgn || '');

  renderPlayers(game);
  if (status !== 'WAITING_PLAYER' && !game.whitePlayer && !game.blackPlayer && state.hydratedFor !== state.gameId) {
    state.hydratedFor = state.gameId;
    void hydrateOpponent();
  }

  if (status === 'WAITING_PLAYER') {
    setStatus('Waiting for an opponent…', 'waiting');
    $('players-chip').textContent = blackPlayerId ? '2/2 players' : '1/2 players';
    showWaitingCard(true);
    $('play-card').hidden = true;
    renderGameActions();
    return;
  }

  hideWaitingCard();

  if (status === 'CHECKMATE' || status === 'TIMEOUT' || status === 'DRAW' || status === 'RESIGNED') {
    endGame(game, status);
    return;
  }

  // IN_PROGRESS
  renderTurnStatus();
  updateTurnDots();
  renderGameActions();
  $('play-card').hidden = !myTurn();
  $('move-input').value = '';
}

function renderPlayers(game) {
  const serverColor = resolveColor(game);
  if (serverColor && serverColor !== state.playerColor) {
    // The join response is unpopulated; the first snapshot is the truth.
    state.playerColor = serverColor;
    if (state.board) {
      try { state.board.orientation(serverColor); } catch { /* board gone */ }
    }
    updateTurnDots();
  }
  const myColor = state.playerColor || 'white';
  const oppColor = myColor === 'white' ? 'black' : 'white';
  const opp = oppColor === 'white' ? game.whitePlayer : game.blackPlayer;
  const me = myColor === 'white' ? game.whitePlayer : game.blackPlayer;

  $('opp-name-label').textContent = opp?.nickname || 'Opponent';
  $('opp-rating-label').textContent = opp?.rating ? `Elo ${opp.rating}` : '';
  $('opp-color-dot').className = `color-dot ${oppColor}`;
  if (me?.nickname) {
    state.nickname = me.nickname; // the identity the server actually plays with
    $('my-name-label').textContent = me.nickname;
  } else {
    $('my-name-label').textContent = state.nickname || '—';
  }
  const rating = me?.rating ?? state.myRating;
  $('my-rating-label').textContent = rating ? `Elo ${rating}` : '';
  $('my-color-dot').className = `color-dot ${myColor}`;
}

async function hydrateOpponent() {
  // Some SSE events carry unpopulated player refs; the REST read is populated.
  try {
    const game = await apiFetch(`/games/${state.gameId}`);
    state.gameData = game;
    renderPlayers(game);
    if (game.status === 'IN_PROGRESS') updateTurnDots();
  } catch { /* the next SSE snapshot will carry it */ }
}

function endGame(game, status) {
  stopSSE();
  $('conn-pill').hidden = true;
  const winner = String(game.winnerId?._id || game.winnerId || '');
  const mySide = resolveColor(game) || state.playerColor;
  const myPlayerId = mySide === 'white'
    ? (game.whitePlayer?._id || game.whitePlayerId)
    : (game.blackPlayer?._id || game.blackPlayerId);
  const me = String(myPlayerId || state.playerId || '');
  let msg;
  if (status === 'RESIGNED') {
    msg = winner === me ? '🏳️ Opponent resigned — you win!' : '🏳️ You resigned.';
  } else if (status === 'DRAW' || !winner) {
    msg = '🤝 Game ended in a draw.';
  } else if (winner === me) {
    msg = status === 'CHECKMATE' ? '🏆 Checkmate — you won!' : '🏆 You won on time.';
  } else {
    msg = status === 'CHECKMATE' ? '💀 Checkmate — you lost.' : '💀 You lost on time.';
  }
  setStatus(msg, 'over');
  $('claim-timeout-btn').hidden = true;
  $('claim-hint').hidden = true;
  $('play-card').hidden = true;
  $('opp-turn-dot').classList.remove('on');
  $('my-turn-dot').classList.remove('on');
  renderGameActions();
  updateClocksVisuals();
}

function myTurn() {
  if (!state.chess || !state.playerColor || !state.gameData) return false;
  if (state.gameData.status !== 'IN_PROGRESS') return false;
  return (state.chess.turn() === 'w') === (state.playerColor === 'white');
}

function updateTurnDots() {
  const turn = state.chess ? state.chess.turn() : 'w';
  const whiteToMove = turn === 'w';
  const oppColor = state.playerColor === 'white' ? 'black' : 'white';
  $('my-turn-dot').classList.toggle('on', state.gameData?.status === 'IN_PROGRESS' &&
    (whiteToMove === (state.playerColor === 'white')));
  $('opp-turn-dot').classList.toggle('on', state.gameData?.status === 'IN_PROGRESS' &&
    (whiteToMove === (oppColor === 'white')));
}

// ── Move log ──────────────────────────────────────────────────────────────────
function resultToken() {
  const g = state.gameData;
  if (!g) return '*';
  if (g.status === 'DRAW') return '1/2-1/2';
  if (g.status !== 'CHECKMATE' && g.status !== 'TIMEOUT' && g.status !== 'RESIGNED') return '*';
  const winner = String((g.winnerId && (g.winnerId._id || g.winnerId)) || '');
  if (!winner) return '1/2-1/2';
  const white = String((g.whitePlayer && g.whitePlayer._id) || g.whitePlayerId || '');
  return winner === white ? '1-0' : '0-1';
}

// The API stores PGN with placeholder headers and an unfinished result;
// present the true outcome using winnerId and populated players.
function fullPgn() {
  let pgn = state.gameData?.pgn || '';
  if (!pgn) return '';
  const w = state.gameData.whitePlayer?.nickname;
  const b = state.gameData.blackPlayer?.nickname;
  if (w) pgn = pgn.replace('[White "?"]', `[White "${w}"]`);
  if (b) pgn = pgn.replace('[Black "?"]', `[Black "${b}"]`);
  const res = resultToken();
  if (res !== '*') {
    pgn = pgn.replace('[Result "*"]', `[Result "${res}"]`).replace(/\s\*\s*$/, ` ${res}`);
  }
  return pgn;
}

function renderMoveLog(pgn) {
  const log = $('moves-log');
  log.replaceChildren();

  const body = (pgn || '').replace(/\[[^\]]*\]\s*/g, '').trim();
  const resultMatch = body.match(/(1-0|0-1|1\/2-1\/2|\*)\s*$/);
  const movesText = resultMatch ? body.slice(0, resultMatch.index).trim() : body;
  const tokens = movesText.split(/\s+/).filter(Boolean);

  let row = null;
  tokens.forEach((tok) => {
    if (/^\d+\.+$/.test(tok)) {
      row = document.createElement('div');
      row.className = 'move-row';
      const num = document.createElement('span');
      num.className = 'move-num';
      num.textContent = tok.replace(/\.+$/, '');
      row.appendChild(num);
      log.appendChild(row);
      return;
    }
    if (!row) return; // SAN before any move number — malformed PGN, skip
    const side = row.children.length === 1 ? 'move-w' : (row.children.length === 2 ? 'move-b' : null);
    if (!side) return;
    const cell = document.createElement('span');
    cell.className = side;
    cell.textContent = tok;
    row.appendChild(cell);
  });

  const rows = log.querySelectorAll('.move-row');
  const last = rows[rows.length - 1];
  if (last) last.classList.add('last');
  if (resultMatch) {
    let token = resultMatch[1];
    if (token === '*') token = resultToken();
    if (token !== '*') {
      const res = document.createElement('span');
      res.className = 'pgn-result';
      res.textContent = token;
      log.appendChild(res);
    }
  }
  log.scrollTop = log.scrollHeight;
}

// ── Board interaction: highlights ────────────────────────────────────────────
function squareEl(name) {
  return document.querySelector(`#board .square-${name}`);
}

function clearSquareMarkings() {
  document.querySelectorAll('#board .sq-src, #board .sq-target, #board .sq-capture')
    .forEach((el) => el.classList.remove('sq-src', 'sq-target', 'sq-capture'));
}

function applySelectionVisuals() {
  if (!state.selectedSquare) return;
  squareEl(state.selectedSquare)?.classList.add('sq-src');
  state.selectedTargets.forEach((isCapture, to) => {
    squareEl(to)?.classList.add(isCapture ? 'sq-capture' : 'sq-target');
  });
}

function clearSelectionVisuals() {
  state.selectedSquare = null;
  state.selectedTargets.clear();
  clearSquareMarkings();
}

function onMouseoverSquare(square, piece) {
  // Hover hints only when nothing is selected (click-to-move) and it's our turn
  if (state.selectedSquare || !piece || !state.chess) return;
  if (!myTurn() || !piece.startsWith(myColorLetter())) return;
  if (!state.chess.moves({ square, verbose: true }).length) return;
  squareEl(square)?.classList.add('sq-src');
}

function onMouseoutSquare(square) {
  if (state.selectedSquare) return;
  squareEl(square)?.classList.remove('sq-src');
}

function myColorLetter() {
  return state.playerColor === 'white' ? 'w' : 'b';
}

function onDragStart(source, piece) {
  if (!state.chess || state.chess.isGameOver()) return false;
  if (!myTurn()) return false;
  if (piece.startsWith(myColorLetter() === 'w' ? 'b' : 'w')) return false;
  return true;
}

function onDrop(source, target) {
  const san = validateLocalMove({ from: source, to: target, promotion: 'q' });
  if (!san) return 'snapback';
  void postMove(san);
}

// chess.js v1 throws on illegal moves; returns the SAN of the (undone) move
function validateLocalMove(input) {
  let move;
  try {
    move = state.chess.move(input);
  } catch {
    return null;
  }
  if (!move) return null;
  const san = move.san;
  state.chess.undo();
  return san;
}

async function postMove(san) {
  clearSelectionVisuals();
  try {
    await apiFetch(`/games/${state.gameId}/moves`, {
      method: 'POST',
      body: JSON.stringify({ move: san }),
    });
  } catch (err) {
    // Server is the source of truth: bounce the board back to our local state
    if (state.board) state.board.position(state.chess.fen(), false);
    applySelectionVisuals();
    showMoveError(`"${san}" rejected: ${err.message}`);
  }
}

// ── Click/tap-to-move ─────────────────────────────────────────────────────────
function pieceAt(square) {
  // chessboard.js 1.0.0 has no board.get() — read from the local chess.js state
  const p = state.chess && state.chess.get(square);
  return p ? p.color + p.type.toUpperCase() : null;
}

function onSquareClick(square) {
  if (!state.board || !state.chess) return;
  const piece = pieceAt(square);

  if (state.selectedSquare) {
    if (square === state.selectedSquare) { clearSelectionVisuals(); return; }
    if (state.selectedTargets.has(square)) {
      const from = state.selectedSquare;
      const san = validateLocalMove({ from, to: square, promotion: 'q' });
      clearSelectionVisuals();
      if (san) void postMove(san);
      return;
    }
    clearSelectionVisuals();
    if (piece && piece.startsWith(myColorLetter()) && myTurn()) selectSquare(square);
    return;
  }
  if (!myTurn() || !piece || !piece.startsWith(myColorLetter())) return;
  selectSquare(square);
}

function selectSquare(square) {
  const moves = state.chess.moves({ square, verbose: true });
  if (!moves.length) return;
  state.selectedSquare = square;
  state.selectedTargets = new Map(moves.map((m) => [m.to, m.flags.includes('c') || m.flags.includes('e')]));
  clearSquareMarkings();
  applySelectionVisuals();
}

// ── Init chessboard ───────────────────────────────────────────────────────────
function initBoard(orientation) {
  if (state.board) {
    try { state.board.destroy(); } catch { /* already torn down */ }
    state.board = null;
  }
  state.chess = new Chess();
  clearSelectionVisuals();

  // chessboard.js 1.0 drag is mouse-only; on touch we disable drag and rely
  // on square clicks (tap-to-move) instead.
  const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  state.board = Chessboard('board', {
    draggable: !coarse,
    position: 'start',
    orientation,
    onDragStart,
    onDrop,
    onSnapbackEnd,
    onMouseoverSquare,
    onMouseoutSquare,
    pieceTheme: 'pieces/wikipedia/{piece}.png',
  });

  // chessboard.js 1.0.0 has no onSquareClick, and its mousedown handler both
  // preventDefaults and re-parents the dragged piece — so click and pointerup
  // never reach the board with a usable target. Resolve the square at
  // pointerdown time and confirm a short, still press on window's pointerup.
  if (!state.clickBound) {
    const container = $('board-container');
    const squareFromTarget = (target) => {
      const el = target && target.closest && target.closest('.square-55d63');
      const match = el && el.className.match(/\bsquare-([a-h][1-8])\b/);
      return match ? match[1] : null;
    };
    let press = null;
    container.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const square = squareFromTarget(event.target);
      if (!square) return;
      press = { x: event.clientX, y: event.clientY, t: Date.now(), square };
    });
    window.addEventListener('pointerup', (event) => {
      if (!press || event.button !== 0) return;
      const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y);
      const held = Date.now() - press.t;
      const { square } = press;
      press = null;
      if (moved > 12 || held > 800) return; // a drag or a long-press, not a click
      onSquareClick(square);
    });
    state.clickBound = true;
  }

  if (!state.resizeHandler) {
    state.resizeHandler = () => { if (state.board) state.board.resize(); };
    window.addEventListener('resize', state.resizeHandler);
  }
}

function onSnapbackEnd() {
  if (state.board) state.board.position(state.chess.fen(), false);
  applySelectionVisuals();
}

// ── Waiting card ──────────────────────────────────────────────────────────────
function showWaitingCard(visible) {
  const card = $('waiting-card');
  if (!visible) { hideWaitingCard(); return; }
  if (!card.hidden) return;
  card.hidden = false;
  state.waitStart = Date.now();
  clearInterval(state.waitTimer);
  state.waitTimer = setInterval(() => {
    const secs = Math.floor((Date.now() - state.waitStart) / 1000);
    $('wait-timer').textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  }, 1000);
}

function hideWaitingCard() {
  $('waiting-card').hidden = true;
  clearInterval(state.waitTimer);
  state.waitTimer = null;
}

// ── SSE lifecycle ────────────────────────────────────────────────────────────
function startSSE() {
  if (!state.gameId) return;
  if (state.sse) { state.sse.close(); state.sse = null; }
  state.sseClosed = false;

  // Include JWT in query string for authentication (EventSource doesn't support headers)
  const url = `${API_BASE_URL}/games/${state.gameId}/sse?token=${encodeURIComponent(state.token || '')}`;
  const es = new EventSource(url);
  state.sse = es;

  // Guard against stale instances: EventSource may auto-retry an old stream,
  // and its callbacks must never override a newer connection or the UI state.
  es.onopen = () => {
    if (state.sse !== es || state.sseClosed) return;
    state.reconnectAttempt = 0;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    setConnStatus('live', 'Live');
    void fetchGameState(); // resync anything missed while disconnected
  };

  es.onmessage = (event) => {
    if (state.sse !== es || state.sseClosed) return;
    try {
      const payload = JSON.parse(event.data);
      handleGameUpdate(payload.game, payload.board);
    } catch (err) {
      console.error('Failed to parse SSE message:', err);
    }
  };

  es.onerror = () => {
    if (state.sseClosed || state.sse !== es) return;
    if (es.readyState === EventSource.CLOSED) {
      setConnStatus('offline', 'Reconnecting…');
      scheduleManualReconnect();
    } else {
      setConnStatus('reconnecting', 'Reconnecting…'); // browser retries automatically
    }
  };

  if (!state.visualClockTimer) {
    state.visualClockTimer = setInterval(updateClocksVisuals, 100);
  }
}

function scheduleManualReconnect() {
  if (state.reconnectTimer) return;
  const delay = Math.min(30000, 1000 * 2 ** state.reconnectAttempt++);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.gameId && state.board) startSSE();
  }, delay);
}

function stopSSE() {
  state.sseClosed = true;
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  if (state.visualClockTimer) {
    clearInterval(state.visualClockTimer);
    state.visualClockTimer = null;
  }
  hideWaitingCard();
}

// ── Clock visuals ─────────────────────────────────────────────────────────────
function updateClocksVisuals() {
  const gameData = state.gameData;
  if (!gameData || !state.chess) return;
  if (typeof gameData.whiteTimeRemainingMs !== 'number' || typeof gameData.blackTimeRemainingMs !== 'number') {
    return; // Unlimited
  }

  let wTime = gameData.whiteTimeRemainingMs;
  let bTime = gameData.blackTimeRemainingMs;
  const chessTurn = state.chess.turn(); // 'w' | 'b'
  const inProgress = gameData.status === 'IN_PROGRESS';

  // Extrapolate the running clock locally between SSE events
  if (inProgress && gameData.lastMoveAt) {
    const elapsed = Math.max(0, Date.now() - new Date(gameData.lastMoveAt).getTime());
    if (chessTurn === 'w') wTime -= elapsed; else bTime -= elapsed;
  }

  wTime = Math.max(0, wTime);
  bTime = Math.max(0, bTime);

  $('white-clock').textContent = formatTime(wTime);
  $('black-clock').textContent = formatTime(bTime);
  $('white-clock-row').classList.toggle('active', inProgress && chessTurn === 'w');
  $('black-clock-row').classList.toggle('active', inProgress && chessTurn === 'b');
  $('white-clock-row').classList.toggle('low', inProgress && wTime <= 30000);
  $('black-clock-row').classList.toggle('low', inProgress && bTime <= 30000);

  // Claim timeout appears only when it is actually our turn to claim it
  const claimBtn = $('claim-timeout-btn');
  const claimHint = $('claim-hint');
  const canClaim = inProgress && chessTurn !== myColorLetter() &&
    ((chessTurn === 'w' && wTime === 0) || (chessTurn === 'b' && bTime === 0));
  claimBtn.hidden = !canClaim;
  claimHint.hidden = !canClaim;
}

function formatTime(ms) {
  // Math.ceil matches physical chess clocks: 0.1s still shows :01
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

// ── Identity / color resolution ─────────────────────────────────────────────
function decodeJwtSub(token) {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return String(payload.sub || '');
  } catch {
    return '';
  }
}

function myUserId() {
  return String(state.guestUserId || decodeJwtSub(state.token || ''));
}

// Which side am I? Prefer the server's populated players (authoritative —
// the server may play as another of this user's players); then fall back to
// matching our own playerId. Returns null when undetermined.
function resolveColor(game) {
  const sub = myUserId();
  if (sub) {
    if (String(game.whitePlayer?.userId || '') === sub) return 'white';
    if (String(game.blackPlayer?.userId || '') === sub) return 'black';
  }
  // whitePlayerId / blackPlayerId may be ObjectId strings or populated objects
  const getId = (v) => String((v && typeof v === 'object' ? v._id || v.id : v) || '');
  const me = String(state.playerId || '');
  if (me && getId(game.whitePlayerId).includes(me)) return 'white';
  if (me && getId(game.blackPlayerId).includes(me)) return 'black';
  return null;
}

// ── Game screen lifecycle ─────────────────────────────────────────────────────
function showGameScreen() {
  $('setup-screen').hidden = true;
  $('game-screen').classList.add('active');
  renderGameActions();
  setConnStatus('reconnecting', 'Connecting…');
  setStatus('Connecting…', '');
  initBoard(state.playerColor);
  startSSE();
}

function renderGameActions() {
  const status = state.gameData?.status;
  const over = ['CHECKMATE', 'TIMEOUT', 'DRAW', 'RESIGNED'].includes(status);
  $('resign-btn').hidden = status !== 'IN_PROGRESS';
  $('resign-confirm').hidden = true;
  showFieldError('resign-error', '');
  $('leave-btn').hidden = status !== 'WAITING_PLAYER';
  $('play-again-btn').hidden = !over;
  $('copy-pgn-btn').hidden = !over;
}

async function resetToSetup(prefillNickname) {
  stopSSE();
  if (state.board) {
    try { state.board.destroy(); } catch { /* already gone */ }
    state.board = null;
  }
  state.chess = null;
  state.gameData = null;
  state.gameId = null;
  state.playerColor = null;
  state.hydratedFor = null;
  persistSession(); // keep identity, drop the game
  $('conn-pill').hidden = true;
  $('game-screen').classList.remove('active');
  $('setup-screen').hidden = false;
  if (prefillNickname) $('guest-name').value = prefillNickname;
  showSetupError('');
  syncIdentityField();
  // A restored session skips the initial loadGameModes — fetch modes on
  // demand so "Play again" doesn't strand the user on "Loading modes…".
  const hasModes = Array.from($('duration').options).some((o) => o.value);
  $('join-btn').disabled = !hasModes;
  $('join-btn').textContent = 'Join a game';
  if (!hasModes) {
    await loadGameModes();
    $('join-btn').disabled = false;
  }
}

// ── Main flow — triggered by the setup form ──────────────────────────────────
async function enterGame(event) {
  event.preventDefault();
  const btn = $('join-btn');
  const nickname = $('guest-name').value.trim();
  const duration = $('duration').value;

  if (!NICKNAME_RE.test(nickname)) {
    showSetupError('Pick a nickname of 3–30 letters, numbers, "_" or "-".');
    $('guest-name').focus();
    return;
  }
  if (!duration) {
    showSetupError('Loading game modes — one moment.');
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Joining…';
  showSetupError('');

  let createdPlayerId = null;
  try {
    // 1. Guest session: keep the tab's existing token (reload / play again),
    // otherwise reuse the one from the nickname suggestion, otherwise mint one
    if (!state.token) {
      if (state.setupGuestToken) {
        state.token = state.setupGuestToken;
      } else {
        const guest = await createGuestUser();
        state.token = guest.token;
        state.setupGuestToken = guest.token;
        state.guestUserId = String(guest.id);
      }
    }

    // 2. Reuse this tab's player, find an owned one, or register
    let player = null;
    if (state.playerId) {
      player = { _id: state.playerId, rating: state.myRating, nickname: state.nickname };
    } else {
      try {
        const list = await apiFetch(`/players?nickname=${encodeURIComponent(nickname)}`);
        player = (list.data || []).find((p) => String(p.userId) === myUserId()) || null;
      } catch { /* listing is best-effort; registration path below */ }
      if (!player) {
        player = await registerPlayer(nickname);
        createdPlayerId = String(player._id);
      }
    }
    state.playerId = String(player._id);
    state.myRating = player.rating ?? null;
    state.nickname = nickname;

    // 3. Join a waiting game, or start one
    const game = await joinGame(duration);
    state.gameId = String(game._id);
    state.playerColor = resolveColor(game) || 'white'; // snapshot corrects it
    persistSession();

    // 4. Switch UI
    showGameScreen();

  } catch (err) {
    // Roll back a freshly registered player so retries don't pile up orphans;
    // the tab's existing identity (token/player) always survives a failed join.
    if (createdPlayerId) {
      apiFetch(`/players/${createdPlayerId}`, { method: 'DELETE' }).catch(() => {});
    }
    state.gameId = null;
    persistSession();
    showSetupError(err.message);
    btn.disabled = false;
    btn.textContent = 'Join a game';
  }
}

// The tab keeps one identity; after the first join the nickname belongs to
// the server, so the field locks to avoid registering stray players.
function syncIdentityField() {
  const input = $('guest-name');
  const hint = $('nickname-hint');
  const refresh = $('refresh-nickname-btn');
  if (state.playerId && state.nickname) {
    input.value = state.nickname;
    input.readOnly = true;
    refresh.disabled = true;
    hint.textContent = 'This tab keeps its identity. Open a new tab to play as someone else.';
  } else {
    input.readOnly = false;
    refresh.disabled = false;
  }
}

// ── Load a nickname suggestion from the API ───────────────────────────────────
async function loadNicknameSuggestion() {
  const input = $('guest-name');
  try {
    // The endpoint is behind AuthGuard, so we need a guest token. We keep it
    // around — enterGame reuses it instead of minting a second guest per join.
    if (!state.setupGuestToken) {
      const guest = await createGuestUser();
      state.setupGuestToken = guest.token;
      state.guestUserId = String(guest.id);
    }
    state.token = state.setupGuestToken;
    try {
      const currentName = input.value.trim();
      if (currentName) {
        // Dismiss the old suggestion reservation so it frees up for others.
        await apiFetch(`/players/nickname-suggestion/${encodeURIComponent(currentName)}`, { method: 'DELETE' })
          .catch(() => { /* reservations expire automatically */ });
      }
      input.value = await fetchNicknameSuggestion();
      input.placeholder = 'Your nickname';
      return true;
    } finally {
      state.token = null;
    }
  } catch {
    // API unreachable — leave the field empty rather than inventing a name
    input.value = '';
    input.placeholder = 'Pick a nickname';
    return false;
  }
}

// ── Restore a session that survived a refresh ─────────────────────────────────
async function restoreSession() {
  let saved = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
  } catch { saved = null; }
  if (!saved?.token) return false;

  // Hydrate the tab identity even when there is no live game to restore
  Object.assign(state, {
    token: saved.token,
    setupGuestToken: saved.token,
    playerId: saved.playerId || null,
    nickname: saved.nickname || null,
    playerColor: saved.playerColor || null,
    myRating: saved.myRating ?? null,
  });
  if (!saved.gameId) return false;

  state.gameId = saved.gameId;

  try {
    const game = await apiFetch(`/games/${state.gameId}`);
    if (game && resolveColor(game)) {
      state.playerColor = resolveColor(game);
      showGameScreen();
      return true;
    }
  } catch { /* stale or dead game */ }

  clearSession();
  Object.assign(state, { token: null, playerId: null, gameId: null, playerColor: null });
  return false;
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  $('setup-screen').addEventListener('submit', enterGame);

  $('refresh-nickname-btn').addEventListener('click', async () => {
    const btn = $('refresh-nickname-btn');
    btn.disabled = true;
    btn.classList.add('spinning');
    btn.setAttribute('aria-busy', 'true');
    await loadNicknameSuggestion();
    btn.disabled = false;
    btn.classList.remove('spinning');
    btn.removeAttribute('aria-busy');
  });

  const apiDocsLink = $('api-docs-link');
  if (apiDocsLink) apiDocsLink.href = `${API_BASE_URL}/api`;

  $('claim-timeout-btn').addEventListener('click', async () => {
    const btn = $('claim-timeout-btn');
    btn.disabled = true;
    showFieldError('claim-error', '');
    try {
      await apiFetch(`/games/${state.gameId}/claim-timeout`, { method: 'POST' });
    } catch (err) {
      showFieldError('claim-error', `Couldn't claim timeout: ${err.message}`);
      setTimeout(() => showFieldError('claim-error', ''), 4000);
    } finally {
      btn.disabled = false;
    }
  });

  $('move-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('move-input');
    const raw = input.value.trim();
    if (!raw) return;
    if (!myTurn()) {
      showFieldError('move-error', "It's not your turn yet.");
      return;
    }
    const san = validateLocalMove(raw);
    if (!san) {
      showFieldError('move-error', `"${raw}" is not a legal move.`);
      return;
    }
    showFieldError('move-error', '');
    input.value = '';
    void postMove(san);
  });

  $('copy-link-btn').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const ok = await copyText(window.location.href);
    flashLabel(btn, ok ? 'Link copied!' : 'Copy failed');
  });

  $('copy-pgn-btn').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const ok = await copyText(fullPgn());
    flashLabel(btn, ok ? 'PGN copied!' : 'No PGN yet');
  });

  $('leave-btn').addEventListener('click', () => resetToSetup(state.nickname));

  $('resign-btn').addEventListener('click', () => {
    $('resign-btn').hidden = true;
    $('resign-confirm').hidden = false;
  });
  $('resign-no-btn').addEventListener('click', () => {
    $('resign-confirm').hidden = true;
    $('resign-btn').hidden = false;
  });
  $('resign-yes-btn').addEventListener('click', async () => {
    const btn = $('resign-yes-btn');
    btn.disabled = true;
    try {
      await apiFetch(`/games/${state.gameId}/resign`, { method: 'POST' });
      // The SSE terminal update (RESIGNED) drives the UI from here
    } catch (err) {
      showFieldError('resign-error', `Couldn't resign: ${err.message}`);
      setTimeout(() => showFieldError('resign-error', ''), 4000);
      $('resign-confirm').hidden = true;
      $('resign-btn').hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  $('play-again-btn').addEventListener('click', () => resetToSetup(state.nickname));

  // Coming back to the tab after it was backgrounded: resync the clocks
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.gameId &&
        state.gameData?.status === 'IN_PROGRESS') {
      void fetchGameState();
    }
  });

  if (await restoreSession()) return;
  syncIdentityField();

  // Setup screen first paint: fetch nickname + modes, report API health honestly
  const hasIdentity = Boolean(state.playerId);
  const [nicknameOk, modesOk] = await Promise.all([
    hasIdentity ? Promise.resolve(true) : loadNicknameSuggestion(),
    loadGameModes(),
  ]);
  $('join-btn').disabled = false;
  if (!nicknameOk && !modesOk) {
    showSetupNote(`Can't reach the Chess API at ${API_BASE_URL}. Start the server, then refresh.`);
  }
});
