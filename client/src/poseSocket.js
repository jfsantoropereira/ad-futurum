// Opens a pose stream (`/ws/v3/poses/...`). Between the poses the server puts marks, bare numbers, and
// the page sends each one straight back: that is how the server learns what has arrived here and
// leaves out poses that would come too late (server/v3/pose-feed.js).
export function openPoseSocket(url, open = (wsUrl) => new WebSocket(wsUrl)) {
  const sock = open(`${url}?marks=1`);
  sock.addEventListener('message', ({ data }) => {
    if (typeof data === 'string' && data[0] !== '{') sock.send(data);
  });
  return sock;
}
