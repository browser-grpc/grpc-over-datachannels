// A failed attempt ends this target's streak. The caller still exercises other
// targets, and any failed target makes the overall run fail.
export function requireConnection(data,report,internet) {
  if(data.image!==true || data.first!==true || data.direct!==true || data.stopped!==true || data.error)
    throw Error("Incomplete QR or RPC exchange");
  if(!internet) {
    if(data.reconnected!==true) throw Error("Missing reconnection");
    return;
  }
  if(!report.distinct || !report.verified || !report.appData)
    throw Error("Missing authenticated public UDP traffic");
  if(data.accepted===false || report.matched===false || report.samePublicIP===false)
    throw Error("Return path mismatch");
}

export const safariCases=["fallback","connect","nat","connect-dcs1"];
export const loopbackCases=["direct",...safariCases.filter(c=>c.startsWith("connect"))];

// Each fresh Connect peer attempts an unauthenticated unary call, followed
// by an authenticated unary, server stream, client stream and bidi call.
export function requireConnectEvidence(report,dcs1) {
  if(report.denied!==2 || report.spans!==8 ||
     !Array.isArray(report.tracedModes) || report.tracedModes.length!==2 ||
     !report.tracedModes.every(n=>n===4)) throw Error("Incomplete Connect auth or trace evidence");
  if(!dcs1) {
    if(report.dcs1!==undefined) throw Error("Unexpected DCS1 evidence for protobuf");
    return;
  }
  if(!Array.isArray(report.dcs1) || report.dcs1.length!==2 ||
     !report.dcs1.every(r=>r?.headers===5 && r.requests===7 && r.responses===7))
    throw Error("Incomplete Connect DCS1 wire evidence");
}
