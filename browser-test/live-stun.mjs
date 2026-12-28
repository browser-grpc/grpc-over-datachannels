// Serialized by Playwright. Keep the probe self-contained. Return only
// diagnostic counts and error codes so CI never records mapped addresses.
export async function gatherServerReflexive(timeoutMs) {
  const pc = new RTCPeerConnection({
    iceServers: [{urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"]}],
  });
  const errors = new Set();
  let candidates = 0;
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const finish = outcome => resolve({outcome, candidates, errors:[...errors]});
      timer = setTimeout(() => finish("timeout"), timeoutMs);
      pc.onicecandidateerror = event => errors.add(event.errorCode);
      pc.onicecandidate = ({candidate}) => {
        if (!candidate) return finish("complete");
        candidates++;
        // Other servers or interfaces may keep gathering after success.
        if (candidate.candidate.includes(" typ srflx ")) finish("srflx");
      };
      pc.createDataChannel("live-stun");
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(reject);
    });
  } finally {
    clearTimeout(timer);
    pc.close();
  }
}

export async function checkLiveStun(page, name, warn = console.warn) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await page.evaluate(gatherServerReflexive, 15000);
    if (result.outcome === "srflx") return;
    const reason = `${name}: STUN attempt ${attempt} got no srflx (${JSON.stringify(result)})`;
    if (attempt === 2) throw Error(reason);
    warn(reason + ", retrying with a fresh connection");
  }
}
