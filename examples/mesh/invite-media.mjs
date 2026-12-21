// Shared by direct invites and mesh seed files. Verify the decoded
// record with the appropriate protocol before attempting any connection.
import png from "pngjs";
import scan from "jsqr";
export {default as qr} from "qrcode";
export function readQr(bytes) {
  if(bytes.length>4000000 || bytes.length<24 || bytes.readUInt32BE(16)*bytes.readUInt32BE(20)>4000000)
    throw Error("Use a small PNG image");
  const {data,width,height}=png.PNG.sync.read(bytes);
  const result=scan(new Uint8ClampedArray(data),width,height);
  if(!result) throw Error("QR image unreadable");
  return result.data;
}
