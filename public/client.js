(function(){

// DOM refs
const boardEl = document.getElementById('board');
const moveHistoryEl = document.getElementById("moveHistory");
const statusEl = document.getElementById('status');
const infoEl = document.getElementById('info');
const logEl = document.getElementById('log');
const authArea = document.getElementById('authArea');
const userBanner = document.getElementById('userBanner');
const btnJoinRanked = document.getElementById("btnJoinRanked");
const btnJoinCasual = document.getElementById("btnJoinCasual");
const btnResign = document.getElementById('btnResign');
const rankedPopup = document.getElementById("rankedPopup");
const rankedTimer = document.getElementById("rankedTimer");
const rankedRange = document.getElementById("rankedRange");
const btnCancelRankedPopup = document.getElementById("btnCancelRanked");
const casualPopup = document.getElementById("casualPopup");
const casualStatus = document.getElementById("casualStatus");
const casualTimer = document.getElementById("casualTimer");
const btnCancelCasualPopup = document.getElementById("btnCancelCasual");
// Rematch vars
const rematchBox = document.getElementById("rematchBox");
const btnAcceptRematch = document.getElementById("btnAcceptRematch");
const btnDeclineRematch = document.getElementById("btnDeclineRematch");
const rematchText = document.getElementById("rematchText");
//Draw vars
const btnOfferDraw = document.getElementById("btnOfferDraw");

const drawBox = document.getElementById("drawBox");
const drawText = document.getElementById("drawText");
const btnDrawAccept = document.getElementById("btnDrawAccept");
const btnDrawDecline = document.getElementById("btnDrawDecline");
// Room controls
const roomListEl = document.getElementById("roomList");
const roomNameInput = document.getElementById("roomNameInput");
const btnCreateRoom = document.getElementById("btnCreateRoom");

const roomBox = document.getElementById("roomBox");
const btnRooms = document.getElementById("btnRooms");
const btnCloseRooms = document.getElementById("btnCloseRooms");

let timeSelectPurpose = null;
const timeSelectBox = document.getElementById("timeSelectBox");
const btnTimeCancel = document.getElementById("btnTimeCancel");

let whiteTime = 0;
let blackTime = 0;
let clockInterval = null;

const IS_GUEST = window.USERNAME && window.USERNAME.startsWith("Guest_");
if (IS_GUEST) disableButton(btnJoinRanked);

// Game state
let socket = null;
let game = null;
let currentRoom = null;
let myColor = null;
let selected = null;
let legalDest = [];
let lastMove = null;
let moveList = [];
window.inGame = false;
let drawOfferedThisGame = false;
let inRankedQueue = false;
let inCasualQueue = false;

// Hide login/signup if logged in
if (window.USERNAME) {
    authArea.style.display = "none";
    userBanner.style.display = "block";
    userBanner.textContent = "Logged in as: " + window.USERNAME;

    if (window.USERSTATS) {
        const s = window.USERSTATS;
        const statsBox = document.getElementById("userStats");

    statsBox.innerHTML = `
        <div class="elo-line">ELO: ${s.elo}</div>
        <div class="stats-line">
            Wins: ${s.wins} — 
            Losses: ${s.losses} — 
            Draws: ${s.draws} — 
            Games: ${s.games}
        </div>
    `;

        statsBox.style.display = "block";
    }

    document.getElementById("btnLogout").style.display = "inline-block";

    // In lobby (not in game yet)
    disableButton(btnResign);
    disableButton(btnOfferDraw);
    if (!IS_GUEST) enableButton(btnJoinRanked);
    enableButton(btnJoinCasual);
} 
else {
    // Not logged in → disable everything
    disableButton(btnJoinRanked);
    disableButton(btnJoinCasual);
    disableButton(btnResign);
    disableButton(btnOfferDraw);
}

// Connect socket only if logged in
if (window.USERNAME) connectSocket();

function connectSocket() {
  window.socket = io();

  window.socket.on("connect", () => {
    infoEl.textContent = "Connected to server";
    log("Connected to server");
  });

  window.socket.on("disconnect", () => {
    infoEl.textContent = "Disconnected";
    log("Disconnected");
    resetGameUI();
  });

  window.socket.on("waiting", (msg) => {

      if (msg.queue === "ranked") {
          infoEl.textContent = "In RANKED queue…";
          if (msg.queue === "ranked") {
            rankedPopup.style.display = "block";
            rankedTimer.textContent = "Time: 0s";
            rankedRange.textContent = "Range: ±100";
          }
      } else if (msg.queue === "casual") {
        casualPopup.style.display = "block";
        casualStatus.textContent = "Searching…";
        casualTimer.textContent = "Time: 0s";
          infoEl.textContent = "In CASUAL queue…";
      } else {
          infoEl.textContent = "Waiting for opponent...";
          log("Waiting for opponent...");
      }
  });

  window.socket.on("rankedSearchUpdate", (msg) => {
      if (window.inGame) return;
      if (rankedPopup.style.display === "none") return;

      rankedTimer.textContent = `Time: ${msg.seconds}s`;

      if (msg.range === null) {
          rankedRange.textContent = "Range: Unlimited";
      } else {
          rankedRange.textContent =
              `Range: ±${msg.range} (${msg.min}–${msg.max})`;
      }
  });

  window.socket.on("casualSearchUpdate", (data) => {
      if (window.inGame) return;
      if (casualPopup.style.display === "none") return;

      casualTimer.textContent = `Time: ${data.seconds}s`;

      if (data.expanded) {
          casualStatus.textContent = "Expanding search to all time controls…";
      }
  });

  window.socket.on("roomList", (list) => {
    if (!list.length) {
      roomListEl.innerHTML = "<i>No rooms yet</i>";
      return;
    }

    roomListEl.innerHTML = list.map(room => {
        const lock = room.locked ? "🔒" : "";
        const prettyTime =
            room.timeMode === "bullet" ? "Bullet (1 min)" :
            room.timeMode === "blitz"  ? "Blitz (5 min)"  :
            room.timeMode === "rapid"  ? "Rapid (10 min)" :
                                        room.timeMode;

        return `
          <div style="margin:8px; padding:6px; border:1px solid #555;">
            <b>${lock} ${room.name}</b> (${room.count}/2)
            <div style="opacity:0.8; font-size:14px; margin-top:3px;">
                Time Control: <b>${prettyTime}</b>
            </div>

            ${room.full ? "<i>Full</i>" : `
              ${
                room.locked
                  ? `<input type="password" id="pw_${room.id}" placeholder="Password" style="margin-left:5px;">`
                  : ""
              }
              <button onclick="joinRoom('${room.id}')">Join</button>
            `}
          </div>
        `;
    }).join("");

  });

  window.socket.on("gameStart", (msg) => {
    hideRematchPrompt();

    roomBox.style.display = "none"
    rankedPopup.style.display = "none";
    casualPopup.style.display = "none";

    currentRoom = msg.room;
    myColor = msg.color;
    game = new Chess(msg.fen);

    whiteTime = msg.timeMode === "bullet" ? 60 :
                msg.timeMode === "blitz"  ? 300 :
                msg.timeMode === "rapid"  ? 600 : 600;

    blackTime = whiteTime;

    document.getElementById("whiteClock").textContent = formatClock(whiteTime);
    document.getElementById("blackClock").textContent = formatClock(blackTime);

    moveList = [];
    moveHistoryEl.textContent = "";
    window.inGame = true;
    drawOfferedThisGame = false;
    inRankedQueue = false;
    inCasualQueue = false;
    btnJoinRanked.textContent = "Join Ranked";
    btnJoinCasual.textContent = "Join Casual";


    disableButton(btnRooms);          // can't change rooms during a game
    disableButton(btnJoinRanked);
    disableButton(btnJoinCasual);
    enableButton(btnResign);          // resign now allowed
    enableButton(btnOfferDraw);       // draw now allowed
    enableButton(btnCreateRoom);

    boardEl.innerHTML = "";
    selected = null;
    legalDest = [];
    lastMove = null;

    btnOfferDraw.disabled = false;
    btnDrawAccept.style.display = "inline-block";
    btnDrawDecline.style.display = "inline-block";
    drawBox.style.display = "none";

    window.currentGameRanked = msg.ranked;

    infoEl.textContent = msg.ranked ? "Ranked Match" : "Casual Match";

    log("Game started — you are " + myColor);
    render();
  });

  window.socket.on("moveMade", (msg) => {
      game.load(msg.fen);

      // Add SAN move to history
      moveList.push(msg.san);
      updateMoveHistory();

      lastMove = {
        fromIdx: uiIndex(idx(msg.from)),
        toIdx: uiIndex(idx(msg.to))
      };

      render();
  });

  window.socket.on("illegal", (msg) => alert("Illegal move: " + msg.reason));

  window.socket.on("drawOffered", () => {
      drawText.textContent = "Opponent offers a draw.";
      drawBox.style.display = "block";

      // HIDE accept/decline buttons for draw OFFERING player
      btnDrawAccept.style.display = "inline-block";
      btnDrawDecline.style.display = "inline-block";
  });

  window.socket.on("drawAlreadyOffered", () => {
      disableButton(btnOfferDraw);
  });

  window.socket.on("drawDeclined", () => {
      drawBox.style.display = "none";
      log("Opponent declined your draw offer.");
      btnOfferDraw.disabled = false;
  });

  window.socket.on("drawAlreadyOffered", () => {
      disableButton(btnOfferDraw);
      drawBox.style.display = "none";   // <--- stops popup from staying visible
  });

  btnDrawAccept.onclick = () => {
      window.socket.emit("acceptDraw", { room: currentRoom });

      // Reset buttons for next time
      btnDrawAccept.style.display = "inline-block";
      btnDrawDecline.style.display = "inline-block";
  };

  btnDrawDecline.onclick = () => {
      window.socket.emit("declineDraw", { room: currentRoom });
      drawBox.style.display = "none";

      // Reset buttons for next time
      btnDrawAccept.style.display = "inline-block";
      btnDrawDecline.style.display = "inline-block";
  };

  btnCancelCasualPopup.onclick = () => {
    window.socket.emit("cancelCasual");
  };

  window.socket.on("gameOver", (msg) => {
    hideRematchPrompt();

    let message;

    if (msg.reason === "checkmate")
        message = "Checkmate! Play again?";
    else if (msg.reason === "timeout") {
        if (msg.loser === myColor)
            message = "You lost on time. Rematch?";
        else
            message = "Opponent lost on time! Rematch?";
    }
    else if (msg.reason === "stalemate")
        message = "Stalemate — Draw. Rematch?";
    else if (msg.reason === "insufficient")
        message = "Draw — Insufficient Material. Rematch?";
    else if (msg.reason === "threefold")
        message = "Draw — Threefold Repetition. Rematch?";
    else if (msg.reason === "draw")
        message = "Draw — 50 move rule. Rematch?";
    else if (msg.reason === "draw_agreed")
        message = "Draw agreed. Rematch?";
    else if (msg.reason === "resignation") {
        if (msg.resigned === myColor)
            message = "You resigned. Rematch?";
        else
            message = "Your opponent resigned. Rematch?";
    }
    else if (msg.reason === "opponent exited")
      message = "Opponent left the game.";
    else
      message = "Game Over.";

    window.inGame = false;

    disableButton(btnResign);
    disableButton(btnOfferDraw);

    if (!IS_GUEST) enableButton(btnJoinRanked);
    enableButton(btnJoinCasual);
    enableButton(btnRooms);

    drawBox.style.display = "none";
    btnDrawAccept.style.display = "inline-block";
    btnDrawDecline.style.display = "inline-block";

    if (clockInterval) clearInterval(clockInterval);

    if (msg.reason === "opponent exited") {
        resetGameUI();            // <--- CLEAR THE BOARD
        hideRematchPrompt();      // <--- hide rematch box if open
        infoEl.textContent = "Opponent left.";
        return;
    }

    // Show rematch UI with custom message
    showRematchPrompt(message);
  });

  window.socket.on("statsUpdate", (stats) => {
      window.USERSTATS = stats; // <-- ensures UI refresh uses updated stats

      const box = document.getElementById("userStats");
      box.innerHTML = `
          <div class="elo-line">ELO: ${stats.elo}</div>
          <div class="stats-line">
              Wins: ${stats.wins} — 
              Losses: ${stats.losses} — 
              Draws: ${stats.draws} — 
              Games: ${stats.games}
          </div>
      `;
  });

  document.getElementById("btnLogout").onclick = () => {
    window.location.href = "/logout";
  };

  btnAcceptRematch.onclick = () => {
      window.socket.emit("requestRematch", { room: currentRoom });
      rematchText.textContent = "Waiting for opponent...";

      // Hide buttons while waiting
      btnAcceptRematch.style.display = "none";
      btnDeclineRematch.style.display = "none";
  };

  btnDeclineRematch.onclick = () => {
      window.socket.emit("declineRematch", { room: currentRoom });
      hideRematchPrompt();
      resetGameUI();
  };

  window.socket.on("timeUpdate", (data) => {
    whiteTime = data.white;
    blackTime = data.black;

    document.getElementById("whiteClock").textContent = formatClock(whiteTime);
    document.getElementById("blackClock").textContent = formatClock(blackTime);
  });

  window.socket.on("connect_error", (err) => {
    log("Connect error: " + err.message);
  });

  window.socket.on("rematchOffered", () => {
      rematchText.textContent = "Opponent wants a rematch. Accept?";
      rematchBox.style.display = "block";
  });

  window.socket.on("rematchAccepted", () => {
    hideRematchPrompt();
  });

  window.socket.on("rematchFailed", (msg) => {
    log("Rematch failed: " + msg.reason);
    hideRematchPrompt();
    resetGameUI();

    btnAcceptRematch.style.display = "inline-block";
    btnDeclineRematch.style.display = "inline-block";

    window.inGame = false;
    currentRoom = null;
    myColor = null;

    // Re-enable UI for lobby mode
    btnJoinRanked.disabled = false;
    btnJoinCasual.disabled = false;
    btnRooms.disabled = false;
    btnCreateRoom.disabled = false;
    btnOfferDraw.disabled = false;

    infoEl.textContent = "In lobby";
  });

  window.socket.on("joinFailed", (msg) => {
      alert(msg.reason);
  });

  window.socket.on("queueCancelled", (msg) => {
      if (msg.queue === "ranked") {
          inRankedQueue = false;
          rankedPopup.style.display = "none";
          btnJoinRanked.textContent = "Join Ranked";
          enableButton(btnJoinCasual);
          infoEl.textContent = "Ranked queue canceled.";
      }

      if (msg.queue === "casual") {
          inCasualQueue = false;
          casualPopup.style.display = "none";
          btnJoinCasual.textContent = "Join Casual";
          enableButton(btnJoinRanked);
          infoEl.textContent = "Casual queue canceled.";
      }
  });

}

// Reset game UI
function resetGameUI(){
  game = null;
  myColor = null;
  selected = null;
  legalDest = [];
  lastMove = null;

  inRankedQueue = false;
  inCasualQueue = false;

  btnJoinRanked.textContent = "Join Ranked";
  btnJoinCasual.textContent = "Join Casual";

  boardEl.innerHTML = "";
  statusEl.textContent = "—";
  moveHistoryEl.textContent = "";

  document.getElementById("whiteClock").textContent = "00:00";
  document.getElementById("blackClock").textContent = "00:00";

  // Back to lobby state
  disableButton(btnResign);
  disableButton(btnOfferDraw);

  if (window.USERNAME) {
      if (!IS_GUEST) enableButton(btnJoinRanked);
      enableButton(btnJoinCasual);
      enableButton(btnRooms);
  }

  // Disable ranked queue for guests
  if (IS_GUEST) {
      disableButton(btnJoinRanked);
  }
}

// Log helper
function log(msg){
  logEl.innerHTML = `<div>${new Date().toLocaleTimeString()} — ${msg}</div>` + logEl.innerHTML;
}

btnJoinRanked.onclick = () => {
    if (!window.socket || window.inGame) return;

    if (!inRankedQueue)
        openTimeSelect("ranked");
    else
        window.socket.emit("cancelRanked");
};

btnJoinCasual.onclick = () => {
    if (!window.socket || window.inGame) return;

    if (!inCasualQueue)
        openTimeSelect("casual");
    else
        window.socket.emit("cancelCasual");
};

// Resign
btnResign.onclick = () => {
  if (game && currentRoom) {
    window.socket.emit("resign", { room: currentRoom });
  }
};

btnOfferDraw.onclick = () => {
    if (!window.socket || !currentRoom || !window.inGame) return;

    // Prevent opening popup if already used
    if (drawOfferedThisGame) {
        disableButton(btnOfferDraw);
        return;
    }

    window.socket.emit("offerDraw", { room: currentRoom });

    // UI for FIRST draw offer only
    drawText.textContent = "Draw offered — waiting for opponent...";
    drawBox.style.display = "block";
    btnDrawAccept.style.display = "none";
    btnDrawDecline.style.display = "none";

    drawOfferedThisGame = true;
    disableButton(btnOfferDraw);
};

//create room button
// btnCreateRoom.onclick = () => {
//   if (window.inGame) return;

//   const name = roomNameInput.value.trim();
//   const password = document.getElementById("roomPasswordInput").value.trim();

//   if (!name) return;

//   disableButton(btnCreateRoom);

//   window.socket.emit("createRoom", { name, password });
// };

btnCreateRoom.onclick = () => {
    if (!window.socket || window.inGame) return;
    openTimeSelect("room");
};

document.querySelectorAll(".timeChoice").forEach(btn => {
    btn.onclick = () => {
        const mode = btn.dataset.mode;

        // Snapshot BEFORE we clear it
        const purpose = timeSelectPurpose;

        closeTimeSelect();   // this will now ONLY hide the box, not null it
        timeSelectPurpose = null;

        if (purpose === "ranked") {
            window.socket.emit("findGameRanked", { timeMode: mode });
            inRankedQueue = true;
            btnJoinRanked.textContent = "Cancel Ranked";
            disableButton(btnJoinCasual);
        }

        else if (purpose === "casual") {
            window.socket.emit("findGameCasual", { timeMode: mode });
            inCasualQueue = true;
            btnJoinCasual.textContent = "Cancel Casual";
            disableButton(btnJoinRanked);
        }

        else if (purpose === "room") {
            const name = roomNameInput.value.trim();
            const password = document.getElementById("roomPasswordInput").value.trim();
            window.socket.emit("createRoom", { name, password, timeMode: mode });
        }
    };
});

btnTimeCancel.onclick = () => {
    closeTimeSelect();
};

btnCancelRankedPopup.onclick = () => {
    window.socket.emit("cancelRanked");
};

btnRooms.onclick = () => {
  if (!window.USERNAME) {
    alert("You must log in to use rooms.");
    return;
  }
  roomBox.style.display = "block";
};


btnCloseRooms.onclick = () => {
  roomBox.style.display = "none";
  // enableButton(btnCreateRoom);
};

function showRematchPrompt(text) {
    rematchText.textContent = text;
    rematchBox.style.display = "block";

    btnAcceptRematch.style.display = "inline-block";
    btnDeclineRematch.style.display = "inline-block";

    // Disable join + rooms visually + logically
    disableButton(btnJoinRanked);
    disableButton(btnJoinCasual);
    disableButton(btnRooms);

    // You may also want to disable draw & resign during rematch
    disableButton(btnResign);
    disableButton(btnOfferDraw);
}

function hideRematchPrompt() {
    rematchBox.style.display = "none";

    // Only re-enable in lobby mode, not during a game
    if (!window.inGame) {
        if (!IS_GUEST) enableButton(btnJoinRanked);
        enableButton(btnJoinCasual);
        enableButton(btnRooms);
    }
}

function openTimeSelect(purpose) {
    timeSelectPurpose = purpose;
    timeSelectBox.style.display = "block";
}

function closeTimeSelect() {
    timeSelectPurpose = null;
    timeSelectBox.style.display = "none";
}

function disableButton(btn) {
    btn.disabled = true;
    btn.style.opacity = 0.5;
    btn.style.cursor = "not-allowed";
}

function enableButton(btn) {
    btn.disabled = false;
    btn.style.opacity = 1;
    btn.style.cursor = "pointer";
}


// BOARD RENDERING
function render(){
  boardEl.innerHTML = '';
  const board = game.board();

  for (let i = 0; i < 64; i++) {
    const cell = document.createElement('div');

    let row = Math.floor(i / 8);
    let col = i % 8;

    if (myColor === "black") {
      row = 7 - row;
      col = 7 - col;
    }

    const piece = board[row][col];

    cell.className = "cell " + ((row + col) % 2 ? "dark" : "light");
    cell.dataset.idx = i;

    if (piece) {
        cell.innerHTML = `<img class="pieceSvg" src="${pToSvg(piece)}">`;
    } else {
        cell.innerHTML = "";
    }

    if (lastMove && (i === lastMove.fromIdx || i === lastMove.toIdx)) {
      cell.style.boxShadow = "inset 0 0 0 3px rgba(255,255,0,0.45)";
    }

    cell.onclick = () => onCellClick(i);

    boardEl.appendChild(cell);
  }

  statusEl.textContent =
    `Turn: ${game.turn() === "w" ? "White" : "Black"}` +
    (game.in_check() ? " — CHECK" : "");
}

function pToSvg(piece) {
    if (!piece) return "";

    const type = piece.type.toUpperCase(); // P R N K B Q
    const color = piece.color === "w" ? "w" : "b";

    return `/pieces/cardinal/${color}${type}.svg`;
}

// MOVE HANDLING
function onCellClick(i){
  if (!game || !myColor) return;

  const turnColor = game.turn() === "w" ? "white" : "black";
  if (turnColor !== myColor) return;

  let row = Math.floor(i / 8);
  let col = i % 8;

  if (myColor === "black") {
    row = 7 - row;
    col = 7 - col;
  }

  const piece = game.board()[row][col];

  if (selected === null) {
    if (!piece) return;
    const pieceColor = piece.color === 'w' ? 'white' : 'black';
    if (pieceColor !== myColor) return;

    selected = i;
    highlightMoves(i);
  }
  else {
    const mv = legalDest.find(m => uiIndex(m.to) === i);
    if (!mv) {
      selected = null;
      clearHighlights();
      return;
    }

    window.socket.emit("makeMove", {
      room: currentRoom,
      from: square(selected),
      to: square(i),
      promotion: mv.promotion || undefined
    });

    selected = null;
    clearHighlights();
  }
}

// MOVE CALC HELPERS
function highlightMoves(i){
  const fromSq = square(i);
  const moves = game.moves({ square: fromSq, verbose: true });

  legalDest = moves.map(m => ({
    to: idx(m.to),
    promotion: m.promotion
  }));

  clearHighlights();
  boardEl.children[i].classList.add('sel');

  for (const m of legalDest) {
    boardEl.children[uiIndex(m.to)].classList.add('mv');
  }
}

function clearHighlights(){
  for (const el of boardEl.children) {
    el.classList.remove('sel','mv');
  }
}

function uiIndex(logicalIndex){
  let row = Math.floor(logicalIndex / 8);
  let col = logicalIndex % 8;

  if (myColor === "black") {
    row = 7 - row;
    col = 7 - col;
  }

  return row * 8 + col;
}

function square(uiIndex){
  let row = Math.floor(uiIndex / 8);
  let col = uiIndex % 8;

  if (myColor === "black") {
    row = 7 - row;
    col = 7 - col;
  }

  return "abcdefgh"[col] + (8 - row);
}

function idx(square){
  const col = "abcdefgh".indexOf(square[0]);
  const row = 8 - parseInt(square[1]);
  return row * 8 + col;
}

function formatClock(s) {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${sec.toString().padStart(2,'0')}`;
}

function updateClock() {
    if (!window.inGame) return;

    if (game.turn() === "w") {
        whiteTime--;
        if (whiteTime <= 0) whiteTime = 0;
    } else {
        blackTime--;
        if (blackTime <= 0) blackTime = 0;
    }

    document.getElementById("whiteClock").textContent = formatClock(whiteTime);
    document.getElementById("blackClock").textContent = formatClock(blackTime);
}

function updateMoveHistory() {
    let output = "";
    for (let i = 0; i < moveList.length; i += 2) {
        const moveNum = Math.floor(i / 2) + 1;
        const whiteMove = moveList[i] ?? "";
        const blackMove = moveList[i + 1] ?? "";

        output += `${moveNum}. ${whiteMove}   ${blackMove}\n`;
    }
    moveHistoryEl.textContent = output;
}

})();

window.joinRoom = function(id){
    if (!window.socket) return;
    if (window.inGame) return;

    // Look for password input field
    const pwField = document.getElementById(`pw_${id}`);
    const password = pwField ? pwField.value : "";

    window.socket.emit("joinRoom", { roomId: id, password });
};
