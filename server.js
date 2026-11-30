const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 30000
});

app.use(express.static(path.join(__dirname, 'public')));

// Health check endpoint to keep server responsive
app.get('/health', (req, res) => res.status(200).json({ ok: true, rooms: rooms.size }));

app.get('/create', (req, res) => res.sendFile(path.join(__dirname, 'public/create.html')));
app.get('/join', (req, res) => res.sendFile(path.join(__dirname, 'public/join.html')));
app.get('/room', (req, res) => res.sendFile(path.join(__dirname, 'public/room.html')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public/index.html')));

const rooms = new Map();
const disconnectTimers = new Map();

// 10-minute grace period so switching to YouTube/WhatsApp on mobile never disconnects you
const BACKGROUND_GRACE_MS = 10 * 60 * 1000;
// Keep empty rooms alive for 2 hours
const EMPTY_ROOM_TTL_MS = 2 * 60 * 60 * 1000;

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

function createRoomObject(code, hostClientId) {
  return {
    code,
    hostClientId,
    members: [],
    createdAt: Date.now(),
    mediaState: {
      type: null,
      sourceUrl: '',
      title: 'Waiting for a video',
      isPlaying: false,
      currentTime: 0,
      updatedAt: Date.now()
    }
  };
}

function getSyncedMediaState(room) {
  const syncedMedia = { ...room.mediaState };
  if (syncedMedia.isPlaying && syncedMedia.updatedAt) {
    const elapsedSec = (Date.now() - syncedMedia.updatedAt) / 1000;
    syncedMedia.currentTime += elapsedSec;
  }
  return syncedMedia;
}

io.on('connection', (socket) => {
  let currentRoom = null;
  let userName = '';
  let userClientId = '';

  // Keep-alive ping from mobile/desktop clients
  socket.on('ping-alive', () => {
    if (currentRoom && userClientId) {
      const timerKey = `${currentRoom}:${userClientId}`;
      if (disconnectTimers.has(timerKey)) {
        clearTimeout(disconnectTimers.get(timerKey));
        disconnectTimers.delete(timerKey);
      }
    }
  });

  // Create Room
  socket.on('create-room', ({ name, clientId }, callback) => {
    let code = generateCode();
    while (rooms.has(code)) code = generateCode();

    const roomData = createRoomObject(code, clientId || socket.id);
    rooms.set(code, roomData);

    setTimeout(() => {
      const r = rooms.get(code);
      if (r && r.members.length === 0) {
        rooms.delete(code);
      }
    }, EMPTY_ROOM_TTL_MS);

    if (callback) callback({ success: true, roomCode: code });
  });

  // Join or Silently Rejoin Room
  socket.on('join-room', ({ roomCode, name, clientId, isHost }, callback) => {
    const cleanCode = (roomCode || '').toUpperCase().trim();
    if (!cleanCode || cleanCode.length < 4) {
      if (callback) callback({ success: false, error: 'Invalid room code.' });
      return;
    }

    let room = rooms.get(cleanCode);

    // Auto-restore room if host returns after mobile browser suspension or server restart
    if (!room) {
      if (isHost) {
        room = createRoomObject(cleanCode, clientId || socket.id);
        rooms.set(cleanCode, room);
      } else {
        if (callback) callback({ success: false, error: 'Room not found. Ask your partner to open their room first.' });
        return;
      }
    }

    currentRoom = cleanCode;
    userName = (name || 'Guest').trim();
    userClientId = clientId || socket.id;
    socket.join(cleanCode);

    // Cancel any pending background disconnect timer for this user
    const timerKey = `${cleanCode}:${userClientId}`;
    const hadBackgroundTimer = disconnectTimers.has(timerKey);
    if (hadBackgroundTimer) {
      clearTimeout(disconnectTimers.get(timerKey));
      disconnectTimers.delete(timerKey);
    }

    if (isHost) {
      room.hostClientId = userClientId;
    }

    const memberIsHost = Boolean(isHost || room.hostClientId === userClientId);

    const existingMember = room.members.find(m => m.clientId === userClientId);
    if (existingMember) {
      existingMember.socketId = socket.id;
      existingMember.name = userName;
      existingMember.isHost = memberIsHost;
      existingMember.online = true;
    } else {
      room.members.push({
        socketId: socket.id,
        clientId: userClientId,
        name: userName,
        isHost: memberIsHost,
        online: true
      });
      socket.to(cleanCode).emit('sys-message', `${userName} joined the room ♡`);
    }

    io.to(cleanCode).emit('room-members', room.members);

    const syncedMedia = getSyncedMediaState(room);
    socket.emit('sync-initial-state', syncedMedia);

    if (callback) callback({ success: true, isHost: memberIsHost, mediaState: syncedMedia });
  });

  // Explicit Leave (Only when user taps "Leave" button)
  socket.on('leave-room', ({ roomCode, clientId }) => {
    const code = (roomCode || currentRoom || '').toUpperCase().trim();
    const cid = clientId || userClientId;
    if (!code || !cid) return;

    const timerKey = `${code}:${cid}`;
    if (disconnectTimers.has(timerKey)) {
      clearTimeout(disconnectTimers.get(timerKey));
      disconnectTimers.delete(timerKey);
    }

    const room = rooms.get(code);
    if (!room) return;

    const leavingMember = room.members.find(m => m.clientId === cid);
    room.members = room.members.filter(m => m.clientId !== cid);
    socket.leave(code);

    io.to(code).emit('room-members', room.members);
    if (leavingMember) {
      io.to(code).emit('sys-message', `${leavingMember.name} left the room`);
    }
  });

  // Helper to ensure socket is bound to room even right after app-switch wake
  function ensureRoom(payloadRoomCode, payloadClientId, payloadName) {
    const code = (payloadRoomCode || currentRoom || '').toUpperCase().trim();
    if (!code) return null;
    if (currentRoom !== code) {
      currentRoom = code;
      socket.join(code);
    }
    if (payloadClientId) userClientId = payloadClientId;
    if (payloadName) userName = payloadName;
    return rooms.get(code) || null;
  }

  // Change Video Source (Host only)
  socket.on('change-source', (payload) => {
    const room = ensureRoom(payload.roomCode, payload.clientId, payload.name);
    if (!room) return;

    // Enforce host-only video loading
    if (room.hostClientId && userClientId && room.hostClientId !== userClientId) {
      return;
    }

    room.mediaState = {
      type: payload.type,
      sourceUrl: payload.url || '',
      title: payload.title || 'Now Playing',
      isPlaying: true,
      currentTime: 0,
      updatedAt: Date.now()
    };

    io.to(room.code).emit('source-changed', room.mediaState);
    socket.to(room.code).emit('sys-message', `${userName || 'Host'} loaded a video`);
  });

  // Sync Play / Pause / Seek
  socket.on('media-action', (action) => {
    const room = ensureRoom(action.roomCode, action.clientId, action.name);
    if (!room) return;

    room.mediaState.isPlaying = action.type === 'play';
    room.mediaState.currentTime = action.time || 0;
    room.mediaState.updatedAt = Date.now();

    socket.to(room.code).emit('media-action', {
      type: action.type,
      time: action.time || 0,
      by: userName || 'Partner'
    });
  });

  // Periodic Host Heartbeat to prevent drift
  socket.on('sync-heartbeat', ({ roomCode, time, isPlaying }) => {
    const room = ensureRoom(roomCode);
    if (!room) return;
    room.mediaState.currentTime = time;
    room.mediaState.isPlaying = isPlaying;
    room.mediaState.updatedAt = Date.now();
    socket.to(room.code).emit('heartbeat-sync', { time, isPlaying });
  });

  // Live Chat Message
  socket.on('send-message', (payload) => {
    const text = typeof payload === 'string' ? payload : payload.text;
    const room = ensureRoom(payload.roomCode, payload.clientId, payload.name);
    if (!room || !text || !text.trim()) return;

    const msg = {
      id: Date.now().toString() + Math.random().toString(36).substring(2, 5),
      sender: (payload.name || userName || 'Guest').trim(),
      clientId: payload.clientId || userClientId,
      text: text.trim(),
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };
    io.to(room.code).emit('new-message', msg);
  });

  // Typing Indicator
  socket.on('typing', (payload) => {
    const isTyping = typeof payload === 'boolean' ? payload : payload.isTyping;
    const room = ensureRoom(payload.roomCode, payload.clientId, payload.name);
    if (room) {
      socket.to(room.code).emit('user-typing', {
        user: payload.name || userName || 'Partner',
        isTyping
      });
    }
  });

  // Background Disconnect Handling: Keep partner connected during app switches!
  socket.on('disconnect', () => {
    if (!currentRoom || !userClientId) return;
    const room = rooms.get(currentRoom);
    if (!room) return;

    const timerKey = `${currentRoom}:${userClientId}`;
    if (disconnectTimers.has(timerKey)) {
      clearTimeout(disconnectTimers.get(timerKey));
    }

    const roomSnapshot = currentRoom;
    const clientSnapshot = userClientId;
    const disconnectedSocketId = socket.id;

    // Keep user in room seamlessly for 10 minutes so switching to YouTube/WhatsApp doesn't disconnect them
    const timeout = setTimeout(() => {
      disconnectTimers.delete(timerKey);
      const latestRoom = rooms.get(roomSnapshot);
      if (!latestRoom) return;

      const member = latestRoom.members.find(m => m.clientId === clientSnapshot);
      if (member && member.socketId === disconnectedSocketId) {
        latestRoom.members = latestRoom.members.filter(m => m.clientId !== clientSnapshot);
        io.to(roomSnapshot).emit('room-members', latestRoom.members);
        io.to(roomSnapshot).emit('sys-message', `${member.name} left the room`);
      }
    }, BACKGROUND_GRACE_MS);

    disconnectTimers.set(timerKey, timeout);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`✨ SARA Cinema active on port ${PORT}`));
