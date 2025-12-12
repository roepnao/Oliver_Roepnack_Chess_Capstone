const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Chess } = require('chess.js');
const shortid = require('shortid');

const bcrypt = require('bcrypt');
const session = require('express-session');
const bodyParser = require('body-parser');
const db = require('./database');
const fs = require('fs');

const multer = require("multer");
const upload = multer();

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

const rooms = {};

// SHARED SESSION
const sharedSession = require('express-socket.io-session');

const sessionMiddleware = session({
  secret: 'your-secret-key',
  resave: false,
  saveUninitialized: false
});

app.use(sessionMiddleware);
io.use(sharedSession(sessionMiddleware, { autoSave: true }));

app.use(bodyParser.urlencoded({ extended: false }));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// inject username into page
app.get('/', (req, res) => {
  let stats = null;

  if (req.session.username) {
    stats = db.prepare(
      "SELECT elo, wins, losses, draws, games FROM users WHERE username = ?"
    ).get(req.session.username);
  }

  const html = fs.readFileSync(__dirname + '/public/index.html', 'utf8');

  res.send(`
    <!doctype html>
    <html><body>
    <script>
      window.USERNAME = ${JSON.stringify(req.session.username || null)};
      window.USERSTATS = ${JSON.stringify(stats || null)};
    </script>
    ${html}
    </body></html>
  `);
});

// static AFTER injection
app.use(express.static('public'));

// AUTH ROUTES
app.post("/signup", upload.none(), async (req, res) => {
    const { username, password } = req.body;

    if (!username || !password)
        return res.status(400).json({ error: "Missing fields" });

    const existing = db.prepare("SELECT * FROM users WHERE username = ?").get(username);

    if (existing) {
        return res.status(400).json({ error: "Username already exists" });
    }

    const hash = await bcrypt.hash(password, 10);

    db.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run(username, hash);

    req.session.username = username;

    return res.json({ success: true });
});

app.post('/login', upload.none(), async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password)
    return res.status(400).json({ error: "Missing fields" });

  const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username);

  if (!user) {
    return res.status(401).json({ error: "Incorrect username or password" });
  }

  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) {
    return res.status(401).json({ error: "Incorrect username or password" });
  }

  req.session.username = username;
  return res.json({ success: true });
});

app.post("/guest", (req, res) => {
    const guestName = "Guest_" + Math.floor(Math.random() * 1000000);
    req.session.username = guestName;
    return res.json({ success: true, username: guestName });
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// GAME STATE
let rankedQueue = [];
let casualQueue = [];
const games = {};

// AUTH MIDDLEWARE FOR SOCKETS
io.use((socket, next) => {
  const session = socket.handshake.session;
  if (session && session.username) {
    socket.username = session.username;
    next();
  } else {
    next(new Error("Unauthorized"));
  }
});

io.on('connection', (socket) => {
  console.log("socket connected:", socket.username, socket.id);

  sendRoomList();

  socket.on("findGameRanked", data => {
      if (playerInGame(socket.id)) return;
      if (isGuest(socket.username)) {
          socket.emit("joinFailed", { reason: "Guests cannot join ranked queue." });
          return;
      }

      // Remove from casual queue if they were there
      casualQueue = casualQueue.filter(p => p.id !== socket.id);

      const player = {
          id: socket.id,
          username: socket.username,
          elo: getElo(socket.username),
          joinedAt: Date.now(),
          searchRange: 100, // +- 100 at start
          timeMode: data?.timeMode || "rapid"
      };

      rankedQueue.push(player);
      socket.emit("waiting", { queue: "ranked" });

      attemptRankedMatch();
  });

  socket.on("cancelRanked", () => {
      rankedQueue = rankedQueue.filter(p => p.id !== socket.id);
      socket.emit("queueCancelled", { queue: "ranked" });
  });

  socket.on("cancelCasual", () => {
      casualQueue = casualQueue.filter(p => p.id !== socket.id);
      socket.emit("queueCancelled", { queue: "casual" });
  });

  socket.on("findGameCasual", data => {
      if (playerInGame(socket.id)) return;

      // Remove from ranked queue if they switch
      rankedQueue = rankedQueue.filter(p => p.id !== socket.id);

      const newPlayer = {
          id: socket.id,
          timeMode: data?.timeMode || "rapid",
          joinedAt: Date.now(),
          matchAny: false
      };

      casualQueue.push(newPlayer);
      socket.emit("waiting", { queue: "casual" });

      // Update matchAny flag after 60 seconds
      const now = Date.now();
      for (const p of casualQueue) {
          if (!p.matchAny && now - p.joinedAt >= 60000) {
              p.matchAny = true;
          }
      }

      // Find partner
      const partner = casualQueue.find(p =>
          p.id !== newPlayer.id && (
              p.timeMode === newPlayer.timeMode || p.matchAny || newPlayer.matchAny
          )
      );

      if (!partner) return; // nobody compatible yet, keep waiting

      // Remove both from queue
      casualQueue = casualQueue.filter(
          p => p.id !== newPlayer.id && p.id !== partner.id
      );

      startMatch(newPlayer.id, partner.id, false, newPlayer.timeMode);
  });

  socket.on('makeMove', ({ room, from, to, promotion }) => {
    const g = games[room];
    if (!g) return;
    
    const chess = g.chess;
    const myColor =
      g.players.white === socket.id ? 'white' :
      g.players.black === socket.id ? 'black' :
      null;

    if (!myColor) return;

    if ((chess.turn() === 'w' && myColor !== 'white') ||
        (chess.turn() === 'b' && myColor !== 'black'))
      return socket.emit("illegal", { reason: "Not your turn" });

    const move = chess.move({ from, to, promotion });
    if (!move) return socket.emit("illegal", { reason: "Illegal move" });

    io.to(room).emit("moveMade", {
      from, to, san: move.san, fen: chess.fen()
    });

    if (chess.in_checkmate()) {
      g.ended = true;

      const whiteUser = io.sockets.sockets.get(g.players.white)?.username;
      const blackUser = io.sockets.sockets.get(g.players.black)?.username;

      const winner = chess.turn() === "w" ? blackUser : whiteUser;
      const loser  = chess.turn() === "w" ? whiteUser : blackUser;

      // Get current ELOs
      const whiteElo = db.prepare("SELECT elo FROM users WHERE username = ?").get(whiteUser)?.elo || 1200;
      const blackElo = db.prepare("SELECT elo FROM users WHERE username = ?").get(blackUser)?.elo || 1200;

      let newWhiteElo, newBlackElo;

      // Winner is black
      if (winner === blackUser) {
          newWhiteElo = calculateElo(whiteElo, blackElo, 0);     // white loses
          newBlackElo = calculateElo(blackElo, whiteElo, 1);     // black wins
      }

      // Winner is white
      else {
          newWhiteElo = calculateElo(whiteElo, blackElo, 1);
          newBlackElo = calculateElo(blackElo, whiteElo, 0);
      }

      if (isRatedGame(g)) {
          // Apply Elo
          db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newWhiteElo, whiteUser);
          db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newBlackElo, blackUser);

          updateStats(winner, "wins");
          updateStats(loser, "losses");

          sendUpdatedStats(whiteUser, g.players.white);
          sendUpdatedStats(blackUser, g.players.black);
      }

      io.to(room).emit("gameOver", { reason: "checkmate" });
    }

    // Draw conditions
    if (chess.in_stalemate()) {
        recordDraw(room, g);
        io.to(room).emit("gameOver", { reason: "stalemate" });
    }
    else if (chess.insufficient_material()) {
        recordDraw(room, g);
        io.to(room).emit("gameOver", { reason: "insufficient" });
    }
    else if (chess.in_threefold_repetition()) {
        recordDraw(room, g);
        io.to(room).emit("gameOver", { reason: "threefold" });
    }
    else if (chess.in_draw()) {
        recordDraw(room, g);
        io.to(room).emit("gameOver", { reason: "draw" });
    }

  });

  socket.on("offerDraw", ({ room }) => {
      const g = games[room];
      if (!g) return;

      if (!g.drawOffered) g.drawOffered = {};

      // PLAYER ALREADY USED THEIR ONE OFFER
      if (g.drawOffered[socket.id]) {
          socket.emit("drawAlreadyOffered");  // <-- send simple event
          return;
      }

      g.drawOffered[socket.id] = true;

      const opp =
          g.players.white === socket.id ? g.players.black :
          g.players.black === socket.id ? g.players.white :
          null;

      if (!opp) return;

      io.to(opp).emit("drawOffered");
  });

  socket.on("acceptDraw", ({ room }) => {
      const g = games[room];
      if (!g) return;

      recordDraw(room, g);
      io.to(room).emit("gameOver", { reason: "draw_agreed" });
  });

  socket.on("declineDraw", ({ room }) => {
      const g = games[room];
      if (!g) return;

      const opp =
          g.players.white === socket.id ? g.players.black :
          g.players.black === socket.id ? g.players.white :
          null;

      io.to(opp).emit("drawDeclined");
  });

  socket.on('resign', ({ room }) => {
      const g = games[room];
      if (!g) return;

      g.ended = true;

      const whiteId = g.players.white;
      const blackId = g.players.black;

      const whiteUser = io.sockets.sockets.get(whiteId)?.username;
      const blackUser = io.sockets.sockets.get(blackId)?.username;

      const resigningColor =
          whiteId === socket.id ? "white" :
          blackId === socket.id  ? "black" : null;

      // Determine winner & loser
      const winnerUser = resigningColor === "white" ? blackUser : whiteUser;
      const loserUser  = resigningColor === "white" ? whiteUser : blackUser;

      // Fetch ELOs
      const whiteElo = db.prepare("SELECT elo FROM users WHERE username = ?").get(whiteUser)?.elo || 1200;
      const blackElo = db.prepare("SELECT elo FROM users WHERE username = ?").get(blackUser)?.elo || 1200;

      let newWhiteElo, newBlackElo;

      if (winnerUser === whiteUser) {
          // white wins, black loses
          newWhiteElo = calculateElo(whiteElo, blackElo, 1);
          newBlackElo = calculateElo(blackElo, whiteElo, 0);
      } else {
          // black wins, white loses
          newWhiteElo = calculateElo(whiteElo, blackElo, 0);
          newBlackElo = calculateElo(blackElo, whiteElo, 1);
      }

      if (isRatedGame(g)) {
          db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newWhiteElo, whiteUser);
          db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newBlackElo, blackUser);

          if (winnerUser === whiteUser) {
              updateStats(whiteUser, "wins");
              updateStats(blackUser, "losses");
          } else {
              updateStats(blackUser, "wins");
              updateStats(whiteUser, "losses");
          }

          sendUpdatedStats(whiteUser, whiteId);
          sendUpdatedStats(blackUser, blackId);
      }

      // Notify clients
      io.to(room).emit("gameOver", {
          reason: "resignation",
          resigned: resigningColor
      });
  });

  socket.on("requestRematch", ({ room }) => {
      const g = games[room];
      if (!g) return;

      const white = g.players.white;
      const black = g.players.black;

      // Player clicked Accept
      if (!g.rematchRequests) g.rematchRequests = {};
      g.rematchRequests[socket.id] = true;

      // Check if both agreed
      const bothWant =
        g.rematchRequests[white] &&
        g.rematchRequests[black];

      if (bothWant) {
        g.ended = false;

        // Restart board
        const chess = new Chess();
        g.chess = chess;

        g.rematchRequests = {};
        g.drawOffered = {};

        // Reset timers
        const initialSeconds = getInitialSeconds(g.timeMode);
        g.timer = {
            white: initialSeconds,
            black: initialSeconds,
            lastUpdate: Date.now()
        };

        // Alternate Colors
        const prevWhite = g.players.white;
        const prevBlack = g.players.black;

        // Swap colors for the new game
        g.players.white = prevBlack;
        g.players.black = prevWhite;

        io.to(room).emit("rematchAccepted");

        // New white
        io.to(g.players.white).emit("gameStart", {
            room,
            color: "white",
            fen: chess.fen(),
            ranked: g.ranked,
            timeMode: g.timeMode
        });

        // New black
        io.to(g.players.black).emit("gameStart", {
            room,
            color: "black",
            fen: chess.fen(),
            ranked: g.ranked,
            timeMode: g.timeMode
        });

        return;
      }

      // Only send rematchOffered WHEN THE FIRST PLAYER requests a rematch
      const opp = (socket.id === white ? black : white);
      io.to(opp).emit("rematchOffered");
  });


  socket.on("declineRematch", ({ room }) => {
      const g = games[room];
      if (!g) return;

      const white = g.players.white;
      const black = g.players.black;

      // Tell BOTH clients rematch is cancelled
      io.to(white).emit("rematchFailed", { reason: "declined" });
      io.to(black).emit("rematchFailed", { reason: "declined" });

      // Destroy the game entirely
      delete games[room];
  });

  socket.on("createRoom", async ({ name, password, timeMode }) => {
      // Remove from queues if creating a room
      removeFromWaiting(socket.id);

      // Prevent multiple rooms per user
      for (const id in rooms) {
          if (rooms[id].players.includes(socket.id)) {
              socket.emit("joinFailed", { reason: "You already created a room" });
              return;
          }
      }

      // Prevent creating while in a game
      if (playerInGame(socket.id)) return;

      const roomId = shortid.generate();
      const hashedPass = password ? await bcrypt.hash(password, 10) : null;

      rooms[roomId] = {
          name,
          players:[socket.id],
          maxPlayers: 2,
          password: hashedPass,
          timeMode: timeMode || "rapid"
      };

      sendRoomList();
  });

  socket.on("joinRoom", async ({ roomId, password }) => {
      // Remove from queues on room join
      removeFromWaiting(socket.id);

      if (playerInGame(socket.id)) return;

      const room = rooms[roomId];
      if (!room) return;

      // If room requires a password
      if (room.password) {
        const valid = await bcrypt.compare(password || "", room.password);
        if (!valid) {
            socket.emit("joinFailed", { reason: "Incorrect password" });
            return;
        }
      }

      // Prevent creator from joining their own room
      if (room.players.includes(socket.id)) {
          return;
      }

      // Prevent joining if room is full
      if (room.players.length >= 2) return;

      // Add player to room
      room.players.push(socket.id);

      // If two players → start game
      if (room.players.length === 2) {
          const white = room.players[0];
          const black = room.players[1];

          startMatch(white, black, false, room.timeMode);

          delete rooms[roomId];
          sendRoomList();
      } else {
          sendRoomList();
      }
  });

  socket.on("checkRoomLock", ({ roomId }) => {
      const room = rooms[roomId];
      socket.emit("roomLockStatus", !!room?.password);
  });

  socket.on("exitToLobby", () => {
    removeFromWaiting(socket.id);

    for (const roomId in games) {
      const g = games[roomId];

      if (g.players.white === socket.id || g.players.black === socket.id) {
        const opp = (g.players.white === socket.id)
                      ? g.players.black
                      : g.players.white;

        // Notify opponent
        io.to(opp).emit("gameOver", { reason: "opponent exited" });

        removeFromWaiting(socket.id);
        delete g.rematchRequests;
        delete games[roomId];
      }
    }
  });

  socket.on("disconnect", () => {
      removeFromWaiting(socket.id);

      for (const roomId in games) {
          const g = games[roomId];

          if (g.players.white === socket.id || g.players.black === socket.id) {

              const quitterColor =
                  g.players.white === socket.id ? "white" : "black";

              const winnerId =
                  quitterColor === "white" ? g.players.black : g.players.white;

              const loserId =
                  quitterColor === "white" ? g.players.white : g.players.black;

              const winnerUser = io.sockets.sockets.get(winnerId)?.username;
              const loserUser  = io.sockets.sockets.get(loserId)?.username;

              // RATED MATCH - award win/loss
              if (g.ranked) {
                  const winnerElo = db.prepare("SELECT elo FROM users WHERE username = ?").get(winnerUser)?.elo || 1200;
                  const loserElo  = db.prepare("SELECT elo FROM users WHERE username = ?").get(loserUser)?.elo || 1200;

                  const newWinnerElo = calculateElo(winnerElo, loserElo, 1);
                  const newLoserElo  = calculateElo(loserElo, winnerElo, 0);

                  db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newWinnerElo, winnerUser);
                  db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newLoserElo, loserUser);

                  updateStats(winnerUser, "wins");
                  updateStats(loserUser, "losses");

                  sendUpdatedStats(winnerUser, winnerId);
                  sendUpdatedStats(loserUser, loserId);
              }

              // Inform opponent
              io.to(winnerId).emit("gameOver", { reason: "opponent exited" });

              delete games[roomId];
          }
      }

      // Remove player from any room lobby
      for (const id in rooms) {
          const room = rooms[id];
          const index = room.players.indexOf(socket.id);

          if (index !== -1) {
              room.players.splice(index, 1);
              if (room.players.length === 0) delete rooms[id];
              sendRoomList();
          }
      }
  });

});

function calculateElo(current, opponent, score, k = 32) {
    // Expected score
    const expected = 1 / (1 + Math.pow(10, (opponent - current) / 400));

    // New rating
    const newRating = Math.round(current + k * (score - expected));

    return newRating;
}

function getElo(username) {
    const row = db.prepare("SELECT elo FROM users WHERE username = ?").get(username);
    return row?.elo ?? 1200;
}

function recordDraw(room, g) {
    const whiteUser = io.sockets.sockets.get(g.players.white)?.username;
    const blackUser = io.sockets.sockets.get(g.players.black)?.username;

    if (!isRatedGame(g)) {
        return; // Skip Elo + stats updates for casual/guest games
    }

    const whiteElo = db.prepare("SELECT elo FROM users WHERE username = ?").get(whiteUser)?.elo || 1200;
    const blackElo = db.prepare("SELECT elo FROM users WHERE username = ?").get(blackUser)?.elo || 1200;

    // Score is 0.5 for both players
    const newWhiteElo = calculateElo(whiteElo, blackElo, 0.5);
    const newBlackElo = calculateElo(blackElo, whiteElo, 0.5);

    // Store new ratings
    db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newWhiteElo, whiteUser);
    db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newBlackElo, blackUser)

    updateStats(whiteUser, "draws");
    updateStats(blackUser, "draws");

    sendUpdatedStats(whiteUser, g.players.white);
    sendUpdatedStats(blackUser, g.players.black);
}

function updateStats(username, field) {
    db.prepare(`UPDATE users SET ${field} = ${field} + 1, games = games + 1 WHERE username = ?`)
      .run(username);
}

function sendUpdatedStats(username, socketId) {
    const stats = db.prepare(
        "SELECT elo, wins, losses, draws, games FROM users WHERE username = ?"
    ).get(username);

    io.to(socketId).emit("statsUpdate", stats);
}

function removeFromWaiting(id) {
    // Remove from ranked (always objects)
    rankedQueue = rankedQueue.filter(p => p.id !== id);

    // Remove from casual (always objects)
    casualQueue = casualQueue.filter(p => p.id !== id);
}

function sendRoomList() {
  const formatted = Object.entries(rooms).map(([id, room]) => ({
    id,
    name: room.name,
    count: room.players.length,
    full: room.players.length >= 2,
    locked: !!room.password,
    timeMode: room.timeMode
  }));

  io.emit("roomList", formatted);
}

function attemptRankedMatch(broadcast = false) {
    if (rankedQueue.length === 0) return;

    const now = Date.now();

    // 1) Update search ranges (and optionally send live status)
    for (const p of rankedQueue) {
        const seconds = (now - p.joinedAt) / 1000;

        let isUnlimited = false;
        if (seconds >= 60) {
            p.searchRange = Infinity;  // full-range
            isUnlimited = true;
        } else {
            const steps = Math.floor(seconds / 10); // every 10s
            p.searchRange = 100 + steps * 50;       // ±100, ±150, ±200, ...
        }

        if (broadcast) {
            io.to(p.id).emit("rankedSearchUpdate", {
                seconds: Math.floor(seconds),
                range: isUnlimited ? null : p.searchRange,         // null = unlimited
                min:   isUnlimited ? null : p.elo - p.searchRange,
                max:   isUnlimited ? null : p.elo + p.searchRange
            });
        }
    }

    // 2) If fewer than 2 players, nothing to match (but we still broadcast above)
    if (rankedQueue.length < 2) return;

    // 3) Sort by Elo for easier scanning
    rankedQueue.sort((a, b) => a.elo - b.elo);

    let bestA = null,
        bestB = null,
        bestDiff = Infinity;

    // 4) Find the best match based on overlapping ranges
    for (let i = 0; i < rankedQueue.length - 1; i++) {
      for (let j = i + 1; j < rankedQueue.length; j++) {
          const p1 = rankedQueue[i];
          const p2 = rankedQueue[j];

          // only match if same time mode
          if (p1.timeMode !== p2.timeMode) continue;

          const diff = Math.abs(p1.elo - p2.elo);

          const p1Accepts = diff <= p1.searchRange;
          const p2Accepts = diff <= p2.searchRange;

          if (!p1Accepts || !p2Accepts) continue;

          if (diff < bestDiff) {
              bestDiff = diff;
              bestA = p1;
              bestB = p2;
          }
      }
    }

    if (!bestA || !bestB) return;

    // 5) Remove matched players from queue
    rankedQueue = rankedQueue.filter(
        p => p.id !== bestA.id && p.id !== bestB.id
    );

    startMatch(bestA.id, bestB.id, true, bestA.timeMode);
}

function startMatch(whiteId, blackId, ranked, timeMode = "rapid") {
    const roomId = shortid.generate();
    const chess = new Chess();

    const initialSeconds = getInitialSeconds(timeMode);

    games[roomId] = {
        chess,
        players: { white: whiteId, black: blackId },
        ranked,
        timeMode,
        timer: {
            white: initialSeconds,
            black: initialSeconds,
            lastUpdate: Date.now()
        }
    };

    io.sockets.sockets.get(whiteId)?.join(roomId);
    io.sockets.sockets.get(blackId)?.join(roomId);

    io.to(whiteId).emit("gameStart", {
        room: roomId,
        color: "white",
        fen: chess.fen(),
        ranked,
        timeMode
    });

    io.to(blackId).emit("gameStart", {
        room: roomId,
        color: "black",
        fen: chess.fen(),
        ranked,
        timeMode
    });
}

function isRatedGame(g) {
    return g.ranked &&
           !isGuest(io.sockets.sockets.get(g.players.white)?.username) &&
           !isGuest(io.sockets.sockets.get(g.players.black)?.username);
}

function isGuest(username) {
    return username && username.startsWith("Guest_");
}

function playerInGame(socketId) {
    return Object.values(games).some(g =>
        g.players.white === socketId || g.players.black === socketId
    );
}

function getInitialSeconds(mode) {
    switch (mode) {
        case "bullet": return 60;      // 1 minute
        case "blitz":  return 300;     // 5 minutes
        case "rapid":  return 600;     // 10 minutes
        default:       return 600;
    }
}

// Every second, expand ranked search ranges & send queue timer updates
setInterval(() => {
    attemptRankedMatch(true);   // true = broadcast rankedSearchUpdate
}, 1000);

// Casual searching & matching
setInterval(() => {
    const now = Date.now();

    // Update waiting time & matchAny flag
    for (const p of casualQueue) {
        const seconds = Math.floor((now - p.joinedAt) / 1000);

        // Expand *per player*, but match only happens when BOTH expand
        if (!p.matchAny && seconds >= 60) {
            p.matchAny = true;
        }

        io.to(p.id).emit("casualSearchUpdate", {
            seconds,
            expanded: p.matchAny
        });
    }

    // Not enough players to form a match
    if (casualQueue.length < 2) return;

    // Attempt to find a compatible pair
    for (let i = 0; i < casualQueue.length - 1; i++) {
        for (let j = i + 1; j < casualQueue.length; j++) {

            const p1 = casualQueue[i];
            const p2 = casualQueue[j];

            const sameTime = (p1.timeMode === p2.timeMode);
            const bothExpanded = (p1.matchAny && p2.matchAny);

            // 👉 Correct compatibility rule
            if (!sameTime && !bothExpanded) continue;

            // Match found
            casualQueue = casualQueue.filter(
                p => p.id !== p1.id && p.id !== p2.id
            );

            startMatch(p1.id, p2.id, false, p1.timeMode);
            return;
        }
    }

}, 1000);

// For clocks
setInterval(() => {
    for (const roomId in games) {
        const g = games[roomId];

        // Prevent old games from triggering repeated timeout gameOver
        if (g.ended) continue;

        const chess = g.chess;
        const now = Date.now();
        const elapsed = Math.floor((now - g.timer.lastUpdate) / 1000);
        if (elapsed <= 0) continue;

        g.timer.lastUpdate = now;

        // Decrement appropriate player's clock
        const turn = chess.turn();
        if (turn === "w") {
            g.timer.white -= elapsed;
            if (g.timer.white < 0) g.timer.white = 0;
        } else {
            g.timer.black -= elapsed;
            if (g.timer.black < 0) g.timer.black = 0;
        }

        // Push updated clocks
        io.to(roomId).emit("timeUpdate", {
            white: g.timer.white,
            black: g.timer.black
        });

        // Timeout check
        if (g.timer.white === 0 || g.timer.black === 0) {

            // Mark game as ended so no more timeout events fire
            g.ended = true;

            const loser = g.timer.white === 0 ? "white" : "black";
            const winner = loser === "white" ? "black" : "white";

            const winnerId = g.players[winner];
            const loserId  = g.players[loser];

            const winnerUser = io.sockets.sockets.get(winnerId)?.username;
            const loserUser  = io.sockets.sockets.get(loserId)?.username;

            // Apply ELO if rated
            if (isRatedGame(g)) {
                const wE = getElo(winnerUser);
                const lE = getElo(loserUser);

                const newWinner = calculateElo(wE, lE, 1);
                const newLoser  = calculateElo(lE, wE, 0);

                db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newWinner, winnerUser);
                db.prepare("UPDATE users SET elo = ? WHERE username = ?").run(newLoser, loserUser);

                updateStats(winnerUser, "wins");
                updateStats(loserUser, "losses");

                sendUpdatedStats(winnerUser, winnerId);
                sendUpdatedStats(loserUser, loserId);
            }

            // Send game over only ONCE
            io.to(roomId).emit("gameOver", {
                reason: "timeout",
                loser
            });
        }
    }
}, 1000);

server.listen(PORT, () => console.log("Server running on port", PORT));