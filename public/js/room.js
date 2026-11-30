const socket = io({
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 600,
  reconnectionDelayMax: 3000
});

const urlParams = new URLSearchParams(window.location.search);
const roomCode = (urlParams.get('code') || '').toUpperCase().trim();

if (!roomCode) window.location.href = '/';

// Persistent Client ID so background app switches preserve exact session identity
let clientId = localStorage.getItem('sara_client_id');
if (!clientId) {
  clientId = 'u_' + Math.random().toString(36).substring(2, 11) + Date.now().toString(36);
  localStorage.setItem('sara_client_id', clientId);
}

let userName = localStorage.getItem('sara_name') || '';
let isHost = localStorage.getItem('sara_host_room') === roomCode;

function updateRoleUI(hostFlag) {
  isHost = Boolean(hostFlag);
  document.body.classList.toggle('guest-mode', !isHost);
  const emptyTitle = document.getElementById('emptyTitle');
  const emptySubtitle = document.getElementById('emptySubtitle');
  if (emptyTitle && emptySubtitle) {
    if (isHost) {
      emptyTitle.textContent = 'Choose something to watch';
      emptySubtitle.textContent = 'Select YouTube, Dropbox, or a Local Video below.';
    } else {
      emptyTitle.textContent = 'Waiting for host to start';
      emptySubtitle.textContent = 'Your video will begin automatically once loaded.';
    }
  }
}
updateRoleUI(isHost);

document.getElementById('roomCode').textContent = roomCode;
const connDot = document.getElementById('connDot');

function showToast(msg) {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 3000);
}

// Explicit Leave Button
document.getElementById('leaveBtn').addEventListener('click', () => {
  socket.emit('leave-room', { roomCode, clientId });
  if (localStorage.getItem('sara_host_room') === roomCode) {
    localStorage.removeItem('sara_host_room');
  }
  window.location.href = '/';
});

// Copy Room Code
document.getElementById('copyCode').addEventListener('click', () => {
  navigator.clipboard.writeText(roomCode);
  showToast('Room code copied');
});

// Share Direct Invite Link
document.getElementById('shareLink').addEventListener('click', async () => {
  const inviteUrl = `${window.location.origin}/room?code=${roomCode}`;
  if (navigator.share) {
    try {
      await navigator.share({
        title: 'SARA — Watch together',
        text: `Join our room (${roomCode})`,
        url: inviteUrl
      });
      return;
    } catch (err) {
      // Fallback to clipboard
    }
  }
  navigator.clipboard.writeText(inviteUrl);
  showToast('Invite link copied');
});

// Mobile Tab Switcher
const roomBodyWrap = document.getElementById('roomBodyWrap');
const tabWatchBtn = document.getElementById('tabWatchBtn');
const tabChatBtn = document.getElementById('tabChatBtn');

if (tabWatchBtn && tabChatBtn) {
  tabWatchBtn.addEventListener('click', () => {
    tabWatchBtn.classList.add('active');
    tabChatBtn.classList.remove('active');
    roomBodyWrap.setAttribute('data-active-tab', 'watch');
  });

  tabChatBtn.addEventListener('click', () => {
    tabChatBtn.classList.add('active');
    tabWatchBtn.classList.remove('active');
    roomBodyWrap.setAttribute('data-active-tab', 'chat');
  });
}

// Media Elements
const localVideo = document.getElementById('localVideo');
const emptyPlayer = document.getElementById('emptyPlayer');
const youtubeWrap = document.getElementById('youtubeWrap');

let ytPlayer = null;
let ytReady = false;
let pendingYoutubeState = null;
let currentSourceType = null;
let isSyncing = false;

// Comprehensive YouTube Video ID Extractor
function extractYouTubeId(input) {
  if (!input) return null;
  const text = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(text)) return text;

  const urlMatch = text.match(/https?:\/\/[^\s]+/);
  const target = urlMatch ? urlMatch[0] : text;

  try {
    const parsed = new URL(target);
    const host = parsed.hostname.replace(/^www\./, '').replace(/^m\./, '').replace(/^music\./, '');
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      if (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) return id;
    }
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      const v = parsed.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(parts[0])) {
        if (/^[a-zA-Z0-9_-]{11}$/.test(parts[1])) return parts[1];
      }
    }
  } catch (e) {}

  const regex = /(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:embed\/|v\/|shorts\/|live\/|watch\?v=|watch\?.+&v=))([a-zA-Z0-9_-]{11})/;
  const m = text.match(regex);
  return m ? m[1] : null;
}

// Load YouTube IFrame API
const tag = document.createElement('script');
tag.src = "https://www.youtube.com/iframe_api";
document.head.appendChild(tag);

window.onYouTubeIframeAPIReady = function () {
  ytPlayer = new YT.Player('youtubePlayer', {
    height: '100%',
    width: '100%',
    playerVars: {
      autoplay: 1,
      controls: 1,
      playsinline: 1,
      rel: 0,
      modestbranding: 1,
      origin: window.location.origin
    },
    events: {
      onReady: () => {
        ytReady = true;
        if (pendingYoutubeState) {
          const state = pendingYoutubeState;
          pendingYoutubeState = null;
          applyMediaState(state);
        }
      },
      onStateChange: (event) => {
        if (isSyncing) return;
        const time = ytPlayer && ytPlayer.getCurrentTime ? ytPlayer.getCurrentTime() : 0;
        if (event.data === YT.PlayerState.PLAYING) {
          socket.emit('media-action', { roomCode, clientId, name: userName, type: 'play', time });
        } else if (event.data === YT.PlayerState.PAUSED) {
          socket.emit('media-action', { roomCode, clientId, name: userName, type: 'pause', time });
        }
      },
      onError: (e) => {
        if (e && (e.data === 101 || e.data === 150)) {
          showToast('Video owner blocked external playback');
        } else {
          showToast('Unable to play this YouTube video');
        }
      }
    }
  });
};

// Native Video Sync Listeners (Dropbox MP4 & Local Video)
localVideo.onplay = () => {
  if (!isSyncing) {
    socket.emit('media-action', { roomCode, clientId, name: userName, type: 'play', time: localVideo.currentTime });
  }
};
localVideo.onpause = () => {
  if (!isSyncing) {
    socket.emit('media-action', { roomCode, clientId, name: userName, type: 'pause', time: localVideo.currentTime });
  }
};
localVideo.onseeking = () => {
  if (!isSyncing) {
    socket.emit('media-action', { roomCode, clientId, name: userName, type: 'seek', time: localVideo.currentTime });
  }
};

// Join / Auto-Rejoin Room Function
function joinCurrentRoom() {
  if (!userName) return;
  socket.emit('join-room', { roomCode, name: userName, clientId, isHost }, (res) => {
    if (!res || !res.success) {
      showToast(res?.error || 'Room unavailable');
      setTimeout(() => { window.location.href = '/'; }, 1800);
      return;
    }
    if (typeof res.isHost === 'boolean') {
      updateRoleUI(res.isHost);
      if (res.isHost) {
        localStorage.setItem('sara_host_room', roomCode);
      }
    }
  });
}

// Prompt name modal if partner opened invite link directly without a saved name
const nameModal = document.getElementById('nameModal');
if (!userName) {
  nameModal.style.display = 'flex';
  document.getElementById('modalJoinBtn').addEventListener('click', () => {
    userName = document.getElementById('modalNameInput').value.trim() || 'Partner';
    localStorage.setItem('sara_name', userName);
    nameModal.style.display = 'none';
    joinCurrentRoom();
  });
}

// Automatic Reconnect Handling (Preserves connection when exiting Chrome / switching to YouTube)
socket.on('connect', () => {
  connDot.classList.remove('reconnecting');
  if (userName) {
    joinCurrentRoom();
  }
});

socket.on('disconnect', () => {
  connDot.classList.add('reconnecting');
});

function resumeConnection() {
  if (!socket.connected) {
    socket.connect();
  } else if (userName) {
    joinCurrentRoom();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') resumeConnection();
});
window.addEventListener('pageshow', resumeConnection);
window.addEventListener('focus', resumeConnection);
window.addEventListener('online', resumeConnection);

// Keep-alive heartbeat every 15s
setInterval(() => {
  if (socket.connected) {
    socket.emit('ping-alive');
  }
}, 15000);

socket.on('room-members', (members) => {
  const partner = members.find(m => m.clientId !== clientId);
  document.getElementById('partnerName').textContent = partner ? partner.name : 'Waiting for partner...';
});

// Apply Media State Safely
function applyMediaState(data) {
  if (!data || !data.type) return;

  emptyPlayer.style.display = 'none';
  currentSourceType = data.type;
  isSyncing = true;

  if (data.type === 'youtube') {
    localVideo.style.display = 'none';
    localVideo.pause();
    youtubeWrap.classList.add('active');

    if (!ytReady || !ytPlayer || typeof ytPlayer.loadVideoById !== 'function') {
      pendingYoutubeState = data;
      isSyncing = false;
      return;
    }

    const loadedData = ytPlayer.getVideoData ? ytPlayer.getVideoData() : null;
    if (!loadedData || loadedData.video_id !== data.sourceUrl) {
      ytPlayer.loadVideoById({ videoId: data.sourceUrl, startSeconds: data.currentTime || 0 });
    } else if (Math.abs(ytPlayer.getCurrentTime() - (data.currentTime || 0)) > 2) {
      ytPlayer.seekTo(data.currentTime || 0, true);
    }

    if (data.isPlaying) {
      ytPlayer.playVideo();
    } else {
      setTimeout(() => ytPlayer.pauseVideo(), 400);
    }
  } else if (data.type === 'dropbox') {
    youtubeWrap.classList.remove('active');
    if (ytReady && ytPlayer && typeof ytPlayer.pauseVideo === 'function') ytPlayer.pauseVideo();

    localVideo.style.display = 'block';
    if (localVideo.src !== data.sourceUrl) {
      localVideo.src = data.sourceUrl;
    }
    if (data.currentTime > 0 && Math.abs(localVideo.currentTime - data.currentTime) > 2) {
      localVideo.currentTime = data.currentTime;
    }
    if (data.isPlaying) {
      localVideo.play().catch(() => {});
    } else {
      localVideo.pause();
    }
  } else if (data.type === 'local') {
    youtubeWrap.classList.remove('active');
    if (ytReady && ytPlayer && typeof ytPlayer.pauseVideo === 'function') ytPlayer.pauseVideo();

    localVideo.style.display = 'block';
    if (!localVideo.src) {
      showToast('Host loaded a local video');
    }
  }

  setTimeout(() => { isSyncing = false; }, 750);
}

socket.on('sync-initial-state', (data) => applyMediaState(data));
socket.on('source-changed', (data) => applyMediaState(data));

// Source Selector Tabs (Host Only)
const btnYoutube = document.getElementById('btnYoutube');
const btnDropbox = document.getElementById('btnDropbox');
const btnLocal = document.getElementById('btnLocal');
const panelYoutube = document.getElementById('panelYoutube');
const panelDropbox = document.getElementById('panelDropbox');
const panelLocal = document.getElementById('panelLocal');

btnYoutube.addEventListener('click', () => switchTab('youtube'));
btnDropbox.addEventListener('click', () => switchTab('dropbox'));
btnLocal.addEventListener('click', () => switchTab('local'));

function switchTab(type) {
  [btnYoutube, btnDropbox, btnLocal].forEach(b => b.classList.remove('active'));
  [panelYoutube, panelDropbox, panelLocal].forEach(p => p.style.display = 'none');

  if (type === 'youtube') {
    btnYoutube.classList.add('active');
    panelYoutube.style.display = 'flex';
  } else if (type === 'dropbox') {
    btnDropbox.classList.add('active');
    panelDropbox.style.display = 'flex';
  } else if (type === 'local') {
    btnLocal.classList.add('active');
    panelLocal.style.display = 'flex';
  }
}

function formatDropboxUrl(url) {
  let cleanUrl = url.trim();
  if (cleanUrl.includes('dropbox.com')) {
    if (cleanUrl.includes('dl=0')) {
      cleanUrl = cleanUrl.replace('dl=0', 'raw=1');
    } else if (!cleanUrl.includes('raw=1')) {
      cleanUrl += (cleanUrl.includes('?') ? '&raw=1' : '?raw=1');
    }
    cleanUrl = cleanUrl.replace('www.dropbox.com', 'dl.dropboxusercontent.com');
  }
  return cleanUrl;
}

// Handle YouTube Load (Host Only)
function handleLoadYoutube() {
  if (!isHost) return;
  const inputEl = document.getElementById('youtubeUrl');
  const videoId = extractYouTubeId(inputEl.value);
  if (!videoId) {
    showToast('Please paste a valid YouTube link');
    return;
  }

  const payload = {
    roomCode,
    clientId,
    name: userName,
    type: 'youtube',
    url: videoId,
    title: 'YouTube Video',
    isPlaying: true,
    currentTime: 0
  };

  applyMediaState(payload);
  socket.emit('change-source', payload);
  showToast('Loading YouTube video…');
}

document.getElementById('loadYoutube').addEventListener('click', handleLoadYoutube);
document.getElementById('youtubeUrl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    handleLoadYoutube();
  }
});

// Handle Dropbox Load (Host Only)
function handleLoadDropbox() {
  if (!isHost) return;
  const inputEl = document.getElementById('dropboxUrl');
  const streamUrl = formatDropboxUrl(inputEl.value);
  if (!streamUrl || !streamUrl.startsWith('http')) {
    showToast('Please paste a valid Dropbox link');
    return;
  }

  const payload = {
    roomCode,
    clientId,
    name: userName,
    type: 'dropbox',
    url: streamUrl,
    title: 'Dropbox Video',
    isPlaying: true,
    currentTime: 0
  };

  applyMediaState(payload);
  socket.emit('change-source', payload);
  showToast('Loading Dropbox video…');
}

document.getElementById('loadDropbox').addEventListener('click', handleLoadDropbox);
document.getElementById('dropboxUrl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    handleLoadDropbox();
  }
});

// Handle Local Video (Host Only)
document.getElementById('localFileInput').addEventListener('change', (e) => {
  if (!isHost) return;
  const file = e.target.files[0];
  if (file) {
    const objectUrl = URL.createObjectURL(file);
    youtubeWrap.classList.remove('active');
    if (ytReady && ytPlayer && typeof ytPlayer.pauseVideo === 'function') ytPlayer.pauseVideo();

    currentSourceType = 'local';
    localVideo.style.display = 'block';
    emptyPlayer.style.display = 'none';
    localVideo.src = objectUrl;
    localVideo.play().catch(() => {});

    socket.emit('change-source', {
      roomCode,
      clientId,
      name: userName,
      type: 'local',
      url: '',
      title: file.name
    });
  }
});

// Receive Synced Play / Pause / Seek
socket.on('media-action', (action) => {
  isSyncing = true;
  if (currentSourceType === 'youtube' && ytPlayer && ytReady) {
    if (Math.abs(ytPlayer.getCurrentTime() - action.time) > 1.2) {
      ytPlayer.seekTo(action.time, true);
    }
    if (action.type === 'play') ytPlayer.playVideo();
    if (action.type === 'pause') ytPlayer.pauseVideo();
  } else if ((currentSourceType === 'dropbox' || currentSourceType === 'local') && localVideo) {
    if (Math.abs(localVideo.currentTime - action.time) > 1.2) {
      localVideo.currentTime = action.time;
    }
    if (action.type === 'play') localVideo.play().catch(() => {});
    if (action.type === 'pause') localVideo.pause();
  }
  setTimeout(() => { isSyncing = false; }, 650);
});

// Chat Logic
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const chatMessages = document.getElementById('chatMessages');

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (text) {
    socket.emit('send-message', { roomCode, clientId, name: userName, text });
    chatInput.value = '';
    socket.emit('typing', { roomCode, clientId, name: userName, isTyping: false });
  }
});

chatInput.addEventListener('input', () => {
  socket.emit('typing', { roomCode, clientId, name: userName, isTyping: chatInput.value.length > 0 });
});

socket.on('new-message', (msg) => {
  const isMe = msg.clientId === clientId;
  const div = document.createElement('div');
  div.className = `msg ${isMe ? 'me' : 'partner'}`;
  div.innerHTML = `<div class="msg-author">${msg.sender}</div>${msg.text}`;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
});

socket.on('user-typing', ({ user, isTyping }) => {
  document.getElementById('typingIndicator').textContent = isTyping ? `${user} is typing...` : '';
});

socket.on('sys-message', (msg) => showToast(msg));
