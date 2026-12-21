// A failed attempt ends this target's streak. The caller still exercises other
// targets, and any failed target makes the overall run fail.
export function requireConnection(data,report,internet) {
  if(!data.image || !data.first || !data.direct || !data.stopped || data.error)
    throw Error("Incomplete QR or RPC exchange");
  if(!internet) {
    if(!data.reconnected) throw Error("Missing LAN reconnection");
    return;
  }
  if(!report.distinct || !report.verified || !report.appData)
    throw Error("Missing authenticated public UDP traffic");
  if(data.accepted===false || report.matched===false || report.samePublicIP===false)
    throw Error("Return path mismatch");
}
